import {expect,it} from 'vitest'
import {NativeRemoteRelay} from '../packages/api/src/services/nativeRemote'
import {runNativeRemote} from '../packages/desktop/src/nativeRemote'
import {nativeViewFrames} from '../packages/desktop/src/nativeView'
import {consumeAgentStream} from '../packages/team/src/agentStream'
import {nativeViewReader} from '../packages/team/src/nativeViewReader'
import {NATIVE_STREAM,type NativeRemoteAction,type NativeRuntimeTaskView} from '../packages/types/src/native-runtime'

const owner={organizationId:'org',userId:1,nodeId:'pc',epoch:'e'}
const binding={connectionId:'cli',bindingRevision:2}
const target={...owner,...binding,harness:'codex' as const}
const task={id:'t1',nodeId:'pc',connectionId:'cli',agentId:'agent',sessionId:'chat',state:'completed'}
const tool={id:'tool',name:'read',arguments:'{}',result:'x'.repeat(25066),state:'completed'}
const view={task,requestText:'hello',content:{tools:[tool],outputText:'a'.repeat(1521),reasoningSummary:'',truncated:false,error:null},approvals:[],controllable:false}
const controller=new AbortController()
const desktop=async(action:NativeRemoteAction,page:unknown,source:unknown=view,parts=true)=>{
  const ctx={store:{nativeTasks:{folderForSession:()=>undefined}},nodeId:'pc',check:()=>{},dispatch:async()=>Response.json(page),view:async()=>source}
  return runNativeRemote(ctx as never,{...binding,agentId:'agent',sessionId:'chat',id:'req',harness:'codex',action,...(parts?{parts:true as const}:{})},controller.signal)
}

it('keeps a 25 KB tool off the first page and reads exactly that version on demand',async()=>{
  const page={items:[view],permissionMode:'request'}
  const reply=await desktop({kind:'view'},page)
  const body=reply.body as {items:NativeRuntimeTaskView[];tag:string}
  expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(4096)
  expect(body.items[0].content.outputText).toBe(view.content.outputText)
  const detail=body.items[0].content.tools[0].detail!
  const action={kind:'toolDetail' as const,...detail}
  expect((await desktop(action,page)).body).toEqual({arguments:tool.arguments,result:tool.result})
  expect((await desktop({kind:'view',ifNoneMatch:body.tag},page)).body).toEqual({unchanged:true})
  const changed={...view,content:{...view.content,tools:[{...tool,result:tool.result+'!'}]}}
  expect((await desktop({kind:'view',ifNoneMatch:body.tag},{items:[changed]})).body).not.toHaveProperty('unchanged')
  await expect(desktop(action,page,changed)).rejects.toMatchObject({status:409})
  for(const field of ['agentId','sessionId','connectionId','nodeId','id'])
    await expect(desktop(action,page,{...view,task:{...task,[field]:'other'}})).rejects.toMatchObject({status:404})
  const legacy=await desktop({kind:'view'},page,view,false)
  expect(legacy.body).toMatchObject(page)
  const delta={id:'t1',tools:[tool],approvals:[{toolInput:{command:'read everything'}}]}
  expect((await desktop({kind:'view',follow:'t1'},{delta})).body).toMatchObject({delta:{tools:[{detail}],approvals:delta.approvals}})
})

it('pages whole earlier turns and keeps a single large newest turn intact',async()=>{
  const long={...view,content:{...view.content,outputText:'中文🌏'.repeat(75000)}}
  const reply=await desktop({kind:'view'},{items:[view,long]})
  expect(reply.body).toMatchObject({more:true,items:[{content:{outputText:long.content.outputText}}]})
})

it.each([false,true])('carries multi-frame JSON, approvals and Unicode through the real relay and client reader (follow=%s)',async follow=>{
  const relay=new NativeRemoteRelay(false)
  relay.poll(owner)
  const queued=new Promise<void>(resolve=>relay.onQueued(()=>resolve()))
  const signal=new AbortController()
  const action={kind:'view',...(follow?{follow:'t1'}:{})}
  const response=relay.stream('agent','chat',{...binding,action},signal.signal,()=>target,true,true)
  const out:unknown[]=[],reader=nativeViewReader()
  const consume=consumeAgentStream(response,(event,data)=>{
    expect(data.status).toBe(200)
    const value=reader(data.body,event==='native.end')
    if(value)out.push(value)
  },signal.signal)
  try{
    await queued
    const [cmd]=relay.poll(owner)
    expect(cmd).toMatchObject({parts:true,stream:true,action})
    const text='中🌍"\\\n'.repeat(50000)
    const approvals=[{actionDigest:'keep',toolInput:{command:'y'.repeat(30000)}}]
    const page={items:[{content:{outputText:text},approvals}],permissionMode:'request'}
    const inputs=follow?[{delta:{id:'t1',output:text,approvals}},page]:[page]
    for(const [index,body] of inputs.entries()){
      const frames=Array.from(nativeViewFrames({status:200,body},index!==inputs.length-1))
      expect(frames.length).toBeGreaterThan(1)
      for(const {reply,more} of frames){
        const frame={...reply,...(more?{more:true}:{})}
        expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(NATIVE_STREAM.replyBytes-1024)
        await relay.answer(owner,cmd.id,frame)
      }
    }
    await consume
    expect(out).toEqual(inputs)
  }finally{signal.abort()}
})

it('never treats a skipped, duplicated, abandoned or cross-request piece as a complete reply',()=>{
  const [a,b]=Array.from(nativeViewFrames({status:200,body:{text:'中'.repeat(150000)}},false))
  const read=nativeViewReader()
  expect(read(a.reply.body,false)).toBeUndefined()
  expect(()=>read(a.reply.body,false)).toThrow()
  expect(()=>read({items:[]},true)).toThrow()
  expect(()=>nativeViewReader()(b.reply.body,false)).toThrow()
  expect(()=>nativeViewReader()(a.reply.body,true)).toThrow()
})

it('does not allow mutation streams or unscoped detail requests',()=>{
  const relay=new NativeRemoteRelay(false)
  for(const action of [{kind:'cancel',taskId:'t1'},{kind:'toolDetail',taskId:'t1',index:-1,revision:'x'.repeat(64)}])
    expect(()=>relay.stream('agent','chat',{...binding,action},controller.signal,()=>target,true,true)).toThrow()
})
