import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase, initDatabase, pipelineRuns, tasks } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { handleTaskExecutionFailure } from './taskExecutionService.js'

const now = '2026-09-05T00:00:00.000Z'

describe('task execution policy', () => {
  beforeEach(async () => { await initDatabase(':memory:') })
  afterEach(() => closeDatabase())

  it('waits for retry, then traverses the failure edge after attempts are exhausted', async () => {
    const db = getDatabase()
    const graph = {
      stations: [
        { id: 'agent', type: 'agent_task', name: 'Agent', hint: 'run', actor_agent: 'agent-a', execution_policy: { retry: { max_attempts: 2, delay_seconds: 0 } } },
        { id: 'recover', type: 'human_task', name: '恢复', hint: 'recover', actor_user: 'alice' },
      ],
      edges: [{ from: 'agent', to: 'recover', outcome: 'failure' }],
    }
    db.insert(pipelineRuns).values({
      id: 'run-a', organizationId: 'org-a', defId: 'def-a', defVersion: 1, name: 'Run', creator: 'alice',
      status: 'running', snapshotJson: JSON.stringify(graph), runVersion: 1, variablesJson: '{}',
      createdAt: now, updatedAt: now,
    }).run()
    db.insert(tasks).values({
      id: 'task-a', organizationId: 'org-a', runId: 'run-a', stationId: 'agent', round: 1,
      status: 'running', toUser: 'alice', toAgent: 'agent-a', attempt: 1, createdAt: now, updatedAt: now,
    }).run()

    const retry = await handleTaskExecutionFailure({ organizationId: 'org-a', taskId: 'task-a', actor: 'agent-a', kind: 'failure', failureCode: 'provider_error', failureMessage: 'first failure' })
    expect(retry).toMatchObject({ state: 'retry_wait' })
    expect(db.select().from(tasks).where(eq(tasks.id, 'task-a')).get()).toMatchObject({ status: 'retry_wait', attempt: 1 })
    expect(db.select().from(tasks).where(eq(tasks.stationId, 'recover')).all()).toHaveLength(0)

    db.update(tasks).set({ status: 'running', attempt: 2, retryAt: null }).where(eq(tasks.id, 'task-a')).run()
    const exhausted = await handleTaskExecutionFailure({ organizationId: 'org-a', taskId: 'task-a', actor: 'agent-a', kind: 'failure', failureCode: 'provider_error', failureMessage: 'second failure' })
    expect(exhausted).toMatchObject({ state: 'failed' })
    expect(db.select().from(tasks).where(eq(tasks.id, 'task-a')).get()).toMatchObject({ status: 'failed', attempt: 2 })
    expect(db.select().from(tasks).where(eq(tasks.stationId, 'recover')).get()).toMatchObject({ status: 'pending', round: 1 })
  })
})
