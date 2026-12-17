import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  closeDatabase,
  eventOutbox,
  getDatabase,
  initDatabase,
  messages,
  runs,
  sessions,
  workItems,
} from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { WorkerRuntimeEvidenceService } from './workerRuntimeEvidenceService.js'

const now = '2026-08-30T00:00:00.000Z'

describe('WorkerRuntimeEvidenceService', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
    getDatabase().insert(workItems).values({
      id: 'work-a', organizationId: 'org-a', workspaceId: 'ws-a', processRunId: 'pipeline-a',
      source: 'process', title: 'Work A', state: 'active', creator: 'alice', createdAt: now, updatedAt: now,
    }).run()
  })
  afterEach(() => closeDatabase())

  it('creates an idempotent Worker run and persists completion, messages and tool evidence', async () => {
    const service = new WorkerRuntimeEvidenceService()
    const input = {
      organizationId: 'org-a', workspaceId: 'ws-a',
      task: { id: 'task-a', run_id: 'pipeline-a', round: 1, message: 'do work' },
      agentId: 'agent-a', userId: 1, actorUser: 'alice', workstationId: 'worker-a',
      policyDecisionId: 'decision-a', catalogBindings: [],
    }
    const started = service.start(input)
    expect(service.start(input)).toEqual(started)
    expect(getDatabase().select().from(sessions).where(eq(sessions.id, started.system_session_id)).get()).toMatchObject({ taskId: 'task-a', workspaceId: 'ws-a' })
    expect(getDatabase().select().from(runs).where(eq(runs.id, started.runtime_run_id)).get()?.state).toBe('running')
    expect(await service.complete({
      organizationId: 'org-a', runtimeRunId: started.runtime_run_id, workstationId: 'other-worker', actorUser: 'alice', success: true,
    })).toBeNull()

    expect(await service.complete({
      organizationId: 'org-a', runtimeRunId: started.runtime_run_id, workstationId: 'worker-a', actorUser: 'alice', success: true,
      text: 'done', events: [
        { type: 'tool_call', toolName: 'search', toolCallId: 'call-a', arguments: '{"q":"x"}' },
        { type: 'tool_result', toolName: 'search', toolCallId: 'call-a', content: 'result', isError: false },
      ],
    })).toMatchObject({ runtime_run_id: started.runtime_run_id, state: 'completed' })
    expect(getDatabase().select().from(runs).where(eq(runs.id, started.runtime_run_id)).get()?.state).toBe('completed')
    expect(getDatabase().select().from(messages).where(and(eq(messages.organizationId, 'org-a'), eq(messages.runId, started.runtime_run_id))).all().map((row) => row.role)).toEqual(['user', 'toolCall', 'toolResult', 'assistant'])
    expect(getDatabase().select().from(eventOutbox).where(eq(eventOutbox.objectId, started.runtime_run_id)).all().map((row) => row.action)).toEqual(['runtime.run.created', 'runtime.run.completed'])

    await service.complete({ organizationId: 'org-a', runtimeRunId: started.runtime_run_id, workstationId: 'worker-a', actorUser: 'alice', success: true, text: 'duplicate' })
    expect(getDatabase().select().from(messages).where(and(eq(messages.runId, started.runtime_run_id), eq(messages.content, 'duplicate'))).all()).toEqual([])

    const retried = service.start({ ...input, task: { ...input.task, round: 1, attempt: 2 } })
    expect(retried.runtime_run_id).not.toBe(started.runtime_run_id)
    expect(getDatabase().select().from(runs).where(eq(runs.id, retried.runtime_run_id)).get()).toMatchObject({ state: 'running', attempt: 2 })
  })
})
