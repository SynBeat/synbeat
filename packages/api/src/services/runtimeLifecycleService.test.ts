import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, eventOutbox, getDatabase, initDatabase, runs } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import type { RuntimeSubmitHandle } from '@synbeat/types'
import { runtimeLifecycle } from './runtimeLifecycleService.js'

const now = '2026-08-30T00:00:00.000Z'

describe('RuntimeLifecycleService', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
    runtimeLifecycle.reset()
  })

  afterEach(() => {
    runtimeLifecycle.reset()
    closeDatabase()
  })

  it('cancels every live runtime linked to a Pipeline Run and clears process-local state', async () => {
    getDatabase().insert(runs).values({
      id: 'runtime-a', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', taskId: 'task-a', state: 'running', startedAt: now,
    }).run()
    let cancelled = 0
    const handle: RuntimeSubmitHandle = {
      runId: 'native-a',
      events: (async function* () {})(),
      result: Promise.resolve({}),
      cancel: async () => { cancelled += 1 },
    }
    runtimeLifecycle.registerHandle('runtime-a', handle)
    runtimeLifecycle.registerTaskLink('runtime-a', {
      organizationId: 'org-a', actor: 'alice', task: { id: 'task-a', run_id: 'pipeline-a', to_agent: 'agent-a' },
    })

    expect(await runtimeLifecycle.cancelPipeline('org-a', 'pipeline-a', 'owner', 'pipeline_cancelled')).toBe(1)
    expect(cancelled).toBe(1)
    expect(runtimeLifecycle.getHandle('runtime-a')).toBeUndefined()
    expect(runtimeLifecycle.getTaskLink('runtime-a')).toBeUndefined()
    expect(getDatabase().select().from(runs).where(eq(runs.id, 'runtime-a')).get()).toMatchObject({
      state: 'cancelled', failureCode: 'pipeline_cancelled', failureMessage: 'Pipeline cancelled by user',
    })
    expect(getDatabase().select().from(eventOutbox).where(eq(eventOutbox.action, 'task.agent.cancelled')).get()).toBeTruthy()
  })

  it('keeps a durable cancellation request when the owning Runtime handle is unavailable', async () => {
    getDatabase().insert(runs).values({
      id: 'runtime-missing', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', taskId: 'task-a', state: 'running', startedAt: now,
    }).run()
    runtimeLifecycle.registerTaskLink('runtime-missing', {
      organizationId: 'org-a', actor: 'alice', task: { id: 'task-a', run_id: 'pipeline-a', to_agent: 'agent-a' },
    })

    await expect(runtimeLifecycle.cancelPipeline('org-a', 'pipeline-a', 'owner', 'pipeline_cancelled')).rejects.toThrow('cancellation incomplete')
    expect(getDatabase().select().from(runs).where(eq(runs.id, 'runtime-missing')).get()).toMatchObject({
      state: 'cancel_requested', failureCode: 'pipeline_cancelled',
    })
    expect(runtimeLifecycle.getTaskLink('runtime-missing')).toBeTruthy()
  })

  it('finalizes an interactive run cancelled before its native handle starts', async () => {
    getDatabase().insert(runs).values({
      id: 'runtime-initializing', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', taskId: 'task-a', state: 'running', startedAt: now,
    }).run()

    expect(await runtimeLifecycle.cancelRuntimeRun('runtime-initializing', 'aborted_by_user', { finalizeIfNotStarted: true })).toBe(true)
    expect(getDatabase().select().from(runs).where(eq(runs.id, 'runtime-initializing')).get()).toMatchObject({
      state: 'cancelled', failureCode: 'aborted', failureMessage: 'Run aborted by user',
    })
  })

  it('records a failed cancellation and keeps the handle available for retry', async () => {
    getDatabase().insert(runs).values({
      id: 'runtime-failed', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', taskId: 'task-a', state: 'running', startedAt: now,
    }).run()
    runtimeLifecycle.registerHandle('runtime-failed', {
      runId: 'native-failed', events: (async function* () {})(), result: Promise.resolve({}), cancel: async () => { throw new Error('provider refused cancellation') },
    })
    runtimeLifecycle.registerTaskLink('runtime-failed', {
      organizationId: 'org-a', actor: 'alice', task: { id: 'task-a', run_id: 'pipeline-a', to_agent: 'agent-a' },
    })

    await expect(runtimeLifecycle.cancelPipeline('org-a', 'pipeline-a', 'owner', 'pipeline_cancelled')).rejects.toThrow('provider refused cancellation')
    expect(getDatabase().select().from(runs).where(eq(runs.id, 'runtime-failed')).get()).toMatchObject({
      state: 'cancel_failed', failureCode: 'pipeline_cancelled_failed', failureMessage: 'provider refused cancellation',
    })
    expect(runtimeLifecycle.getHandle('runtime-failed')).toBeTruthy()
  })

  it('persists timeout before cancellation and force-terminates a stuck runtime', async () => {
    getDatabase().insert(runs).values({
      id: 'runtime-timeout', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', state: 'running', startedAt: now,
      timeoutAt: new Date(Date.now() - 1_000).toISOString(),
    }).run()
    let cancelled = 0
    let terminated = 0
    runtimeLifecycle.registerHandle('runtime-timeout', {
      runId: 'native-timeout',
      events: (async function* () {})(),
      result: new Promise(() => undefined),
      cancel: async () => { cancelled += 1 },
      forceTerminate: async () => { terminated += 1 },
    })

    expect(await runtimeLifecycle.timeoutRuntimeRun('runtime-timeout', { actorUser: 'alice', source: 'test', graceMs: 100 })).toBe(true)
    expect(cancelled).toBe(1)
    expect(terminated).toBe(1)
    expect(getDatabase().select().from(runs).where(eq(runs.id, 'runtime-timeout')).get()).toMatchObject({
      state: 'failed', failureCode: 'timeout', failureMessage: 'Agent Run 超过配置的时间限制', timeoutAt: null,
    })
    expect(getDatabase().select().from(eventOutbox).where(eq(eventOutbox.action, 'runtime.run.failed')).get()).toBeTruthy()
  })
})
