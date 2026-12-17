import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  closeDatabase,
  eventOutbox,
  getDatabase,
  initDatabase,
  pipelineRuns,
  taskTransitions,
  tasks,
} from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { clampLeaseSeconds, expireTaskLeases, renewTaskLease } from './taskLeaseService.js'

const now = '2026-08-30T00:00:00.000Z'

function seedTask(id: string, status: string, leaseExpiresAt: string | null, claimedBy = 'worker-a'): void {
  getDatabase().insert(pipelineRuns).values({ id: `run-${id}`, organizationId: 'org-a', defId: 'def-a', defVersion: 1, name: 'Run', creator: 'alice', snapshotJson: '{}', createdAt: now, updatedAt: now }).run()
  getDatabase().insert(tasks).values({
    id, organizationId: 'org-a', runId: `run-${id}`, stationId: 'work', status: status as any,
    toUser: 'alice', claimedBy, leaseExpiresAt, createdAt: now, updatedAt: now,
  }).run()
}

describe('task lease service', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
  })

  afterEach(() => closeDatabase())

  it('clamps lease TTLs into the supported window', () => {
    expect(clampLeaseSeconds(10)).toBe(60)
    expect(clampLeaseSeconds(0)).toBeGreaterThan(0)
    expect(clampLeaseSeconds(Number.MAX_SAFE_INTEGER)).toBe(86_400)
    expect(clampLeaseSeconds(300)).toBe(300)
  })

  it('renews a lease without touching task state', () => {
    seedTask('task-live', 'running', new Date(Date.now() + 60_000).toISOString())
    const before = getDatabase().select({ updatedAt: tasks.updatedAt }).from(tasks).where(eq(tasks.id, 'task-live')).get()!

    const expiresAt = renewTaskLease('org-a', 'task-live', 600)

    const row = getDatabase().select().from(tasks).where(eq(tasks.id, 'task-live')).get()!
    expect(row.status).toBe('running')
    expect(row.leaseExpiresAt).toBe(expiresAt)
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now() + 590_000)
    expect(row.updatedAt >= before.updatedAt).toBe(true)
  })

  it('returns expired claims to the pending pool atomically and audits the reclaim', () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    seedTask('task-expired', 'running', past, 'worker-crashed')
    seedTask('task-live', 'running', new Date(Date.now() + 600_000).toISOString())
    seedTask('task-submitted', 'submitted', past)
    seedTask('task-no-lease', 'running', null)

    const reclaimed = expireTaskLeases()

    expect(reclaimed.map((task) => task.id)).toEqual(['task-expired'])
    const expiredRow = getDatabase().select().from(tasks).where(eq(tasks.id, 'task-expired')).get()!
    expect(expiredRow.status).toBe('pending')
    expect(expiredRow.claimedBy).toBe('')
    expect(expiredRow.leaseExpiresAt).toBeNull()

    // untouched rows
    expect(getDatabase().select({ status: tasks.status }).from(tasks).where(eq(tasks.id, 'task-live')).get()?.status).toBe('running')
    expect(getDatabase().select({ status: tasks.status }).from(tasks).where(eq(tasks.id, 'task-submitted')).get()?.status).toBe('submitted')
    expect(getDatabase().select({ status: tasks.status }).from(tasks).where(eq(tasks.id, 'task-no-lease')).get()?.status).toBe('running')

    // audit + outbox + transition recorded within the tenant
    expect(getDatabase().select().from(eventOutbox).where(and(
      eq(eventOutbox.organizationId, 'org-a'),
      eq(eventOutbox.action, 'task.lease_expired'),
      eq(eventOutbox.objectId, 'task-expired'),
    )).get()).toBeTruthy()
    expect(getDatabase().select().from(taskTransitions).where(and(
      eq(taskTransitions.organizationId, 'org-a'),
      eq(taskTransitions.fromTaskId, 'task-expired'),
      eq(taskTransitions.kind, 'lease_expired'),
    )).get()).toBeTruthy()
  })

  it('is idempotent across overlapping sweeps', () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    seedTask('task-once', 'claimed', past, 'worker-crashed')

    expect(expireTaskLeases().map((task) => task.id)).toEqual(['task-once'])
    expect(expireTaskLeases()).toEqual([])
    expect(getDatabase().select().from(eventOutbox).where(eq(eventOutbox.objectId, 'task-once')).all()).toHaveLength(1)
  })
})
