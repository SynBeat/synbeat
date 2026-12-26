import type { DesktopNetwork, DesktopSocket } from './desktopNetwork.js'
import type { HubEventsRide } from './hubEventsRide.js'

/** The account's event feed, shared with Web SSE. No token in the URL, no
 * unbounded response stream in the Electron bridge, and no lost events on
 * reconnect. While the session's node channel can carry the feed, the Hub pushes
 * its pages there; otherwise they are read over HTTP on a cursor. */
export function connectDurableHubEvents(input:{network:Pick<DesktopNetwork,'fetch'>;origin:string;token:string;signal:AbortSignal;onMessage(text:string):void;pollMs?:number;
  /** The node channel of this session, when the app has one. */
  ride?:HubEventsRide}){
  const lifetime=new AbortController(),signal=AbortSignal.any([input.signal,lifetime.signal])
  let timer:ReturnType<typeof setTimeout>|undefined,cursor:string|undefined,reconcile=true
  // True while the Hub pushes pages over the node channel.
  let ridden=false,probe:ReturnType<typeof setTimeout>|undefined
  const valid=(v:unknown):v is string=>typeof v==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(v)&&BigInt(v)<=9223372036854775807n
  /** Checks a page, announces a pending reconnect, forwards its events and moves the cursor. */
  const deliver=(page:any)=>{
    if(!valid(page.cursor)||!Array.isArray(page.items)||page.items.length>100||typeof page.has_more!=='boolean')throw new Error('Invalid event page')
    let previous=cursor
    for(const item of page.items){
      if(!valid(item.cursor)||previous!==undefined&&BigInt(item.cursor)<=BigInt(previous)||BigInt(item.cursor)>BigInt(page.cursor)
        ||!item.event||typeof item.event!=='object'||Array.isArray(item.event)||typeof item.event.type!=='string')throw new Error('Invalid event item')
      previous=item.cursor
    }
    if(cursor!==undefined&&BigInt(page.cursor)<BigInt(cursor))throw new Error('Event cursor moved backwards')
    if(reconcile){input.onMessage(JSON.stringify({type:'hub.reconnected'}));reconcile=false}
    for(const item of page.items){if(signal.aborted)return;input.onMessage(JSON.stringify(item.event))}
    cursor=page.cursor
    return page.has_more
  }
  // The Hub answers an open with a page at once, even an empty one. None within
  // this time means the open did not take, and it is sent again.
  const PROBE_MS=15_000
  const open=()=>{
    input.ride!.open(cursor)
    clearTimeout(probe);probe=setTimeout(()=>{if(ridden&&!signal.aborted)open()},PROBE_MS)
  }
  const unlisten=input.ride?.listen({
    state(carried){
      if(signal.aborted)return
      clearTimeout(timer);timer=undefined
      if(carried){
        // The Hub pushes from here on. The next page also announces the reconnect.
        ridden=true;reconcile=true;open()
      }else{
        // The channel dropped: go back to reading over HTTP, from the cursor reached.
        ridden=false;reconcile=true;clearTimeout(probe);probe=undefined
        void poll()
      }
    },
    page(page){
      if(signal.aborted||!ridden)return
      clearTimeout(probe);probe=undefined
      try{
        deliver(page)
        // Only a page that was handled is acknowledged, so the Hub never moves past one that was not.
        input.ride!.ack((page as {cursor:string}).cursor)
      }catch{
        // A page that cannot be trusted is not acknowledged. Start again from what is committed now.
        cursor=undefined;reconcile=true;open()
      }
    },
    reset(reason){
      if(signal.aborted||!ridden)return
      if(reason==='cursor')cursor=undefined
      reconcile=true;open()
    },
  })
  const poll=async()=>{
    let delay=input.pollMs??1000
    try{
      if(ridden)return
      const url=new URL('/api/hub/events',input.origin);if(cursor!==undefined)url.searchParams.set('after',cursor)
      const response=await input.network.fetch(url,{signal,cache:'no-store',redirect:'error',headers:{Authorization:'Bearer '+input.token}})
      // The channel took over while this request was out. Its pages start from the cursor this one would have moved,
      // so applying both would deliver the same events twice.
      if(signal.aborted||ridden){await response.body?.cancel();return}
      if(response.status===401||response.status===403){await response.body?.cancel();lifetime.abort();return}
      if(response.status===409){await response.body?.cancel();cursor=undefined;reconcile=true;return}
      if(!response.ok){await response.body?.cancel();throw new Error('Event feed unavailable')}
      const reader=response.body?.getReader();if(!reader)throw new Error('Empty event feed')
      let text='',bytes=0;const decoder=new TextDecoder()
      try{while(true){const chunk=await reader.read();if(chunk.done)break;bytes+=chunk.value.byteLength
        if(bytes>2*1024*1024)throw new Error('Event page too large')
        text+=decoder.decode(chunk.value,{stream:true})
      }text+=decoder.decode()}finally{await reader.cancel().catch(()=>{});reader.releaseLock()}
      const page=JSON.parse(text)
      if(signal.aborted)return
      if(deliver(page))delay=25
    }catch{reconcile=true;delay=5000}
    finally{if(!signal.aborted&&!ridden){clearTimeout(timer);timer=setTimeout(()=>void poll(),delay)}}
  }
  signal.addEventListener('abort',()=>{clearTimeout(timer);clearTimeout(probe);unlisten?.();input.ride?.stop()},{once:true})
  if(signal.aborted)return ()=>lifetime.abort()
  if(input.ride?.carried()){ridden=true;reconcile=true;open()}
  else void poll()
  return ()=>lifetime.abort()
}

/** One authenticated event connection; stale handshakes cannot revive a logged-out session. */
export function connectHubEvents(input: { network: Pick<DesktopNetwork, 'openWebSocket'>; url: URL; signal: AbortSignal; onMessage(text: string): void; reconnectMs?: number }) {
  const lifetime = new AbortController()
  const signal = AbortSignal.any([input.signal, lifetime.signal])
  let socket: DesktopSocket | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  const schedule = () => { if (!signal.aborted) retry = setTimeout(() => void connect(), input.reconnectMs ?? 5000) }
  const connect = async () => {
    if (signal.aborted) return
    let current: DesktopSocket
    try { current = await input.network.openWebSocket(input.url, signal) }
    catch { schedule(); return }
    if (signal.aborted) { current.close(); return }
    socket = current
    current.onmessage = (event: MessageEvent) => {
      if (signal.aborted || socket !== current) return
      const data = event.data
      const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : undefined
      if (text === undefined || Buffer.byteLength(text) > 256_000) { current.close(4009, 'Invalid event payload'); return }
      input.onMessage(text)
    }
    current.onerror = () => undefined
    current.onclose = () => { if (socket === current) { socket = undefined; schedule() } }
  }
  const stop = () => {
    if (retry) clearTimeout(retry)
    if (socket) { socket.onmessage = null; socket.onclose = null; socket.onerror = null; socket.close(); socket = undefined }
  }
  signal.addEventListener('abort', stop, { once: true })
  void connect()
  return () => lifetime.abort()
}
