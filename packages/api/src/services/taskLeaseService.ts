import {
  getDatabase,
  nowIso,
  recordEvent,
  taskTransitions,
  tasks,
} from '@synbeat/core'
import { and, eq, inArray, isNotNull, lte } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { HubDatabaseAdapter } from '../db/adapter.js'

const MIN_LEASE_SECONDS = 60
const MAX_LEASE_SECONDS = 86_400

/** Human claims keep a long default lease; workers pass their own shorter TTL. */
export const DEFAULT_LEASE_SECONDS =
  Number(process.env.SYNBEAT_TASK_LEASE_SECONDS || 0) || 21_600

export function clampLeaseSeconds(input: unknown): number {
  const value = Number(input)
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LEASE_SECONDS
  return Math.min(MAX_LEASE_SECONDS, Math.max(MIN_LEASE_SECONDS, Math.floor(value)))
}

export function leaseExpiryAt(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString()
}

/**
 * Renew a claim lease. Callers must have verified the requesting workstation
 * still owns the claim; this only extends the expiry.
 */
export function renewTaskLease(organizationId: string, taskId: string, leaseSeconds: number): string {
  const expiresAt = leaseExpiryAt(clampLeaseSeconds(leaseSeconds))
  getDatabase().update(tasks)
    .set({ leaseExpiresAt: expiresAt, updatedAt: nowIso() })
    .where(and(eq(tasks.organizationId, organizationId), eq(tasks.id, taskId)))
    .run()
  return expiresAt
}

export interface ReclaimedTask {
  id: string
  organizationId: string
  runId: string
  stationId: string
  round: number
  claimedBy: string
}

/**
 * Return tasks whose claim lease has expired to the pending pool. A crashed
 * worker (or an abandoned claim) can no longer block a station forever: the
 * state change, audit event, and outbox row commit atomically per task, and
 * the CAS guard keeps overlapping sweeps from double-reclaiming.
 */
export function expireTaskLeases(): ReclaimedTask[] {
  const now = nowIso()
  const db = getDatabase()
  const expired = db.select().from(tasks).where(and(
    inArray(tasks.status, ['claimed', 'running']),
    isNotNull(tasks.leaseExpiresAt),
    lte(tasks.leaseExpiresAt, now),
  )).all()
  const reclaimed: ReclaimedTask[] = []
  for (const task of expired) {
    const organizationId = task.organizationId
    try {
      db.transaction((tx) => {
        const reclaimedRows = tx.update(tasks).set({
          status: 'pending',
          claimedBy: '',
          leaseExpiresAt: null,
          updatedAt: now,
        }).where(and(
          eq(tasks.id, task.id),
          eq(tasks.organizationId, organizationId),
          eq(tasks.status, task.status),
          lte(tasks.leaseExpiresAt, now),
        )).run()
        // Only the sweep that actually flipped the row records the reclaim.
        if (Number(reclaimedRows.changes) !== 1) return
        recordEvent(new HubDatabaseAdapter(db, organizationId), 'hub-scheduler', '', 'task.lease_expired', 'task', task.id, {
          from_status: task.status,
          claimed_by: task.claimedBy || '',
          lease_expires_at: task.leaseExpiresAt,
        }, tx)
        tx.insert(taskTransitions).values({
          id: randomUUID().replace(/-/g, '').slice(0, 16),
          organizationId,
          runId: task.runId,
          fromTaskId: task.id,
          toTaskId: task.id,
          kind: 'lease_expired',
          reason: '认领租约到期，任务已回到待认领池',
          actorUser: 'hub-scheduler',
          actorWorkstation: task.claimedBy || '',
          round: task.round,
          metadataJson: JSON.stringify({ lease_expires_at: task.leaseExpiresAt, from_status: task.status }),
          createdAt: now,
        }).run()
        reclaimed.push({
          id: task.id,
          organizationId,
          runId: task.runId,
          stationId: task.stationId,
          round: task.round,
          claimedBy: task.claimedBy || '',
        })
      })
    } catch (error) {
      console.error('[task-lease] failed to reclaim task', task.id, error)
    }
  }
  return reclaimed
}
