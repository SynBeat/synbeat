import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  closeDatabase,
  getDatabase,
  initDatabase,
  pipelineRuns,
  tasks,
  workItemMessages,
  workItemReadCursors,
} from '@synbeat/core'
import { WorkItemService } from './workItemService.js'
import { eq } from 'drizzle-orm'

const now = '2026-08-30T00:00:00.000Z'
const snapshot = JSON.stringify({
  stations: [
    { id: 'human', type: 'human_task' },
    { id: 'agent', type: 'agent_task' },
    { id: 'wait', type: 'wait_task' },
  ],
})

describe('WorkItemService', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
  })

  afterEach(() => closeDatabase())

  it('creates the aggregate and builds its task/unread projection inside one tenant', () => {
    const db = getDatabase()
    db.insert(pipelineRuns).values({
      id: 'run-a', organizationId: 'org-a', workspaceId: 'ws-a', defId: 'def-a', defVersion: 1,
      name: 'Run A', creator: 'alice', status: 'running', snapshotJson: '{}', createdAt: now, updatedAt: now,
    }).run()
    const service = new WorkItemService()
    const item = service.create({
      organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-a', title: 'Work A', creator: 'alice', creatorUserId: 1,
    })
    db.insert(tasks).values({
      id: 'task-a', organizationId: 'org-a', runId: 'run-a', stationId: 'review', status: 'submitted', toUser: 'alice', createdAt: now, updatedAt: now,
    }).run()
    db.insert(workItemReadCursors).values({
      id: 'cursor-a', organizationId: 'org-a', runId: 'run-a', userId: 1,
      lastReadAt: '2026-08-30T00:00:01.000Z', updatedAt: '2026-08-30T00:00:01.000Z',
    }).run()
    db.insert(workItemMessages).values([
      { id: 'old', organizationId: 'org-a', runId: 'run-a', senderType: 'human', senderId: 'bob', body: 'old', createdAt: '2026-08-30T00:00:00.500Z' },
      { id: 'new', organizationId: 'org-a', runId: 'run-a', senderType: 'agent', senderId: 'agent-a', body: 'new', createdAt: '2026-08-30T00:00:02.000Z' },
      { id: 'mine', organizationId: 'org-a', runId: 'run-a', senderType: 'human', senderId: 'alice', body: 'mine', createdAt: '2026-08-30T00:00:03.000Z' },
    ]).run()

    expect(service.list({ organizationId: 'org-a', userId: 1, username: 'alice' })).toEqual([
      expect.objectContaining({ id: item.id, state: 'review', active_task_id: 'task-a', unread_count: 1 }),
    ])
    expect(service.list({ organizationId: 'org-b', userId: 1, username: 'alice' })).toEqual([])
  })

  it('distinguishes offered pending (human/agent) from waiting and active states', () => {
    const db = getDatabase()
    const service = new WorkItemService()
    const run = (id: string, status: string) => ({
      id, organizationId: 'org-a', workspaceId: 'ws-a', defId: 'def-a', defVersion: 1,
      name: `Run ${id}`, creator: 'alice', status, snapshotJson: snapshot, createdAt: now, updatedAt: now,
    })
    db.insert(pipelineRuns).values([
      { ...run('run-human', 'running') },
      { ...run('run-agent', 'running') },
      { ...run('run-received', 'running') },
      { ...run('run-wait', 'running') },
      { ...run('run-claimed', 'running') },
    ] as any).run()
    const offered = service.create({ organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-human', title: 'Human', creator: 'alice', creatorUserId: 1 })
    const agentRun = service.create({ organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-agent', title: 'Agent', creator: 'alice', creatorUserId: 1 })
    const receivedRun = service.create({ organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-received', title: 'Received', creator: 'alice', creatorUserId: 1 })
    const waitRun = service.create({ organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-wait', title: 'Wait', creator: 'alice', creatorUserId: 1 })
    const claimedRun = service.create({ organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-claimed', title: 'Claimed', creator: 'alice', creatorUserId: 1 })
    db.insert(tasks).values([
      { id: 'task-human', organizationId: 'org-a', runId: 'run-human', stationId: 'human', status: 'pending', toUser: 'alice', toAgent: '', createdAt: now, updatedAt: now },
      { id: 'task-agent', organizationId: 'org-a', runId: 'run-agent', stationId: 'agent', status: 'pending', toUser: 'alice', toAgent: 'agent-x', createdAt: now, updatedAt: now },
      { id: 'task-received', organizationId: 'org-a', runId: 'run-received', stationId: 'agent', status: 'pending', toUser: 'alice', toAgent: 'agent-x', acceptedBy: 'alice', createdAt: now, updatedAt: now },
      { id: 'task-wait', organizationId: 'org-a', runId: 'run-wait', stationId: 'wait', status: 'pending', toUser: 'alice', toAgent: '', createdAt: now, updatedAt: now },
      { id: 'task-claimed', organizationId: 'org-a', runId: 'run-claimed', stationId: 'agent', status: 'claimed', toUser: 'alice', toAgent: 'agent-x', claimedBy: 'agent-x-wf', createdAt: now, updatedAt: now },
    ]).run()

    const items = service.list({ organizationId: 'org-a', userId: 1, username: 'alice' })
    const states = new Map(items.map((item) => [item.id, item.state]))
    const assigneeTypes = new Map(items.map((item) => [item.id, item.active_assignee_type]))
    expect(states.get(offered.id)).toBe('offered')
    expect(assigneeTypes.get(offered.id)).toBe('user')
    expect(states.get(agentRun.id)).toBe('offered')
    expect(assigneeTypes.get(agentRun.id)).toBe('agent')
    // Acceptance queues Agent work; it does not prove the executor started.
    expect(states.get(receivedRun.id)).toBe('waiting')
    expect(states.get(waitRun.id)).toBe('waiting')
    expect(states.get(claimedRun.id)).toBe('active')

    db.update(tasks).set({ status: 'running' }).where(eq(tasks.id, 'task-received')).run()
    expect(service.list({ organizationId: 'org-a', userId: 1, username: 'alice' }).find(item => item.id === receivedRun.id)).toMatchObject({ state: 'active', active_task_status: 'running' })
  })

  it('keeps the latest task room addressable after a run is completed', () => {
    const db = getDatabase()
    db.insert(pipelineRuns).values({
      id: 'run-done', organizationId: 'org-a', workspaceId: 'ws-a', defId: 'def-a', defVersion: 1,
      name: 'Run done', creator: 'alice', status: 'done', snapshotJson: snapshot, createdAt: now, updatedAt: now,
    }).run()
    const item = new WorkItemService().create({ organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-done', title: 'Completed', creator: 'alice', creatorUserId: 1 })
    db.insert(tasks).values({
      id: 'task-done', organizationId: 'org-a', runId: 'run-done', stationId: 'human', status: 'acknowledged', toUser: 'alice', createdAt: now, updatedAt: now,
    }).run()

    expect(new WorkItemService().list({ organizationId: 'org-a', userId: 1, username: 'alice' })).toEqual([
      expect.objectContaining({ id: item.id, state: 'completed', active_task_id: 'task-done', active_task_status: 'acknowledged' }),
    ])
  })

  it('assigns submitted delivery review to the downstream station owner', () => {
    const db = getDatabase()
    const reviewSnapshot = JSON.stringify({
      stations: [
        { id: 'producer', type: 'human_task', actor_user: 'demo' },
        { id: 'gateway', type: 'exclusive_gateway' },
        { id: 'consumer', type: 'human_task', actor_user: 'test' },
      ],
      edges: [{ from: 'producer', to: 'gateway' }, { from: 'gateway', to: 'consumer', default: true }],
    })
    db.insert(pipelineRuns).values({
      id: 'run-review', organizationId: 'org-a', workspaceId: 'ws-a', defId: 'def-a', defVersion: 1,
      name: 'Review', creator: 'owner', status: 'running', snapshotJson: reviewSnapshot, createdAt: now, updatedAt: now,
    }).run()
    const item = new WorkItemService().create({ organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-review', title: 'Review', creator: 'owner' })
    db.insert(tasks).values({
      id: 'delivery', organizationId: 'org-a', runId: 'run-review', stationId: 'producer', status: 'submitted', toUser: 'demo', createdAt: now, updatedAt: now,
    }).run()

    expect(new WorkItemService().list({ organizationId: 'org-a', userId: 1, username: 'test' })[0]).toMatchObject({
      id: item.id, state: 'review', requires_my_action: true, my_action: 'review', active_assignee: 'test',
    })
    expect(new WorkItemService().list({ organizationId: 'org-a', userId: 2, username: 'demo' })[0]).toMatchObject({
      id: item.id, requires_my_action: false, my_action: null,
    })
  })
})
