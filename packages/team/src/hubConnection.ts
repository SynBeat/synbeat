/** Reconnect dropped or suspended sockets; reconcile missed events with current credentials. */
export interface HubEventPage {cursor:string;items:Array<{cursor:string;event:Record<string,unknown>}>}

/** Refresh directory listings only; do not replace an editor's draft. */
export function watchWorkspaceFiles(workspaceId:string,refresh:()=>void){
  let timer:ReturnType<typeof setTimeout>|undefined
  const receive=(event:Event)=>{
    const data=(event as CustomEvent<{type?:string;workspace_id?:string}>).detail
    if(data?.type!=='hub.reconnected'&&!(data?.type==='workspace.files.changed'&&data.workspace_id===workspaceId))return
    if(timer!==undefined)return
    timer=setTimeout(()=>{timer=undefined;refresh()},150)
  }
  window.addEventListener('synbeat:hub-event',receive)
  return()=>{clearTimeout(timer);window.removeEventListener('synbeat:hub-event',receive)}
}

/** One cursor per live identity; checkpoints advance only after the complete page is handled. */
export function connectDurableHub(scope:()=>string|null,open:(cursor:string|undefined,signal:AbortSignal,page:(value:HubEventPage)=>void)=>Promise<void>,onEvent:(event:MessageEvent)=>void){
  let stopped=false,controller:AbortController|undefined,timer:ReturnType<typeof setTimeout>|undefined
  let identity:string|null=null,cursor:string|undefined,attempt=0
  const emit=(data:Record<string,unknown>)=>onEvent(new MessageEvent('message',{data:JSON.stringify(data)}))
  const connect=()=>{
    const current=scope();if(stopped||!current)return
    if(current!==identity){identity=current;cursor=undefined}
    const active=new AbortController();controller=active
    let opened=false
    void open(cursor,active.signal,page=>{
      if(stopped||controller!==active||active.signal.aborted)return
      if(scope()!==current){resume();return}
      if(!opened){opened=true;attempt=0;emit({type:'hub.reconnected'})}
      for(const item of page.items){
        if(stopped||controller!==active||active.signal.aborted)return
        if(scope()!==current){resume();return}
        emit(item.event)
      }
      cursor=page.cursor
    }).catch(error=>{
      if(controller===active&&(error as {status?:number})?.status===409)cursor=undefined
    }).finally(()=>{
      if(!stopped&&controller===active&&!active.signal.aborted)timer=setTimeout(connect,Math.min(30000,1000*2**Math.min(attempt++,5)))
    })
  }
  const resume=()=>{
    clearTimeout(timer);controller?.abort()
    if(!stopped&&(typeof document==='undefined'||document.visibilityState!=='hidden'))connect()
  }
  const restore=(event:PageTransitionEvent)=>{if(event.persisted)resume()}
  if(typeof window!=='undefined'){window.addEventListener('synbeat:resume',resume);window.addEventListener('online',resume);window.addEventListener('pageshow',restore)}
  if(typeof document!=='undefined')document.addEventListener('visibilitychange',resume)
  connect()
  return()=>{
    stopped=true;clearTimeout(timer);controller?.abort()
    if(typeof window!=='undefined'){window.removeEventListener('synbeat:resume',resume);window.removeEventListener('online',resume);window.removeEventListener('pageshow',restore)}
    if(typeof document!=='undefined')document.removeEventListener('visibilitychange',resume)
  }
}

export function connectHub(url: () => string | null, onEvent: (event: MessageEvent) => void) {
  let stopped = false, socket: WebSocket | undefined, timer: ReturnType<typeof setTimeout> | undefined
  let attempt = 0, opened = false
  const disconnect = () => {
    if (!socket) return
    socket.onclose = null; socket.onmessage = null; socket.onopen = null; socket.onerror = null
    socket.close(); socket = undefined
  }
  const connect = () => {
    const address = url()
    if (stopped || !address) return
    const active = new WebSocket(address)
    socket = active
    active.onmessage = event => { if (!stopped && socket === active) onEvent(event) }
    active.onopen = () => {
      if (stopped || socket !== active) return
      attempt = 0
      if (opened) onEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'hub.reconnected' }) }))
      opened = true
    }
    active.onerror = () => active.close()
    active.onclose = () => {
      if (!stopped && socket === active) timer = setTimeout(connect, Math.min(30000, 1000 * 2 ** Math.min(attempt++, 5)))
    }
  }
  const resume = () => {
    if (stopped || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return
    clearTimeout(timer); disconnect(); connect()
  }
  const restore = (event: PageTransitionEvent) => { if (event.persisted) resume() }
  if (typeof window !== 'undefined') { window.addEventListener('synbeat:resume', resume); window.addEventListener('online', resume); window.addEventListener('pageshow', restore) }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', resume)
  connect()
  return () => {
    stopped = true; clearTimeout(timer); disconnect()
    if (typeof window !== 'undefined') { window.removeEventListener('synbeat:resume', resume); window.removeEventListener('online', resume); window.removeEventListener('pageshow', restore) }
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', resume)
  }
}
