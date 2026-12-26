import { BlockList, isIP } from 'node:net'

export type ProxyRoute = { mode: 'direct' | 'system' } | {
  mode: 'fixed_servers'; server: string; username?: string; password?: string
}
const privateAddresses = new BlockList()
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10]] as const) privateAddresses.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) privateAddresses.addSubnet(address, prefix, 'ipv6')

function hostName(value: string) { return value.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '') }
export function privateAddress(value: string): boolean {
  const host = hostName(value), family = isIP(host)
  return Boolean(family && privateAddresses.check(host, family === 6 ? 'ipv6' : 'ipv4'))
}
export function localDestination(value: string): boolean {
  const host = hostName(value)
  if (isIP(host)) return privateAddress(host)
  return !host.includes('.') || ['localhost', 'local', 'localdomain', 'lan', 'internal', 'home.arpa', 'ts.net'].some(suffix => host === suffix || host.endsWith(`.${suffix}`))
}

/** NO_PROXY applies independently of whether an environment proxy is configured. */
export function matchesNoProxy(url: URL, rules: string): boolean {
  const host = hostName(url.hostname), port = url.port || (['https:', 'wss:'].includes(url.protocol) ? '443' : '80')
  return rules.split(/[,\s]+/).some(raw => {
    if (!raw) return false
    if (raw === '*') return true
    if (raw.includes('/')) {
      const [address, bits, extra] = raw.split('/'), family = isIP(hostName(address))
      if (!family || !isIP(host) || extra !== undefined || !/^\d+$/.test(bits || '') || Number(bits) > (family === 6 ? 128 : 32)) return false
      const subnet = new BlockList()
      subnet.addSubnet(hostName(address), Number(bits), family === 6 ? 'ipv6' : 'ipv4')
      return subnet.check(host, isIP(host) === 6 ? 'ipv6' : 'ipv4')
    }
    let name = raw, rulePort: string | undefined
    const bracketed = raw.match(/^\[([^\]]+)\](?::(\d+))?$/)
    if (bracketed) { name = bracketed[1]; rulePort = bracketed[2] }
    else if (raw.split(':').length === 2) [name, rulePort] = raw.split(':')
    if (rulePort && rulePort !== port) return false
    name = hostName(name).replace(/^\*?\./, '')
    return Boolean(name && (host === name || (!isIP(host) && !isIP(name) && host.endsWith(`.${name}`))))
  })
}

type NativeProvider='codex'|'claude-code'
export const nativeProxyOrigins=(kind:NativeProvider='codex')=>kind==='claude-code'
  ?['https://claude.ai','https://api.anthropic.com']:['https://chatgpt.com','https://api.openai.com']

/** A CLI can only express a single HTTPS proxy. Adopt a simple system
 * loopback proxy only if both provider origins use it and no override exists. */
export function nativeLocalProxy(env: NodeJS.ProcessEnv, chat: string, api: string, kind:NativeProvider='codex') {
  if (['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY'].some(name=>environmentValue(env,name)) || chat!==api) return
  const excluded=environmentValue(env,'NO_PROXY')
  if (nativeProxyOrigins(kind).some(url=>matchesNoProxy(new URL(url),excluded)))return
  const match=/^PROXY (127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/i.exec(chat)
  if(!match||Number(match[2])>65535)return
  return 'http://'+match[1]+':'+match[2]
}

function environmentValue(env: NodeJS.ProcessEnv, name: string) { return (env[name] || '').trim() || (env[name.toLowerCase()] || '').trim() }
export function environmentProxy(env: NodeJS.ProcessEnv, protocol: string): ProxyRoute | undefined {
  const value = environmentValue(env, ['https:', 'wss:'].includes(protocol) ? 'HTTPS_PROXY' : 'HTTP_PROXY') || environmentValue(env, 'ALL_PROXY')
  if (!value) return undefined
  try {
    const url = new URL(value.includes('://') ? value : `http://${value}`)
    if (!['http:', 'https:', 'socks4:', 'socks5:', 'socks5h:'].includes(url.protocol) || !url.hostname || url.pathname && url.pathname !== '/' || url.search || url.hash) throw new Error()
    const username = decodeURIComponent(url.username), password = decodeURIComponent(url.password)
    if (url.protocol.startsWith('socks') && (username || password)) throw new Error()
    if (url.protocol === 'socks5h:') url.protocol = 'socks5:'
    url.username = ''; url.password = ''
    return { mode: 'fixed_servers', server: `${url.protocol}//${url.host}`, ...(username || password ? { username, password } : {}) }
  } catch {
    // Never include a proxy URL, which may contain a password, in an error/log.
    throw new Error('代理配置无效：请使用 HTTP/HTTPS 代理地址，或不含账号密码的 SOCKS4/SOCKS5 地址。')
  }
}

export function abortable<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export class DesktopProxyPolicy {
  private readonly addresses = new Map<string, { expires: number; value: Promise<string[]> }>()
  private readonly env: NodeJS.ProcessEnv
  constructor(env: NodeJS.ProcessEnv, private readonly lookup: (host: string) => Promise<string[]>, private readonly dnsTimeoutMs = 1500) {
    this.env = { ...env }
  }
  private resolve(host: string): Promise<string[]> {
    const cached = this.addresses.get(host)
    if (cached && cached.expires > Date.now()) return cached.value
    // A proxy may provide DNS for a public host that the local resolver cannot see.
    // Bound this private-network check; failure still uses the configured proxy.
    const value = new Promise<string[]>(resolve => {
      const timer = setTimeout(() => resolve([]), this.dnsTimeoutMs)
      void this.lookup(host).then(resolve, () => resolve([])).finally(() => clearTimeout(timer))
    })
    if (this.addresses.size >= 256) this.addresses.delete(this.addresses.keys().next().value!)
    this.addresses.set(host, { expires: Date.now() + 30_000, value })
    return value
  }
  async select(url: URL, signal?: AbortSignal | null): Promise<ProxyRoute> {
    signal?.throwIfAborted()
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password) throw new Error('Unsupported desktop network URL.')
    if (localDestination(url.hostname) || matchesNoProxy(url, environmentValue(this.env, 'NO_PROXY'))) return { mode: 'direct' }
    if (!isIP(hostName(url.hostname)) && (await abortable(this.resolve(hostName(url.hostname)), signal)).some(privateAddress)) return { mode: 'direct' }
    signal?.throwIfAborted()
    return environmentProxy(this.env, url.protocol) || { mode: 'system' }
  }
}
