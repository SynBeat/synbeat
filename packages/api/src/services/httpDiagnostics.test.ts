import { describe, expect, it, vi } from 'vitest'
import { Hono, type Context } from 'hono'
import { postgresTransaction } from '@synbeat/core/postgres'
import { httpTimingMiddleware } from './httpDiagnostics.js'

/** Enough of a pg pool for postgresTransaction: every statement answers, COMMIT by name. */
function pool(): Parameters<typeof postgresTransaction>[0] {
  const client = {
    query: vi.fn(async (text: string) => ({ command: text === 'COMMIT' ? 'COMMIT' : undefined, rows: [] as unknown[] })),
    on: vi.fn(), off: vi.fn(), release: vi.fn(),
  }
  return { connect: async () => client } as unknown as Parameters<typeof postgresTransaction>[0]
}

const sample = (line: string) => JSON.parse(line.slice('[postgres-http] '.length)) as Record<string, unknown>

describe('HTTP timing diagnostics', () => {
  it('names the matched route and sums every transaction of the request without ids or the query string', async () => {
    const lines: string[] = []
    let clock = 0
    const app = new Hono()
    app.use('/api/*', httpTimingMiddleware(line => lines.push(line), () => (clock += 4)))
    app.get('/api/hub/rooms/:id/messages', async c => {
      await postgresTransaction(pool(), async client => { await client.query('SELECT 1'); await client.query('SELECT 2') })
      await postgresTransaction(pool(), async () => {})
      return c.json({ ok: true })
    })
    app.all('/api/*', c => c.json({ detail: 'unsupported' }, 404))

    const response = await app.request('http://hub.test/api/hub/rooms/room-7/messages?token=secret')
    expect(response.status).toBe(200)
    expect(lines).toHaveLength(1)
    // Two work statements, plus BEGIN and COMMIT for each of the two transactions.
    expect(sample(lines[0])).toMatchObject({ method: 'GET', route: '/api/hub/rooms/:id/messages', status: 200, transactions: 2, statements: 2, roundTrips: 6 })
    expect(sample(lines[0])!.ms).toBeGreaterThan(0)
    // A JSON body is not read back for its size; only a declared length is reported.
    expect(sample(lines[0])).not.toHaveProperty('bytes')
    expect(lines[0]).not.toContain('room-7')
    expect(lines[0]).not.toContain('secret')
  })

  it('labels an unknown API route and a request whose handler failed', async () => {
    const lines: string[] = []
    const app = new Hono()
    app.use('/api/*', httpTimingMiddleware(line => lines.push(line), () => 1))
    app.get('/api/failing', () => { throw new Error('handler failed') })
    app.all('/api/*', c => c.json({ detail: 'unsupported' }, 404))

    expect((await app.request('http://hub.test/api/nowhere')).status).toBe(404)
    expect(sample(lines[0])).toMatchObject({ route: '/api/*', status: 404, transactions: 0, roundTrips: 0 })
    expect((await app.request('http://hub.test/api/failing')).status).toBe(500)
    expect(sample(lines[1])).toMatchObject({ route: '/api/failing', status: 500 })
  })

  it('still writes a line when no response exists, and does not hide the failure', async () => {
    const lines: string[] = []
    const failure = new Error('connection lost')
    const c = { req: { method: 'POST', path: '/api/unmatched/path' }, get res(): never { throw new Error('not finalized') } } as unknown as Context
    await expect(httpTimingMiddleware(line => lines.push(line), () => 1)(c, async () => { throw failure })).rejects.toBe(failure)
    expect(sample(lines[0])).toMatchObject({ method: 'POST', route: '/api/unmatched/path', status: 0, roundTrips: 0 })
  })
})
