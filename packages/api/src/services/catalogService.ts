import {
  agentCatalogBindings,
  agentPortableSkillBindings,
  catalogInstalls,
  catalogItems,
  catalogVersions,
  getDatabase,
  recordEvent,
  workspaces,
} from '@synbeat/core'
import { and, desc, eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { HubDatabaseAdapter } from '../db/adapter.js'

export type CatalogKind = 'skill' | 'mcp'
export type CatalogReviewStatus = 'pending' | 'approved' | 'rejected' | 'revoked'
export type CatalogLifecycleStatus = 'active' | 'unlisted' | 'suspended'
export type CatalogDependency = { id: string; version?: string }

export interface CatalogActor {
  username: string
  role?: string
  __membership?: { organizationId?: string; role?: string } | null
}

export interface CatalogBindingResolution {
  valid: Array<{ item_id: string; version: string; kind: CatalogKind; source?: 'workspace_pool' | 'agent_binding' | 'agent_portable' }>
  invalid: string[]
  /** Workspace installs that could not be resolved; excluded from the run instead of blocking it. */
  skipped: string[]
}

export interface PublishCatalogVersionInput {
  organizationId: string
  kind: CatalogKind
  itemId: string
  name: string
  description: string
  version: string
  dependencies?: unknown
  capabilities?: unknown
  blob?: { ref: string; sha256: string; size: number } | null
  metadata: Record<string, unknown>
  actor: CatalogActor
}

export class CatalogServiceError extends Error {
  constructor(
    public readonly status: 403 | 404 | 409 | 422,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'CatalogServiceError'
  }
}

export function normalizeCatalogDependencies(raw: unknown): CatalogDependency[] {
  let values: unknown = raw
  if (typeof raw === 'string') {
    try { values = JSON.parse(raw) } catch { values = raw.split(',') }
  }
  if (!Array.isArray(values)) return []
  const result: CatalogDependency[] = []
  for (const value of values) {
    if (typeof value === 'string') {
      const id = value.trim()
      if (id && !result.some((item) => item.id === id)) result.push({ id })
      continue
    }
    if (!value || typeof value !== 'object') continue
    const item = value as Record<string, unknown>
    const id = String(item.id || item.item_id || '').trim()
    if (!id || result.some((dependency) => dependency.id === id)) continue
    const version = String(item.version || item.version_constraint || '').trim()
    result.push(version ? { id, version } : { id })
  }
  return result.slice(0, 32)
}

export function catalogVersionMatches(actual: string, requirement?: string): boolean {
  const expected = String(requirement || '').trim()
  return !expected || expected === '*' || expected === actual
}

/**
 * Application service for Catalog governance and Workspace installation state.
 * HTTP parsing and archive I/O stay in the route; lifecycle invariants live here.
 */
export class CatalogService {
  constructor(private readonly db: ReturnType<typeof getDatabase> = getDatabase()) {}

  isAdmin(actor: CatalogActor, organizationId: string): boolean {
    if (actor.role === 'admin') return true
    const membership = actor.__membership
    return membership?.organizationId === organizationId && (membership.role === 'owner' || membership.role === 'admin')
  }

  canManageItem(item: any, actor: CatalogActor, organizationId: string): boolean {
    if (item.scope !== 'public' && item.organizationId !== organizationId) return false
    if (actor.role === 'admin') return true
    if (this.isAdmin(actor, organizationId)) return true
    return item.publishedBy === actor.username || item.author === actor.username
  }

  visibleItems(kind: CatalogKind, organizationId: string): any[] {
    return this.db.select().from(catalogItems).where(eq(catalogItems.kind, kind)).all()
      .filter((item) => item.reviewStatus === 'approved' && item.lifecycleStatus === 'active' && item.currentVersionId && this.isVisibleToOrganization(item, organizationId))
  }

  findVisibleItem(kind: CatalogKind, itemId: string, organizationId: string): any | null {
    return this.visibleItems(kind, organizationId).find((item) => item.id === itemId) ?? null
  }

  listItems(organizationId: string): any[] {
    return this.db.select().from(catalogItems).all().filter((item) => this.isVisibleToOrganization(item, organizationId))
  }

  listInstalls(organizationId: string): any[] {
    return this.db.select().from(catalogInstalls).where(eq(catalogInstalls.organizationId, organizationId)).all()
  }

  publishVersion(input: PublishCatalogVersionInput): { versionId: string; reviewStatus: CatalogReviewStatus } {
    const existing = this.db.select().from(catalogItems).where(eq(catalogItems.id, input.itemId)).get()
    if (existing && !this.canManageItem(existing, input.actor, input.organizationId)) {
      throw new CatalogServiceError(409, `${input.kind === 'skill' ? 'Skill' : 'MCP'} ${input.itemId} 已由其他发布者管理。`)
    }
    if (existing?.lifecycleStatus === 'suspended' && !this.isAdmin(input.actor, input.organizationId)) {
      throw new CatalogServiceError(409, '该内容已被管理员停用，发布者暂时不能提交新版本。')
    }
    const duplicate = this.db.select({ id: catalogVersions.id }).from(catalogVersions).where(and(
      eq(catalogVersions.itemId, input.itemId),
      eq(catalogVersions.version, input.version),
    )).get()
    if (duplicate) throw new CatalogServiceError(409, `版本 ${input.itemId}@${input.version} 已发布，Catalog 版本不可变。`)

    const dependencies = normalizeCatalogDependencies(input.dependencies)
    const capabilities = Array.isArray(input.capabilities) ? input.capabilities : []
    const reviewStatus: CatalogReviewStatus = this.isAdmin(input.actor, input.organizationId) ? 'approved' : 'pending'
    const now = new Date().toISOString()
    const versionId = randomUUID()
    this.db.transaction((tx) => {
      if (existing) {
        tx.update(catalogItems).set(reviewStatus === 'approved' ? {
          name: input.name, description: input.description, author: input.actor.username,
          version: input.version, dependenciesJson: JSON.stringify(dependencies),
          ...(input.capabilities !== undefined ? { capabilitiesJson: JSON.stringify(capabilities) } : {}),
          blobRef: input.blob?.ref ?? null, metadataJson: JSON.stringify(input.metadata),
          publishedBy: input.actor.username, reviewStatus, currentVersionId: versionId, updatedAt: now,
        } : { updatedAt: now }).where(eq(catalogItems.id, input.itemId)).run()
      } else {
        tx.insert(catalogItems).values({
          id: input.itemId,
          organizationId: input.organizationId,
          scope: 'organization',
          kind: input.kind,
          name: input.name,
          description: input.description,
          author: input.actor.username,
          version: input.version,
          dependenciesJson: JSON.stringify(dependencies),
          capabilitiesJson: JSON.stringify(capabilities),
          blobRef: input.blob?.ref ?? null,
          metadataJson: JSON.stringify(input.metadata),
          publishedBy: input.actor.username,
          reviewStatus,
          lifecycleStatus: reviewStatus === 'approved' ? 'active' : 'unlisted',
          currentVersionId: reviewStatus === 'approved' ? versionId : null,
          source: 'database',
          createdAt: now,
          updatedAt: now,
        }).run()
      }
      tx.insert(catalogVersions).values({
        id: versionId,
        organizationId: input.organizationId,
        itemId: input.itemId,
        kind: input.kind,
        version: input.version,
        blobRef: input.blob?.ref ?? null,
        sha256: input.blob?.sha256 ?? '',
        size: input.blob?.size ?? 0,
        metadataJson: JSON.stringify(input.metadata),
        publishedBy: input.actor.username,
        reviewStatus,
        submittedAt: now,
        reviewedAt: reviewStatus === 'approved' ? now : null,
        reviewedBy: reviewStatus === 'approved' ? input.actor.username : '',
        createdAt: now,
      }).run()
      recordEvent(this.adapter(input.organizationId), input.actor.username, '', `catalog.${input.kind}.published`, input.kind, input.itemId, {
        version: input.version,
        sha256: input.blob?.sha256 ?? '',
        size: input.blob?.size ?? 0,
        dependencies,
        review_status: reviewStatus,
      }, tx)
    })
    return { versionId, reviewStatus }
  }

  listManagedItems(input: { organizationId: string; actor: CatalogActor; mine?: boolean }): any[] {
    if (!input.mine && !this.isAdmin(input.actor, input.organizationId)) {
      throw new CatalogServiceError(403, '只有组织管理员可以查看审核管理列表。')
    }
    return this.db.select().from(catalogItems).where(eq(catalogItems.organizationId, input.organizationId)).all()
      .filter((item) => !input.mine || item.publishedBy === input.actor.username || item.author === input.actor.username)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  }

  listVersions(itemId: string): any[] {
    return this.db.select().from(catalogVersions).where(eq(catalogVersions.itemId, itemId)).orderBy(desc(catalogVersions.createdAt)).all()
  }

  reviewVersion(input: { organizationId: string; versionId: string; status: 'approved' | 'rejected'; reason?: string; actor: CatalogActor }): any {
    if (!this.isAdmin(input.actor, input.organizationId)) {
      throw new CatalogServiceError(403, '只有组织管理员可以审核 Catalog 版本。')
    }
    const version = this.db.select().from(catalogVersions).where(and(
      eq(catalogVersions.id, input.versionId), eq(catalogVersions.organizationId, input.organizationId),
    )).get()
    if (!version) throw new CatalogServiceError(404, 'Catalog 版本不存在。')
    if (version.reviewStatus !== 'pending') throw new CatalogServiceError(409, '只有待审核版本可以处理。')
    const reason = String(input.reason || '').trim()
    if (reason.length > 1000) throw new CatalogServiceError(422, '审核意见不能超过 1000 个字符。')
    if (input.status === 'rejected' && !reason) throw new CatalogServiceError(422, '拒绝时必须填写原因。')
    const item = this.db.select().from(catalogItems).where(and(
      eq(catalogItems.id, version.itemId), eq(catalogItems.organizationId, input.organizationId),
    )).get()
    if (!item) throw new CatalogServiceError(404, 'Catalog 资源不存在。')
    const now = new Date().toISOString()
    this.db.transaction((tx) => {
      tx.update(catalogVersions).set({
        reviewStatus: input.status, reviewedAt: now, reviewedBy: input.actor.username, reviewReason: reason,
      }).where(eq(catalogVersions.id, version.id)).run()
      if (input.status === 'approved') {
        const card = this.versionMetadata(version.metadataJson)
        const dependencies = normalizeCatalogDependencies(card.dependencies)
        const capabilities = Array.isArray(card.capabilities) ? card.capabilities : []
        tx.update(catalogItems).set({
          name: String(card.name || item.name), description: String(card.description || ''),
          author: String(card.author || version.publishedBy || item.author || ''), version: version.version,
          dependenciesJson: JSON.stringify(dependencies), capabilitiesJson: JSON.stringify(capabilities),
          blobRef: version.blobRef, metadataJson: version.metadataJson, currentVersionId: version.id,
          reviewStatus: item.lifecycleStatus === 'suspended' ? 'revoked' : 'approved',
          lifecycleStatus: item.lifecycleStatus === 'suspended' ? 'suspended' : 'active', updatedAt: now,
        }).where(eq(catalogItems.id, item.id)).run()
      } else {
        tx.update(catalogItems).set({
          ...(!item.currentVersionId ? { reviewStatus: 'rejected' as const, lifecycleStatus: 'unlisted' as const } : {}),
          updatedAt: now,
        }).where(eq(catalogItems.id, item.id)).run()
      }
      recordEvent(this.adapter(input.organizationId), input.actor.username, '', `catalog.${item.kind}.${input.status}`, 'catalog_version', version.id, {
        item_id: item.id, version: version.version, reason,
      }, tx)
    })
    return this.db.select().from(catalogItems).where(eq(catalogItems.id, item.id)).get()!
  }

  setLifecycle(input: { organizationId: string; itemId: string; status: CatalogLifecycleStatus; reason?: string; actor: CatalogActor; adminAction?: boolean }): any {
    const item = this.db.select().from(catalogItems).where(and(
      eq(catalogItems.id, input.itemId), eq(catalogItems.organizationId, input.organizationId),
    )).get()
    if (!item) throw new CatalogServiceError(404, 'Catalog 资源不存在。')
    const admin = this.isAdmin(input.actor, input.organizationId)
    if (input.adminAction && !admin) throw new CatalogServiceError(403, '只有组织管理员可以执行该操作。')
    if (!input.adminAction && !this.canManageItem(item, input.actor, input.organizationId)) {
      throw new CatalogServiceError(403, '只有发布者或组织管理员可以管理该内容。')
    }
    if (item.lifecycleStatus === 'suspended' && !admin) {
      throw new CatalogServiceError(409, '管理员停用的内容只能由管理员恢复。')
    }
    if (input.status === 'active' && !item.currentVersionId) {
      throw new CatalogServiceError(409, '没有已审核版本，暂时不能恢复上架。')
    }
    const now = new Date().toISOString()
    this.db.transaction((tx) => {
      tx.update(catalogItems).set({
        lifecycleStatus: input.status,
        ...(input.status === 'suspended' ? { reviewStatus: 'revoked' as const } : input.status === 'active' ? { reviewStatus: 'approved' as const } : {}),
        updatedAt: now,
      }).where(eq(catalogItems.id, item.id)).run()
      if (input.status === 'suspended') this.revokeAgentBindings(input.organizationId, item.id, now, undefined, tx)
      recordEvent(this.adapter(input.organizationId), input.actor.username, '', `catalog.${item.kind}.${input.status}`, 'catalog_item', item.id, {
        reason: String(input.reason || ''),
      }, tx)
    })
    return this.db.select().from(catalogItems).where(eq(catalogItems.id, item.id)).get()!
  }

  reviewItem(input: { organizationId: string; itemId: string; status: CatalogReviewStatus; actor: CatalogActor }): any {
    if (!this.isAdmin(input.actor, input.organizationId)) {
      throw new CatalogServiceError(403, '只有组织管理员可以审核 Catalog 资源。')
    }
    const item = this.db.select().from(catalogItems).where(and(
      eq(catalogItems.id, input.itemId),
      eq(catalogItems.organizationId, input.organizationId),
    )).get()
    if (!item) throw new CatalogServiceError(404, 'Catalog 资源不存在。')

    if (input.status === 'approved' || input.status === 'rejected') {
      const pending = this.db.select().from(catalogVersions).where(and(
        eq(catalogVersions.itemId, item.id), eq(catalogVersions.reviewStatus, 'pending'),
      )).orderBy(desc(catalogVersions.createdAt)).get()
      if (pending) return this.reviewVersion({
        organizationId: input.organizationId, versionId: pending.id, status: input.status,
        reason: input.status === 'rejected' ? '管理员拒绝' : '', actor: input.actor,
      })
      throw new CatalogServiceError(409, '没有待审核版本。')
    }

    const updatedAt = new Date().toISOString()
    this.db.transaction((tx) => {
      tx.update(catalogItems).set({ reviewStatus: input.status, updatedAt }).where(and(
        eq(catalogItems.id, item.id),
        eq(catalogItems.organizationId, input.organizationId),
      )).run()
      if (input.status !== 'approved') this.revokeAgentBindings(input.organizationId, item.id, updatedAt, undefined, tx)
      recordEvent(this.adapter(input.organizationId), input.actor.username, '', `catalog.${item.kind}.reviewed`, 'catalog_item', item.id, { status: input.status }, tx)
    })
    return { ...item, reviewStatus: input.status, updatedAt }
  }

  installItem(input: { organizationId: string; workspaceId: string; itemId: string; version?: string; actor: CatalogActor }): any {
    const workspace = this.db.select().from(workspaces).where(and(
      eq(workspaces.id, input.workspaceId),
      eq(workspaces.organizationId, input.organizationId),
    )).get()
    if (!workspace || workspace.status !== 'active') throw new CatalogServiceError(404, 'Workspace 不存在或已归档。')

    const item = this.db.select().from(catalogItems).where(eq(catalogItems.id, input.itemId)).get()
    if (!item || !this.isVisibleToOrganization(item, input.organizationId)) throw new CatalogServiceError(404, 'Catalog 资源不存在。')
    if (item.reviewStatus !== 'approved') throw new CatalogServiceError(409, `资源当前状态为 ${item.reviewStatus}，不能安装。`)
    if (item.lifecycleStatus !== 'active') throw new CatalogServiceError(409, '资源当前未上架，不能安装。')

    const version = String(input.version || item.version || '1.0.0')
    const versionRow = this.db.select().from(catalogVersions).where(and(
      eq(catalogVersions.itemId, item.id),
      eq(catalogVersions.version, version),
    )).get()
    if (!versionRow) throw new CatalogServiceError(409, `资源版本 ${version} 不存在；当前可安装版本为 ${item.version || '1.0.0'}。`)
    if (versionRow.reviewStatus !== 'approved') throw new CatalogServiceError(409, `资源版本 ${version} 尚未通过审核。`)

    const missingDependencies = this.missingDependencies(input.organizationId, input.workspaceId, item.dependenciesJson)
    if (missingDependencies.length > 0) {
      throw new CatalogServiceError(409, `请先在该 Workspace 安装依赖：${missingDependencies.join('、')}`, {
        missing_dependencies: missingDependencies,
      })
    }

    const existing = this.db.select().from(catalogInstalls).where(and(
      eq(catalogInstalls.organizationId, input.organizationId),
      eq(catalogInstalls.workspaceId, input.workspaceId),
      eq(catalogInstalls.itemId, item.id),
    )).get()
    const now = new Date().toISOString()
    this.db.transaction((tx) => {
      if (existing) {
        tx.update(catalogInstalls).set({ version, enabled: true, revokedAt: null, updatedAt: now }).where(eq(catalogInstalls.id, existing.id)).run()
      } else {
        tx.insert(catalogInstalls).values({
          id: randomUUID(), organizationId: input.organizationId, workspaceId: input.workspaceId,
          itemId: item.id, version, installedBy: input.actor.username, enabled: true,
          installedAt: now, revokedAt: null, updatedAt: now,
        }).run()
      }
      if (existing && existing.version !== version) this.revokeAgentBindings(input.organizationId, item.id, now, input.workspaceId, tx)
      recordEvent(this.adapter(input.organizationId), input.actor.username, '', 'catalog.installed', 'catalog_item', item.id, {
        workspace_id: input.workspaceId, version,
      }, tx)
    })
    return this.db.select().from(catalogInstalls).where(and(
      eq(catalogInstalls.organizationId, input.organizationId),
      eq(catalogInstalls.workspaceId, input.workspaceId),
      eq(catalogInstalls.itemId, item.id),
    )).get()!
  }

  uninstallItem(input: { organizationId: string; workspaceId: string; itemId: string; actor: CatalogActor }): any {
    const workspace = this.db.select().from(workspaces).where(and(
      eq(workspaces.id, input.workspaceId),
      eq(workspaces.organizationId, input.organizationId),
    )).get()
    if (!workspace) throw new CatalogServiceError(404, 'Workspace 不存在。')
    const install = this.db.select().from(catalogInstalls).where(and(
      eq(catalogInstalls.organizationId, input.organizationId),
      eq(catalogInstalls.workspaceId, input.workspaceId),
      eq(catalogInstalls.itemId, input.itemId),
    )).get()
    if (!install) throw new CatalogServiceError(404, '安装记录不存在。')

    const now = new Date().toISOString()
    this.db.transaction((tx) => {
      tx.update(catalogInstalls).set({ enabled: false, revokedAt: now, updatedAt: now }).where(eq(catalogInstalls.id, install.id)).run()
      this.revokeAgentBindings(input.organizationId, install.itemId, now, input.workspaceId, tx)
      recordEvent(this.adapter(input.organizationId), input.actor.username, '', 'catalog.uninstalled', 'catalog_item', install.itemId, {
        workspace_id: input.workspaceId,
      }, tx)
    })
    return { ...install, enabled: false, revokedAt: now, updatedAt: now }
  }

  deleteItem(input: { organizationId: string; itemId: string; kind: CatalogKind; actor: CatalogActor }): void {
    const item = this.db.select().from(catalogItems).where(eq(catalogItems.id, input.itemId)).get()
    if (!item || item.kind !== input.kind || !this.isVisibleToOrganization(item, input.organizationId)) {
      throw new CatalogServiceError(404, `${input.kind === 'skill' ? 'Skill' : 'MCP'} ${input.itemId} not found`)
    }
    if (!this.canManageItem(item, input.actor, input.organizationId)) {
      throw new CatalogServiceError(403, '无权删除此 Catalog 资源。')
    }
    const now = new Date().toISOString()
    this.db.transaction((tx) => {
      tx.delete(catalogVersions).where(eq(catalogVersions.itemId, input.itemId)).run()
      tx.delete(catalogItems).where(eq(catalogItems.id, input.itemId)).run()
      this.revokeAgentBindings(input.organizationId, input.itemId, now, undefined, tx)
      recordEvent(this.adapter(input.organizationId), input.actor.username, '', `catalog.${input.kind}.deleted`, input.kind, input.itemId, {}, tx)
    })
  }

  /**
   * Resolve the effective Catalog capabilities for one Agent run: every enabled
   * Workspace install (the shared skill pool) merged with the Agent's explicit
   * bindings. Installs win on conflicts — the Workspace is the authority for
   * collaborative runs. A broken install is skipped (governance means
   * "unavailable", not a hard failure for every Agent in the Workspace),
   * while a stale explicit binding that the pool cannot cover still blocks.
   */
  resolveAgentBindings(organizationId: string, workspaceId: string, agentId: string, portableSkillIds?: readonly string[]): CatalogBindingResolution {
    const result: CatalogBindingResolution = { valid: [], invalid: [], skipped: [] }

    const installs = this.db.select().from(catalogInstalls).where(and(
      eq(catalogInstalls.organizationId, organizationId),
      eq(catalogInstalls.workspaceId, workspaceId),
      eq(catalogInstalls.enabled, true),
    )).all()
    const resolvedItems = new Set<string>()
    for (const install of installs) {
      const item = this.db.select().from(catalogItems).where(eq(catalogItems.id, install.itemId)).get()
      const version = this.db.select().from(catalogVersions).where(and(
        eq(catalogVersions.itemId, install.itemId),
        eq(catalogVersions.version, install.version),
      )).get()
      if (!item || !this.isVisibleToOrganization(item, organizationId) || item.reviewStatus !== 'approved' || !version || version.reviewStatus !== 'approved') {
        result.skipped.push(`${install.itemId}@${install.version}`)
        continue
      }
      resolvedItems.add(install.itemId)
      result.valid.push({ item_id: install.itemId, version: install.version, kind: item.kind as CatalogKind, source: 'workspace_pool' })
    }

    const bindings = this.db.select().from(agentCatalogBindings).where(and(
      eq(agentCatalogBindings.organizationId, organizationId),
      eq(agentCatalogBindings.workspaceId, workspaceId),
      eq(agentCatalogBindings.agentId, agentId),
      eq(agentCatalogBindings.enabled, true),
    )).all()
    for (const binding of bindings) {
      if (resolvedItems.has(binding.itemId)) continue
      const item = this.db.select().from(catalogItems).where(eq(catalogItems.id, binding.itemId)).get()
      const install = this.db.select().from(catalogInstalls).where(and(
        eq(catalogInstalls.organizationId, organizationId),
        eq(catalogInstalls.workspaceId, workspaceId),
        eq(catalogInstalls.itemId, binding.itemId),
      )).get()
      const version = this.db.select().from(catalogVersions).where(and(
        eq(catalogVersions.itemId, binding.itemId),
        eq(catalogVersions.version, binding.version),
      )).get()
      if (!item || !this.isVisibleToOrganization(item, organizationId) || item.reviewStatus !== 'approved' || !install?.enabled || install.version !== binding.version || !version || version.reviewStatus !== 'approved') {
        result.invalid.push(`${binding.itemId}@${binding.version}`)
      } else {
        result.valid.push({ item_id: binding.itemId, version: binding.version, kind: item.kind as CatalogKind, source: 'agent_binding' })
        resolvedItems.add(binding.itemId)
      }
    }

    // Undefined means a private/autonomous run may use all Agent assets. A
    // concrete list is a room grant and limits the Agent to that selected set.
    const grantedPortableIds = portableSkillIds === undefined ? null : new Set(portableSkillIds)
    const portableBindings = this.db.select().from(agentPortableSkillBindings).where(and(
      eq(agentPortableSkillBindings.organizationId, organizationId),
      eq(agentPortableSkillBindings.agentId, agentId),
      eq(agentPortableSkillBindings.enabled, true),
    )).all()
    for (const binding of portableBindings) {
      if ((grantedPortableIds && !grantedPortableIds.has(binding.itemId)) || resolvedItems.has(binding.itemId)) continue
      const item = this.db.select().from(catalogItems).where(eq(catalogItems.id, binding.itemId)).get()
      const version = this.db.select().from(catalogVersions).where(and(
        eq(catalogVersions.itemId, binding.itemId),
        eq(catalogVersions.version, binding.version),
      )).get()
      if (!item || item.kind !== 'skill' || !this.isVisibleToOrganization(item, organizationId) || item.reviewStatus !== 'approved' || item.lifecycleStatus !== 'active' || !version || version.reviewStatus !== 'approved') {
        result.invalid.push(`${binding.itemId}@${binding.version}`)
      } else {
        result.valid.push({ item_id: binding.itemId, version: binding.version, kind: 'skill', source: 'agent_portable' })
        resolvedItems.add(binding.itemId)
      }
    }
    return result
  }

  private isVisibleToOrganization(item: any, organizationId: string): boolean {
    return item.scope === 'public' || item.organizationId === organizationId
  }

  private missingDependencies(organizationId: string, workspaceId: string, rawDependencies: unknown): string[] {
    const missing: string[] = []
    for (const dependency of normalizeCatalogDependencies(rawDependencies)) {
      const item = this.db.select().from(catalogItems).where(eq(catalogItems.id, dependency.id)).get()
      const install = item ? this.db.select().from(catalogInstalls).where(and(
        eq(catalogInstalls.organizationId, organizationId),
        eq(catalogInstalls.workspaceId, workspaceId),
        eq(catalogInstalls.itemId, dependency.id),
      )).get() : null
      const ready = Boolean(item && this.isVisibleToOrganization(item, organizationId) && item.reviewStatus === 'approved' && install?.enabled && catalogVersionMatches(install.version, dependency.version))
      if (!ready) missing.push(`${dependency.id}${dependency.version ? `@${dependency.version}` : ''}`)
    }
    return missing
  }

  private revokeAgentBindings(organizationId: string, itemId: string, revokedAt: string, workspaceId?: string, runner: any = this.db): void {
    const conditions = [
      eq(agentCatalogBindings.organizationId, organizationId),
      eq(agentCatalogBindings.itemId, itemId),
      eq(agentCatalogBindings.enabled, true),
    ]
    if (workspaceId) conditions.push(eq(agentCatalogBindings.workspaceId, workspaceId))
    runner.update(agentCatalogBindings).set({ enabled: false, revokedAt, updatedAt: revokedAt }).where(and(...conditions)).run()
    // Org-wide actions (suspend, revoke, delete) must also detach the Skill
    // from every Agent; otherwise the stale binding blocks those Agents' runs
    // as invalid. Workspace-scoped actions never touch Agent-central assets.
    if (!workspaceId) runner.update(agentPortableSkillBindings).set({ enabled: false, revokedAt, updatedAt: revokedAt }).where(and(
      eq(agentPortableSkillBindings.organizationId, organizationId),
      eq(agentPortableSkillBindings.itemId, itemId),
      eq(agentPortableSkillBindings.enabled, true),
    )).run()
  }

  private versionMetadata(raw: string): Record<string, unknown> {
    try {
      const parsed = JSON.parse(raw || '{}')
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
    } catch { return {} }
  }

  private adapter(organizationId: string): HubDatabaseAdapter {
    return new HubDatabaseAdapter(this.db, organizationId)
  }
}
