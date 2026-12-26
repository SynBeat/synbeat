import { net, type AuthInfo, type Session } from 'electron'
import { Readable, Writable } from 'node:stream'
import type { ProxyRoute } from './proxyPolicy.js'

type AuthenticatedProxy = Extract<ProxyRoute, { mode: 'fixed_servers' }>
export function matchesProxyChallenge(proxy: AuthenticatedProxy, auth: AuthInfo): boolean {
  const endpoint = new URL(proxy.server)
  return auth.isProxy && endpoint.hostname.replace(/^\[|\]$/g, '') === auth.host.replace(/^\[|\]$/g, '') && Number(endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80)) === auth.port
}

/** Fetch-shaped Chromium transport with per-request proxy authentication.
 * Session.fetch does not expose ClientRequest's login callback on Windows/macOS.
 */
export async function chromiumFetch(target: Session, input: Parameters<typeof fetch>[0], init?: RequestInit, proxy?: AuthenticatedProxy, update = false): Promise<Response> {
  const source = new Request(input, init)
  source.signal.throwIfAborted()
  const headers = Object.fromEntries([...source.headers].filter(([name]) => !['cookie', 'proxy-authorization'].includes(name)))
  const request = net.request({ session: target, url: source.url, method: source.method, headers, redirect: update ? 'manual' : 'error', useSessionCookies: false, cache: 'no-store', bypassCustomProtocolHandlers: true })
  return new Promise<Response>((resolve, reject) => {
    let response: Readable | undefined
    let failed = false, authenticated = false
    const fail = (error: Error) => {
      if (failed) return
      failed = true
      source.signal.removeEventListener('abort', abort)
      reject(error)
      response?.destroy(error)
      request.abort()
    }
    const abort = () => fail(source.signal.reason)
    source.signal.addEventListener('abort', abort, { once: true })
    // ClientRequest is a Writable: its close event can mean only that the upload
    // ended. Keep cancellation alive until the response stream itself closes.
    request.on('error', fail)
    // Electron session.fetch cancels manual redirects. Surface just the next
    // location so the updater validates HTTPS and resolves the proxy anew.
    if (update) request.on('redirect', (status, _method, location) => {
      source.signal.removeEventListener('abort', abort)
      try { resolve(new Response(null, {status, headers: {location}})) }
      catch { reject(new Error('Invalid update redirect')) }
      request.abort()
    })
    request.on('login', (auth, callback) => {
      if (!authenticated && proxy?.username !== undefined && matchesProxyChallenge(proxy, auth)) {
        authenticated = true
        callback(proxy.username, proxy.password)
      } else callback()
    })
    request.on('response', incoming => {
      response = incoming as unknown as Readable
      response.once('close', () => {
        source.signal.removeEventListener('abort', abort)
        if (!response!.readableEnded) request.abort()
      })
      incoming.on('error', fail)
      incoming.on('aborted', () => fail(new Error('Hub response was interrupted.')))
      if (failed) { response.destroy(); return }
      try {
        const headers = new Headers()
        for (const [name, values] of Object.entries(incoming.headers)) {
          if (name.toLowerCase() === 'set-cookie') continue
          for (const value of Array.isArray(values) ? values : [values]) headers.append(name, value)
        }
        const empty = source.method === 'HEAD' || [204, 205, 304].includes(incoming.statusCode)
        const body = empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>
        resolve(new Response(body, { status: incoming.statusCode, statusText: incoming.statusMessage, headers }))
        if (empty) response.resume()
      } catch (error) { fail(error as Error) }
    })
    if (source.body) void source.body.pipeTo(Writable.toWeb(request as unknown as Writable), { signal: source.signal }).catch(fail)
    else request.end()
  })
}
