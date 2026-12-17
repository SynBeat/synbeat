import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentCatalogBindings, agentPortableSkillBindings, catalogInstalls, catalogItems, catalogVersions, closeDatabase, getDatabase, initDatabase, organizationPolicies, runs as runtimeRuns, workspacePolicies, workspaces } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { evaluateRuntimeAuthorization } from './runtimeAuthorization.js'
import { CatalogService } from './services/catalogService.js'

const now = '2026-08-30T00:00:00.000Z'

describe('shared runtime authorization', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
    const db = getDatabase()
    db.insert(workspaces).values([
      { id: 'ws-a', organizationId: 'org-a', slug: 'a', name: 'A', status: 'active', createdBy: 'owner', createdAt: now, updatedAt: now },
      { id: 'ws-b', organizationId: 'org-a', slug: 'b', name: 'B', status: 'active', createdBy: 'owner', createdAt: now, updatedAt: now },
    ]).run()
    db.insert(organizationPolicies).values({ organizationId: 'org-a', allowedCapabilitiesJson: '[]', allowedHarnessesJson: '["pi"]', maxConcurrentRuns: 0, maxRunSeconds: 3600, maxRunStartsPerMinute: 0, updatedBy: 'owner', updatedAt: now }).run()
    db.insert(workspacePolicies).values({ id: 'wp-a', organizationId: 'org-a', workspaceId: 'ws-a', allowedCapabilitiesJson: '[]', allowedHarnessesJson: '["pi"]', maxConcurrentRuns: 0, maxRunSeconds: 1800, maxRunStartsPerMinute: 0, updatedBy: 'owner', updatedAt: now }).run()
  })
  afterEach(() => closeDatabase())

  it('applies the same organization and Workspace policy to every execution path', () => {
    const denied = evaluateRuntimeAuthorization({ organizationId: 'org-a', workspaceId: 'ws-a', agent: { id: 'agent-dsh', harnessKind: 'dsh', capabilitiesJson: '[]' }, workspaceAccess: true, actorUser: 'worker', taskId: 'task-1' })
    expect(denied.allowed).toBe(false)
    expect(denied.reason).toContain('dsh')
    const allowed = evaluateRuntimeAuthorization({ organizationId: 'org-a', workspaceId: 'ws-a', agent: { id: 'agent-pi', harnessKind: 'pi', capabilitiesJson: '[]' }, workspaceAccess: true, actorUser: 'worker', taskId: 'task-1' })
    expect(allowed.allowed).toBe(true)
    expect(allowed.maxRunSeconds).toBe(1800)
  })

  it('rejects stale Catalog bindings instead of snapshotting revoked capabilities', () => {
    const db = getDatabase()
    db.insert(catalogItems).values({ id: 'skill-a', organizationId: 'org-a', scope: 'organization', kind: 'skill', name: 'A', version: '1.0.0', reviewStatus: 'approved', publishedBy: 'owner', createdAt: now, updatedAt: now }).run()
    db.insert(catalogVersions).values({ id: 'version-a', organizationId: 'org-a', itemId: 'skill-a', kind: 'skill', version: '1.0.0', sha256: '', size: 0, metadataJson: '{}', publishedBy: 'owner', createdAt: now }).run()
    db.insert(catalogInstalls).values({ id: 'install-a', organizationId: 'org-a', workspaceId: 'ws-a', itemId: 'skill-a', version: '1.0.0', installedBy: 'owner', enabled: false, installedAt: now, revokedAt: now, updatedAt: now }).run()
    db.insert(agentCatalogBindings).values({ id: 'binding-a', organizationId: 'org-a', workspaceId: 'ws-a', agentId: 'agent-pi', itemId: 'skill-a', version: '1.0.0', enabled: true, boundBy: 'owner', boundAt: now, revokedAt: null, updatedAt: now }).run()
    const result = evaluateRuntimeAuthorization({ organizationId: 'org-a', workspaceId: 'ws-a', agent: { id: 'agent-pi', harnessKind: 'pi', capabilitiesJson: '[]' }, workspaceAccess: true, actorUser: 'worker', taskId: 'task-1' })
    expect(result.allowed).toBe(false)
    expect(result.reason).toContain('skill-a@1.0.0')
  })

  it('grants Workspace pool skills to Agents without explicit bindings', () => {
    const db = getDatabase()
    db.insert(catalogItems).values({ id: 'skill-pool', organizationId: 'org-a', scope: 'organization', kind: 'skill', name: 'Pool', version: '1.0.0', reviewStatus: 'approved', publishedBy: 'owner', createdAt: now, updatedAt: now }).run()
    db.insert(catalogVersions).values({ id: 'version-pool', organizationId: 'org-a', itemId: 'skill-pool', kind: 'skill', version: '1.0.0', sha256: '', size: 0, metadataJson: '{}', publishedBy: 'owner', createdAt: now }).run()
    db.insert(catalogInstalls).values({ id: 'install-pool', organizationId: 'org-a', workspaceId: 'ws-a', itemId: 'skill-pool', version: '1.0.0', installedBy: 'owner', enabled: true, installedAt: now, revokedAt: null, updatedAt: now }).run()
    const result = evaluateRuntimeAuthorization({ organizationId: 'org-a', workspaceId: 'ws-a', agent: { id: 'agent-pi', harnessKind: 'pi', capabilitiesJson: '[]' }, workspaceAccess: true, actorUser: 'alice' })
    expect(result.allowed).toBe(true)
    expect(result.catalogBindings).toEqual([{ item_id: 'skill-pool', version: '1.0.0', kind: 'skill', source: 'workspace_pool' }])
    expect(result.checks).toMatchObject({ workspace_pool_skills: 1, skipped_workspace_installs: [] })
  })

  it('enforces organization and Workspace concurrency limits independently', () => {
    const db = getDatabase()
    db.update(organizationPolicies).set({ maxConcurrentRuns: 5 }).where(eq(organizationPolicies.organizationId, 'org-a')).run()
    db.update(workspacePolicies).set({ maxConcurrentRuns: 2 }).where(eq(workspacePolicies.workspaceId, 'ws-a')).run()
    db.insert(runtimeRuns).values(Array.from({ length: 5 }, (_, index) => ({
      id: `org-run-${index}`, organizationId: 'org-a', sessionId: `session-${index}`, workspaceId: 'ws-b', state: 'running' as const, startedAt: now,
    }))).run()

    const organizationDenied = evaluateRuntimeAuthorization({ organizationId: 'org-a', workspaceId: 'ws-a', agent: { id: 'agent-pi', harnessKind: 'pi' }, workspaceAccess: true, actorUser: 'alice' })
    expect(organizationDenied.reason).toContain('组织级')
    expect(organizationDenied.checks).toMatchObject({ organization_running_runs: 5, workspace_running_runs: 0 })

    db.delete(runtimeRuns).run()
    db.insert(runtimeRuns).values(Array.from({ length: 2 }, (_, index) => ({
      id: `workspace-run-${index}`, organizationId: 'org-a', sessionId: `workspace-session-${index}`, workspaceId: 'ws-a', state: index === 0 ? 'running' as const : 'cancel_requested' as const, startedAt: now,
    }))).run()
    const workspaceDenied = evaluateRuntimeAuthorization({ organizationId: 'org-a', workspaceId: 'ws-a', agent: { id: 'agent-pi', harnessKind: 'pi' }, workspaceAccess: true, actorUser: 'alice' })
    expect(workspaceDenied.reason).toContain('Workspace 级')
    expect(workspaceDenied.checks).toMatchObject({ organization_running_runs: 2, workspace_running_runs: 2 })
  })

  it('limits Agent portable Skills to the set granted by the room, while private runs keep them all', () => {
    const db = getDatabase()
    for (const id of ['skill-a', 'skill-b']) {
      db.insert(catalogItems).values({ id, organizationId: 'org-a', scope: 'organization', kind: 'skill', name: id, version: '1.0.0', reviewStatus: 'approved', lifecycleStatus: 'active', publishedBy: 'owner', createdAt: now, updatedAt: now }).run()
      db.insert(catalogVersions).values({ id: `version-${id}`, organizationId: 'org-a', itemId: id, kind: 'skill', version: '1.0.0', sha256: '', size: 0, metadataJson: '{}', publishedBy: 'owner', reviewStatus: 'approved', createdAt: now }).run()
      db.insert(agentPortableSkillBindings).values({ id: `portable-${id}`, organizationId: 'org-a', agentId: 'agent-pi', itemId: id, version: '1.0.0', enabled: true, boundBy: 'owner', boundAt: now, revokedAt: null, updatedAt: now }).run()
    }
    const agent = { id: 'agent-pi', harnessKind: 'pi', capabilitiesJson: '[]' }
    const roomRun = evaluateRuntimeAuthorization({ organizationId: 'org-a', workspaceId: 'ws-a', agent, workspaceAccess: true, actorUser: 'alice', portableSkillIds: ['skill-a'] })
    expect(roomRun.allowed).toBe(true)
    expect(roomRun.catalogBindings).toEqual([{ item_id: 'skill-a', version: '1.0.0', kind: 'skill', source: 'agent_portable' }])
    expect(roomRun.checks).toMatchObject({ agent_portable_skills: 1 })

    const privateRun = evaluateRuntimeAuthorization({ organizationId: 'org-a', workspaceId: 'ws-a', agent, workspaceAccess: true, actorUser: 'alice' })
    expect(privateRun.catalogBindings.filter((binding) => binding.source === 'agent_portable').map((binding) => binding.item_id).sort()).toEqual(['skill-a', 'skill-b'])
  })

  it('detaches portable Skills on suspension instead of blocking the Agent with an invalid binding', () => {
    const db = getDatabase()
    db.insert(catalogItems).values({ id: 'skill-a', organizationId: 'org-a', scope: 'organization', kind: 'skill', name: 'A', version: '1.0.0', reviewStatus: 'approved', lifecycleStatus: 'active', currentVersionId: 'version-a', publishedBy: 'owner', createdAt: now, updatedAt: now }).run()
    db.insert(catalogVersions).values({ id: 'version-a', organizationId: 'org-a', itemId: 'skill-a', kind: 'skill', version: '1.0.0', sha256: '', size: 0, metadataJson: '{}', publishedBy: 'owner', reviewStatus: 'approved', createdAt: now }).run()
    db.insert(agentPortableSkillBindings).values({ id: 'portable-a', organizationId: 'org-a', agentId: 'agent-pi', itemId: 'skill-a', version: '1.0.0', enabled: true, boundBy: 'owner', boundAt: now, revokedAt: null, updatedAt: now }).run()

    new CatalogService().setLifecycle({ organizationId: 'org-a', itemId: 'skill-a', status: 'suspended', reason: '安全审查', actor: { username: 'admin', role: 'admin' }, adminAction: true })

    const agent = { id: 'agent-pi', harnessKind: 'pi', capabilitiesJson: '[]' }
    const result = evaluateRuntimeAuthorization({ organizationId: 'org-a', workspaceId: 'ws-a', agent, workspaceAccess: true, actorUser: 'alice' })
    expect(result.allowed).toBe(true)
    expect(result.catalogBindings).toEqual([])
    expect(db.select().from(agentPortableSkillBindings).where(eq(agentPortableSkillBindings.id, 'portable-a')).get()).toMatchObject({ enabled: false })
  })

  it('enforces organization and Workspace start-rate limits independently', () => {
    const db = getDatabase()
    const recent = new Date().toISOString()
    db.update(organizationPolicies).set({ maxRunStartsPerMinute: 5 }).where(eq(organizationPolicies.organizationId, 'org-a')).run()
    db.update(workspacePolicies).set({ maxRunStartsPerMinute: 2 }).where(eq(workspacePolicies.workspaceId, 'ws-a')).run()
    db.insert(runtimeRuns).values(Array.from({ length: 5 }, (_, index) => ({
      id: `org-recent-${index}`, organizationId: 'org-a', sessionId: `recent-session-${index}`, workspaceId: 'ws-b', state: 'completed' as const, startedAt: recent, endedAt: recent,
    }))).run()
    expect(evaluateRuntimeAuthorization({ organizationId: 'org-a', workspaceId: 'ws-a', agent: { id: 'agent-pi', harnessKind: 'pi' }, workspaceAccess: true, actorUser: 'alice' }).reason).toContain('组织级')

    db.delete(runtimeRuns).run()
    db.insert(runtimeRuns).values(Array.from({ length: 2 }, (_, index) => ({
      id: `workspace-recent-${index}`, organizationId: 'org-a', sessionId: `workspace-recent-session-${index}`, workspaceId: 'ws-a', state: 'completed' as const, startedAt: recent, endedAt: recent,
    }))).run()
    expect(evaluateRuntimeAuthorization({ organizationId: 'org-a', workspaceId: 'ws-a', agent: { id: 'agent-pi', harnessKind: 'pi' }, workspaceAccess: true, actorUser: 'alice' }).reason).toContain('Workspace 级')
  })
})
