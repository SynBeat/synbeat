import type { Context, MiddlewareHandler, Next } from 'hono'
import { routePath } from 'hono/route'
import { withPostgresDiagnostics, type PostgresTransactionTiming } from '@synbeat/core/postgres'

export interface HttpTimingSample {
  method: string
  /** Registered route pattern. Path ids and the query string are never recorded. */
  route: string
  /** 0 when the request failed before a response existed. */
  status: number
  ms: number
  /** Only when the response declares a length; JSON bodies are not read back. */
  bytes?: number
  transactions: number
  /** Statements issued by the request itself. BEGIN and COMMIT are not counted here. */
  statements: number
  /** Statements plus BEGIN and COMMIT of every transaction; a rollback is not included. */
  roundTrips: number
  queryMs: number
  commitMs: number
  poolWaitMs: number
}

const round = (value: number) => Math.round(value)

/**
 * One line per `/api` request with wall time and the SQL work it caused.
 * The identity lookup before a transaction uses `pool.query` and is not counted.
 */
export function httpTimingMiddleware(log: (line: string) => void = line => console.info(line), now: () => number = () => performance.now()): MiddlewareHandler {
  return async (c: Context, next: Next) => {
    const started = now()
    let transactions = 0, statements = 0, queryMs = 0, commitMs = 0, poolWaitMs = 0
    try {
      await withPostgresDiagnostics({ jobId: 'http', attempt: 0 }, (timing: PostgresTransactionTiming) => {
        transactions++
        statements += timing.queryCount
        queryMs += timing.queryMs
        commitMs += timing.commitMs
        poolWaitMs += timing.poolWaitMs
      }, next)
    } finally {
      let route = c.req.path, status = 0, bytes: number | undefined
      try {
        route = routePath(c) || route
        status = c.res.status
        const length = Number(c.res.headers.get('content-length'))
        bytes = length > 0 ? length : undefined
      } catch { /* The request failed before any response existed. */ }
      const sample: HttpTimingSample = { method: c.req.method, route, status, ms: round(now() - started),
        ...(bytes === undefined ? {} : { bytes }), transactions, statements, roundTrips: statements + transactions * 2,
        queryMs: round(queryMs), commitMs: round(commitMs), poolWaitMs: round(poolWaitMs) }
      log('[postgres-http] ' + JSON.stringify(sample))
    }
  }
}
