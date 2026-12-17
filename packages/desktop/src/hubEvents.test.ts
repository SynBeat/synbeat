import { afterEach, expect, it, vi } from 'vitest'
import { connectHubEvents,connectDurableHubEvents } from './hubEvents.js'
import type { DesktopSocket } from './desktopNetwork.js'

afterEach(() => vi.useRealTimers())
const url = new URL('wss://hub.example/api/hub/ws/global?token=fixture')
function socket(): DesktopSocket { return { close: vi.fn(), onmessage: null, onerror: null, onclose: null } }
const tick = async () => { await Promise.resolve(); await Promise.resolve() }

it('replays SQL event pages after transient failure, preserves large cursors and stops on revocation',async()=>{
  vi.useFakeTimers()
  const calls:URL[]=[],onMessage=vi.fn(),controller=new AbortController()
  const fetcher=vi.fn().mockResolvedValueOnce(Response.json({cursor:'9007199254740993',items:[],has_more:false}))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({cursor:'9007199254740994',items:[{cursor:'9007199254740994',event:{type:'approval.changed'}}],has_more:false}))
    .mockResolvedValueOnce(new Response(null,{status:403}))
  const network={fetch:((url:URL,init:RequestInit)=>{calls.push(url);expect(init.headers).toEqual({Authorization:'Bearer fixture'});return fetcher()}) as typeof fetch}
  connectDurableHubEvents({network,origin:'https://hub.example',token:'fixture',signal:controller.signal,onMessage})
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(1000)
  await vi.advanceTimersByTimeAsync(5000)
  expect(calls[2].searchParams.get('after')).toBe('9007199254740993')
  expect(onMessage).toHaveBeenCalledWith(JSON.stringify({type:'approval.changed'}))
  expect(calls.every(u=>!u.href.includes('fixture'))).toBe(true)
  await vi.advanceTimersByTimeAsync(1000);await vi.advanceTimersByTimeAsync(30000)
  expect(fetcher).toHaveBeenCalledTimes(4)
})

it('discards a SQL event response that completes after logout',async()=>{
  let resolve!:(r:Response)=>void
  const onMessage=vi.fn(),controller=new AbortController(),network={fetch:(()=>new Promise<Response>(done=>{resolve=done})) as typeof fetch}
  connectDurableHubEvents({network,origin:'https://hub.example',token:'fixture',signal:controller.signal,onMessage})
  controller.abort();resolve(Response.json({cursor:'1',items:[{cursor:'1',event:{type:'approval.changed'}}],has_more:false}))
  await tick();expect(onMessage).not.toHaveBeenCalled()
})

it('reconnects after a network failure and rejects old events after logout', async () => {
  vi.useFakeTimers()
  const first = socket(), second = socket(), onMessage = vi.fn(), controller = new AbortController()
  const network = { openWebSocket: vi.fn().mockRejectedValueOnce(new Error('proxy offline')).mockResolvedValueOnce(first).mockResolvedValueOnce(second) }
  connectHubEvents({ network, url, signal: controller.signal, onMessage })
  await tick(); await vi.advanceTimersByTimeAsync(5000)
  first.onmessage!({ data: 'one' }); expect(onMessage).toHaveBeenCalledWith('one')
  first.onclose!(); await vi.advanceTimersByTimeAsync(5000)
  const lateMessage = second.onmessage!
  controller.abort()
  lateMessage({ data: 'stale' })
  expect(second.close).toHaveBeenCalled()
  expect(onMessage).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(network.openWebSocket).toHaveBeenCalledTimes(3)
})

it('closes a handshake that finishes after logout', async () => {
  let resolve!: (socket: DesktopSocket) => void
  const controller = new AbortController(), stale = socket()
  const network = { openWebSocket: () => new Promise<DesktopSocket>(done => { resolve = done }) }
  connectHubEvents({ network, url, signal: controller.signal, onMessage: vi.fn() })
  controller.abort(); resolve(stale); await tick()
  expect(stale.close).toHaveBeenCalledOnce()
  expect(stale.onmessage).toBeNull()
})

it('enforces the event byte limit before forwarding data to the renderer', async () => {
  const current = socket(), onMessage = vi.fn()
  const stop = connectHubEvents({ network: { openWebSocket: async () => current }, url, signal: new AbortController().signal, onMessage })
  await tick()
  current.onmessage!({ data: '中'.repeat(90_000) })
  expect(onMessage).not.toHaveBeenCalled()
  expect(current.close).toHaveBeenCalledWith(4009, 'Invalid event payload')
  stop()
})
