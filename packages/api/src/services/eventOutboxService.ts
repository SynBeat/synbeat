import { eventOutbox, getDatabase } from '@synbeat/core'
import { and, asc, eq, inArray, lte } from 'drizzle-orm'

export interface ClaimedOutboxEvent {
  id: string
  organization_id: string
  action: string
  object_type: string
  object_id: string
  actor_user: string
  actor_workstation: string
  payload_json: string
  attempts: number
}

export interface OutboxDeliveryEnvelope extends ClaimedOutboxEvent {
  envelope_version: 1
  payload: string
}

/** Durable lease/retry state machine for at-least-once event delivery. */
export class EventOutboxService {
  constructor(
    private readonly db: ReturnType<typeof getDatabase> = getDatabase(),
    private readonly maxAttempts = 10,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  claimBatch(owner: string, batchSize: number, leaseMs: number): ClaimedOutboxEvent[] {
    const now = this.clock().toISOString()
    const leaseUntil = new Date(this.clock().getTime() + leaseMs).toISOString()
    const claimed: ClaimedOutboxEvent[] = []

    this.db.transaction((tx) => {
      tx.update(eventOutbox).set({ status: 'pending', leaseOwner: null, leaseUntil: null, availableAt: now }).where(and(
        eq(eventOutbox.status, 'processing'),
        lte(eventOutbox.leaseUntil, now),
      )).run()

      const candidates = tx.select().from(eventOutbox).where(and(
        inArray(eventOutbox.status, ['pending', 'failed']),
        lte(eventOutbox.availableAt, now),
      )).orderBy(asc(eventOutbox.createdAt)).limit(Math.max(1, Math.min(batchSize, 100))).all()
      for (const row of candidates) {
        const attempts = Number(row.attempts || 0) + 1
        const claimResult = tx.update(eventOutbox).set({ status: 'processing', attempts, leaseOwner: owner, leaseUntil }).where(and(
          eq(eventOutbox.id, row.id),
          inArray(eventOutbox.status, ['pending', 'failed']),
          lte(eventOutbox.availableAt, now),
        )).run()
        if (Number(claimResult.changes) !== 1) continue
        claimed.push({
          id: row.id,
          organization_id: row.organizationId,
          action: row.action,
          object_type: row.objectType,
          object_id: row.objectId,
          actor_user: row.actorUser || '',
          actor_workstation: row.actorWorkstation || '',
          payload_json: row.payloadJson || '',
          attempts,
        })
      }
    })
    return claimed
  }

  markDelivered(eventId: string, owner: string): boolean {
    const result = this.db.update(eventOutbox).set({
      status: 'delivered', deliveredAt: this.clock().toISOString(), leaseOwner: null, leaseUntil: null, lastError: null,
    }).where(and(
      eq(eventOutbox.id, eventId), eq(eventOutbox.status, 'processing'), eq(eventOutbox.leaseOwner, owner),
    )).run()
    return Number(result.changes) === 1
  }

  markFailed(eventId: string, owner: string, attempts: number, error: unknown): boolean {
    const delayMs = Math.min(5 * 60_000, 1_000 * (2 ** Math.min(Math.max(attempts - 1, 0), 8)))
    const lastError = String(error instanceof Error ? error.message : error).slice(0, 1000)
    const deadLetter = attempts >= this.maxAttempts
    const result = this.db.update(eventOutbox).set({
      status: deadLetter ? 'dead_letter' : 'failed',
      availableAt: new Date(this.clock().getTime() + delayMs).toISOString(),
      leaseOwner: null,
      leaseUntil: null,
      deadLetteredAt: deadLetter ? this.clock().toISOString() : null,
      lastError,
    }).where(and(
      eq(eventOutbox.id, eventId), eq(eventOutbox.status, 'processing'), eq(eventOutbox.leaseOwner, owner),
    )).run()
    return Number(result.changes) === 1
  }

  requeue(organizationId: string, eventId: string): any | null {
    const row = this.db.select().from(eventOutbox).where(and(
      eq(eventOutbox.id, eventId), eq(eventOutbox.organizationId, organizationId),
    )).get()
    if (!row || !['failed', 'dead_letter'].includes(row.status)) return null
    this.db.update(eventOutbox).set({
      status: 'pending', attempts: 0, availableAt: this.clock().toISOString(), leaseOwner: null,
      leaseUntil: null, deliveredAt: null, deadLetteredAt: null, lastError: null,
    }).where(and(eq(eventOutbox.id, eventId), eq(eventOutbox.organizationId, organizationId))).run()
    return this.db.select().from(eventOutbox).where(and(
      eq(eventOutbox.id, eventId), eq(eventOutbox.organizationId, organizationId),
    )).get() ?? null
  }
}

export async function deliverOutboxEvent(
  event: ClaimedOutboxEvent,
  deliveryUrl: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<void> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const envelope: OutboxDeliveryEnvelope = { ...event, envelope_version: 1, payload: event.payload_json }
    const response = await fetcher(deliveryUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': event.id,
        'X-SynBeat-Event-Id': event.id,
        'X-SynBeat-Event-Attempt': String(event.attempts),
      },
      body: JSON.stringify(envelope),
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      ...(signal ? { redirect: 'error' as const } : {}),
    })
    if (!response.ok) throw new Error(`outbox delivery returned ${response.status}`)
  } finally {
    clearTimeout(timeout)
  }
}
