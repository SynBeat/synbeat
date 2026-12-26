import { net, session, type Session } from 'electron'
import { randomUUID } from 'node:crypto'
import { abortable, nativeLocalProxy, nativeProxyOrigins, DesktopProxyPolicy, type ProxyRoute } from './proxyPolicy.js'
import { chromiumFetch } from './chromiumFetch.js'

export type DesktopSocket = Pick<Electron.WebSocket, 'close' | 'onmessage' | 'onerror' | 'onclose'>
export interface DesktopNetwork {
  fetchUpdate?: typeof fetch
  nativeProxy?(kind?:'codex'|'claude-code'): Promise<string|undefined>
  fetch: typeof fetch
  openWebSocket(url: URL, signal: AbortSignal): Promise<DesktopSocket>
  dispose(): Promise<void>
}

function networkSession(partition: string): Session {
  const target = session.fromPartition(partition, { cache: false })
  target.setSpellCheckerEnabled(false)
  target.setSpellCheckerLanguages([])
  // These dedicated sessions never accept/send Hub cookies; bearer tokens remain explicit.
  target.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = Object.fromEntries(Object.entries(details.requestHeaders).filter(([name]) => name.toLowerCase() !== 'cookie'))
    callback({ requestHeaders })
  })
  target.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = Object.fromEntries(Object.entries(details.responseHeaders || {}).filter(([name]) => name.toLowerCase() !== 'set-cookie'))
    callback({ responseHeaders })
  })
  return target
}

/** Main-only Chromium sessions, separate from the renderer's restricted session. */
export async function createDesktopNetwork(options: { env?: NodeJS.ProcessEnv; partition?: string; dnsTimeoutMs?: number } = {}): Promise<DesktopNetwork> {
  const partition = options.partition || `synbeat-network-${randomUUID()}`
  const direct = networkSession(`${partition}-direct`)
  const system = networkSession(`${partition}-system`)
  await Promise.all([direct.setProxy({ mode: 'direct' }), system.setProxy({ mode: 'system' })])
  const policy = new DesktopProxyPolicy(options.env || process.env, async host => (await direct.resolveHost(host)).endpoints.map(endpoint => endpoint.address), options.dnsTimeoutMs)
  const sessions = new Map<string, Promise<Session>>()
  let disposed = false

  async function select(url: URL, signal?: AbortSignal | null): Promise<{ target: Session; proxy?: Extract<ProxyRoute, { mode: 'fixed_servers' }> }> {
    if (disposed) throw new Error('Desktop network is closed.')
    const route = await policy.select(url, signal)
    if (disposed) throw new Error('Desktop network is closed.')
    if (route.mode !== 'fixed_servers') return { target: route.mode === 'direct' ? direct : system }
    const key = JSON.stringify(route)
    let pending = sessions.get(key)
    if (!pending) {
      const target = networkSession(`${partition}-proxy-${sessions.size}`)
      pending = target.setProxy({ mode: 'fixed_servers', proxyRules: route.server }).then(() => target)
      sessions.set(key, pending)
    }
    const target = await abortable(pending, signal)
    if (disposed) throw new Error('Desktop network is closed.')
    return { target, proxy: route }
  }
  return {
    async fetchUpdate(input, init) {
      const source = new Request(input, init)
      const url = new URL(source.url)
      if (url.protocol !== 'https:' || source.method !== 'GET' || source.redirect !== 'manual') throw Error('Invalid update request')
      const {target, proxy} = await select(url, source.signal)
      const headers = new Headers()
      const range = source.headers.get('Range')
      if (range) headers.set('Range',range)
      return chromiumFetch(target, url, {headers, signal:source.signal, credentials:'omit', redirect:'manual'}, proxy, true)
    },
    async nativeProxy(kind){
      const [chat,api]=await Promise.all(nativeProxyOrigins(kind).map(url=>system.resolveProxy(url)))
      return nativeLocalProxy(options.env||process.env,chat,api,kind)
    },
    fetch: async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const signal = init?.signal || (input instanceof Request ? input.signal : undefined)
      const { target, proxy } = await select(url, signal)
      signal?.throwIfAborted()
      return chromiumFetch(target, input, init, proxy)
    },
    async openWebSocket(url, signal) {
      const { target, proxy } = await select(url, signal)
      // Native WebSocket can reuse Chromium's proxy auth cache but has no login
      // callback of its own. Authenticate in the SAME session before upgrading,
      // including reconnects after the proxy restarts. Never send the Hub token.
      if (proxy?.username !== undefined) {
        const probe = new URL('/api/hub/health', url)
        probe.protocol = probe.protocol === 'wss:' ? 'https:' : 'http:'
        const response = await chromiumFetch(target, probe, { method: 'HEAD', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }, proxy)
        if (response.status === 407) throw new Error('代理认证失败。')
      }
      signal.throwIfAborted()
      if (disposed) throw new Error('Desktop network is closed.')
      const socket = new net.WebSocket(url.href, { session: target, useSessionCookies: false })
      const abort = () => socket.close()
      const timeout = setTimeout(abort, 15_000)
      socket.addEventListener('open', () => clearTimeout(timeout), { once: true })
      socket.addEventListener('close', () => { clearTimeout(timeout); signal.removeEventListener('abort', abort) }, { once: true })
      signal.addEventListener('abort', abort, { once: true })
      return socket
    },
    async dispose() {
      disposed = true
      const resolved = await Promise.allSettled(sessions.values())
      await Promise.allSettled([direct, system, ...resolved.flatMap(value => value.status === 'fulfilled' ? [value.value] : [])].map(target => target.closeAllConnections()))
    },
  }
}
