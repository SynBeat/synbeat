import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changeSets, closeDatabase, events, getDatabase, HttpError, initDatabase, memberships, pipelineRuns, workItemMessages, workItemAgentMembers, workItems, workspaces } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { agentTaskSpaceDir, workspaceDir } from '../workspacePaths.js'
import { ChangeSetService } from '../services/changeSetService.js'
import changeSetRouter from './changeSets.js'
import workItemRouter from './workItems.js'

const now = '2026-10-08T00:00:00.000Z'
const ORG = 'org-a'
const WORKSPACE_ID = 'ws-a'
const WORK_ITEM_ID = 'work-a'
const AGENT_ID = 'agent-aero'

function appFor(userId: number, username: string, snapshotActor?: string) {
  const app = new Hono()
  app.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 404 : 500))
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, publicId: `user-${username}`, username, role: 'user', __jwtPayload: { org_id: ORG }, __membership: { organizationId: ORG, role: userId === 1 ? 'owner' : 'member' } } as any)
    await next()
  })
  app.route('/api/hub/work-items', workItemRouter)
  app.route('/api/hub/change-sets', changeSetRouter)
  // participant snapshot is read from the persisted run, not the app
  if (snapshotActor) {
    getDatabase().update(pipelineRuns).set({ snapshotJson: JSON.stringify({ stations: [{ id: 'st-1', type: 'human_task', actor_user: snapshotActor }], edges: [] }) })
      .where(eq(pipelineRuns.id, 'run-a')).run()
  }
  return app
}

describe('Change-set routes', () => {
  let root = ''
  let taskSpaces = ''
  let storage = ''

  beforeEach(async () => {
    await initDatabase(':memory:')
    root = mkdtempSync(join(tmpdir(), 'synbeat-csr-ws-'))
    taskSpaces = mkdtempSync(join(tmpdir(), 'synbeat-csr-ts-'))
    storage = mkdtempSync(join(tmpdir(), 'synbeat-csr-blob-'))
    process.env.SYNBEAT_WORKSPACE_DIR = root
    process.env.SYNBEAT_TASK_SPACE_DIR = taskSpaces
    process.env.HUB_STORAGE_DIR = storage
    const db = getDatabase()
    db.insert(memberships).values([
      { id: 'membership-alice', organizationId: ORG, userId: 1, role: 'owner', status: 'active', createdAt: now },
      { id: 'membership-bob', organizationId: ORG, userId: 2, role: 'member', status: 'active', createdAt: now },
    ]).run()
    db.insert(workspaces).values({ id: WORKSPACE_ID, organizationId: ORG, slug: 'a', name: 'A', kind: 'project', visibility: 'organization', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(pipelineRuns).values({ id: 'run-a', organizationId: ORG, workspaceId: WORKSPACE_ID, defId: 'def-a', defVersion: 1, name: 'Run A', creator: 'alice', status: 'running', snapshotJson: '{}', runVersion: 1, variablesJson: '{}', createdAt: now, updatedAt: now }).run()
    db.insert(workItems).values({ id: WORK_ITEM_ID, organizationId: ORG, workspaceId: WORKSPACE_ID, processRunId: 'run-a', source: 'self_created', title: '整理报表', description: '', state: 'active', creatorUserId: 1, creator: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(workItemAgentMembers).values({ id: 'member-aero', organizationId: ORG, workItemId: WORK_ITEM_ID, runId: 'run-a', workspaceId: WORKSPACE_ID, agentId: AGENT_ID, status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }).run()
  })

  afterEach(() => {
    closeDatabase()
    for (const dir of [root, taskSpaces, storage]) {
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
    delete process.env.SYNBEAT_WORKSPACE_DIR
    delete process.env.SYNBEAT_TASK_SPACE_DIR
    delete process.env.HUB_STORAGE_DIR
  })

  function seedTeamBaseAndOutputs(): void {
    const target = join(workspaceDir(WORKSPACE_ID), 'report.xlsx')
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, 'old-report-bytes')
    const layout = agentTaskSpaceDir(WORKSPACE_ID, WORK_ITEM_ID, AGENT_ID)
    writeFileSync(join(layout.root, 'report.xlsx'), 'new-report-bytes')
    writeFileSync(join(layout.root, 'fresh.txt'), 'fresh-bytes')
  }

  async function seedPending(): Promise<string> {
    const created = await new ChangeSetService().collect({
      organizationId: ORG, workspaceId: WORKSPACE_ID, workItemId: WORK_ITEM_ID, agentId: AGENT_ID,
      runId: 'runtime-run-1', summary: '月度报表', actorUser: 'aero', trigger: 'manual',
    })
    return created!.id
  }

  it('lists change sets for the work item and serves detail with manifest', async () => {
    seedTeamBaseAndOutputs()
    const id = await seedPending()
    const app = appFor(1, 'alice')
    const list = await (await app.request(`/api/hub/work-items/${WORK_ITEM_ID}/change-sets`)).json() as { items: Array<{ id: string; status: string; manifest: Array<{ relativePath: string; change: string }>; file_count: number }> }
    expect(list.items).toHaveLength(1)
    expect(list.items[0]).toMatchObject({ id, status: 'pending_review', file_count: 2 })
    expect(list.items[0].manifest.find((entry) => entry.relativePath === 'report.xlsx')!.change).toBe('update')

    const detail = await (await app.request(`/api/hub/change-sets/${id}`)).json() as { agent_id: string; summary: string }
    expect(detail).toMatchObject({ agent_id: AGENT_ID, summary: '月度报表' })
  })

  it('downloads proposed snapshot bytes and refuses a drifted base', async () => {
    seedTeamBaseAndOutputs()
    const id = await seedPending()
    const manifest = JSON.parse(getDatabase().select().from(changeSets).where(eq(changeSets.id, id)).get()!.manifestJson) as Array<{ id: string; relativePath: string }>
    const report = manifest.find((entry) => entry.relativePath === 'report.xlsx')!
    const app = appFor(1, 'alice')

    const proposed = await app.request(`/api/hub/change-sets/${id}/files/${report.id}?variant=proposed`)
    expect(proposed.status).toBe(200)
    expect(await proposed.text()).toBe('new-report-bytes')

    const base = await app.request(`/api/hub/change-sets/${id}/files/${report.id}?variant=base`)
    expect(base.status).toBe(200)
    expect(await base.text()).toBe('old-report-bytes')

    writeFileSync(join(workspaceDir(WORKSPACE_ID), 'report.xlsx'), 'drifted')
    expect((await app.request(`/api/hub/change-sets/${id}/files/${report.id}?variant=base`)).status).toBe(409)
    // The immutable snapshot is unaffected.
    expect((await app.request(`/api/hub/change-sets/${id}/files/${report.id}?variant=proposed`)).status).toBe(200)
  })

  it('approves a change set, publishes files into the Team Workspace and audits', async () => {
    seedTeamBaseAndOutputs()
    const id = await seedPending()
    const app = appFor(1, 'alice')
    const response = await app.request(`/api/hub/change-sets/${id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve', reason: '验收通过' }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'merged' })
    expect(readFileSync(join(workspaceDir(WORKSPACE_ID), 'report.xlsx'), 'utf8')).toBe('new-report-bytes')
    expect(readFileSync(join(workspaceDir(WORKSPACE_ID), 'fresh.txt'), 'utf8')).toBe('fresh-bytes')
    expect(getDatabase().select().from(events).where(eq(events.action, 'change_set.merged')).all()).toHaveLength(1)

    // A second decision on the same set conflicts.
    const again = await app.request(`/api/hub/change-sets/${id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }),
    })
    expect(again.status).toBe(409)
  })

  it('rejects with a required reason and posts a system message to the channel', async () => {
    seedTeamBaseAndOutputs()
    const id = await seedPending()
    const app = appFor(1, 'alice')
    expect((await app.request(`/api/hub/change-sets/${id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'reject' }),
    })).status).toBe(422)

    const response = await app.request(`/api/hub/change-sets/${id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'reject', reason: '口径错误' }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'rejected', review_reason: '口径错误' })
    const messages = getDatabase().select().from(workItemMessages).all()
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ senderType: 'system', senderId: 'alice' })
    expect(String(messages[0].body)).toContain('口径错误')
    expect(getDatabase().select().from(events).where(eq(events.action, 'change_set.rejected')).all()).toHaveLength(1)
  })

  it('rolls back a merged change set', async () => {
    seedTeamBaseAndOutputs()
    const id = await seedPending()
    const app = appFor(1, 'alice')
    await app.request(`/api/hub/change-sets/${id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }),
    })
    const response = await app.request(`/api/hub/change-sets/${id}/rollback`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: '发错版本' }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'rolled_back' })
    expect(readFileSync(join(workspaceDir(WORKSPACE_ID), 'report.xlsx'), 'utf8')).toBe('old-report-bytes')
  })

  it('re-collects via the work-item endpoint and supersedes the pending set', async () => {
    seedTeamBaseAndOutputs()
    const first = await seedPending()
    const app = appFor(1, 'alice')
    const response = await app.request(`/api/hub/work-items/${WORK_ITEM_ID}/change-sets/collect`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
    })
    expect(response.status).toBe(201)
    const payload = await response.json() as { collected: boolean; change_set_ids: string[] }
    expect(payload.collected).toBe(true)
    expect(getDatabase().select().from(changeSets).where(eq(changeSets.id, first)).get()!.status).toBe('superseded')
  })

  it('lets a graph participant read but not review or collect', async () => {
    seedTeamBaseAndOutputs()
    const id = await seedPending()
    const app = appFor(2, 'bob', 'bob')
    expect((await app.request(`/api/hub/change-sets/${id}`)).status).toBe(200)
    expect((await app.request(`/api/hub/change-sets/${id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }),
    })).status).toBe(403)
    expect((await app.request(`/api/hub/work-items/${WORK_ITEM_ID}/change-sets/collect`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
    })).status).toBe(403)
  })

  it('collects nothing when the Working Copy is unchanged', async () => {
    const app = appFor(1, 'alice')
    const response = await app.request(`/api/hub/work-items/${WORK_ITEM_ID}/change-sets/collect`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ collected: false })
  })
})
