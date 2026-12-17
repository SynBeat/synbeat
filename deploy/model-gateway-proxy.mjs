import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createEgressHandlers, hubEgressControl } from './egress-proxy.mjs'

const PREFIX = '/api/internal/model-gateway/'
const MAX_REQUEST_BYTES = 2 * 1024 * 1024
const port = Number(process.env.SYNBEAT_GATEWAY_PORT || '8443')
const upstream = new URL(process.env.SYNBEAT_GATEWAY_HUB_URL || 'http://host.docker.internal:8000')
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid SYNBEAT_GATEWAY_PORT')
if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username || upstream.password || upstream.pathname !== '/') {
  throw new Error('SYNBEAT_GATEWAY_HUB_URL must be an HTTP(S) origin')
}

const permittedRequestHeaders = [
  'authorization', 'x-api-key', 'content-type', 'accept', 'anthropic-version', 'anthropic-beta',
]
const permittedResponseHeaders = ['content-type', 'cache-control', 'retry-after', 'x-request-id']
const egress = process.env.SYNBEAT_SANDBOX_PUBLIC_NETWORK === 'true' ? createEgressHandlers({
  control: hubEgressControl(upstream), protectedHosts: [upstream.hostname,...String(process.env.SYNBEAT_EGRESS_DENIED_HOSTS || '').split(',').filter(Boolean)],
}) : undefined

const server = https.createServer({
  cert: readFileSync(process.env.SYNBEAT_GATEWAY_TLS_CERT || '/run/synbeat/tls.crt'),
  key: readFileSync(process.env.SYNBEAT_GATEWAY_TLS_KEY || '/run/synbeat/tls.key'),
}, (request, response) => {
  if (request.method === 'GET' && request.url === '/.well-known/synbeat-egress') {
    response.writeHead(egress ? 200 : 503,{'content-type':'application/json'}).end(JSON.stringify({egressProxyVersion:egress?1:0}))
    return
  }
  if (/^https?:\/\//i.test(request.url || '')) {
    if (egress) void egress.handleRequest(request,response)
    else response.writeHead(403).end()
    return
  }
  let path
  try {
    const parsed = new URL(request.url || '/', 'https://model-gateway.internal')
    path = parsed.pathname + parsed.search
    if (!parsed.pathname.startsWith(PREFIX)) throw new Error('outside model route')
  } catch {
    response.writeHead(404).end()
    return
  }
  const headers = {}
  for (const name of permittedRequestHeaders) {
    const value = request.headers[name]
    if (typeof value === 'string') headers[name] = value
  }
  const protocol = upstream.protocol === 'https:' ? https : http
  const outgoing = protocol.request({
    hostname: upstream.hostname,
    port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
    method: request.method,
    path,
    headers,
    timeout: 120_000,
  }, (incoming) => {
    const safeHeaders = {}
    for (const name of permittedResponseHeaders) {
      const value = incoming.headers[name]
      if (typeof value === 'string') safeHeaders[name] = value
    }
    response.writeHead(incoming.statusCode || 502, safeHeaders)
    incoming.pipe(response)
  })
  outgoing.on('timeout', () => outgoing.destroy(new Error('Hub timed out')))
  outgoing.on('error', () => { if (!response.headersSent) response.writeHead(502).end(); else response.destroy() })
  let received = 0
  request.on('data', (chunk) => {
    received += chunk.length
    if (received > MAX_REQUEST_BYTES) {
      request.unpipe(outgoing)
      outgoing.destroy()
      if (!response.headersSent) response.writeHead(413).end()
      else response.destroy()
    }
  })
  request.pipe(outgoing)
})
server.on('connect',(request,socket,head)=>{if(egress)void egress.handleConnect(request,socket,head);else socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')})
server.once('close',()=>egress?.close())

server.requestTimeout = 120_000
server.headersTimeout = 30_000
server.listen(port, '0.0.0.0', () => console.log(`SynBeat Model Gateway proxy listening on ${port}`))
