import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, events, getDatabase, graphCommands, initDatabase, pipelineRuns, tasks, workItems } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { recoverPausedLoopCompletions, recoverPendingGraphAdvancements } from './graphRecoveryService.js'

const now = '2026-09-05T00:00:00.000Z'

describe('graph recovery service', () => {
  beforeEach(async () => { await initDatabase(':memory:') })
  afterEach(() => closeDatabase())

  it('replays a missing acknowledged-task advancement exactly once', () => {
    const db = getDatabase()
    const graph = {
      stations: [
        { id: 'start', type: 'start', name: '开始' },
        { id: 'first', type: 'human_task', name: '第一步', hint: '第一步' },
        { id: 'second', type: 'human_task', name: '第二步', hint: '第二步' },
        { id: 'end', type: 'end', name: '结束' },
      ],
      edges: [
        { from: 'start', to: 'first' },
        { from: 'first', to: 'second' },
        { from: 'second', to: 'end' },
      ],
    }
    db.insert(pipelineRuns).values({
      id: 'run-recover', organizationId: 'org-a', defId: 'def-a', defVersion: 1,
      name: 'Recover', creator: 'alice', status: 'running', snapshotJson: JSON.stringify(graph),
      createdAt: now, updatedAt: now,
    }).run()
    db.insert(tasks).values({
      id: 'task-first', organizationId: 'org-a', runId: 'run-recover', stationId: 'first',
      round: 1, status: 'acknowledged', toUser: 'alice', createdAt: now, updatedAt: now,
    }).run()

    const firstSweep = recoverPendingGraphAdvancements()
    expect(firstSweep).toHaveLength(1)
    expect(firstSweep[0].activated.map((task) => task.station_id)).toEqual(['second'])
    expect(db.select().from(tasks).where(and(eq(tasks.runId, 'run-recover'), eq(tasks.stationId, 'second'))).all()).toHaveLength(1)
    expect(db.select().from(graphCommands).where(eq(graphCommands.commandKey, 'advance:task-first')).get()).toMatchObject({ status: 'applied' })

    expect(recoverPendingGraphAdvancements()).toEqual([])
    expect(db.select().from(tasks).where(and(eq(tasks.runId, 'run-recover'), eq(tasks.stationId, 'second'))).all()).toHaveLength(1)
  })

  it('upgrades a legacy loop-limit pause to normal completion when no task remains', () => {
    const db = getDatabase()
    db.insert(pipelineRuns).values({
      id: 'run-loop-legacy', organizationId: 'org-a', workspaceId: 'ws-a', defId: 'def-a', defVersion: 1,
      name: 'Legacy loop', creator: 'alice', status: 'paused', snapshotJson: JSON.stringify({ stations: [], edges: [] }),
      createdAt: now, updatedAt: now,
    }).run()
    db.insert(workItems).values({
      id: 'item-loop-legacy', organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'run-loop-legacy',
      source: 'process', title: 'Legacy loop', description: '', state: 'waiting', creator: 'alice', createdAt: now, updatedAt: now,
    }).run()
    db.insert(events).values({
      organizationId: 'org-a', action: 'run.loop_limit_reached', objectType: 'pipeline_run', objectId: 'run-loop-legacy',
      payloadJson: JSON.stringify({ action: 'paused', max_rounds: 2 }), ts: now,
    }).run()

    expect(recoverPausedLoopCompletions()).toHaveLength(1)
    expect(db.select({ status: pipelineRuns.status }).from(pipelineRuns).where(eq(pipelineRuns.id, 'run-loop-legacy')).get()?.status).toBe('done')
    expect(db.select({ state: workItems.state }).from(workItems).where(eq(workItems.id, 'item-loop-legacy')).get()?.state).toBe('completed')
    expect(recoverPausedLoopCompletions()).toEqual([])
  })
})
