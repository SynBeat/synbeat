import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AuthError, closeDatabase, getDatabase, HttpError, initDatabase } from '@synbeat/core'
import { Hono } from 'hono'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { createAuthRoutes, requireAuth } from './auth.js'
import { createOrganizationRoutes } from './organizations.js'
import pipelineRoutes from './pipelines.js'

function buildApp(): Hono {
  const adapter = new HubDatabaseAdapter(getDatabase()) as any
  const app = new Hono()
  app.onError((error: any, c) => {
    if (error instanceof HttpError) return c.json({ detail: error.message }, error.statusCode as 400)
    if (error instanceof AuthError) return c.json({ detail: error.message }, error.status as 400)
    throw error
  })
  app.route('/api/hub/auth', createAuthRoutes(adapter))
  app.use('/api/hub/organizations/*', requireAuth(adapter))
  app.route('/api/hub/organizations', createOrganizationRoutes(adapter))
  app.use('/api/hub/pipeline/*', requireAuth(adapter))
  app.route('/api/hub/pipeline', pipelineRoutes)
  return app
}

async function registerAndLogin(app: Hono): Promise<string> {
  await app.request('/api/hub/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'alice', password: 'secret123' }),
    headers: { 'Content-Type': 'application/json' },
  })
  const response = await app.request('/api/hub/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'alice', password: 'secret123' }),
    headers: { 'Content-Type': 'application/json' },
  })
  return ((await response.json()) as { access_token: string }).access_token
}

describe('pipeline runtime-state projection', () => {
  beforeEach(async () => { await initDatabase(':memory:') })
  afterEach(() => closeDatabase())

  it('returns persisted structural activations and the concrete path', async () => {
    const app = buildApp()
    const token = await registerAndLogin(app)
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const workspaceResponse = await app.request('/api/hub/organizations/current/workspaces', {
      method: 'POST', headers, body: JSON.stringify({ slug: 'runtime-state', name: 'Runtime State' }),
    })
    const workspaceId = ((await workspaceResponse.json()) as { id: string }).id
    const graph = {
      stations: [
        { id: 'start', type: 'start', name: '开始' },
        { id: 'review', type: 'human_task', name: '审核', hint: '审核', actor_user: 'alice' },
        { id: 'end', type: 'end', name: '结束' },
      ],
      edges: [{ from: 'start', to: 'review' }, { from: 'review', to: 'end' }],
    }
    const definitionResponse = await app.request('/api/hub/pipeline/defs', {
      method: 'POST', headers, body: JSON.stringify({ name: 'Runtime facts', stations_graph: graph }),
    })
    expect(definitionResponse.status).toBe(201)
    const definitionId = ((await definitionResponse.json()) as { id: string }).id
    const runResponse = await app.request(`/api/hub/pipeline/defs/${definitionId}/runs`, {
      method: 'POST', headers, body: JSON.stringify({ workspace_id: workspaceId }),
    })
    expect(runResponse.status).toBe(201)
    const runId = ((await runResponse.json()) as { id: string }).id
    expect((await app.request(`/api/hub/pipeline/runs/${runId}/start`, { method: 'POST', headers })).status).toBe(200)

    const stateResponse = await app.request(`/api/hub/pipeline/runs/${runId}/runtime-state`, { headers })
    expect(stateResponse.status).toBe(200)
    const state = await stateResponse.json() as any
    expect(state.nodes.find((node: any) => node.station_id === 'start')).toMatchObject({ state: 'completed', activation_count: 1 })
    expect(state.nodes.find((node: any) => node.station_id === 'review')).toMatchObject({ state: 'pending', current_round: 1 })
    expect(state.edges.find((edge: any) => edge.from === 'start')).toMatchObject({ to: 'review', traversed: true, traversal_count: 1 })
    expect(state.edges.find((edge: any) => edge.from === 'review')).toMatchObject({ to: 'end', traversed: false, traversal_count: 0 })
    expect(state.timeline.map((event: any) => event.type)).toEqual(['node_activation', 'edge_traversal', 'node_activation'])
  })
})
