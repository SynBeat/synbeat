import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDatabase, eventOutbox, getDatabase, initDatabase } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { deliverOutboxEvent, EventOutboxService, type ClaimedOutboxEvent } from './eventOutboxService.js'

const clock = new Date('2026-08-30T00:00:00.000Z')

function seed(id: string, organizationId = 'org-a', patch: Record<string, unknown> = {}): void {
  getDatabase().insert(eventOutbox).values({
    id, organizationId, action: 'task.started', objectType: 'task', objectId: `task-${id}`,
    actorUser: 'alice', actorWorkstation: 'worker-a', payloadJson: '{"ok":true}',
    status: 'pending', attempts: 0, availableAt: clock.toISOString(), createdAt: clock.toISOString(),
    ...patch,
  } as any).run()
}

describe('EventOutboxService', () => {
  beforeEach(async () => initDatabase(':memory:'))
  afterEach(() => closeDatabase())

  it('claims each event once across competing consumers and recovers expired leases', () => {
    seed('event-a')
    seed('expired', 'org-b', { status: 'processing', leaseOwner: 'dead-worker', leaseUntil: '2026-08-29T23:59:00.000Z' })
    const service = new EventOutboxService(getDatabase(), 10, () => clock)

    expect(service.claimBatch('consumer-a', 1, 30_000).map((event) => event.id)).toEqual(['event-a'])
    expect(service.claimBatch('consumer-b', 10, 30_000).map((event) => event.id)).toEqual(['expired'])
    expect(service.claimBatch('consumer-c', 10, 30_000)).toEqual([])
    expect(service.markDelivered('event-a', 'wrong-owner')).toBe(false)
    expect(service.markDelivered('event-a', 'consumer-a')).toBe(true)
  })

  it('applies retry backoff, dead-letters exhausted events, and requeues within one tenant', () => {
    seed('event-a')
    const service = new EventOutboxService(getDatabase(), 2, () => clock)
    const first = service.claimBatch('consumer', 1, 30_000)[0]
    expect(service.markFailed(first.id, 'consumer', first.attempts, new Error('temporary'))).toBe(true)
    expect(getDatabase().select().from(eventOutbox).where(eq(eventOutbox.id, first.id)).get()).toMatchObject({ status: 'failed', attempts: 1, lastError: 'temporary' })

    getDatabase().update(eventOutbox).set({ availableAt: clock.toISOString() }).where(eq(eventOutbox.id, first.id)).run()
    const second = service.claimBatch('consumer', 1, 30_000)[0]
    expect(service.markFailed(second.id, 'consumer', second.attempts, 'permanent')).toBe(true)
    expect(getDatabase().select().from(eventOutbox).where(eq(eventOutbox.id, first.id)).get()?.status).toBe('dead_letter')
    expect(service.requeue('org-b', first.id)).toBeNull()
    expect(service.requeue('org-a', first.id)).toMatchObject({ status: 'pending', attempts: 0, lastError: null })
  })

  it('sends a stable idempotency key and versioned delivery envelope', async () => {
    const event: ClaimedOutboxEvent = {
      id: 'event-key', organization_id: 'org-a', action: 'task.started', object_type: 'task', object_id: 'task-a',
      actor_user: 'alice', actor_workstation: 'worker-a', payload_json: '{"ok":true}', attempts: 2,
    }
    const fetcher = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch
    await deliverOutboxEvent(event, 'https://events.example.test', fetcher)
    const [, init] = (fetcher as any).mock.calls[0]
    expect(init.headers).toMatchObject({
      'Idempotency-Key': 'event-key', 'X-SynBeat-Event-Id': 'event-key', 'X-SynBeat-Event-Attempt': '2',
    })
    expect(JSON.parse(init.body)).toMatchObject({ id: 'event-key', envelope_version: 1, payload: '{"ok":true}' })
  })
})
