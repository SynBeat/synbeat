import { afterEach, describe, expect, it, vi } from 'vitest'
import { request } from 'node:http'
import { stat } from 'node:fs/promises'
import { localModelChannel } from './localModelChannel.js'

const channels: Awaited<ReturnType<typeof localModelChannel>>[] = []
afterEach(async () => { for (const channel of channels.splice(0)) await channel.close() })
function call(socket: string, path = '/v1/chat/completions', key = 'capability', body = '{"model":"pinned"}',extraHeaders:Record<string,string>={}) {
  return new Promise<{status:number;body:string}>((resolve,reject) => {
    const req = request({socketPath:socket,path,method:'POST',headers:{...extraHeaders,Authorization:`Bearer ${key}`}},res => {
      let data = ''; res.on('data',chunk => { data += chunk }); res.on('end',() => resolve({status:res.statusCode!,body:data}))
    })
    req.on('error',reject); req.end(body)
  })
}
it('renews an active owner lease without interrupting its in-flight model stream',async()=>{
 let source!:ReadableStreamDefaultController<Uint8Array>,signal!:AbortSignal
 const forward=vi.fn(async(_family:string,_body:Uint8Array,current:AbortSignal)=>{signal=current;return new Response(new ReadableStream<Uint8Array>({start(controller){source=controller;controller.enqueue(new TextEncoder().encode('before'))}}))})
 const channel=await localModelChannel({capability:'capability',model:'pinned',reauthorizable:true,forward});channels.push(channel)
 channel.authorize(Date.now()+10000)
 const response=call(channel.socket)
 await vi.waitFor(()=>expect(forward).toHaveBeenCalledOnce())
 channel.renew(Date.now()+20000);expect(signal.aborted).toBe(false)
 source.enqueue(new TextEncoder().encode('after'));source.close()
 expect((await response).body).toBe('beforeafter')
 channel.clear();expect(()=>channel.renew(Date.now()+30000)).toThrow('invalid')
})

describe('per-run model channel', () => {
  it('requires a live capability for native tools and waits for their cancellation cleanup before closing',async()=>{
    let cleaned=false
    const nativeTool=vi.fn(async(_operation:unknown,signal:AbortSignal)=>{
      await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}))
      await new Promise(resolve=>setTimeout(resolve,25));cleaned=true
      throw new Error('Cancelled native operation.')
    })
    const channel=await localModelChannel({capability:'capability',model:'pinned',reauthorizable:true,nativeTool,forward:async()=>new Response('model')});channels.push(channel)
    expect((await call(channel.socket,'/native-tools',undefined,'{"operation":"read"}')).status).toBe(403)
    channel.authorize(Date.now()+10000)
    expect((await call(channel.socket,'/native-tools','wrong','{"operation":"read"}')).status).toBe(403)
    expect(nativeTool).not.toHaveBeenCalled()
    const pending=call(channel.socket,'/native-tools',undefined,'{"operation":"read"}').catch(()=>null)
    await vi.waitFor(()=>expect(nativeTool).toHaveBeenCalledOnce())
    await channel.close();await pending
    expect(cleaned).toBe(true)
  })
  it('denies idle and expired environments and reauthorizes only through the trusted host',async()=>{
    const forward=vi.fn(async()=>new Response('authorized'))
    const channel=await localModelChannel({capability:'capability',model:'pinned',reauthorizable:true,forward});channels.push(channel)
    expect((await call(channel.socket)).status).toBe(403)
    channel.authorize(Date.now()+10_000)
    expect((await call(channel.socket)).body).toBe('authorized')
    // Client end can precede the server pipeline's final cleanup.
    await vi.waitFor(()=>expect(channel.clear()).toBe(true))
    expect((await call(channel.socket)).status).toBe(403)
    channel.authorize(Date.now()+20)
    await vi.waitFor(async()=>expect((await call(channel.socket)).status).toBe(403))
    channel.authorize(Date.now()+10_000)
    expect((await call(channel.socket)).status).toBe(200)
    await channel.close()
    expect(()=>channel.authorize(Date.now()+10_000)).toThrow('authorization')
  })
  it('permits only its capability, pinned model and exact model endpoint', async () => {
    const forward = vi.fn(async (_family:string) => new Response('fixture'))
    const channel = await localModelChannel({capability:'capability',model:'pinned',forward}); channels.push(channel)
    // Windows uses a named pipe; POSIX socket mode bits apply only on macOS/Unix.
    if(process.platform!=='win32')expect((await stat(channel.socket)).mode & 0o777).toBe(0o600)
    expect((await call(channel.socket,'/v1/chat/completions','wrong')).status).toBe(403)
    expect((await call(channel.socket,'/v1/chat/completions?url=https://other.test')).status).toBe(403)
    expect((await call(channel.socket,'/files')).status).toBe(403)
    expect((await call(channel.socket,undefined,undefined,'{"model":"other"}')).status).toBe(422)
    expect(forward).not.toHaveBeenCalled()
    expect(await call(channel.socket)).toEqual({status:200,body:'fixture'})
    expect(forward).toHaveBeenCalledOnce()
    expect(forward.mock.calls[0]?.[0]).toBe('chat')
  })
  it('pins DSH to Messages and rejects the Pi and Responses APIs',async()=>{
    const forward=vi.fn(async(_family:string)=>new Response('messages'))
    const channel=await localModelChannel({capability:'capability',model:'pinned',families:['messages'],forward});channels.push(channel)
    expect((await call(channel.socket)).status).toBe(403)
    expect((await call(channel.socket,'/v1/responses')).status).toBe(403)
    expect((await call(channel.socket,'/v1/messages','capability','{"model":"other"}')).status).toBe(422)
    expect(forward).not.toHaveBeenCalled()
    expect((await call(channel.socket,'/v1/messages')).body).toBe('messages')
    expect(forward.mock.calls[0]?.[0]).toBe('messages')
  })
  it('preserves only bounded model protocol headers across the Unix broker',async()=>{
    const forward=vi.fn(async(_family:string,_body:Uint8Array,_signal:AbortSignal,_headers?:Record<string,string>)=>new Response('ok'))
    const channel=await localModelChannel({capability:'capability',model:'pinned',families:['messages'],forward});channels.push(channel)
    await call(channel.socket,'/v1/messages','capability',undefined,{'anthropic-version':'2023-06-01','anthropic-beta':'mid-conversation-tool-changes-2026-07-01',accept:'text/event-stream',cookie:'private','x-deepseek-harness-user-id':'private'})
    expect(forward.mock.calls[0][3]).toEqual({'anthropic-version':'2023-06-01','anthropic-beta':'mid-conversation-tool-changes-2026-07-01',accept:'text/event-stream'})
  })
  it('forwards image-bearing requests above the old text limit only for a vision model',async()=>{
    const body=JSON.stringify({model:'pinned',messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,'+'A'.repeat(2300000)}}]}]})
    const forward=vi.fn(async(_family:string,_body:Uint8Array)=>Response.json({ok:true}))
    const channel=await localModelChannel({imageInput:true,capability:'capability',model:'pinned',forward});channels.push(channel)
    expect((await call(channel.socket,undefined,undefined,body)).status).toBe(200)
    expect(Buffer.from(forward.mock.calls[0][1]).toString()).toBe(body)
  })
  it('rejects oversized input before forwarding', async () => {
    const forward = vi.fn(async () => new Response('unexpected'))
    const channel = await localModelChannel({capability:'capability',model:'pinned',forward}); channels.push(channel)
    expect((await call(channel.socket,undefined,undefined,JSON.stringify({model:'pinned',text:'x'.repeat(2*1024*1024)}))).status).toBe(413)
    expect(forward).not.toHaveBeenCalled()
  })
  it('revokes an in-flight request before a later turn can use the same environment',async()=>{
    let signal:AbortSignal|undefined,hold=true
    const channel=await localModelChannel({capability:'capability',model:'pinned',reauthorizable:true,forward:async(_family,_bytes,current)=>{
      if(!hold)return new Response('next turn')
      signal=current
      return new Promise((_resolve,reject)=>current.addEventListener('abort',()=>reject(new Error('revoked')),{once:true}))
    }});channels.push(channel)
    channel.authorize(Date.now()+10_000)
    const first=call(channel.socket).catch(()=>undefined)
    await vi.waitFor(()=>expect(signal).toBeDefined())
    expect(channel.clear()).toBe(false)
    await first;expect(signal?.aborted).toBe(true)
    expect((await call(channel.socket)).status).toBe(403)
    hold=false;channel.authorize(Date.now()+10_000)
    expect((await call(channel.socket)).body).toBe('next turn')
  })
  it('aborts the upstream and removes the capability endpoint when the run closes', async () => {
    let upstreamSignal: AbortSignal | undefined
    const channel = await localModelChannel({capability:'capability',model:'pinned',forward:async (_family,_body,signal) => {
      upstreamSignal = signal
      return new Promise((_resolve,reject) => signal.addEventListener('abort',() => reject(new Error('closed')),{once:true}))
    }})
    const pending = call(channel.socket).catch(() => undefined)
    await vi.waitFor(() => expect(upstreamSignal).toBeDefined())
    await channel.close(); await pending
    expect(upstreamSignal?.aborted).toBe(true)
    await expect(stat(channel.socket)).rejects.toMatchObject({code:'ENOENT'})
  })
})
