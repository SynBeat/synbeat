import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopProxyPolicy, environmentProxy, localDestination, matchesNoProxy, nativeLocalProxy, nativeProxyOrigins } from './proxyPolicy.js'

it('only adopts a uniform loopback HTTP proxy without overriding user settings',()=>{
  const route='PROXY 127.0.0.1:7890'
  expect(nativeLocalProxy({},route,route)).toBe('http://127.0.0.1:7890')
  for(const other of ['DIRECT','PROXY example.com:8888','PROXY localhost:99999','SOCKS5 localhost:1080',route+'; DIRECT']){
    expect(nativeLocalProxy({},other,other)).toBeUndefined()
    expect(nativeLocalProxy({},route,other)).toBeUndefined()
  }
  for(const env of [{ALL_PROXY:'socks5://localhost:3000'},{NO_PROXY:'chatgpt.com'},{https_proxy:'http://localhost:9000'}])
    expect(nativeLocalProxy(env,route,route)).toBeUndefined()
})

afterEach(() => vi.useRealTimers())
const publicUrl = new URL('https://hub.example.com/api/hub/health')

describe('desktop network routing', () => {
  it.each(['localhost', 'LOOP.localhost.', '127.12.3.4', '0.0.0.0', '10.2.3.4', '172.16.0.1', '172.31.255.254', '192.168.5.6', '169.254.4.5', '100.64.0.1', '100.127.255.254', '[::1]', '[::ffff:192.168.1.2]', '[fd7a:115c:a1e0::1]', '[fe80::1234]', 'server', 'server.local', 'server.lan', 'server.internal', 'server.home.arpa', 'machine.tail123.ts.net'])('always bypasses proxies for %s', async host => {
    const lookup = vi.fn()
    const policy = new DesktopProxyPolicy({ HTTPS_PROXY: 'http://proxy.example:7890' }, lookup)
    expect(await policy.select(new URL(`https://${host}`))).toEqual({ mode: 'direct' })
    expect(lookup).not.toHaveBeenCalled()
  })
  it.each(['172.15.0.1', '172.32.0.1', '100.63.255.255', '100.128.0.1', '192.169.0.1', '2001:4860:4860::8888', 'example.ts.net.evil.com', 'notlocalhost.com'])('does not mistake %s for an internal address', host => {
    expect(localDestination(host)).toBe(false)
  })
  it('honors environment proxies before the system, including lowercase and WS equivalents', async () => {
    const policy = new DesktopProxyPolicy({ HTTPS_PROXY: 'http://preferred:7890', https_proxy: 'http://lower:7891', HTTP_PROXY: 'http://plain:8080', ALL_PROXY: 'socks5://fallback:1080' }, async () => [])
    for (const protocol of ['https:', 'wss:']) expect(await policy.select(new URL(`${protocol}//public.example`))).toMatchObject({ server: 'http://preferred:7890' })
    for (const protocol of ['http:', 'ws:']) expect(await policy.select(new URL(`${protocol}//public.example`))).toMatchObject({ server: 'http://plain:8080' })
    expect(environmentProxy({ https_proxy: 'localhost:7890' }, 'https:')).toMatchObject({ server: 'http://localhost:7890' })
    expect(environmentProxy({ HTTPS_PROXY: '  ', https_proxy: 'localhost:7890' }, 'https:')).toMatchObject({ server: 'http://localhost:7890' })
    expect(environmentProxy({ ALL_PROXY: 'socks5h://localhost:1080' }, 'wss:')).toMatchObject({ server: 'socks5://localhost:1080' })
  })
  it.each([
    ['https://a.example.com', 'example.com', true], ['https://example.com', '.example.com', true],
    ['wss://a.example.com', '*.example.com:443', true], ['https://a.example.com:8443', 'example.com:443', false],
    ['https://notexample.com', 'example.com', false], ['https://example.com.evil', 'example.com', false],
    ['https://example.com', '*', true], ['https://[2001:db8::1]:8443', '[2001:db8::1]:8443', true],
    ['https://203.0.113.2', '203.0.113.0/24', true], ['https://[2001:db8::1]', '2001:db8::/32', true],
    ['https://203.0.113.2', '203.0.113.0/99', false],
  ])('matches NO_PROXY %s against %s', (url, rules, expected) => expect(matchesNoProxy(new URL(url), rules)).toBe(expected))
  it('applies NO_PROXY to system/PAC even without an environment proxy', async () => {
    const lookup = vi.fn()
    expect(await new DesktopProxyPolicy({ NO_PROXY: '.example.com' }, lookup).select(publicUrl)).toEqual({ mode: 'direct' })
    expect(lookup).not.toHaveBeenCalled()
    expect(await new DesktopProxyPolicy({}, async () => []).select(publicUrl)).toEqual({ mode: 'system' })
  })
  it('bypasses split-DNS private hosts and caches bounded lookups', async () => {
    vi.useFakeTimers()
    const lookup = vi.fn(async () => ['192.168.0.12'])
    const policy = new DesktopProxyPolicy({ HTTPS_PROXY: 'http://proxy:7890' }, lookup)
    expect(await policy.select(publicUrl)).toEqual({ mode: 'direct' })
    expect(await policy.select(publicUrl)).toEqual({ mode: 'direct' })
    expect(lookup).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(30_001)
    await policy.select(publicUrl)
    expect(lookup).toHaveBeenCalledTimes(2)
  })
  it('does not block remote DNS behind a proxy and allows cancellation during DNS', async () => {
    vi.useFakeTimers()
    const policy = new DesktopProxyPolicy({ HTTPS_PROXY: 'http://proxy:7890' }, () => new Promise(() => undefined), 100)
    const selected = policy.select(publicUrl)
    await vi.advanceTimersByTimeAsync(100)
    expect(await selected).toMatchObject({ mode: 'fixed_servers' })
    const controller = new AbortController()
    const pending = policy.select(new URL('https://another.example'), controller.signal)
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort(); await rejected
    await vi.advanceTimersByTimeAsync(100)
  })
  it('keeps proxy passwords out of rules/errors and rejects invalid configuration instead of falling back', async () => {
    expect(environmentProxy({ HTTPS_PROXY: 'http://user:p%40ss@proxy:7890' }, 'https:')).toEqual({ mode: 'fixed_servers', server: 'http://proxy:7890', username: 'user', password: 'p@ss' })
    const policy = new DesktopProxyPolicy({ HTTPS_PROXY: 'ftp://user:secret@proxy:7890' }, async () => [])
    await expect(policy.select(publicUrl)).rejects.toThrow('代理配置无效')
    await expect(policy.select(publicUrl)).rejects.not.toThrow('secret')
    expect(() => environmentProxy({ HTTPS_PROXY: 'socks5://user:secret@proxy:1080' }, 'https:')).toThrow('代理配置无效')
    expect(await policy.select(new URL('http://localhost:8000'))).toEqual({ mode: 'direct' })
  })
})

it('selects a system proxy per provider and respects explicit proxies and exclusions',()=>{
  const route='PROXY localhost:8090'
  expect(nativeProxyOrigins('claude-code')).toEqual(['https://claude.ai','https://api.anthropic.com'])
  expect(nativeLocalProxy({NO_PROXY:'.openai.com'},route,route,'claude-code')).toBe('http://localhost:8090')
  for(const environment of [{NO_PROXY:'api.anthropic.com'},{no_proxy:'claude.ai'},{ALL_PROXY:'http://localhost:9000'}])
    expect(nativeLocalProxy(environment,route,route,'claude-code')).toBeUndefined()
  expect(nativeLocalProxy({},route,'DIRECT','claude-code')).toBeUndefined()
})
