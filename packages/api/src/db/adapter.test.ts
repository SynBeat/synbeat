import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, edgeTraversals, eventOutbox, events, getDatabase, initDatabase, nodeActivations, pipelineRuns, recordEvent, tasks } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { HubDatabaseAdapter } from './adapter.js'

const now = '2026-08-28T00:00:00.000Z'

describe('HubDatabaseAdapter tenant boundaries', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
  })

  afterEach(() => {
    closeDatabase()
  })

  it('does not read or mutate runs and tasks belonging to another organization', () => {
    const db = getDatabase()
    db.insert(pipelineRuns).values([
      { id: 'run-a', organizationId: 'org-a', defId: 'def-a', defVersion: 1, name: 'A', creator: 'alice', snapshotJson: '{}', createdAt: now, updatedAt: now },
      { id: 'run-b', organizationId: 'org-b', defId: 'def-b', defVersion: 1, name: 'B', creator: 'bob', snapshotJson: '{}', createdAt: now, updatedAt: now },
    ]).run()
    db.insert(tasks).values([
      { id: 'task-a', organizationId: 'org-a', runId: 'run-a', stationId: 'review', toUser: 'alice', message: 'A', createdAt: now, updatedAt: now },
      { id: 'task-b', organizationId: 'org-b', runId: 'run-b', stationId: 'review', toUser: 'bob', message: 'B', createdAt: now, updatedAt: now },
    ]).run()

    const tenantA = new HubDatabaseAdapter(db, 'org-a')
    expect(tenantA.getRun('run-a')?.name).toBe('A')
    expect(tenantA.getRun('run-b')).toBeNull()
    expect(tenantA.queryTasks({}).map((task) => task.id)).toEqual(['task-a'])

    tenantA.updateRun('run-b', { name: 'should-not-change' })
    tenantA.updateTask('task-b', { message: 'should-not-change' })
    expect(new HubDatabaseAdapter(db, 'org-b').getRun('run-b')?.name).toBe('B')
    expect(new HubDatabaseAdapter(db, 'org-b').getTask('task-b')?.message).toBe('B')
  })

  it('scopes runtime sessions, runs, messages and tool evidence to the tenant adapter', () => {
    const db = getDatabase()
    const tenantA = new HubDatabaseAdapter(db, 'org-a')
    const tenantB = new HubDatabaseAdapter(db, 'org-b')

    tenantA.createSession('session-a', 'agent-a', 1, '{}')
    tenantA.createRun('run-a', 'session-a')
    tenantA.addMessage('run-a', 'toolCall', '{"q":"one"}', { toolName: 'search', toolCallId: 'call-a' })
    tenantA.addMessage('run-a', 'toolResult', 'result-a', { toolName: 'search', toolCallId: 'call-a' })

    tenantB.createSession('session-b', 'agent-b', 2, '{}')
    tenantB.createRun('run-b', 'session-b')
    tenantB.addMessage('run-b', 'toolCall', '{"q":"two"}', { toolName: 'search', toolCallId: 'call-b' })

    expect(tenantA.getSession('session-b')).toBeNull()
    expect(tenantA.getSessionRun('run-b')).toBeNull()
    expect(tenantA.listMessagesByRun('run-b')).toEqual([])
    expect(tenantA.listMessagesByRun('run-a').map((message) => message.toolCallId)).toEqual(['call-a', 'call-a'])
    expect(tenantB.listMessagesByRun('run-a')).toEqual([])

    tenantA.renameSession('session-a', '需求澄清')
    tenantA.renameSession('session-b', '越权修改')
    expect(tenantA.getSession('session-a')?.title).toBe('需求澄清')
    expect(tenantB.getSession('session-b')?.title).toBeNull()
  })

  it('rolls state changes, audit events, and outbox rows back together', () => {
    const db = getDatabase()
    db.insert(pipelineRuns).values({ id: 'run-tx', organizationId: 'org-a', defId: 'def-a', defVersion: 1, name: 'TX', creator: 'alice', snapshotJson: '{}', createdAt: now, updatedAt: now }).run()
    db.insert(tasks).values({ id: 'task-tx', organizationId: 'org-a', runId: 'run-tx', stationId: 'work', toUser: 'alice', message: 'm', createdAt: now, updatedAt: now }).run()

    const adapter = new HubDatabaseAdapter(db, 'org-a')
    expect(() =>
      getDatabase().transaction((tx) => {
        tx.update(tasks).set({ status: 'claimed', updatedAt: now }).where(eq(tasks.id, 'task-tx')).run()
        recordEvent(adapter, 'alice', 'ws-1', 'task.claimed', 'task', 'task-tx', null, tx)
        throw new Error('boom')
      })
    ).toThrow('boom')

    expect(db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, 'task-tx')).get()?.status).toBe('pending')
    expect(db.select().from(events).where(and(eq(events.organizationId, 'org-a'), eq(events.objectId, 'task-tx'))).all()).toEqual([])
    expect(db.select().from(eventOutbox).where(and(eq(eventOutbox.organizationId, 'org-a'), eq(eventOutbox.objectId, 'task-tx'))).all()).toEqual([])
  })

  it('rolls graph runtime facts back with the workflow transaction', () => {
    const db = getDatabase()
    const adapter = new HubDatabaseAdapter(db, 'org-a')
    db.insert(pipelineRuns).values({ id: 'run-tx', organizationId: 'org-a', defId: 'def-a', defVersion: 1, name: 'TX', creator: 'alice', snapshotJson: '{}', createdAt: now, updatedAt: now }).run()

    expect(() => db.transaction(() => {
      adapter.recordNodeActivation({ run_id: 'run-tx', station_id: 'start', node_type: 'start', state: 'completed' })
      adapter.recordEdgeTraversal({ run_id: 'run-tx', from_station_id: 'start', to_station_id: 'review' })
      throw new Error('boom')
    })).toThrow('boom')

    expect(db.select().from(nodeActivations).all()).toEqual([])
    expect(db.select().from(edgeTraversals).all()).toEqual([])
  })

  it('uses the graph command ledger as an atomic idempotency fence', () => {
    const db = getDatabase()
    const adapter = new HubDatabaseAdapter(db, 'org-a')
    db.insert(pipelineRuns).values({ id: 'run-command', organizationId: 'org-a', defId: 'def-a', defVersion: 1, name: 'Command', creator: 'alice', snapshotJson: '{}', createdAt: now, updatedAt: now }).run()

    expect(adapter.claimGraphCommand({ run_id: 'run-command', command_key: 'start', kind: 'start' })).toBe(true)
    adapter.completeGraphCommand('run-command', 'start')
    expect(adapter.claimGraphCommand({ run_id: 'run-command', command_key: 'start', kind: 'start' })).toBe(false)

    expect(() => db.transaction(() => {
      expect(adapter.claimGraphCommand({ run_id: 'run-command', command_key: 'advance:task-1', kind: 'advance', source_task_id: 'task-1' })).toBe(true)
      throw new Error('boom')
    })).toThrow('boom')
    expect(adapter.claimGraphCommand({ run_id: 'run-command', command_key: 'advance:task-1', kind: 'advance', source_task_id: 'task-1' })).toBe(true)
  })
})
