import { getDatabase, sandboxInstances, workspaceRunLeases } from '@synbeat/core'
import { and, eq, isNull, lte } from 'drizzle-orm'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

export interface WorkspaceRunLeaseRef {
  id: string
  token: string
  leaseType: 'read' | 'write'
  expiresAt: string
}

export class WorkspaceRunLeaseConflict extends Error {
  constructor(workspaceId: string) {
    super(`Workspace ${workspaceId} already has an incompatible active Run lease.`)
    this.name = 'WorkspaceRunLeaseConflict'
  }
}

/** Durable single-writer/multiple-reader lease for one shared Workspace. */
export class WorkspaceRunLeaseService {
  constructor(
    private readonly db: ReturnType<typeof getDatabase> = getDatabase(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  acquire(input: {
    organizationId: string
    workspaceId: string
    runId: string
    workerId: string
    leaseType: 'read' | 'write'
    expiresAt: string
  }): WorkspaceRunLeaseRef {
    const now = this.clock()
    if (!Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= now.getTime()) {
      throw new Error('Workspace lease expiry must be in the future.')
    }
    return this.db.transaction((tx) => {
      const expired = tx.select().from(workspaceRunLeases).where(and(
        isNull(workspaceRunLeases.releasedAt),
        lte(workspaceRunLeases.expiresAt, now.toISOString()),
      )).all()
      for (const lease of expired) {
        // An expired timer is not evidence that a container stopped writing.
        // Leave unconfirmed instances to the provider reaper, including orphans.
        const unconfirmed = tx.select().from(sandboxInstances).where(and(
          eq(sandboxInstances.organizationId, lease.organizationId), eq(sandboxInstances.runId, lease.runId),
          isNull(sandboxInstances.destroyedAt),
        )).get()
        if (!unconfirmed) tx.update(workspaceRunLeases).set({ releasedAt: now.toISOString() }).where(eq(workspaceRunLeases.id, lease.id)).run()
      }
      const active = tx.select().from(workspaceRunLeases).where(and(
        eq(workspaceRunLeases.organizationId, input.organizationId),
        eq(workspaceRunLeases.workspaceId, input.workspaceId),
        isNull(workspaceRunLeases.releasedAt),
      )).all()
      const conflict = input.leaseType === 'write'
        ? active.length > 0
        : active.some((lease) => lease.leaseType === 'write')
      if (conflict) throw new WorkspaceRunLeaseConflict(input.workspaceId)

      const id = randomUUID()
      const token = randomBytes(32).toString('base64url')
      tx.insert(workspaceRunLeases).values({
        id,
        organizationId: input.organizationId,
        workspaceId: input.workspaceId,
        runId: input.runId,
        leaseType: input.leaseType,
        workerId: input.workerId,
        leaseTokenHash: createHash('sha256').update(token).digest('hex'),
        expiresAt: input.expiresAt,
        heartbeatAt: now.toISOString(),
        createdAt: now.toISOString(),
      }).run()
      return { id, token, leaseType: input.leaseType, expiresAt: input.expiresAt }
    })
  }

  heartbeat(leaseId: string): boolean {
    const lease = this.db.select().from(workspaceRunLeases).where(and(
      eq(workspaceRunLeases.id, leaseId), isNull(workspaceRunLeases.releasedAt),
    )).get()
    if (!lease || Date.parse(lease.expiresAt) <= this.clock().getTime()) return false
    this.db.update(workspaceRunLeases).set({ heartbeatAt: this.clock().toISOString() }).where(eq(workspaceRunLeases.id, leaseId)).run()
    return true
  }

  heartbeatForRun(organizationId: string, runId: string): boolean {
    const lease = this.db.select().from(workspaceRunLeases).where(and(
      eq(workspaceRunLeases.organizationId, organizationId),
      eq(workspaceRunLeases.runId, runId),
      isNull(workspaceRunLeases.releasedAt),
    )).get()
    return lease ? this.heartbeat(lease.id) : false
  }

  releaseForRun(organizationId: string, runId: string): void {
    this.db.update(workspaceRunLeases).set({ releasedAt: this.clock().toISOString() }).where(and(
      eq(workspaceRunLeases.organizationId, organizationId),
      eq(workspaceRunLeases.runId, runId),
      isNull(workspaceRunLeases.releasedAt),
    )).run()
  }
}
