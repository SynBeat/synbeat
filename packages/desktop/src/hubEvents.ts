import type { DesktopNetwork, DesktopSocket } from './desktopNetwork.js'

/** Cursor polling shares the SQL event feed with Web SSE. No token in the URL,
 * no unbounded response stream in the Electron bridge, and no lost events on reconnect. */
export function connectDurableHubEvents(input:{network:Pick<DesktopNetwork,'fetch'>;origin:string;token:string;signal:AbortSignal;onMessage(text:string):void;pollMs?:number}){
  const lifetime=new AbortController(),signal=AbortSignal.any([input.signal,lifetime.signal])
  let timer:ReturnType<typeof setTimeout>|undefined,cursor:string|undefined,reconcile=true
  const valid=(v:unknown):v is string=>typeof v==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(v)&&BigInt(v)<=9223372036854775807n
  const poll=async()=>{
    let delay=input.pollMs??1000
    try{
      const url=new URL('/api/hub/events',input.origin);if(cursor!==undefined)url.searchParams.set('after',cursor)
      const response=await input.network.fetch(url,{signal,cache:'no-store',redirect:'error',headers:{Authorization:'Bearer '+input.token}})
      if(signal.aborted){await response.body?.cancel();return}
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
      cursor=page.cursor;if(page.has_more)delay=25
    }catch{reconcile=true;delay=5000}
    finally{if(!signal.aborted)timer=setTimeout(()=>void poll(),delay)}
  }
  signal.addEventListener('abort',()=>clearTimeout(timer),{once:true})
  if(!signal.aborted)void poll()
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
