import { afterEach, expect, it, vi } from 'vitest'
import { connectHub,connectDurableHub,watchWorkspaceFiles,type HubEventPage } from './hubConnection'
class Socket {
  static all: Socket[] = []
  onopen: (()=>void)|null = null; onclose: (()=>void)|null = null
  onmessage: ((event: MessageEvent)=>void)|null = null; onerror: (()=>void)|null = null
  close() { this.onclose?.() }
  constructor(public url: string) { Socket.all.push(this) }
}
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();Socket.all=[]})
it('coalesces matching file events, refreshes after reconnect, and cancels pending work on disposal',async()=>{
  vi.useFakeTimers();const browser=new EventTarget();vi.stubGlobal('window',browser)
  const refresh=vi.fn(),stop=watchWorkspaceFiles('mine',refresh)
  const emit=(detail:Record<string,unknown>)=>browser.dispatchEvent(new CustomEvent('synbeat:hub-event',{detail}))
  emit({type:'workspace.files.changed',workspace_id:'other'});await vi.advanceTimersByTimeAsync(150);expect(refresh).not.toHaveBeenCalled()
  for(let n=0;n<20;n++)emit({type:'workspace.files.changed',workspace_id:'mine'})
  await vi.advanceTimersByTimeAsync(150);expect(refresh).toHaveBeenCalledTimes(1)
  emit({type:'hub.reconnected'});await vi.advanceTimersByTimeAsync(150);expect(refresh).toHaveBeenCalledTimes(2)
  emit({type:'workspace.files.changed',workspace_id:'mine'});stop();await vi.advanceTimersByTimeAsync(150)
  emit({type:'hub.reconnected'});await vi.advanceTimersByTimeAsync(150);expect(refresh).toHaveBeenCalledTimes(2)
})
function durableFixture(){
  const connections:Array<{cursor:string|undefined;signal:AbortSignal;page:(page:HubEventPage)=>void;end:()=>void;fail:(error:unknown)=>void}>=[]
  const open=(cursor:string|undefined,signal:AbortSignal,page:(value:HubEventPage)=>void)=>new Promise<void>((end,fail)=>{connections.push({cursor,signal,page,end,fail});signal.addEventListener('abort',()=>end(),{once:true})})
  let identity:string|null='org-a:user-a'
  const received:Record<string,unknown>[]=[]
  const stop=connectDurableHub(()=>identity,open,event=>received.push(JSON.parse(event.data)))
  return {connections,received,stop,identity:(next:string|null)=>{identity=next}}
}
it('replays approval closure after reconnect without resurrecting the previous pending frame',async()=>{
  vi.useFakeTimers();const f=durableFixture()
  f.connections[0].page({cursor:'10',items:[{cursor:'10',event:{type:'approval.changed',approval_id:'a',status:'pending'}}]})
  f.connections[0].end();await vi.advanceTimersByTimeAsync(1000)
  expect(f.connections[1].cursor).toBe('10')
  f.connections[1].page({cursor:'12',items:[{cursor:'11',event:{type:'approval.changed',approval_id:'a',status:'cancelled'}},{cursor:'12',event:{type:'execution.changed',job_id:'j',state:'cancel_requested'}}]})
  f.connections[0].page({cursor:'10',items:[{cursor:'10',event:{type:'approval.changed',approval_id:'a',status:'pending'}}]})
  expect(f.received.filter(e=>e.type==='approval.changed').map(e=>e.status)).toEqual(['pending','cancelled'])
  f.stop()
})
it('resumes the durable feed at the last handled decimal cursor without rounding BIGINT positions',async()=>{
  vi.useFakeTimers();const f=durableFixture()
  f.connections[0].page({cursor:'9007199254740993',items:[{cursor:'9007199254740993',event:{type:'work_item.message',message_id:'first'}}]})
  f.connections[0].end();await vi.advanceTimersByTimeAsync(1000)
  expect(f.connections[1].cursor).toBe('9007199254740993')
  f.connections[1].page({cursor:'9007199254740994',items:[{cursor:'9007199254740994',event:{type:'work_item.message',message_id:'second'}}]})
  expect(f.received.filter(e=>e.type==='work_item.message').map(e=>e.message_id)).toEqual(['first','second'])
  f.stop();await vi.advanceTimersByTimeAsync(30000);expect(f.connections).toHaveLength(2)
})
it('discards old-identity frames and resets replay cursors on identity change or database reset',async()=>{
  vi.useFakeTimers();const browser=new EventTarget();vi.stubGlobal('window',browser)
  const f=durableFixture(),old=f.connections[0]
  old.page({cursor:'81',items:[]});f.identity('org-b:user-b');browser.dispatchEvent(new Event('online'))
  expect(f.connections[1].cursor).toBeUndefined();expect(old.signal.aborted).toBe(true)
  old.page({cursor:'82',items:[{cursor:'82',event:{type:'must-not-leak'}}]})
  expect(f.received.some(e=>e.type==='must-not-leak')).toBe(false)
  f.connections[1].page({cursor:'8',items:[]});f.connections[1].fail({status:409})
  await vi.advanceTimersByTimeAsync(1000);expect(f.connections[2].cursor).toBeUndefined()
  f.identity(null);f.connections[2].end();await vi.advanceTimersByTimeAsync(30000);expect(f.connections).toHaveLength(3)
  f.stop()
})
it('suspends the SQL feed while hidden and restores its cursor on foreground',async()=>{
  vi.useFakeTimers();const page=new EventTarget();let visible=true
  Object.defineProperty(page,'visibilityState',{get:()=>visible?'visible':'hidden'});vi.stubGlobal('document',page)
  const f=durableFixture();f.connections[0].page({cursor:'12',items:[]})
  visible=false;page.dispatchEvent(new Event('visibilitychange'));await vi.advanceTimersByTimeAsync(30000)
  expect(f.connections).toHaveLength(1);expect(f.connections[0].signal.aborted).toBe(true)
  visible=true;page.dispatchEvent(new Event('visibilitychange'));expect(f.connections[1].cursor).toBe('12')
  f.stop();page.dispatchEvent(new Event('visibilitychange'));expect(f.connections).toHaveLength(2)
})
it('reopens with rotated credentials when the old stream is still alive',()=>{
  const f=durableFixture();f.connections[0].page({cursor:'12',items:[]})
  f.identity('org-a:user-a:new-token')
  f.connections[0].page({cursor:'13',items:[{cursor:'13',event:{type:'old-token-frame'}}]})
  expect(f.connections[0].signal.aborted).toBe(true);expect(f.connections).toHaveLength(2)
  expect(f.connections[1].cursor).toBeUndefined();expect(f.received.some(e=>e.type==='old-token-frame')).toBe(false)
  f.stop()
})
it('reconnects with current credentials, reconciles missed events and stops on unsubscribe',()=>{
  vi.useFakeTimers();vi.stubGlobal('WebSocket',Socket)
  const events=vi.fn();let url='first';const stop=connectHub(()=>url,events)
  Socket.all[0].onopen?.();Socket.all[0].close();url='refreshed'
  vi.advanceTimersByTime(1000)
  expect(Socket.all).toHaveLength(2);expect(Socket.all[1].url).toBe('refreshed')
  Socket.all[1].onopen?.()
  expect(JSON.parse(events.mock.calls[0][0].data)).toEqual({type:'hub.reconnected'})
  stop();vi.runAllTimers();expect(Socket.all).toHaveLength(2)
})
it('does not reopen after logout while a retry is pending',()=>{
  vi.useFakeTimers();vi.stubGlobal('WebSocket',Socket)
  let url:string|null='signed-in';const stop=connectHub(()=>url,vi.fn())
  Socket.all[0].close();url=null;vi.advanceTimersByTime(1000)
  expect(Socket.all).toHaveLength(1);stop()
})

it('reconnects immediately after foregrounding or network recovery and removes resume listeners on logout',()=>{
  vi.useFakeTimers();vi.stubGlobal('WebSocket',Socket)
  const page=new EventTarget(),browser=new EventTarget()
  let visibility='visible'
  Object.defineProperty(page,'visibilityState',{get:()=>visibility})
  vi.stubGlobal('document',page);vi.stubGlobal('window',browser)
  const events=vi.fn();let credential='old-token'
  const stop=connectHub(()=>credential,events)
  Socket.all[0].onopen?.()
  visibility='hidden';page.dispatchEvent(new Event('visibilitychange'))
  expect(Socket.all).toHaveLength(1)
  credential='new-token';visibility='visible';page.dispatchEvent(new Event('visibilitychange'))
  expect(Socket.all).toHaveLength(2);expect(Socket.all[1].url).toBe('new-token')
  expect(Socket.all[0].onmessage).toBeNull()
  Socket.all[1].onopen?.()
  expect(JSON.parse(events.mock.calls[0][0].data)).toEqual({type:'hub.reconnected'})
  Socket.all[1].close();browser.dispatchEvent(new Event('online'))
  expect(Socket.all).toHaveLength(3)
  vi.advanceTimersByTime(30000);expect(Socket.all).toHaveLength(3)
  stop();page.dispatchEvent(new Event('visibilitychange'));browser.dispatchEvent(new Event('online'))
  expect(Socket.all).toHaveLength(3)
})
