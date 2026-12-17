import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  agents,
  closeDatabase,
  getDatabase,
  initDatabase,
  memberships,
  organizationPolicies,
  pipelineRuns,
  policyDecisions,
  runs,
  sessions,
  tasks,
  workItems,
  workspaces,
  workstations,
  HttpError,
} from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import taskRouter from './tasks.js'

const now = '2026-08-30T00:00:00.000Z'

function buildApp(worker = false): Hono {
  const app = new Hono()
  app.onError((error: unknown, c) => {
    if (error instanceof HttpError) {
      return c.json({ detail: error.message }, error.statusCode as 403)
    }
    throw error
  })
  app.use('*', async (c, next) => {
    c.set('user', {
      id: 1,
      publicId: 'user-alice',
      username: 'alice',
      role: 'user',
      ...(worker ? { token_use: 'worker', workstation_id: 'workstation-a', scopes: ['task:execute'] } : {}),
      __jwtPayload: { org_id: 'org-a' },
      __membership: { organizationId: 'org-a', role: 'owner' },
    } as any)
    await next()
  })
  app.route('/api/hub/tasks', taskRouter)
  return app
}

describe('Worker task runtime authorization', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
    const db = getDatabase()
    db.insert(memberships).values({
      id: 'membership-alice', organizationId: 'org-a', userId: 1, role: 'owner', status: 'active', createdAt: now,
    }).run()
    db.insert(workspaces).values({
      id: 'workspace-a', organizationId: 'org-a', slug: 'workspace-a', name: 'Workspace A', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now,
    }).run()
    db.insert(organizationPolicies).values({
      organizationId: 'org-a', allowedHarnessesJson: '["pi"]', allowedCapabilitiesJson: '[]', maxRunSeconds: 1800, updatedBy: 'alice', updatedAt: now,
    }).run()
    db.insert(agents).values({
      id: 'agent-dsh', organizationId: 'org-a', name: 'DSH Agent', harnessKind: 'dsh', harnessConfigJson: '{}', capabilitiesJson: '[]', createdBy: 'alice', createdAt: now, updatedAt: now,
    }).run()
    db.insert(pipelineRuns).values({
      id: 'run-a', organizationId: 'org-a', workspaceId: 'workspace-a', defId: 'def-a', defVersion: 1, name: 'Run A', creator: 'alice', status: 'running', snapshotJson: '{"stations":[]}', createdAt: now, updatedAt: now,
    }).run()
    db.insert(workItems).values({
      id: 'work-a', organizationId: 'org-a', workspaceId: 'workspace-a', processRunId: 'run-a',
      source: 'process', title: 'Work A', state: 'active', creator: 'alice', createdAt: now, updatedAt: now,
    }).run()
    db.insert(workstations).values({
      publicId: 'workstation-public', workstationId: 'workstation-a', ownerUser: 'alice', organizationId: 'org-a', approved: true, remoteDispatchEnabled: true, capabilitiesJson: '[]', createdAt: now,
    }).run()
    db.insert(tasks).values({
      id: 'task-a', organizationId: 'org-a', runId: 'run-a', stationId: 'agent-station', status: 'claimed', toUser: 'alice', toAgent: 'agent-dsh', claimedBy: 'workstation-a', createdAt: now, updatedAt: now,
    }).run()
  })

  afterEach(() => {
    closeDatabase()
  })

  it('denies Worker start before task state advances when the harness violates policy', async () => {
    const response = await buildApp().request('/api/hub/tasks/task-a/start', {
      method: 'POST',
      body: JSON.stringify({ workstation_id: 'workstation-a' }),
      headers: { 'Content-Type': 'application/json' },
    })

    expect(response.status).toBe(403)
    expect(getDatabase().select().from(tasks).where(eq(tasks.id, 'task-a')).get()?.status).toBe('claimed')
    expect(getDatabase().select().from(policyDecisions).where(eq(policyDecisions.taskId, 'task-a')).get()).toMatchObject({
      organizationId: 'org-a',
      workspaceId: 'workspace-a',
      agentId: 'agent-dsh',
      decision: 'deny',
    })
  })

  it('creates a tenant-scoped Runtime evidence run atomically for an authorized Worker start', async () => {
    getDatabase().update(organizationPolicies).set({ allowedHarnessesJson: '["dsh"]' }).where(eq(organizationPolicies.organizationId, 'org-a')).run()
    const response = await buildApp(true).request('/api/hub/tasks/task-a/start', {
      method: 'POST',
      body: JSON.stringify({ workstation_id: 'workstation-a' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(response.status).toBe(200)
    const body = await response.json() as { runtime_run_id: string; system_session_id: string }
    expect(body.runtime_run_id).toBeTruthy()
    expect(getDatabase().select().from(sessions).where(eq(sessions.id, body.system_session_id)).get()).toMatchObject({
      organizationId: 'org-a', workspaceId: 'workspace-a', taskId: 'task-a', agentId: 'agent-dsh',
    })
    expect(getDatabase().select().from(runs).where(eq(runs.id, body.runtime_run_id)).get()).toMatchObject({
      organizationId: 'org-a', workspaceId: 'workspace-a', taskId: 'task-a', state: 'running',
    })
    const retried = await buildApp(true).request('/api/hub/tasks/task-a/start', {
      method: 'POST', body: JSON.stringify({ workstation_id: 'workstation-a' }), headers: { 'Content-Type': 'application/json' },
    })
    expect(retried.status).toBe(200)
    expect(await retried.json()).toMatchObject({ runtime_run_id: body.runtime_run_id, system_session_id: body.system_session_id })
  })
})
