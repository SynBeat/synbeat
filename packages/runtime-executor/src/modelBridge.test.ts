import { createServer } from 'node:http'
import { describe, expect, it } from 'vitest'
import { ExecutorModelBridge } from './modelBridge.js'

describe('ExecutorModelBridge', () => {
  it('keeps the Harness endpoint stable while rotating and revoking per-Run authority', async () => {
    const seen: Array<{ authorization?: string; version?: string; path?: string }> = []
    const upstream = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      seen.push({ authorization: req.headers.authorization, version: String(req.headers['anthropic-version'] || ''), path: req.url })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: done\n\n')
    })
    await new Promise<void>((resolve, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', resolve) })
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('missing upstream port')
    const bridge = new ExecutorModelBridge(`http://127.0.0.1:${address.port}/gateway/provider`)
    try {
      const local = await bridge.start()
      const request = (headers: Record<string, string> = { authorization: `Bearer ${local.apiKey}` }, suffix = '/v1/messages') => fetch(`${local.baseUrl}${suffix}`, {
        method: 'POST', headers, body: '{}',
      })
      expect((await request()).status).toBe(403)
      bridge.authorize('run-one', new Date(Date.now() + 60_000).toISOString())
      const first = await request()
      expect(await first.text()).toBe('data: done\n\n')
      bridge.clear()
      expect((await request()).status).toBe(403)
      bridge.authorize('run-two', new Date(Date.now() + 60_000).toISOString())
      const second = await request({ 'x-api-key': local.apiKey, 'anthropic-version': '2023-06-01' })
      await second.text()
      expect(seen.map((r) => r.authorization)).toEqual(['Bearer run-one', 'Bearer run-two'])
      expect(seen[1]?.version).toBe('2023-06-01')
      expect((await request({ authorization: 'Bearer wrong-key' })).status).toBe(403)
      expect((await request(undefined, '/../other/messages')).status).toBe(403)
      bridge.authorize('expired', new Date(Date.now() - 1000).toISOString())
      expect((await request()).status).toBe(403)
      expect(seen).toHaveLength(2)
    } finally {
      await bridge.close()
      await new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections() })
    }
  })
})
