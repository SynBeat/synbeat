import { describe, expect, it, vi } from 'vitest'
import { PostgresEventListener, type ListenerClient } from './postgresEventListener'

function fakePool() {
  const clients: FakeClient[] = []
  class FakeClient {
    queries: string[] = []
    handlers = new Map<string, (...args: any[]) => void>()
    released: (boolean | undefined)[] = []
    query(sql: string) { this.queries.push(sql); return Promise.resolve({ rows: [] }) }
    on(event: string, listener: (...args: any[]) => void) { this.handlers.set(event, listener); return this }
    release(destroy?: boolean) { this.released.push(destroy); return this }
    notify(payload: string) { this.handlers.get('notification')?.({ channel: 'synbeat_hub_events', payload }) }
    break() { this.handlers.get('error')?.(new Error('connection terminated')) }
  }
  const pool = { connect: vi.fn(async () => { const client = new FakeClient(); clients.push(client); return client }) }
  return { pool: pool as unknown as ConstructorParameters<typeof PostgresEventListener>[0], clients }
}

describe('PostgreSQL event listener', () => {
  it('finishes LISTEN before reporting readiness and forwards payload-only notifications', async () => {
    const { pool, clients } = fakePool()
    const listener = new PostgresEventListener(pool, 'synbeat_hub_events', () => undefined)
    const order: string[] = []
    listener.onReady(() => order.push('ready:' + clients[0].queries.join(',')))
    const received: string[] = []
    listener.onNotify(payload => received.push(payload))
    await listener.start()
    expect(order).toEqual(['ready:LISTEN synbeat_hub_events'])
    expect(listener.listening).toBe(true)
    clients[0].notify('org-a')
    expect(received).toEqual(['org-a'])
    await listener.close()
    expect(clients[0].released).toEqual([true])
    expect(listener.listening).toBe(false)
  })
  it('reconnects with LISTEN first after the connection is lost', async () => {
    const { pool, clients } = fakePool()
    const listener = new PostgresEventListener(pool, 'synbeat_hub_events', () => undefined)
    const ready = vi.fn()
    listener.onReady(ready)
    await listener.start()
    clients[0].break()
    expect(listener.listening).toBe(false)
    await vi.waitFor(() => expect(clients).toHaveLength(2))
    expect(ready).toHaveBeenCalledTimes(2)
    expect(clients[1].queries[0]).toBe('LISTEN synbeat_hub_events')
    expect(clients[0].released).toContain(true)
    await listener.close()
  })
  it('keeps retrying a failing connection without throwing from start', async () => {
    let attempts = 0
    const client = { query: async () => ({ rows: [] }), on: () => undefined, release: () => undefined }
    const pool = { connect: vi.fn(async () => { if (++attempts === 1) throw new Error('offline'); return client }) }
    const report = vi.fn()
    const listener = new PostgresEventListener(pool as unknown as ConstructorParameters<typeof PostgresEventListener>[0], 'synbeat_hub_events', report)
    await listener.start()
    expect(report).toHaveBeenCalledWith('connect')
    await vi.waitFor(() => expect(listener.listening).toBe(true))
    await listener.close()
  })
})
