import { afterEach, expect, it, vi } from 'vitest'
import { connectHubEvents,connectDurableHubEvents } from './hubEvents.js'
import type { HubEventsRide,HubEventsRideListener } from './hubEventsRide.js'
import type { DesktopNetwork, DesktopSocket } from './desktopNetwork.js'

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

type Listener=HubEventsRideListener
/** A node channel's end of the feed, with the app's listener within reach of the test. */
function carriedRide(carried:boolean){
  const listeners:Listener[]=[];let on=carried
  const open=vi.fn(),ack=vi.fn(),stop=vi.fn()
  const ride:HubEventsRide={carried:()=>Boolean(on),open,ack,stop,
    listen(listener){listeners.push(listener);return ()=>{listeners.splice(listeners.indexOf(listener),1)}}}
  const tell=(send:(listener:Listener)=>void)=>{for(const listener of [...listeners])send(listener)}
  return {ride,open,ack,stop,listeners,tell,carry(value:boolean){on=value;tell(listener=>listener.state?.(value))}}
}
const texts=(onMessage:ReturnType<typeof vi.fn>)=>onMessage.mock.calls.map(call=>JSON.parse(call[0]).type)
const reconnected=JSON.stringify({type:'hub.reconnected'})

it('reads nothing over HTTP while the node channel carries the feed, acknowledges each page and resumes from its cursor when the channel drops',async()=>{
  vi.useFakeTimers()
  const fetcher=vi.fn(async(url:URL)=>Response.json({cursor:'20',items:[{cursor:'20',event:{type:'after.drop'}}],has_more:false}))
  const network={fetch:((url:URL)=>fetcher(url)) as typeof fetch}
  const r=carriedRide(true),onMessage=vi.fn(),controller=new AbortController()
  connectDurableHubEvents({network,origin:'https://hub.example',token:'fixture',signal:controller.signal,ride:r.ride,onMessage})
  await vi.advanceTimersByTimeAsync(0);await vi.advanceTimersByTimeAsync(5000)
  // Carried from the start: opened once with no cursor, and not one HTTP request.
  expect(r.open.mock.calls).toEqual([[undefined]])
  expect(fetcher).not.toHaveBeenCalled()
  r.tell(listener=>listener.page({cursor:'5',items:[{cursor:'5',event:{type:'first'}}],has_more:false}))
  expect(onMessage.mock.calls.map(call=>call[0])).toEqual([reconnected,JSON.stringify({type:'first'})])
  expect(r.ack.mock.calls).toEqual([['5']])
  r.tell(listener=>listener.page({cursor:'9',items:[{cursor:'8',event:{type:'a'}},{cursor:'9',event:{type:'b'}}],has_more:true}))
  expect(r.ack.mock.calls.at(-1)).toEqual(['9'])
  // The channel drops: HTTP takes over from the cursor reached and says so.
  r.carry(false)
  await vi.advanceTimersByTimeAsync(0)
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect((fetcher.mock.calls[0]![0] as URL).searchParams.get('after')).toBe('9')
  expect(texts(onMessage)).toEqual(['hub.reconnected','first','a','b','hub.reconnected','after.drop'])
  // Back on the channel: opened from the cursor the page over HTTP reached.
  r.carry(true)
  expect(r.open.mock.calls.at(-1)).toEqual(['20'])
})

it('starts again from what is committed when the Hub rejects the saved cursor, and keeps the cursor when the Hub only lost the feed',async()=>{
  vi.useFakeTimers()
  const r=carriedRide(true),onMessage=vi.fn(),controller=new AbortController()
  const network={fetch:vi.fn()} as unknown as Pick<DesktopNetwork,'fetch'>
  connectDurableHubEvents({network,origin:'https://hub.example',token:'fixture',signal:controller.signal,ride:r.ride,onMessage})
  await vi.advanceTimersByTimeAsync(0)
  r.tell(listener=>listener.page({cursor:'5',items:[],has_more:false}))
  r.tell(listener=>listener.reset('stalled'))
  expect(r.open.mock.calls.at(-1)).toEqual(['5'])
  r.tell(listener=>listener.reset('cursor'))
  expect(r.open.mock.calls.at(-1)).toEqual([undefined])
})

it('does not acknowledge a page it cannot trust, forwards nothing from it and starts again from what is committed',async()=>{
  vi.useFakeTimers()
  const r=carriedRide(true),onMessage=vi.fn(),controller=new AbortController()
  const network={fetch:vi.fn()} as unknown as Pick<DesktopNetwork,'fetch'>
  connectDurableHubEvents({network,origin:'https://hub.example',token:'fixture',signal:controller.signal,ride:r.ride,onMessage})
  await vi.advanceTimersByTimeAsync(0)
  // Two events claim the same position: one of them is not what the Hub committed.
  r.tell(listener=>listener.page({cursor:'5',items:[{cursor:'5',event:{type:'a'}},{cursor:'5',event:{type:'b'}}],has_more:false}))
  expect(r.ack).not.toHaveBeenCalled()
  expect(onMessage).not.toHaveBeenCalled()
  expect(r.open.mock.calls.at(-1)).toEqual([undefined])
})

it('drops an HTTP response that lands after the channel took over, so no event arrives twice',async()=>{
  vi.useFakeTimers()
  let land!:(response:Response)=>void
  const fetcher=vi.fn((_url:URL)=>new Promise<Response>(resolve=>{land=resolve}))
  const network={fetch:((url:URL)=>fetcher(url)) as typeof fetch}
  const r=carriedRide(false),onMessage=vi.fn(),controller=new AbortController()
  connectDurableHubEvents({network,origin:'https://hub.example',token:'fixture',signal:controller.signal,ride:r.ride,onMessage})
  await vi.advanceTimersByTimeAsync(0)
  // One HTTP request is out when the channel takes over.
  r.carry(true)
  expect(r.open.mock.calls).toEqual([[undefined]])
  land(Response.json({cursor:'7',items:[{cursor:'7',event:{type:'late'}}],has_more:false}))
  await vi.advanceTimersByTimeAsync(0)
  expect(onMessage).not.toHaveBeenCalled()
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('sends the open again when the Hub does not answer it, and stops asking once it does',async()=>{
  vi.useFakeTimers()
  const r=carriedRide(true),onMessage=vi.fn(),controller=new AbortController()
  const network={fetch:vi.fn()} as unknown as Pick<DesktopNetwork,'fetch'>
  connectDurableHubEvents({network,origin:'https://hub.example',token:'fixture',signal:controller.signal,ride:r.ride,onMessage})
  await vi.advanceTimersByTimeAsync(0)
  expect(r.open).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(15000)
  expect(r.open).toHaveBeenCalledTimes(2)
  // The Hub answers an open with a page at once, here an empty one.
  r.tell(listener=>listener.page({cursor:'3',items:[],has_more:false}))
  await vi.advanceTimersByTimeAsync(120000)
  // A quiet feed is a healthy one: nothing else is sent.
  expect(r.open).toHaveBeenCalledTimes(2)
  expect(network.fetch).not.toHaveBeenCalled()
})

it('keeps reading over HTTP while the channel does not carry the feed, and ends the feed on the channel when the session ends',async()=>{
  vi.useFakeTimers()
  const fetcher=vi.fn(async(url:URL)=>Response.json({cursor:'4',items:[],has_more:false}))
  const network={fetch:((url:URL)=>fetcher(url)) as typeof fetch}
  const r=carriedRide(false),onMessage=vi.fn(),controller=new AbortController()
  connectDurableHubEvents({network,origin:'https://hub.example',token:'fixture',signal:controller.signal,ride:r.ride,onMessage})
  await vi.advanceTimersByTimeAsync(0);await vi.advanceTimersByTimeAsync(1000)
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(r.open).not.toHaveBeenCalled()
  controller.abort()
  expect(r.stop).toHaveBeenCalledTimes(1)
  expect(r.listeners).toHaveLength(0)
})
