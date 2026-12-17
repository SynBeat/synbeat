/**
 * @synbeat/harness — ApprovalService
 *
 * Coordinates tool approval requests and their outcomes.
 *
 * 功能：
 * - 创建审批请求
 * - 等待审批结果（带超时）
 * - 批准/拒绝请求
 * - 管理待处理请求
 */

import type {
  ApprovalRequest,
  ApprovalDecision,
  ApprovalService as IApprovalService,
} from '@synbeat/types'
import { createHash, randomUUID } from 'node:crypto'

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(',')}}`
}

/** Bind a decision to the exact request instead of a broad tool permission. */
export function approvalActionDigest(
  requestId: string,
  request: Pick<ApprovalRequest, 'sessionId' | 'toolName' | 'toolInput'>,
): string {
  return createHash('sha256')
    .update(`${requestId}\0${request.sessionId}\0${request.toolName}\0${canonicalJson(request.toolInput)}`)
    .digest('hex')
}

interface PendingRequest {
  request: ApprovalRequest
  resolve?: (decision: ApprovalDecision) => void
  decision?: ApprovalDecision
  timer?: ReturnType<typeof setTimeout>
}

/**
 * InMemoryApprovalService — 内存中的审批服务实现
 *
 * 适用于单进程部署，审批状态存储在内存中
 */
export class InMemoryApprovalService implements IApprovalService {
  private readonly pendingRequests = new Map<string, PendingRequest>()

  /**
   * 创建审批请求
   * @param request 审批请求参数
   * @returns 完整的审批请求
   */
  async createRequest(
    request: Omit<ApprovalRequest, 'id' | 'createdAt' | 'actionDigest'>,
  ): Promise<ApprovalRequest> {
    const id = randomUUID()
    const fullRequest: ApprovalRequest = {
      ...request,
      id,
      actionDigest: approvalActionDigest(id, request),
      createdAt: Date.now(),
    }
    this.pendingRequests.set(id, { request: fullRequest })
    return fullRequest
  }

  /**
   * 等待审批结果
   * @param requestId 请求ID
   * @param timeoutMs 超时时间（毫秒）
   * @returns 审批决策
   */
  async waitForDecision(
    requestId: string,
    timeoutMs: number = 300000, // 默认5分钟
  ): Promise<ApprovalDecision> {
    const pending = this.pendingRequests.get(requestId)
    if (!pending) throw new Error(`Approval request not found: ${requestId}`)
    if (pending.decision) {
      this.pendingRequests.delete(requestId)
      return pending.decision
    }
    if (pending.resolve) throw new Error(`Approval request is already being awaited: ${requestId}`)

    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId)
        resolve('timeout')
      }, timeoutMs)
      pending.resolve = resolve
      pending.timer = timer
    })
  }

  /**
   * 批准请求
   * @param requestId 请求ID
   */
  async approve(requestId: string): Promise<void> {
    const pending = this.pendingRequests.get(requestId)
    if (!pending || pending.decision) return

    if (!pending.resolve) {
      pending.decision = 'approved'
      return
    }
    if (pending.timer) clearTimeout(pending.timer)
    this.pendingRequests.delete(requestId)
    pending.resolve('approved')
  }

  /**
   * 拒绝请求
   * @param requestId 请求ID
   * @param _reason 拒绝原因
   */
  async reject(requestId: string, _reason?: string): Promise<void> {
    const pending = this.pendingRequests.get(requestId)
    if (!pending || pending.decision) return

    if (!pending.resolve) {
      pending.decision = 'rejected'
      return
    }
    if (pending.timer) clearTimeout(pending.timer)
    this.pendingRequests.delete(requestId)
    pending.resolve('rejected')
  }

  /**
   * 获取待处理请求
   * @param sessionId 会话ID
   * @returns 待处理请求数组
   */
  async getPendingRequests(sessionId: string): Promise<ApprovalRequest[]> {
    const requests: ApprovalRequest[] = []
    for (const pending of this.pendingRequests.values()) {
      if (pending.request.sessionId === sessionId && !pending.decision) {
        requests.push(pending.request)
      }
    }
    return requests
  }

  async cancelRequest(requestId: string): Promise<void> {
    // The Harness decision protocol has no cancelled variant: reject execution
    // while the durable Hub service records the distinct cancelled state.
    await this.reject(requestId)
  }

  /**
   * 取消所有待处理请求
   * @param sessionId 会话ID
   */
  async cancelAllPending(sessionId: string): Promise<void> {
    for (const [id, pending] of this.pendingRequests.entries()) {
      if (pending.request.sessionId === sessionId) {
        if (pending.timer) clearTimeout(pending.timer)
        this.pendingRequests.delete(id)
        pending.resolve?.('rejected')
      }
    }
  }
}

// 单例实例
let defaultInstance: IApprovalService | null = null

/**
 * 获取默认的 ApprovalService 实例
 * @returns ApprovalService 实例
 */
export function getApprovalService(): IApprovalService {
  if (!defaultInstance) {
    defaultInstance = new InMemoryApprovalService()
  }
  return defaultInstance
}

/**
 * 设置默认的 ApprovalService 实例
 * @param service ApprovalService 实例
 */
export function setApprovalService(service: IApprovalService): void {
  defaultInstance = service
}
