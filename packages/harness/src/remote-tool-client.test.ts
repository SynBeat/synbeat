import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { TOOL_INLINE_BYTES, remoteToolCallJson, type RemoteToolCall } from '@synbeat/types'
import { RemoteToolClient } from './remote-tool-client.js'
const scope={organizationId:'org',userId:'owner',agentId:'agent',sessionId:'session',runId:'run',nodeId:'node',nodeEpoch:'epoch',consentId:'consent',workspaceRef:'project'}
it('renews twice during one dispatched command and holds later calls until acknowledgement',async()=>{
  const initial=Date.now()+60000, calls:RemoteToolCall[]=[]
  let finish!:()=>void, started!:()=>void, ack!:()=>void
  const running=new Promise<void>(resolve=>{started=resolve})
  const client=new RemoteToolClient({...scope,nodeId:'cloud-sandbox'},initial,{execute:async(call,_signal,dispatch)=>{
    calls.push(call)
    if(call.operation.operation==='command'){
      dispatch!();started()
      await new Promise<void>(resolve=>{finish=resolve})
    }
    return reply(call)
  }})
  const first=client.execute('long',{operation:'command',command:'build',scope:'workspace',timeoutMs:1800000})
  const next=client.execute('next',{operation:'read',path:'file'})
  await running
  await client.renew(async()=>initial+1000)
  const renewal=client.renew(()=>new Promise<number>(resolve=>{ack=()=>resolve(initial+2000)}))
  finish();await first
  expect(calls).toHaveLength(1)
  ack();await renewal;await next
  expect(calls.map(call=>call.deadlineAt)).toEqual([initial,initial+2000])
})
const reply=(call:RemoteToolCall,status:'completed'|'denied'|'uncertain'='completed')=>({version:1,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status,...(status==='completed'?{output:call.id}:{error:'fixture'})})
it('previews large command responses from older workers without damaging file reads',async()=>{
  const output='start'+'中'.repeat(120000)+'end'
  const client=new RemoteToolClient(scope,Date.now()+60000,{execute:async call=>({...reply(call),output})})
  const result=await client.execute('command',{operation:'command',command:'build',scope:'workspace',timeoutMs:30000})
  expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(TOOL_INLINE_BYTES)
  expect(result.output).toMatch(/^start中+[\s\S]*中+end$/)
  expect(result.output).not.toContain('�')
  expect((await client.execute('read',{operation:'read',path:'file'})).output).toBe(output)
})
it('queues parallel calls through one execution slot and continues after a definite denial',async()=>{
  let executing=0,peak=0
  const execute=vi.fn(async(call:RemoteToolCall)=>{
    peak=Math.max(peak,++executing)
    await new Promise(resolve=>setTimeout(resolve,5));executing--
    return reply(call,call.operation.operation==='edit'?'denied':'completed')
  })
  const client=new RemoteToolClient(scope,Date.now()+60000,{execute})
  const results=await Promise.allSettled([
    client.execute('edit',{operation:'edit',path:'a',edits:[{oldText:'x',newText:'y'}]}),
    client.execute('write',{operation:'write',path:'b',content:'ok'}),
    client.execute('read',{operation:'read',path:'b'}),
  ])
  expect(results.map(result=>result.status)).toEqual(['rejected','fulfilled','fulfilled'])
  expect(peak).toBe(1);expect(client.requiresReview).toBe(false)
})
it('does not lock mutations after a failed read but fences an uncertain write',async()=>{
  const client=new RemoteToolClient(scope,Date.now()+60000,{execute:async call=>reply(call,'uncertain')})
  await expect(client.execute('read',{operation:'read',path:'missing'})).rejects.toThrow('fixture')
  expect(client.requiresReview).toBe(false)
  await expect(client.execute('write',{operation:'write',path:'b',content:'ok'})).rejects.toThrow('fixture')
  expect(client.requiresReview).toBe(true)
  await expect(client.execute('again',{operation:'write',path:'c',content:'bad'})).rejects.toThrow('owner review')
})
it('cancels a waiting call without dispatch or uncertainty',async()=>{
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  const execute=vi.fn(async(call:RemoteToolCall)=>{await gate;return reply(call)})
  const client=new RemoteToolClient(scope,Date.now()+60000,{execute}),controller=new AbortController()
  const first=client.execute('first',{operation:'read',path:'a'})
  const waiting=client.execute('waiting',{operation:'write',path:'b',content:'no'},controller.signal)
  controller.abort();release();await first
  await expect(waiting).rejects.toThrow();expect(execute).toHaveBeenCalledTimes(1);expect(client.requiresReview).toBe(false)
})

it('prevents a long command from consuming the cloud turn summary budget',async()=>{
  const execute=vi.fn(async(call:RemoteToolCall)=>reply(call))
  const client=new RemoteToolClient(scope,Date.now()+45_000,{execute},30_000)
  const op={operation:'command',scope:'workspace',command:'echo 1',timeoutMs:30_000} as const
  await expect(client.execute('slow',op)).rejects.toThrow('缩短命令超时')
  expect(execute).not.toHaveBeenCalled()
  await client.execute('short',{...op,timeoutMs:1000})
  expect(execute).toHaveBeenCalledOnce()
  expect(client.requiresReview).toBe(false)
})
