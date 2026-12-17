import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { Hono } from 'hono'
import { getDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { createDesktopModelRoutes } from '../routes/desktopModel.js'
import type { UsageContext } from './modelUsageService.js'

/** One loopback-only credential broker per cloud turn; every SDK request is metered. */
export async function openCloudLoopModelProxy(input: {
  user: AuthUserRow; context: UsageContext; providerId: string; model: string
  signal: AbortSignal; assertActive: () => void; authorizeProvider?: (providerId: string) => boolean
  onModelRequest?: () => void
}, transport: typeof fetch = fetch) {
  input.signal.throwIfAborted()
  const token = randomUUID()
  const broker = new Hono()
  const errorResponse = (error: Error) => {
    const status = error instanceof HttpError ? error.statusCode : 500
    const message = status === 500 ? '内测模型代理请求失败。' : error.message
    return Response.json({ detail: message, error: { type: status === 429 ? 'rate_limit_error' : 'api_error', message } }, { status })
  }
  broker.onError(errorResponse)
  broker.use('*', async (c, next) => { c.set('user', input.user); await next() })
  const observedTransport: typeof fetch = (request, options) => {
    try { input.onModelRequest?.() } catch { /* progress reporting cannot interrupt model access */ }
    return transport(request, options)
  }
  broker.route('/', createDesktopModelRoutes(new HubDatabaseAdapter(getDatabase(), input.context.organizationId), observedTransport, input.context, input.model, input.authorizeProvider))
  const app = new Hono()
  app.onError(errorResponse)
  app.all('*', async c => {
    const key = c.req.header('x-api-key') || c.req.header('authorization')?.replace(/^Bearer /, '')
    if (key !== token) return c.json({ detail: '本轮模型授权无效。' }, 403)
    input.signal.throwIfAborted()
    input.assertActive()
    const url = new URL(c.req.url)
    const family = ({ '/messages': 'messages', '/v1/messages': 'messages', '/chat/completions': 'chat', '/v1/chat/completions': 'chat', '/responses': 'responses', '/v1/responses': 'responses' } as Record<string, string>)[url.pathname]
    if (c.req.method !== 'POST' || !family || (url.search && (family !== 'messages' || url.search !== '?beta=true'))) return c.json({ detail: '不支持此模型操作。' }, 422)
    return broker.fetch(new Request(`http://broker.invalid/${encodeURIComponent(input.providerId)}/${family}${url.search}`, {
      method: 'POST', headers: c.req.raw.headers, body: c.req.raw.body,
      signal: AbortSignal.any([c.req.raw.signal, input.signal]), duplex: 'half',
    } as RequestInit))
  })
  const server = createServer(getRequestListener(app.fetch))
  let closing: Promise<void> | undefined
  const close = () => {
    input.signal.removeEventListener('abort', abort)
    return closing ??= new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
  }
  const abort = () => { void close() }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  input.signal.addEventListener('abort', abort, { once: true })
  if (input.signal.aborted) { await close(); input.signal.throwIfAborted() }
  const address = server.address()
  if (!address || typeof address === 'string') { await close(); throw new Error('模型代理未能启动。') }
  return { baseUrl: `http://127.0.0.1:${address.port}`, apiKey: token, close }
}
