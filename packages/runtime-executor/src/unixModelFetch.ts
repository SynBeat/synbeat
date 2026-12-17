import {MAX_MODEL_REQUEST_BYTES} from '@synbeat/types'
/** Trusted preload: model fetches use the host's per-run Unix socket or Windows pipe. */
import { request } from 'node:http'
import { Readable } from 'node:stream'
const socketPath = process.env.SYNBEAT_EXECUTOR_MODEL_SOCKET
if (socketPath) {
  const windowsPrefix = String.raw`\\.\pipe\LOCAL\SynBeat-`
  const validSocket = process.platform === 'win32'
    ? socketPath.startsWith(windowsPrefix) && /^[a-f0-9-]+-model$/i.test(socketPath.slice(windowsPrefix.length))
    : socketPath.startsWith('/')
  if (!validSocket) throw new Error('Invalid model socket.')
  const nativeFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const original = new Request(input, init)
    const url = new URL(original.url)
    if (url.origin !== 'https://model.synbeat.invalid') return nativeFetch(original)
    // New Anthropic SDKs mark the same Messages operation with this fixed hint.
    // Canonicalize it; requested beta features remain in anthropic-beta headers.
    const betaMessages=url.pathname==='/v1/messages'&&url.search==='?beta=true'
    if (original.method !== 'POST' || !['/v1/chat/completions', '/v1/responses', '/v1/messages'].includes(url.pathname) || url.search&&!betaMessages) throw new Error('Unauthorized model operation.')
    const bytes = new Uint8Array(await original.arrayBuffer())
    if (bytes.length > MAX_MODEL_REQUEST_BYTES) return Response.json({error:{message:'模型请求超过 24 MiB，请缩小图片或减少图片数量。',type:'invalid_request_error'}},{status:413})
    return new Promise<Response>((resolve, reject) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      for (const name of ['authorization', 'x-api-key', 'accept', 'anthropic-version', 'anthropic-beta']) { const value = original.headers.get(name); if (value) headers[name] = value }
      const outgoing = request({ socketPath, path: url.pathname, method: 'POST', headers, signal: original.signal }, incoming => {
        const headers = new Headers()
        if (incoming.headers['content-type']) headers.set('content-type', incoming.headers['content-type'])
        resolve(new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status: incoming.statusCode || 502, headers }))
      })
      outgoing.on('error', reject)
      outgoing.end(bytes)
    })
  }
}
