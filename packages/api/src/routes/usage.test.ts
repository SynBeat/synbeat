import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase, HttpError, initDatabase, modelUsage, runs, sessions, teamRoomAgentJobs } from '@synbeat/core'
import { Hono } from 'hono'
import { createUsageRoutes } from './usage.js'
import { privateUsageIdentity, usageContextForRun } from '../services/modelUsageService.js'

beforeEach(async () => { await initDatabase(':memory:') })
afterEach(() => closeDatabase())
const range = '?from=2026-10-01T00:00:00Z&to=2026-11-01T00:00:00Z&timezone=Asia/Shanghai'
function appFor(id = 1, role = 'member', organizationId = 'org', tokenUse = 'access') {
  const app = new Hono()
  app.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as any : 500))
  app.use('*', async (c, next) => { c.set('user', { id, username: `user-${id}`, role: 'admin', token_use: tokenUse, __jwtPayload: { org_id: organizationId }, __membership: { organizationId, role } } as any); await next() })
  app.route('/api/usage', createUsageRoutes())
  return app
}
let nextId = 0
function seed(patch: Partial<typeof modelUsage.$inferInsert> = {}) {
  getDatabase().insert(modelUsage).values({ id: `usage-${nextId++}`, organizationId: 'org', userId: 1, agentId: 'private-agent', runId: 'local-one', providerId: 'p', model: 'fixture', funding: 'personal', source: 'request', status: 'completed', inputTokens: 100, outputTokens: 20, createdAt: '2026-10-28T12:00:00.000Z', ...patch }).run()
}

describe('usage reports', () => {
  it('isolates personal records by organization and human requester, with calendar gaps and no private org breakdown', async () => {
    seed(); seed({ userId: 2, inputTokens: 200 }); seed({ organizationId: 'other', inputTokens: 500 })
    const own = await (await appFor().request('/api/usage' + range)).json()
    expect(own.summary).toMatchObject({ total: 120, records: 1 })
    expect(own.daily).toHaveLength(32) // UTC range includes Nov 1 morning in Shanghai.
    expect(own.daily.find((row: any) => row.id === '2026-10-02').records).toBe(0)
    expect((await appFor().request('/api/usage' + range + '&scope=organization')).status).toBe(403)
    const org = await (await appFor(1, 'owner').request('/api/usage' + range + '&scope=organization')).json()
    expect(org.summary).toMatchObject({ total: 340, records: 2 }); expect(org.agents).toEqual([])
    expect(org.members).toHaveLength(2); expect(JSON.stringify(org)).not.toContain('private-agent')
  })
  it('uses request records instead of a run fallback even when the request lies outside the selected dates', async () => {
    seed({ source: 'runtime', inputTokens: 900, createdAt: '2026-10-28T12:00:00.000Z' })
    seed({ createdAt: '2026-09-30T12:00:00.000Z' })
    seed({ runId: 'local-two', agentId: 'another', inputTokens: null, outputTokens: null })
    const report = await (await appFor().request('/api/usage' + range)).json()
    expect(report.summary).toMatchObject({ total: 0, records: 1, unknown: 1 })
    const filtered = await (await appFor().request('/api/usage' + range + '&agent_id=private-agent')).json()
    expect(filtered.summary.records).toBe(0)
  })
  it('protects private run usage even from an organization owner and rejects workers and invalid filters', async () => {
    seed()
    const own = await (await appFor().request('/api/usage/runs/local-one')).json()
    expect(own).toMatchObject({ total: 120, records: 1, chain: null })
    const other = await (await appFor(2, 'owner').request('/api/usage/runs/local-one')).json()
    expect(other.records).toBe(0)
    expect((await appFor(1, 'owner', 'other').request('/api/usage/runs/local-one')).status).toBe(200)
    expect((await appFor(1, 'member', 'org', 'worker').request('/api/usage' + range)).status).toBe(403)
    for (const query of ['?from=bad&to=bad', range.replace('Asia/Shanghai', 'bad'), range + '&scope=bad', range + '&funding=bad', range + '&scope=organization&agent_id=private-agent']) {
      expect((await appFor(1, 'owner').request('/api/usage' + query)).status).toBe(422)
    }
  })
  it('attributes a delegated run to the human requester rather than the session owner', () => {
    getDatabase().insert(sessions).values({ id: 's', organizationId: 'org', agentId: 'coordinator', userId: 9 }).run()
    getDatabase().insert(runs).values({ id: 'r', organizationId: 'org', sessionId: 's' }).run()
    getDatabase().insert(teamRoomAgentJobs).values({ id: 'job', organizationId: 'org', roomId: 'room', messageId: 'human-request', agentId: 'worker', requestedByUserId: 1, chainId: 'chain', runId: 'r', createdAt: '2026-10-28T00:00:00Z' }).run()
    expect(usageContextForRun('org', 'r')).toMatchObject({ userId: 1, agentId: 'worker', roomId: 'room', chainId: 'chain' })
    expect(privateUsageIdentity('r', '../secret')).toEqual({ runId: null, agentId: null })
  })
  it('checks runtime read permission separately from organization reporting permission', async () => {
    getDatabase().insert(sessions).values({ id: 'private-session', organizationId: 'org', agentId: 'agent', userId: 1 }).run()
    getDatabase().insert(runs).values({ id: 'cloud-run', organizationId: 'org', sessionId: 'private-session' }).run()
    seed({ runId: 'cloud-run' })
    expect((await appFor(1).request('/api/usage/runs/cloud-run')).status).toBe(200)
    expect((await appFor(2, 'owner').request('/api/usage/runs/cloud-run')).status).toBe(403)
    expect((await appFor(1, 'owner', 'other').request('/api/usage/runs/cloud-run')).status).toBe(404)
  })
})
