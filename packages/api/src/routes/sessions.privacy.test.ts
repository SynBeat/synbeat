import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { createSessionRoutes } from './sessions.js'
import { closeDatabase, initDatabase, HttpError } from '@synbeat/core'

function appFor(db: any, id: number, username: string) {
  const app = new Hono()
  app.onError((error, c) => error instanceof HttpError ? c.json({ detail: error.message }, error.statusCode as 403) : c.json({ detail: error.message }, 500))
  app.use('*', async (c, next) => {
    c.set('user', { id, username, role: 'user', __jwtPayload: { org_id: 'org-a' }, __membership: { organizationId: 'org-a', role: 'member' } } as any)
    await next()
  })
  app.route('/api/agents', createSessionRoutes(db))
  return app
}

describe('session runtime privacy', () => {
  // Exercise provider authorization on the explicitly enabled legacy backend.
  beforeEach(() => { initDatabase(':memory:'); vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'true') })
  afterEach(() => { closeDatabase(); vi.unstubAllEnvs() })
  it('does not create sessions for another user agent', async () => {
    const db: any = {
      forOrganization: () => db,
      getAgent: () => ({ id: 'bob-agent', createdBy: 'bob' }),
    }
    const app = appFor(db, 1, 'alice')
    expect((await app.request('/api/agents/bob-agent/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).status).toBe(404)
  })

  it('does not initialize an owned agent with another user private Provider', async () => {
    const db: any = {
      forOrganization: () => db,
      getAgent: () => ({ id: 'alice-agent', createdBy: 'alice', llmProvider: 'bob-provider' }),
      getLlmProvider: () => ({ id: 'bob-provider', userId: 2, apiKey: 'hidden' }),
    }
    const app = appFor(db, 1, 'alice')
    const response = await app.request('/api/agents/alice-agent/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(response.status).toBe(403)
    expect(JSON.stringify(await response.json())).not.toContain('hidden')
  })

  it('rejects another user private Provider before starting a run', async () => {
    const db: any = {
      forOrganization: () => db,
      getSession: () => ({ id: 'session-1', agentId: 'alice-agent', userId: 1, workspaceId: null, closedAt: null }),
      listRunsBySession: () => [],
      getAgent: () => ({ id: 'alice-agent', createdBy: 'alice' }),
      getLlmProvider: () => ({ id: 'bob-provider', userId: 2, kind: 'openai', apiKey: 'hidden' }),
    }
    const app = appFor(db, 1, 'alice')
    const response = await app.request('/api/agents/alice-agent/sessions/session-1/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello', llm_provider_id: 'bob-provider', llm_model: 'model-b' }),
    })
    expect(response.status).toBe(403)
    expect(JSON.stringify(await response.json())).not.toContain('hidden')
  })
  it('keeps device transcripts private even without workspace membership constraints', async () => {
    const db: any = { forOrganization: () => db, getSession: () => ({ id: 'device-chat', agentId: 'alice-agent', userId: 1, runtimeSessionJson: JSON.stringify({ metadata: { execution_location: 'hub-device' } }) }), listMessagesBySession: vi.fn(() => []), listRunsBySession: vi.fn(() => []) }
    const owner = appFor(db, 1, 'alice')
    expect((await owner.request('/api/agents/alice-agent/sessions/device-chat/messages')).status).toBe(200)
    const foreign = await appFor(db, 2, 'bob').request('/api/agents/alice-agent/sessions/device-chat/messages')
    expect(foreign.status).toBe(403)
  })
  it.each(['submit', 'compact', 'retry/turn', 'cancel/turn', 'approvals/approval'])('rejects Web execution of device history through %s before invoking a runtime', async operation => {
    const db: any = { forOrganization: () => db, getSession: () => ({ id: 'device-chat', agentId: 'alice-agent', userId: 1, runtimeSessionJson: JSON.stringify({ metadata: { execution_location: 'hub-device' } }) }) }
    const response = await appFor(db, 1, 'alice').request('/api/agents/alice-agent/sessions/device-chat/' + operation, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ detail: '此会话使用统一任务入口，请先选择并授权执行环境。' })
  })

})
