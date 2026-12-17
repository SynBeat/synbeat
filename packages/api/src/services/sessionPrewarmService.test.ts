import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentHomes, agentMemories, agents, closeDatabase, getDatabase, initDatabase, messages, runs, sessions } from '@synbeat/core'
import { eq } from 'drizzle-orm'
const state = vi.hoisted(() => ({ gateway: { createSession: vi.fn(), prewarm: vi.fn(), closeSession: vi.fn() }, resources: { catalogSkillSet: null as any, catalogMcps: [] as any[] } }))
vi.mock('./sessionRuntimeService.js', async original => ({ ...await original<any>(),
  acquireSessionRuntimeGateway: () => state.gateway,
  prepareCatalogResources: async () => state.resources,
}))
vi.mock('../workspacePaths.js', () => ({ workspaceDir: () => '/tmp/prewarm-test' }))
vi.mock('./catalogService.js', () => ({ CatalogService: class { resolveAgentBindings() { return { valid: [] } } } }))
import { prewarmRecentSessions } from './sessionPrewarmService.js'
const at = '2026-10-19T00:00:00Z'
beforeEach(async () => {
  await initDatabase(':memory:')
  vi.stubEnv('SYNBEAT_RUNTIME_EXECUTION_MODE', 'local')
  vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'true')
  vi.stubEnv('SYNBEAT_SESSION_PREWARM', 'true')
  vi.stubEnv('SYNBEAT_SESSION_PREWARM_MAX', '5')
  state.resources = { catalogSkillSet: null, catalogMcps: [] }
  state.gateway.createSession.mockReset().mockImplementation(async request => ({ type: request.agentConfig.harnessKind, id: 'native' }))
  state.gateway.prewarm.mockReset().mockResolvedValue(undefined)
  getDatabase().insert(agents).values({ id: 'agent', organizationId: 'org', name: 'Agent', harnessKind: 'hermes', createdBy: 'owner' }).run()
  getDatabase().insert(sessions).values({ id: 'session', organizationId: 'org', agentId: 'agent', workspaceId: 'workspace', createdAt: at,
    runtimeSessionJson: JSON.stringify({ type: 'hermes', id: 'uninitialized' }) }).run()
})
afterEach(() => { closeDatabase(); vi.unstubAllEnvs() })
describe('session prewarm lifecycle', () => {
  it('never launches host runtimes for sandbox execution or unapproved local execution in any environment', async () => {
    vi.stubEnv('SYNBEAT_RUNTIME_EXECUTION_MODE', 'sandbox')
    await prewarmRecentSessions()
    vi.stubEnv('SYNBEAT_RUNTIME_EXECUTION_MODE', 'local')
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'false')
    await prewarmRecentSessions()
    vi.stubEnv('NODE_ENV', 'development')
    await prewarmRecentSessions()
    expect(state.gateway.createSession).not.toHaveBeenCalled()
  })
  it('persists a recreated native ID so the next opening uses that native reference', async () => {
    await prewarmRecentSessions()
    await prewarmRecentSessions()
    expect(state.gateway.createSession.mock.calls[1][0].runtimeSession.id).toBe('native')
    expect(JSON.parse(getDatabase().select().from(sessions).get()!.runtimeSessionJson!).id).toBe('native')
  })
  it('does not overwrite a reference changed by a foreground request', async () => {
    state.gateway.createSession.mockImplementationOnce(async () => {
      getDatabase().update(sessions).set({ runtimeSessionJson: JSON.stringify({ type: 'hermes', id: 'foreground' }) }).run()
      return { type: 'hermes', id: 'stale-warmup' }
    })
    await prewarmRecentSessions()
    expect(JSON.parse(getDatabase().select().from(sessions).get()!.runtimeSessionJson!).id).toBe('foreground')
  })
  it('releases a newly created native if its conversation was closed during initialization', async () => {
    state.gateway.createSession.mockImplementationOnce(async () => {
      getDatabase().update(sessions).set({ closedAt: at }).run()
      return { type: 'hermes', id: 'closed-during-warmup' }
    })
    await prewarmRecentSessions()
    expect(state.gateway.closeSession).toHaveBeenCalledWith({ type: 'hermes', id: 'closed-during-warmup' })
    expect(state.gateway.prewarm).not.toHaveBeenCalled()
  })
  it('projects MCP and Skill snapshots and restores durable history, memory and identity', async () => {
    getDatabase().update(agents).set({ harnessKind: 'dsh', harnessConfigJson: JSON.stringify({ systemPrompt: 'Managed role' }) }).run()
    getDatabase().insert(agentMemories).values({ organizationId: 'org', agentId: 'agent', content: 'Memory marker', version: 1, updatedBy: 'owner', updatedAt: at }).run()
    getDatabase().insert(runs).values({ id: 'old-run', organizationId: 'org', sessionId: 'session', state: 'completed' }).run()
    getDatabase().insert(messages).values({ organizationId: 'org', runId: 'old-run', role: 'user', content: 'Durable marker' }).run()
    state.resources = { catalogSkillSet: { skills: [{ id: 's', version: '1', path: '/skills/s' }] }, catalogMcps: [{ name: 'mcp', url: 'https://mcp.example' }] }
    await prewarmRecentSessions()
    const request = state.gateway.createSession.mock.calls[0][0]
    expect(request.agentConfig.catalogMcps).toEqual(state.resources.catalogMcps)
    expect(request.agentConfig.catalogSkills).toEqual(state.resources.catalogSkillSet.skills)
    expect(request.deadlineAt).toBeGreaterThan(Date.now())
    const warm = state.gateway.prewarm.mock.calls[0][1]
    expect(warm.history[0].content).toBe('Durable marker')
    expect(warm.systemPrompt).toContain('Managed role')
    expect(warm.systemPrompt).toContain('Memory marker')
    expect(warm.systemPrompt).not.toContain('<agent_home>')
  })
  it('skips closed, group and active sessions but ignores retired sleep state', async () => {
    const db = getDatabase()
    db.update(sessions).set({ closedAt: at }).run()
    await prewarmRecentSessions()
    db.update(sessions).set({ closedAt: null, scope: 'group' }).run()
    await prewarmRecentSessions()
    db.update(sessions).set({ scope: 'private' }).run()
    db.insert(runs).values({ id: 'active', organizationId: 'org', sessionId: 'session', state: 'running' }).run()
    await prewarmRecentSessions()
    expect(state.gateway.createSession).not.toHaveBeenCalled()
    db.update(runs).set({ state: 'completed' }).run()
    db.insert(agentHomes).values({ organizationId: 'org', agentId: 'agent', lifecycleState: 'sleeping', updatedBy: 'owner', updatedAt: at }).run()
    await prewarmRecentSessions()
    expect(state.gateway.createSession).toHaveBeenCalledTimes(1)
  })
  it('deduplicates concurrent boot triggers and allows a zero budget', async () => {
    await Promise.all([prewarmRecentSessions(), prewarmRecentSessions()])
    expect(state.gateway.createSession).toHaveBeenCalledTimes(1)
    state.gateway.createSession.mockClear()
    vi.stubEnv('SYNBEAT_SESSION_PREWARM_MAX', '0')
    await prewarmRecentSessions()
    expect(state.gateway.createSession).not.toHaveBeenCalled()
  })
  it('only considers open sessions in the same organization as their agent', async () => {
    getDatabase().update(sessions).set({ organizationId: 'different' }).where(eq(sessions.id, 'session')).run()
    await prewarmRecentSessions()
    expect(state.gateway.createSession).not.toHaveBeenCalled()
  })
})
