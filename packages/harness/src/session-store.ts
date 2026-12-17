/**
 * @synbeat/harness — SessionStore
 *
 * Maps SynBeat session IDs to persistent native sessions.
 *
 * 功能：
 * - 映射 SynBeat session ID 到原生 session ID
 * - 支持持久化存储（JSON文件）
 * - 支持 TTL 过期
 */

import type { SessionMapping } from '@synbeat/types'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * SessionStore — Session 持久化存储
 */
export class SessionStore {
  private readonly mappings = new Map<string, SessionMapping>()
  private readonly filePath?: string

  /**
   * @param filePath 持久化文件路径（可选）
   */
  constructor(filePath?: string) {
    this.filePath = filePath
    if (filePath) {
      this.loadFromFile()
    }
  }

  /**
   * 获取原生 session ID
   * @param synbeatSessionId SynBeat session ID
   * @returns 原生 session ID，如果不存在返回 undefined
   */
  get(synbeatSessionId: string): string | undefined {
    const mapping = this.mappings.get(synbeatSessionId)
    if (!mapping) return undefined

    // 更新最后访问时间
    mapping.lastAccessedAt = Date.now()
    return mapping.nativeSessionId
  }

  /**
   * 设置 session 映射
   * @param synbeatSessionId SynBeat session ID
   * @param nativeSessionId 原生 session ID
   * @param harnessKind harness 类型
   */
  set(synbeatSessionId: string, nativeSessionId: string, harnessKind: string): void {
    const existing = this.mappings.get(synbeatSessionId)
    const now = Date.now()

    const mapping: SessionMapping = {
      synbeatSessionId,
      nativeSessionId,
      harnessKind,
      createdAt: existing?.createdAt ?? now,
      lastAccessedAt: now,
    }

    this.mappings.set(synbeatSessionId, mapping)
    this.saveToFile()
  }

  /**
   * 删除 session 映射
   * @param synbeatSessionId SynBeat session ID
   */
  delete(synbeatSessionId: string): void {
    this.mappings.delete(synbeatSessionId)
    this.saveToFile()
  }

  /**
   * 检查 session 是否存在
   * @param synbeatSessionId SynBeat session ID
   */
  has(synbeatSessionId: string): boolean {
    return this.mappings.has(synbeatSessionId)
  }

  /**
   * 获取所有映射
   * @returns 所有映射
   */
  getAll(): Map<string, SessionMapping> {
    return new Map(this.mappings)
  }

  /**
   * 清理过期映射
   * @param ttlMs TTL 时间（毫秒），默认1小时
   */
  cleanup(ttlMs: number = 3600000): void {
    const now = Date.now()
    for (const [key, mapping] of this.mappings.entries()) {
      if (now - mapping.lastAccessedAt > ttlMs) {
        this.mappings.delete(key)
      }
    }
    this.saveToFile()
  }

  /**
   * 清空所有映射
   */
  clear(): void {
    this.mappings.clear()
    this.saveToFile()
  }

  /**
   * 从文件加载
   */
  private loadFromFile(): void {
    if (!this.filePath) return

    try {
      if (!existsSync(this.filePath)) return

      const data = readFileSync(this.filePath, 'utf-8')
      const parsed = JSON.parse(data)

      if (Array.isArray(parsed)) {
        for (const mapping of parsed) {
          if (mapping.synbeatSessionId && mapping.nativeSessionId) {
            this.mappings.set(mapping.synbeatSessionId, mapping)
          }
        }
      }
    } catch (error) {
      console.error('Failed to load session mappings:', error)
    }
  }

  /**
   * 保存到文件
   */
  private saveToFile(): void {
    if (!this.filePath) return

    try {
      const dir = dirname(this.filePath)
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true })
      }

      const data = JSON.stringify(Array.from(this.mappings.values()), null, 2)
      writeFileSync(this.filePath, data, 'utf-8')
    } catch (error) {
      console.error('Failed to save session mappings:', error)
    }
  }
}

// 单例实例
let defaultInstance: SessionStore | null = null

/**
 * 获取默认的 SessionStore 实例
 * @param filePath 持久化文件路径
 * @returns SessionStore 实例
 */
export function getSessionStore(filePath?: string): SessionStore {
  if (!defaultInstance) {
    defaultInstance = new SessionStore(filePath)
  }
  return defaultInstance
}

/**
 * 设置默认的 SessionStore 实例
 * @param store SessionStore 实例
 */
export function setSessionStore(store: SessionStore): void {
  defaultInstance = store
}
