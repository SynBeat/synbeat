import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import type {PrivateTask} from '@synbeat/types'
import {watchPrivateTask} from './api'

const task:PrivateTask={id:'task',agent_id:'agent',session_id:'session',node_id:'cloud',consent_id:'consent',
  workspace_ref:'work',message:'test',state:'queued',revision:'0:1:0',created_at:'2026-12-08T00:00:00Z',
  ended_at:null,error:'',snapshot:{phase:'queued',output:'',approvals:[],events:[]}}
beforeEach(()=>{
  vi.useFakeTimers()
  vi.stubGlobal('window',{location:{origin:'http://hub.test'}})
  vi.stubGlobal('document',{hidden:false})
  vi.stubGlobal('localStorage',{getItem:()=>null})
})
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals()})

it.each([false,true])('reads progress when the first SSE frame stalls (headers delivered: %s)',async headersDelivered=>{
  const update=vi.fn()
  const fetch=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
    if(String(input).endsWith('/events')){
      if(headersDelivered)return new Response(new ReadableStream())
      return new Promise<Response>((_,reject)=>init!.signal!.addEventListener('abort',()=>reject(new Error('aborted'))))
    }
    expect(String(input)).toMatch(/\/execution\/tasks\/task$/)
    expect(init?.method).toBe('GET')
    return Response.json({...task,state:update.mock.calls.length?'completed':'running'})
  })
  vi.stubGlobal('fetch',fetch)
  const done=watchPrivateTask(task,new AbortController().signal,update)
  await vi.advanceTimersByTimeAsync(299)
  expect(fetch).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(update.mock.calls[0][0].state).toBe('running')
  await vi.advanceTimersByTimeAsync(600)
  await done
  expect(update.mock.calls[1][0].state).toBe('completed')
  await vi.advanceTimersByTimeAsync(30000)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('uses heartbeats to avoid extra reads and stops on navigation',async()=>{
  let stream!:ReadableStreamDefaultController
  const response=new Response(new ReadableStream({start(controller){stream=controller}}))
  const fetch=vi.fn(async()=>response)
  vi.stubGlobal('fetch',fetch)
  const controller=new AbortController(),update=vi.fn()
  const done=watchPrivateTask(task,controller.signal,update)
  stream.enqueue(new TextEncoder().encode('event: task.progress\ndata: '+JSON.stringify({...task,state:'running'})+'\n\n'))
  await vi.advanceTimersByTimeAsync(10000)
  stream.enqueue(new TextEncoder().encode('event: heartbeat\ndata: {}\n\n'))
  await vi.advanceTimersByTimeAsync(10000)
  controller.abort()
  await done
  await vi.advanceTimersByTimeAsync(30000)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(update).toHaveBeenCalledTimes(1)
})

it('reads the current task if only the initial queued frame gets through',async()=>{
  const queued='event: task.progress\ndata: '+JSON.stringify(task)+'\n\n'
  const fetch=vi.fn(async(input:RequestInfo|URL)=>String(input).endsWith('/events')
    ?new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(queued))}}))
    :Response.json({...task,state:'completed'}))
  vi.stubGlobal('fetch',fetch)
  const update=vi.fn(),done=watchPrivateTask(task,new AbortController().signal,update)
  await vi.advanceTimersByTimeAsync(300)
  await done
  expect(update.mock.calls.map(([snapshot])=>snapshot.state)).toEqual(['queued','completed'])
})

it('does not overlap slow probes or overwrite live progress with a delayed snapshot',async()=>{
  let stream!:ReadableStreamDefaultController
  let release!:(r:Response)=>void
  const slow=new Promise<Response>(resolve=>{release=resolve})
  const fetch=vi.fn(async(input:RequestInfo|URL)=>String(input).endsWith('/events')
    ?new Response(new ReadableStream({start(c){stream=c}})):slow)
  vi.stubGlobal('fetch',fetch)
  const controller=new AbortController(),update=vi.fn()
  const done=watchPrivateTask(task,controller.signal,update)
  await vi.advanceTimersByTimeAsync(3500)
  expect(fetch).toHaveBeenCalledTimes(2)
  stream.enqueue(new TextEncoder().encode('event: task.progress\ndata: '+JSON.stringify({...task,state:'running',revision:'1:2:0'})+'\n\n'))
  await vi.advanceTimersByTimeAsync(1)
  release(Response.json(task))
  await vi.advanceTimersByTimeAsync(1000)
  expect(update.mock.calls.map(([snapshot])=>snapshot.state)).toEqual(['running'])
  controller.abort()
  await done
})
