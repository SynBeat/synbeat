import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {NATIVE_STREAM} from '@synbeat/types'
import {NodeChannelClient,type NodePollReply,type NodeSocket} from './nodeChannelClient'

type Fake={socket:NodeSocket;sent:Record<string,unknown>[];open():void;message(frame:unknown):void;close():void;error():void}
/** A fake Hub. It answers pings and polls unless a test opts out to simulate a dead peer. */
function fakeSocket(answer:{pong:boolean;reply:boolean}):Fake{
  const sent:Record<string,unknown>[]=[]
  const socket:NodeSocket={
    send:text=>{
      const frame=JSON.parse(text);sent.push(frame)
      if(answer.pong&&frame.type==='ping')queueMicrotask(()=>socket.onmessage?.({data:JSON.stringify({type:'pong'})}))
      if(answer.reply&&frame.type==='poll')queueMicrotask(()=>socket.onmessage?.({data:JSON.stringify({type:'poll.reply',id:frame.id,items:[],remote:[]})}))
    },
    close:vi.fn(),onopen:null,onmessage:null,onerror:null,onclose:null}
  return {socket,sent,open:()=>socket.onopen?.(),message:frame=>socket.onmessage?.({data:JSON.stringify(frame)}),close:()=>socket.onclose?.(),error:()=>socket.onerror?.()}
}
const flush=async()=>{for(let i=0;i<8;i++)await Promise.resolve()}

describe('node channel client',()=>{
  let sockets:Fake[],replies:NodePollReply[],states:string[],diagnostics:string[]
  const build=(interval:number,pong=true,reply=true)=>new NodeChannelClient({
    connect:async()=>{const fake=fakeSocket({pong,reply});sockets.push(fake);return fake.socket},
    poll:()=>({active:['running-task'],compact:true}),interval:()=>interval,
    reply:async reply=>{replies.push(reply)},
    state:(connected,reason)=>{states.push((connected?'+':'-')+reason)},diagnostic:stage=>{diagnostics.push(stage)}})
  const polls=()=>sockets.flatMap(fake=>fake.sent).filter(frame=>frame.type==='poll')
  beforeEach(()=>{
    vi.useFakeTimers()
    sockets=[];replies=[];states=[];diagnostics=[]
  })
  afterEach(()=>vi.useRealTimers())

  it('polls on open, renews on its own timer and answers a wake at once',async()=>{
    const client=new NodeChannelClient({
      connect:async()=>{const fake=fakeSocket({pong:true,reply:false});sockets.push(fake);return fake.socket},
      poll:()=>({active:['running-task'],compact:true}),interval:()=>5000,
      reply:async reply=>{replies.push(reply)},state:(connected,reason)=>{states.push((connected?'+':'-')+reason)}})
    client.start();await flush()
    sockets[0].open()
    expect(sockets[0].sent[0]).toEqual({type:'poll',id:1,active:['running-task'],compact:true})
    sockets[0].message({type:'poll.reply',id:1,items:[],remote:[{id:'remote'}]})
    await flush()
    expect(replies).toEqual([{type:'poll.reply',id:1,items:[],remote:[{id:'remote'}]}])
    expect(client.connected).toBe(true)
    // A wake polls at once; a wake during an unanswered poll asks for one more.
    client.wake()
    expect(polls()).toHaveLength(2)
    client.wake();client.wake()
    expect(polls()).toHaveLength(2)
    sockets[0].message({type:'poll.reply',id:2,items:[]})
    expect(polls()).toHaveLength(3)
    // A reply to an older poll is stale; an error reply still leaves the next poll to the timer.
    sockets[0].message({type:'poll.reply',id:1,items:[]})
    await flush()
    expect(replies).toHaveLength(2)
    sockets[0].message({type:'poll.error',id:3})
    await flush()
    expect(replies).toHaveLength(3)
    expect(replies[2].type).toBe('poll.error')
    await vi.advanceTimersByTimeAsync(4999)
    expect(polls()).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(polls()).toHaveLength(4)
    expect(states).toEqual(['+open'])
  })

  it('delivers a phone read once while an earlier task waits for its lease, keeping task order',async()=>{
    const fake=fakeSocket({pong:true,reply:false}),remote=vi.fn()
    let release!:()=>void
    const waiting=new Promise<void>(resolve=>{release=resolve})
    const client=new NodeChannelClient({connect:async()=>fake.socket,poll:()=>({active:[],compact:true}),
      interval:()=>5000,remote,reply:async reply=>{replies.push(reply);await waiting}})
    client.start();await flush();fake.open()
    fake.message({type:'poll.reply',id:1,items:[]})
    await flush()
    client.wake()
    const read={id:'phone',action:{kind:'view'}}
    fake.message({type:'poll.reply',id:1,remote:[read]})
    fake.message({type:'poll.reply',id:2,items:[],remote:[read]})
    await flush()
    expect(remote).toHaveBeenCalledExactlyOnceWith([read])
    expect(replies.map(row=>row.id)).toEqual([1])
    release();await flush()
    expect(replies.map(row=>row.id)).toEqual([1,2])
    expect(replies[1].remote).toBeUndefined()
    client.stop()
  })

  it('keeps polling and pinging on an idle socket so leases renew without traffic',async()=>{
    const client=build(5000)
    client.start();await flush()
    sockets[0].open()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(polls()).toHaveLength(13)
    expect(sockets[0].sent.filter(frame=>frame.type==='ping')).toHaveLength(3)
    expect(sockets[0].sent.filter(frame=>frame.type==='poll').every(frame=>frame.active&&frame.compact===true)).toBe(true)
    expect(states).toEqual(['+open'])
  })

  it('sends a keep-alive ping every 20s and reconnects without backoff after a stable run',async()=>{
    // The Hub does not have to answer pings: an answered poll already proves it is alive.
    const client=build(5000,false,true)
    client.start();await flush()
    sockets[0].open()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sockets[0].sent.filter(frame=>frame.type==='ping')).toHaveLength(3)
    expect(states).toEqual(['+open'])
    expect(client.connected).toBe(true)
    // A socket that lasted 30s resets the backoff, so the retry follows in 1s.
    sockets[0].close()
    expect(states.at(-1)).toBe('-closed')
    await vi.advanceTimersByTimeAsync(1000)
    expect(sockets).toHaveLength(2)
    sockets[1].open()
    // Request ids continue across sockets, so a late reply from the old one never matches.
    expect(sockets[1].sent[0]).toMatchObject({type:'poll',id:14})
  })

  it('backs off 1s, 2s, 4s when sockets keep closing and stops on stop',async()=>{
    const client=build(5000)
    client.start();await flush()
    sockets[0].open();sockets[0].close()
    expect(states).toContain('-closed')
    await vi.advanceTimersByTimeAsync(1000)
    expect(sockets).toHaveLength(2)
    sockets[1].error();sockets[1].close()
    await vi.advanceTimersByTimeAsync(1999)
    expect(sockets).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(sockets).toHaveLength(3)
    sockets[2].close()
    await vi.advanceTimersByTimeAsync(4000)
    expect(sockets).toHaveLength(4)
    sockets[3].open()
    client.stop()
    expect(states.at(-1)).toBe('-stopped')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sockets).toHaveLength(4)
    expect(sockets[3].socket.close).toHaveBeenCalled()
  })

  it('replaces a socket whose poll never gets a reply, so leases do not silently expire',async()=>{
    const client=build(1000,true,false)
    client.start();await flush()
    sockets[0].open()
    // Six seconds without a reply plus the one-second poll interval.
    await vi.advanceTimersByTimeAsync(6_999)
    expect(states).toEqual(['+open'])
    await vi.advanceTimersByTimeAsync(1)
    expect(states).toContain('-poll-timeout')
    expect(diagnostics).toContain('poll-timeout')
  })

  it('replaces the socket on a malformed or oversized frame and ignores close frames',async()=>{
    const client=build(5000)
    client.start();await flush()
    sockets[0].open()
    sockets[0].message({type:'close',reason:'replaced'})
    await flush()
    expect(states).toEqual(['+open'])
    sockets[0].socket.onmessage?.({data:'not json'})
    expect(states).toContain('-frame')
    await vi.advanceTimersByTimeAsync(1000)
    sockets[1].open()
    sockets[1].socket.onmessage?.({data:'x'.repeat(4*1024*1024+1)})
    expect(states.filter(state=>state==='-frame')).toHaveLength(2)
  })

  it('carries caller frames while connected and within the reply limit, and hands back the rest',async()=>{
    const client=build(5000)
    client.start();await flush()
    // Without a live socket the caller must use another transport.
    expect(client.post({type:'remote.reply',id:'r',status:200,body:{}})).toBe(false)
    sockets[0].open()
    expect(client.buffered).toBe(0)
    expect(client.post({type:'remote.reply',id:'r',status:200,body:{delta:{cursor:1}}})).toBe(true)
    expect(sockets[0].sent.at(-1)).toEqual({type:'remote.reply',id:'r',status:200,body:{delta:{cursor:1}}})
    // The limit is counted in bytes: the Hub closes a larger frame. Nothing is sent.
    const cjk='中'.repeat(Math.ceil(NATIVE_STREAM.replyBytes/3))
    expect(Buffer.byteLength(JSON.stringify({type:'remote.reply',id:'big',body:cjk}))).toBeGreaterThan(NATIVE_STREAM.replyBytes)
    expect(client.post({type:'remote.reply',id:'big',status:200,body:cjk})).toBe(false)
    expect(sockets[0].sent.filter(frame=>frame.type==='remote.reply')).toHaveLength(1)
    // Right below the limit still goes out.
    expect(client.post({type:'remote.reply',id:'fits',status:200,body:cjk.slice(64)})).toBe(true)
    expect(sockets[0].sent.filter(frame=>frame.type==='remote.reply')).toHaveLength(2)
    expect(states).toEqual(['+open'])
  })

  it('replaces a socket whose outbound buffer stops draining',async()=>{
    const client=build(5000)
    client.start();await flush()
    sockets[0].open()
    sockets[0].socket.bufferedAmount=NATIVE_STREAM.bufferBytes
    expect(client.post({type:'remote.reply',id:'still-fine',status:200,body:{}})).toBe(true)
    sockets[0].socket.bufferedAmount=NATIVE_STREAM.bufferBytes+1
    expect(client.post({type:'remote.reply',id:'stuck',status:200,body:{}})).toBe(false)
    expect(states).toContain('-backpressure')
    expect(diagnostics).toContain('backpressure')
    expect(sockets[0].socket.close).toHaveBeenCalled()
    expect(sockets[0].sent.filter(frame=>frame.type==='remote.reply')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(sockets).toHaveLength(2)
  })

  it('carries the tool and file queue inputs in each poll and hands back what the Hub read',async()=>{
    const toolPoll={version:1 as const,active:['job-1'],busyAgents:[],stopped:[]},filePoll={version:1 as const,busy:['11111111-1111-4111-8111-111111111111']}
    const replies:NodePollReply[]=[]
    const client=new NodeChannelClient({connect:async()=>{const fake=fakeSocket({pong:false,reply:false});sockets.push(fake);return fake.socket},
      poll:()=>({active:[],compact:true,tools:toolPoll,files:filePoll}),interval:()=>5000,reply:async reply=>{replies.push(reply)}})
    client.start();await flush()
    sockets[0].open()
    // Both queue inputs travel in the one frame, so one poll renews every lease.
    expect(sockets[0].sent.at(-1)).toEqual({type:'poll',id:1,active:[],compact:true,tools:toolPoll,files:filePoll})
    const tools=[{run:{version:1,scope:{runId:'job-1'}}}],files=[{version:1,id:filePoll.busy[0]}]
    sockets[0].message({type:'poll.reply',id:1,items:[],remote:[],tools,files})
    await flush()
    // The client does not interpret them: the caller sees exactly what the Hub read.
    expect(replies.at(-1)).toMatchObject({type:'poll.reply',id:1,items:[],tools,files})
    // A reply without them is passed on without them, which is how the caller tells "not read" from "empty".
    sockets[0].message({type:'poll.reply',id:undefined,items:[],remote:[]})
    client.wake()
    sockets[0].message({type:'poll.reply',id:2,items:[],remote:[]})
    await flush()
    expect(replies.at(-1)).toEqual({type:'poll.reply',id:2,items:[],remote:[]})
  })

  it('hands frames it does not handle to the caller',async()=>{
    const frames:Record<string,unknown>[]=[]
    const client=new NodeChannelClient({connect:async()=>{const fake=fakeSocket({pong:true,reply:true});sockets.push(fake);return fake.socket},
      poll:()=>({active:[],compact:true}),interval:()=>5000,reply:async()=>undefined,frame:frame=>{frames.push(frame)}})
    client.start();await flush()
    sockets[0].open()
    sockets[0].message({type:'remote.stop',id:'request'})
    sockets[0].message({type:'future.frame',value:1})
    expect(frames).toEqual([{type:'remote.stop',id:'request'},{type:'future.frame',value:1}])
    // Frames the client handles itself are not passed on.
    expect(frames.filter(frame=>frame.type==='pong'||frame.type==='wake')).toEqual([])
  })

  it('retries when the ticket cannot be fetched',async()=>{
    let failures=2
    const client=new NodeChannelClient({connect:async()=>{if(failures-->0)throw new Error('offline');const fake=fakeSocket({pong:true,reply:true});sockets.push(fake);return fake.socket},
      poll:()=>({active:[],compact:true}),interval:()=>5000,reply:async()=>undefined,diagnostic:stage=>{diagnostics.push(stage)}})
    client.start();await flush()
    expect(diagnostics).toEqual(['connect'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(diagnostics).toEqual(['connect','connect'])
    await vi.advanceTimersByTimeAsync(2000)
    expect(sockets).toHaveLength(1)
  })
})
