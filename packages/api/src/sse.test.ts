import {expect,it} from 'vitest'
import {Hono} from 'hono'
import {cors} from 'hono/cors'
import {logger} from 'hono/logger'
import {serve} from '@hono/node-server'
import type {AddressInfo} from 'node:net'
import {streamSSE} from './sse.js'

it.each([false,true])('streams progress with final transport headers (Hub middleware: %s)',async middleware=>{
  let finish!:()=>void,completed=false
  const gate=new Promise<void>(resolve=>{finish=resolve})
  const app=new Hono()
  if(middleware){app.use('*',cors());app.use('*',logger(()=>{}))}
  app.get('/',c=>streamSSE(c,async stream=>{
    await stream.writeSSE({event:'task.progress',data:JSON.stringify({phase:'thinking'})})
    await gate
    completed=true
    await stream.writeSSE({event:'run.completed',data:'{}'})
  }))
  const server=serve({fetch:app.fetch,hostname:'127.0.0.1',port:0})
  try{
    if(!server.listening)await new Promise<void>(resolve=>server.once('listening',resolve))
    const response=await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`,{signal:AbortSignal.timeout(5000)})
    expect(response.headers.get('cache-control')).toBe('no-store, no-transform')
    expect(response.headers.get('x-accel-buffering')).toBe('no')
    const reader=response.body!.getReader(),first=await reader.read()
    expect(new TextDecoder().decode(first.value)).toContain('thinking')
    expect(completed).toBe(false)
    finish();while(!(await reader.read()).done){/* Drain the terminal frame. */}
    expect(completed).toBe(true)
  }finally{finish();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))}
})
