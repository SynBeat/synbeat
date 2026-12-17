import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase, initDatabase, pipelineRuns, runs as runtimeRuns, tasks } from '@synbeat/core'
import { resolveRuntimeRunIds } from './runtime.js'

const now = '2026-08-28T00:00:00.000Z'

describe('runtime evidence run resolution', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
  })

  afterEach(() => {
    closeDatabase()
  })

  it('resolves a pipeline run to only its tenant-owned runtime runs', () => {
    const db = getDatabase()
    db.insert(pipelineRuns).values({ id: 'pipeline-a', organizationId: 'org-a', defId: 'def-a', defVersion: 1, name: 'A', creator: 'alice', snapshotJson: '{}', createdAt: now, updatedAt: now }).run()
    db.insert(tasks).values([
      { id: 'task-a', organizationId: 'org-a', runId: 'pipeline-a', stationId: 'agent', toUser: 'alice', createdAt: now, updatedAt: now },
      { id: 'task-b', organizationId: 'org-b', runId: 'pipeline-a', stationId: 'agent-b', toUser: 'bob', createdAt: now, updatedAt: now },
    ]).run()
    db.insert(runtimeRuns).values([
      { id: 'runtime-a', organizationId: 'org-a', sessionId: 'session-a', taskId: 'task-a', startedAt: now },
      { id: 'runtime-b', organizationId: 'org-b', sessionId: 'session-b', taskId: 'task-b', startedAt: now },
    ]).run()

    expect(resolveRuntimeRunIds('org-a', 'pipeline-a')).toEqual(['runtime-a'])
    expect(resolveRuntimeRunIds('org-b', 'pipeline-a')).toBeNull()
  })

  it('returns an empty list for a valid pipeline with no Agent Runtime Run', () => {
    const db = getDatabase()
    db.insert(pipelineRuns).values({ id: 'human-only', organizationId: 'org-a', defId: 'def-a', defVersion: 1, name: 'Human only', creator: 'alice', snapshotJson: '{}', createdAt: now, updatedAt: now }).run()

    expect(resolveRuntimeRunIds('org-a', 'human-only')).toEqual([])
    expect(resolveRuntimeRunIds('org-a', 'missing')).toBeNull()
  })
})
