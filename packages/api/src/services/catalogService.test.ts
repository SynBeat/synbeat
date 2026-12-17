import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  agentCatalogBindings,
  catalogInstalls,
  catalogItems,
  catalogVersions,
  closeDatabase,
  eventOutbox,
  getDatabase,
  initDatabase,
  workspaces,
} from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { CatalogService, CatalogServiceError } from './catalogService.js'

const now = '2026-08-30T00:00:00.000Z'
const owner = { username: 'owner', role: 'user', __membership: { organizationId: 'org-a', role: 'owner' } }
const member = { username: 'maker', role: 'user', __membership: { organizationId: 'org-a', role: 'member' } }

function seedWorkspace(id: string): void {
  getDatabase().insert(workspaces).values({
    id, organizationId: 'org-a', slug: id, name: id, status: 'active', createdBy: 'owner', createdAt: now, updatedAt: now,
  }).run()
}

function seedItem(id: string, versions: string[], dependencies: unknown[] = [], reviewStatus: 'pending' | 'approved' = 'approved'): void {
  const db = getDatabase()
  db.insert(catalogItems).values({
    id, organizationId: 'org-a', scope: 'organization', kind: 'skill', name: id,
    version: versions[versions.length - 1], dependenciesJson: JSON.stringify(dependencies), reviewStatus,
    publishedBy: 'maker', createdAt: now, updatedAt: now,
  }).run()
  db.insert(catalogVersions).values(versions.map((version, index) => ({
    id: `${id}-${version}`, organizationId: 'org-a', itemId: id, kind: 'skill' as const,
    version, sha256: '', size: 0, metadataJson: JSON.stringify({ id, name: id, version }), publishedBy: 'maker',
    reviewStatus: reviewStatus === 'pending' && index === versions.length - 1 ? 'pending' as const : 'approved' as const,
    createdAt: now,
  }))).run()
}

describe('CatalogService', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
    seedWorkspace('ws-a')
    seedWorkspace('ws-b')
  })

  afterEach(() => closeDatabase())

  it('publishes immutable versions and derives review state from the actor role', () => {
    const service = new CatalogService()
    expect(service.publishVersion({
      organizationId: 'org-a', kind: 'mcp', itemId: 'mcp-service', name: 'Service MCP', description: '',
      version: '1.0.0', metadata: { id: 'mcp-service', version: '1.0.0' }, actor: member,
    }).reviewStatus).toBe('pending')
    expect(() => service.publishVersion({
      organizationId: 'org-a', kind: 'mcp', itemId: 'mcp-service', name: 'Service MCP', description: '',
      version: '1.0.0', metadata: { id: 'mcp-service', version: '1.0.0' }, actor: member,
    })).toThrowError(expect.objectContaining({ status: 409 }))
    expect(service.publishVersion({
      organizationId: 'org-a', kind: 'mcp', itemId: 'mcp-service', name: 'Service MCP', description: '',
      version: '1.1.0', metadata: { id: 'mcp-service', version: '1.1.0' }, actor: owner,
    }).reviewStatus).toBe('approved')
    expect(getDatabase().select().from(catalogVersions).where(eq(catalogVersions.itemId, 'mcp-service')).all()).toHaveLength(2)
  })

  it('owns review authorization, state transition and audit/outbox persistence', () => {
    seedItem('pending-skill', ['1.0.0'], [], 'pending')
    const service = new CatalogService()

    expect(() => service.reviewItem({ organizationId: 'org-a', itemId: 'pending-skill', status: 'approved', actor: member }))
      .toThrowError(CatalogServiceError)
    expect(service.reviewItem({ organizationId: 'org-a', itemId: 'pending-skill', status: 'approved', actor: owner }).reviewStatus).toBe('approved')
    expect(getDatabase().select().from(eventOutbox).where(eq(eventOutbox.action, 'catalog.skill.approved')).get()).toBeTruthy()
  })

  it('enforces dependencies and keeps version-change revocation scoped to one Workspace', () => {
    seedItem('dependency', ['1.0.0'])
    seedItem('main-skill', ['1.0.0', '2.0.0'], [{ id: 'dependency', version: '1.0.0' }])
    const service = new CatalogService()

    expect(() => service.installItem({ organizationId: 'org-a', workspaceId: 'ws-a', itemId: 'main-skill', version: '1.0.0', actor: owner }))
      .toThrowError(expect.objectContaining({ status: 409, details: { missing_dependencies: ['dependency@1.0.0'] } }))

    for (const workspaceId of ['ws-a', 'ws-b']) {
      service.installItem({ organizationId: 'org-a', workspaceId, itemId: 'dependency', version: '1.0.0', actor: owner })
      service.installItem({ organizationId: 'org-a', workspaceId, itemId: 'main-skill', version: '1.0.0', actor: owner })
      getDatabase().insert(agentCatalogBindings).values({
        id: `binding-${workspaceId}`, organizationId: 'org-a', workspaceId, agentId: 'agent-a', itemId: 'main-skill',
        version: '1.0.0', enabled: true, boundBy: 'owner', boundAt: now, revokedAt: null, updatedAt: now,
      }).run()
    }

    service.installItem({ organizationId: 'org-a', workspaceId: 'ws-a', itemId: 'main-skill', version: '2.0.0', actor: owner })
    expect(getDatabase().select().from(agentCatalogBindings).where(and(eq(agentCatalogBindings.workspaceId, 'ws-a'), eq(agentCatalogBindings.itemId, 'main-skill'))).get()?.enabled).toBe(false)
    expect(getDatabase().select().from(agentCatalogBindings).where(and(eq(agentCatalogBindings.workspaceId, 'ws-b'), eq(agentCatalogBindings.itemId, 'main-skill'))).get()?.enabled).toBe(true)
    expect(getDatabase().select().from(catalogInstalls).where(and(eq(catalogInstalls.workspaceId, 'ws-a'), eq(catalogInstalls.itemId, 'main-skill'))).get()?.version).toBe('2.0.0')
  })

  it('serves Workspace installs as a shared skill pool merged with explicit bindings', () => {
    seedItem('pool-skill', ['1.0.0'])
    seedItem('bound-skill', ['1.0.0'])
    const service = new CatalogService()
    service.installItem({ organizationId: 'org-a', workspaceId: 'ws-a', itemId: 'pool-skill', version: '1.0.0', actor: owner })
    service.installItem({ organizationId: 'org-a', workspaceId: 'ws-a', itemId: 'bound-skill', version: '1.0.0', actor: owner })
    service.installItem({ organizationId: 'org-a', workspaceId: 'ws-b', itemId: 'pool-skill', version: '1.0.0', actor: owner })

    const pooled = service.resolveAgentBindings('org-a', 'ws-a', 'agent-pooled')
    expect(pooled.valid.map((entry) => entry.item_id).sort()).toEqual(['bound-skill', 'pool-skill'])
    expect(pooled.valid.every((entry) => entry.source === 'workspace_pool')).toBe(true)
    expect(pooled.invalid).toEqual([])
    expect(pooled.skipped).toEqual([])

    getDatabase().insert(agentCatalogBindings).values({
      id: 'binding-bound', organizationId: 'org-a', workspaceId: 'ws-a', agentId: 'agent-bound', itemId: 'bound-skill',
      version: '1.0.0', enabled: true, boundBy: 'owner', boundAt: now, revokedAt: null, updatedAt: now,
    }).run()
    const merged = service.resolveAgentBindings('org-a', 'ws-a', 'agent-bound')
    const boundEntries = merged.valid.filter((entry) => entry.item_id === 'bound-skill')
    expect(boundEntries).toHaveLength(1)
    expect(boundEntries[0]?.source).toBe('workspace_pool')
  })

  it('skips unusable Workspace installs instead of blocking, while uncovered stale bindings still block', () => {
    seedItem('revoked-skill', ['1.0.0'])
    seedItem('stale-skill', ['1.0.0'])
    const service = new CatalogService()
    service.installItem({ organizationId: 'org-a', workspaceId: 'ws-a', itemId: 'revoked-skill', version: '1.0.0', actor: owner })
    service.installItem({ organizationId: 'org-a', workspaceId: 'ws-a', itemId: 'stale-skill', version: '1.0.0', actor: owner })
    getDatabase().insert(agentCatalogBindings).values({
      id: 'binding-stale', organizationId: 'org-a', workspaceId: 'ws-a', agentId: 'agent-stale', itemId: 'stale-skill',
      version: '1.0.0', enabled: true, boundBy: 'owner', boundAt: now, revokedAt: null, updatedAt: now,
    }).run()

    service.reviewItem({ organizationId: 'org-a', itemId: 'revoked-skill', status: 'revoked', actor: owner })
    const pooled = service.resolveAgentBindings('org-a', 'ws-a', 'agent-pooled')
    expect(pooled.valid.map((entry) => entry.item_id)).not.toContain('revoked-skill')
    expect(pooled.skipped).toContain('revoked-skill@1.0.0')

    const install = getDatabase().select().from(catalogInstalls).where(and(eq(catalogInstalls.workspaceId, 'ws-a'), eq(catalogInstalls.itemId, 'stale-skill'))).get()!
    getDatabase().update(catalogInstalls).set({ enabled: false }).where(eq(catalogInstalls.id, install.id)).run()
    const blocked = service.resolveAgentBindings('org-a', 'ws-a', 'agent-stale')
    expect(blocked.invalid).toEqual(['stale-skill@1.0.0'])
  })
})
