import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {NativeRemoteReply} from '@synbeat/types'
import {HttpError} from '@synbeat/core'
import {NativeRemoteRelay,type RemoteOwner,type RemoteTarget} from './nativeRemote.js'

const owner:RemoteOwner={organizationId:'org',userId:1,nodeId:'node',epoch:'epoch'}
const target:RemoteOwner&{connectionId:string;bindingRevision:number;harness:'codex'}={...owner,connectionId:'cli',bindingRevision:1,harness:'codex'}
const input=()=>({connectionId:'cli',bindingRevision:1,action:{kind:'view',follow:'task',cursor:0}})
const failure=(status:number,detail:string)=>({status,body:{detail}})
const waiting=(relay:NativeRemoteRelay)=>(relay as unknown as {pending:Map<string,unknown>}).pending.size

/** Lets the relay queue a stream and returns its claimed command. */
async function queued(relay:NativeRemoteRelay,authorize:()=>Promise<RemoteTarget>|RemoteTarget,progress:(reply:NativeRemoteReply)=>void=()=>{},agent='agent'){
  // The relay only serves a device it has seen, which a poll or wait records.
  expect(relay.poll(owner)).toEqual([])
  const controller=new AbortController()
  const pending=relay.exchange(agent,'session',input(),controller.signal,authorize,progress,true)
  await vi.waitFor(()=>expect(waiting(relay)).toBeGreaterThan(0))
  const [command,...rest]=relay.poll(owner)
  expect(rest).toHaveLength(0)
  expect(command?.stream&&command.longStream).toBe(true)
  return {pending,command:command!,controller}
}

describe('native remote relay',()=>{
  let now:number
  beforeEach(()=>{now=1000;vi.spyOn(performance,'now').mockImplementation(()=>now)})
  afterEach(()=>vi.restoreAllMocks())

  it('verifies the first frame and then at most once a second while frames keep flowing',async()=>{
    const relay=new NativeRemoteRelay(false),frames:NativeRemoteReply[]=[]
    let checks=0
    const authorize=vi.fn(async()=>{checks++;return target})
    const {pending,command}=await queued(relay,authorize,reply=>{frames.push(reply)})
    const start=checks
    const frame=(time:number)=>{now=time;return relay.answer(owner,command.id,{status:200,body:{delta:{cursor:frames.length+1}},more:true})}
    // The node did its work since the request started, so the first frame is checked even at once.
    await frame(1000)
    expect(checks).toBe(start+1)
    await frame(1100);await frame(1999)
    expect(checks).toBe(start+1)
    await frame(2001)
    expect(checks).toBe(start+2)
    await frame(2500)
    expect(checks).toBe(start+2)
    await frame(3002)
    expect(checks).toBe(start+3)
    expect(frames).toHaveLength(6)
    // A changed source ends the stream at the next check; later frames are refused.
    authorize.mockResolvedValue({...target,bindingRevision:2})
    await expect(frame(4003)).rejects.toThrow()
    // The owner sees the change as well, whether or not another frame follows.
    await expect(pending).rejects.toMatchObject({statusCode:409})
    expect(frames).toHaveLength(6)
    await expect(relay.answer(owner,command.id,{status:200,body:{}})).rejects.toThrow('远程请求已结束')
  })

  it('ends a stream its owner stopped reading with a frame the owner can classify',async()=>{
    const relay=new NativeRemoteRelay(false)
    // The relay only serves a device it has seen, which a poll records.
    expect(relay.poll(owner)).toEqual([])
    const response=relay.stream('agent','session',input(),new AbortController().signal,async()=>target,true)
    await vi.waitFor(()=>expect(waiting(relay)).toBeGreaterThan(0))
    const [command]=relay.poll(owner)
    // Nothing reads the body while the computer keeps producing frames.
    for(let cursor=1;cursor<=6;cursor++)await relay.answer(owner,command!.id,{status:200,body:{delta:{cursor}},more:true})
    expect(waiting(relay)).toBe(1)
    await relay.answer(owner,command!.id,{status:200,body:{delta:{cursor:7}},more:true})
    expect(waiting(relay)).toBe(0)
    const text=await new Response(response.body).text()
    expect(text.match(/event: native\.progress/g)).toHaveLength(6)
    // A bare close makes every client report a lost computer. This says the stream ended.
    expect(text.trimEnd().endsWith(JSON.stringify({status:503,body:{detail:'电脑连接已中断，正在重新同步。'}}))).toBe(true)
    await expect(relay.answer(owner,command!.id,{status:200,body:{}})).rejects.toThrow('远程请求已结束')
  })
  it('refuses the first frame when the owner lost access while the node was working',async()=>{
    const relay=new NativeRemoteRelay(false),frames:NativeRemoteReply[]=[]
    let allowed=true
    const {pending,command}=await queued(relay,async()=>{if(!allowed)throw new HttpError(403,'无权访问。');return target},reply=>{frames.push(reply)})
    allowed=false
    // Nothing of the stream reaches its owner, and the stream ends here.
    await expect(relay.answer(owner,command.id,{status:200,body:{delta:{output:'sensitive'}},more:true})).rejects.toMatchObject({statusCode:403})
    expect(frames).toHaveLength(0)
    // The owner is told the real reason, not a generic interruption.
    await expect(pending).rejects.toMatchObject({statusCode:403})
  })

  it('retries a lost read only once and only for the same device and socket',async()=>{
    const relay=new NativeRemoteRelay(false),first={},second={}
    relay.poll(owner)
    const authorize=vi.fn(()=>target)
    const result=relay.exchange('agent','session',{...input(),action:{kind:'projects'}},new AbortController().signal,authorize)
    await vi.waitFor(()=>expect(waiting(relay)).toBe(1))
    const [command]=relay.poll(owner,first)
    expect(relay.interrupted(owner,second)).toBe(0)
    expect(relay.interrupted({...owner,epoch:'new'},first)).toBe(0)
    expect(relay.interrupted(owner,first)).toBe(1)
    await vi.waitFor(()=>expect(waiting(relay)).toBe(1))
    expect(authorize).toHaveBeenCalledTimes(2)
    const [retry]=relay.poll(owner,second)
    expect(retry.id).not.toBe(command.id)
    expect(relay.interrupted(owner,second)).toBe(1)
    expect(await result).toMatchObject({status:503})
    expect(waiting(relay)).toBe(0)
  })

  it('lets an HTTP poll take over and rejects the original reply',async()=>{
    const relay=new NativeRemoteRelay(false),socket={}
    relay.poll(owner)
    const result=relay.exchange('agent','session',{...input(),action:{kind:'codexWriter',workspaceGrantId:'workspace'}},new AbortController().signal,()=>target)
    await vi.waitFor(()=>expect(waiting(relay)).toBe(1))
    const [original]=relay.poll(owner,socket)
    expect(relay.interrupted(owner,socket)).toBe(1)
    const [next]=await relay.wait(()=>owner,AbortSignal.timeout(2000))
    expect(next.id).not.toBe(original.id)
    await expect(relay.answer(owner,original.id,{status:200,body:'old'})).rejects.toMatchObject({statusCode:404})
    await relay.answer(owner,next.id,{status:200,body:'new'})
    expect(await result).toEqual({status:200,body:'new'})
  })

  it('ends an unclaimed retry quickly when no poll takes over',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    try{
      const relay=new NativeRemoteRelay(false),socket={}
      relay.poll(owner)
      const result=relay.exchange('agent','session',{...input(),action:{kind:'history',operation:'list',workspaceGrantId:'workspace'}},new AbortController().signal,()=>target)
      await vi.advanceTimersByTimeAsync(0)
      expect(relay.poll(owner,socket)).toHaveLength(1)
      expect(relay.interrupted(owner,socket)).toBe(1)
      await vi.advanceTimersByTimeAsync(4000)
      expect(waiting(relay)).toBe(0)
      expect(await result).toMatchObject({status:503})
    }finally{vi.useRealTimers()}
  })

  it('checks binding again before making a lost read available to an HTTP poll',async()=>{
    const relay=new NativeRemoteRelay(false),socket={}
    relay.poll(owner)
    let current=target
    const result=relay.exchange('agent','session',input(),new AbortController().signal,()=>current)
    await vi.waitFor(()=>expect(waiting(relay)).toBe(1))
    relay.poll(owner,socket)
    current={...target,bindingRevision:2}
    expect(relay.interrupted(owner,socket)).toBe(1)
    await expect(result).rejects.toMatchObject({statusCode:409})
    expect(relay.poll(owner)).toEqual([])
  })

  it.each(['http','socket'])('does not restart a stream after its first %s frame',async transport=>{
    const relay=new NativeRemoteRelay(false),socket={},progress=vi.fn()
    relay.poll(owner)
    const result=relay.exchange('agent','session',input(),new AbortController().signal,()=>target,progress,true)
    await vi.waitFor(()=>expect(waiting(relay)).toBe(1))
    const [command]=relay.poll(owner,socket)
    await relay.answer(owner,command.id,{status:200,body:'first',more:true},transport==='socket'?socket:undefined)
    expect(relay.interrupted(owner,socket)).toBe(transport==='socket'?1:0)
    if(transport==='http')await relay.answer(owner,command.id,{status:200,body:'last'})
    expect(await result).toMatchObject({status:transport==='socket'?503:200})
    expect(progress).toHaveBeenCalledOnce()
    expect(relay.poll(owner)).toEqual([])
  })

  it('ends a stream with the connection that carried it, and only that one',async()=>{
    const relay=new NativeRemoteRelay(false)
    const authorize=async()=>target
    // A node replaces its socket from time to time, and the old one finishes
    // closing after the new one already carries work.
    const oldSocket={},newSocket={}
    const carried=await queued(relay,authorize,()=>{},'carried')
    const posted=await queued(relay,authorize,()=>{},'posted')
    const moved=await queued(relay,authorize,()=>{},'moved')
    await relay.answer(owner,carried.command.id,{status:200,body:{delta:{cursor:1}},more:true},oldSocket)
    await relay.answer(owner,posted.command.id,{status:200,body:{delta:{cursor:1}},more:true})
    await relay.answer(owner,moved.command.id,{status:200,body:{delta:{cursor:1}},more:true},newSocket)
    // Another device closing a connection changes nothing here.
    expect(relay.interrupted({...owner,nodeId:'another-node'},oldSocket)).toBe(0)
    expect(relay.interrupted(owner,oldSocket)).toBe(1)
    expect(await carried.pending).toEqual(failure(503,'电脑连接已中断，正在重新同步。'))
    // A request answered over HTTP was never at risk and still completes.
    await relay.answer(owner,posted.command.id,{status:200,body:{delta:{cursor:2}},more:true})
    expect(relay.interrupted(owner,oldSocket)).toBe(0)
    await relay.answer(owner,posted.command.id,{status:200,body:{delta:{cursor:3}}})
    expect(await posted.pending).toMatchObject({status:200})
    // So does the stream on the node's newer connection.
    await relay.answer(owner,moved.command.id,{status:200,body:{delta:{cursor:2}},more:true},newSocket)
    await relay.answer(owner,moved.command.id,{status:200,body:{delta:{cursor:3}}})
    expect(await moved.pending).toMatchObject({status:200})
  })

  it('cuts every request of a revoked source at once, on either transport',async()=>{
    const relay=new NativeRemoteRelay(false)
    const authorize=async()=>target,socket={}
    const a=await queued(relay,authorize,()=>{},'agent-a'),b=await queued(relay,authorize,()=>{},'agent-b'),c=await queued(relay,authorize,()=>{},'agent-c')
    await relay.answer(owner,c.command.id,{status:200,body:{delta:{cursor:1}},more:true},socket)
    expect(relay.revoke(command=>command.agentId==='agent-a'||command.agentId==='agent-c')).toBe(2)
    expect(await a.pending).toEqual(failure(409,'原生执行来源已变化，请刷新。'))
    expect(await c.pending).toEqual(failure(409,'原生执行来源已变化，请刷新。'))
    await relay.answer(owner,b.command.id,{status:200,body:{delta:{cursor:1}},more:true},socket)
    relay.interrupted(owner,socket)
    expect(await b.pending).toEqual(failure(503,'电脑连接已中断，正在重新同步。'))
    // Nothing is left waiting on timers.
    expect(waiting(relay)).toBe(0)
  })

  it('ends every stream of a member who lost the organization, and only theirs',async()=>{
    const relay=new NativeRemoteRelay(false)
    const other:RemoteOwner={...owner,userId:2},elsewhere:RemoteTarget={...target,userId:2}
    // The same computer serves both members.
    expect(relay.poll(owner)).toEqual([])
    expect(relay.poll(other)).toEqual([])
    const mine=relay.exchange('mine','session',input(),new AbortController().signal,async()=>target,()=>{},true)
    const theirs=relay.exchange('theirs','session',input(),new AbortController().signal,async()=>elsewhere,()=>{},true)
    await vi.waitFor(()=>{expect(waiting(relay)).toBe(2)})
    const [mineCommand]=relay.poll(owner),[theirCommand]=relay.poll(other)
    expect(relay.revokeOwner(candidate=>candidate.organizationId===owner.organizationId&&candidate.userId===owner.userId)).toBe(1)
    expect(await mine).toEqual(failure(403,'你已无权访问此组织。'))
    // Another member's stream on the same device is untouched.
    await relay.answer(other,theirCommand!.id,{status:200,body:{}})
    expect(await theirs).toMatchObject({status:200})
    expect(mineCommand?.id).not.toBe(theirCommand?.id)
  })

  it('refuses a reply for a request that belongs to another device or was never claimed',async()=>{
    const relay=new NativeRemoteRelay(false)
    const {command,controller}=await queued(relay,async()=>target)
    await expect(relay.answer({...owner,userId:2},command.id,{status:200,body:{}})).rejects.toThrow('远程请求已结束')
    await expect(relay.answer(owner,'request',{status:200,body:{}})).rejects.toThrow('远程请求已结束')
    // A failed frame is final; it may not be pushed as progress.
    await expect(relay.answer(owner,command.id,{status:500,body:{detail:'failed'},more:true})).rejects.toThrow('此请求不支持持续响应。')
    controller.abort()
    expect(await waiting(relay)).toBe(0)
  })
})
