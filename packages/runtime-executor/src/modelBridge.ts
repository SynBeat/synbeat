import {MAX_MODEL_REQUEST_BYTES} from '@synbeat/types'
import { createServer, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/** Stable local model endpoint for a warm Harness; upstream authority is per Run. */
export class ExecutorModelBridge {
  private readonly key = randomBytes(32).toString('base64url')
  private server?: Server
  private authorization?: { token: string; expiresAt: number }
  private readonly requests = new Set<AbortController>()
  constructor(private readonly upstream: string) {}

  async start(): Promise<{ baseUrl: string; apiKey: string }> {
    const target = new URL(this.upstream)
    this.server = createServer(async (req, res) => {
      const authorization = this.authorization
      const url = new URL(req.url || '/', target.origin)
      const suppliedKey = req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.slice(7) : req.headers['x-api-key']
      if (!authorization || authorization.expiresAt <= Date.now()
        || suppliedKey !== this.key || req.method !== 'POST'
        || url.origin !== target.origin || !url.pathname.startsWith(`${target.pathname.replace(/\/$/, '')}/`)) {
        res.writeHead(403).end(); return
      }
      const controller = new AbortController()
      this.requests.add(controller)
      res.once('close', () => controller.abort())
      try {
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > MAX_MODEL_REQUEST_BYTES) { res.writeHead(413).end(); return }
          chunks.push(Buffer.from(chunk))
        }
        if (this.authorization !== authorization) { res.writeHead(403).end(); return }
        const headers = new Headers({ authorization: `Bearer ${authorization.token}`, 'content-type': 'application/json' })
        for (const name of ['accept', 'anthropic-version', 'anthropic-beta']) {
          const value = req.headers[name]
          if (typeof value === 'string') headers.set(name, value)
        }
        const response = await fetch(url, {
          method: 'POST', redirect: 'manual', signal: controller.signal,
          headers,
          body: Buffer.concat(chunks),
        })
        res.writeHead(response.status, { 'content-type': response.headers.get('content-type') || 'application/json' })
        if (response.body) await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), res)
        else res.end()
      } catch {
        if (!res.headersSent) res.writeHead(502).end()
        else res.destroy()
      } finally { this.requests.delete(controller) }
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(0, '127.0.0.1', resolve)
    })
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new Error('Model bridge did not bind.')
    return { baseUrl: `http://127.0.0.1:${address.port}${target.pathname.replace(/\/$/, '')}`, apiKey: this.key }
  }

  authorize(token: string, expiresAt: string): void {
    this.clear()
    this.authorization = { token, expiresAt: Date.parse(expiresAt) }
  }

  clear(): void {
    this.authorization = undefined
    for (const request of this.requests) request.abort()
    this.requests.clear()
  }

  async close(): Promise<void> {
    this.clear()
    if (!this.server) return
    const server = this.server
    this.server = undefined
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })
  }
}
