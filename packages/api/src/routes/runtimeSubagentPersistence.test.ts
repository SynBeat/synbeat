import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase, initDatabase, runtimeSubagents } from '@synbeat/core'
import { persistRuntimeSubagentEvent } from './sessions.js'

describe('runtime subagent persistence', () => {
  beforeEach(async () => { await initDatabase(':memory:') })
  afterEach(() => { closeDatabase() })

  it('keeps background lifecycle and output durable across stream events', () => {
    const base = { organizationId: 'org-a', sessionId: 'session-a', runId: 'run-a' }
    persistRuntimeSubagentEvent({ ...base, event: {
      type: 'subagent_started', runId: 'native-run', source: 'dsh', subagentId: 'child-a',
      label: 'researcher', task: 'collect evidence', mode: 'background', harness: 'dsh',
    } })
    persistRuntimeSubagentEvent({ ...base, event: {
      type: 'subagent_event', runId: 'native-run', source: 'dsh', subagentId: 'child-a',
      event: { type: 'text_delta', delta: 'working', partial: 'working' },
    } })
    persistRuntimeSubagentEvent({ ...base, event: {
      type: 'subagent_status', runId: 'native-run', source: 'dsh', subagentId: 'child-a',
      status: 'running', summary: 'searching',
    } })
    persistRuntimeSubagentEvent({ ...base, event: {
      type: 'subagent_completed', runId: 'native-run', source: 'dsh', subagentId: 'child-a', output: 'done',
    } })

    expect(getDatabase().select().from(runtimeSubagents).all()).toEqual([
      expect.objectContaining({
        organizationId: 'org-a', sessionId: 'session-a', runId: 'run-a', subagentId: 'child-a',
        label: 'researcher', task: 'collect evidence', mode: 'background', harness: 'dsh',
        status: 'completed', summary: 'searching', output: 'done', eventCount: 1,
        endedAt: expect.any(String),
      }),
    ])
  })
})
