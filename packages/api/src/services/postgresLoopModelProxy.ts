import {randomBytes,timingSafeEqual} from 'node:crypto'
import {createServer} from 'node:http'
import {getRequestListener} from '@hono/node-server'
import {Hono} from 'hono'
import {encodeRunGrantCapability} from '@synbeat/security'
import type {SignedRunGrant} from '@synbeat/types'
import type {PostgresExecutionAuthorizationService} from './postgresExecutionAuthorization.js'
import {createStoredModelGateway,type ModelGatewayPhase} from '../routes/modelGatewayStored.js'
import {formatModelFailureMessage,type ModelResponseFailure} from './modelGatewayError.js'

/** A disposable loopback SDK endpoint. The SDK receives a random local token;
 * PostgreSQL model authorization, credential resolution and metering stay in Hub. */
export interface PostgresLoopModelBinding {authorization:PostgresExecutionAuthorizationService;grant:SignedRunGrant;
  providerId:string;signal:AbortSignal;supervisedBy?:AbortSignal;env?:NodeJS.ProcessEnv;onModelRequest?:()=>void;onModelResponse?:(status:number,detail?:ModelResponseFailure)=>void;onUpstreamProgress?:(phase:ModelGatewayPhase)=>void}

/** Stable local endpoint, with authority supplied afresh by the host each turn. */
export async function openPostgresResidentModelProxy() {
  let active:ReturnType<typeof binding>|undefined,pending=0
  const idleWaiters=new Set<()=>void>()
  const notifyIdle=()=>{if(pending===0)for(const wake of idleWaiters){idleWaiters.delete(wake);wake()}}
  const binding=(input:PostgresLoopModelBinding)=>({input,capability:encodeRunGrantCapability(structuredClone(input.grant)),
    gateway:createStoredModelGateway(input.authorization,input.env,input.onUpstreamProgress,input.supervisedBy)})
  const controller=new AbortController()
  const token=randomBytes(32).toString('hex'),app=new Hono()
  app.onError(()=>Response.json({error:'Model execution is unavailable'},{status:503}))
  app.all('*',async c=> {
    const supplied=c.req.header('x-api-key')??c.req.header('authorization')?.replace(/^Bearer /,'')??''
    if(Buffer.byteLength(supplied)!==Buffer.byteLength(token)||!timingSafeEqual(Buffer.from(supplied),Buffer.from(token))) return c.json({error:'Invalid local model token'},403)
    const turn=active
    if(!turn||turn.input.signal.aborted||controller.signal.aborted) return c.json({error:'Execution stopped'},403)
    const {input,capability,gateway}=turn,signal=AbortSignal.any([controller.signal,input.signal])
    const url=new URL(c.req.url),path=url.pathname
    if(c.req.method!=='POST'||!['/messages','/v1/messages','/chat/completions','/v1/chat/completions','/responses','/v1/responses'].includes(path)) return c.json({error:'Unsupported model operation'},404)
    const headers=new Headers(c.req.raw.headers)
    headers.delete('x-api-key');headers.delete('cookie');headers.set('authorization','Bearer '+capability)
    try {input.onModelRequest?.()} catch { /* Progress is observational. */ }
    pending++
    let released=false
    const release=()=>{if(!released){released=true;pending--;notifyIdle()}}
    try {
    const response=await gateway.fetch(new Request(`http://model.invalid/${encodeURIComponent(input.providerId)}${path}${url.search}`,{
      method:'POST',headers,body:c.req.raw.body,signal:AbortSignal.any([c.req.raw.signal,signal]),duplex:'half',
    } as RequestInit))
    const headerCode=response.headers.get('x-synbeat-error-code')
    const outgoingHeaders=new Headers(response.headers)
    outgoingHeaders.delete('x-synbeat-error-code')
    if(!response.ok){
      const chunks:Uint8Array[]=[]
      let previewBytes=0,exhausted=!response.body
      const reader=response.body?.getReader()
      if(reader){
        while(previewBytes<16384){
          const chunk=await reader.read()
          if(chunk.done){exhausted=true;break}
          chunks.push(chunk.value)
          previewBytes+=chunk.value.byteLength
        }
      }
      const preview=previewBytes?Buffer.concat(chunks):Buffer.alloc(0)
      const detail=formatModelFailureMessage(response.status,preview.toString('utf8'),headerCode)
      try {input.onModelResponse?.(response.status,detail)} catch { /* Observational only. */ }
      if(exhausted||!reader){
        release()
        return new Response(previewBytes?preview:null,{status:response.status,headers:outgoingHeaders})
      }
      let sentPreview=false
      return new Response(new ReadableStream({
        async pull(stream){
          if(!sentPreview){sentPreview=true;stream.enqueue(preview);return}
          try{const chunk=await reader.read();if(chunk.done){release();stream.close()}else stream.enqueue(chunk.value)}
          catch(error){release();stream.error(error)}
        },
        async cancel(reason){try{await reader.cancel(reason)}finally{release()}},
      }),{status:response.status,headers:outgoingHeaders})
    }
    try {input.onModelResponse?.(response.status)} catch { /* Observational only. */ }
    if(!response.body){release();return new Response(null,{status:response.status,headers:outgoingHeaders})}
    const reader=response.body.getReader()
    return new Response(new ReadableStream({
      async pull(stream){try{const chunk=await reader.read();if(chunk.done){release();stream.close()}else stream.enqueue(chunk.value)}catch(error){release();stream.error(error)}},
      async cancel(reason){try{await reader.cancel(reason)}finally{release()}},
    }),{status:response.status,headers:outgoingHeaders})
    } catch(error){release();throw error}
  })
  const server=createServer(getRequestListener(app.fetch))
  let closing:Promise<void>|undefined
  const close=()=> {
    active=undefined
    controller.abort()
    return closing??=new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections()})
  }
  try {
    await new Promise<void>((resolve,reject)=> {
      server.once('error',reject)
      server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolve()})
    })
    const address=server.address()
    if(!address||typeof address==='string') throw new Error('Model broker failed to listen')
    return {baseUrl:`http://127.0.0.1:${address.port}`,apiKey:token,close,
      bind(input:PostgresLoopModelBinding){input.signal.throwIfAborted();if(active||pending||closing)throw new Error('Model channel is not idle');active=binding(input)},
      renew(grant:SignedRunGrant){
        if(!active||active.input.signal.aborted||controller.signal.aborted)throw new Error('Model channel is not active')
        const next=structuredClone(grant)
        active={...active,input:{...active.input,grant:next},capability:encodeRunGrantCapability(next)}
      },
      clear(){active=undefined;return pending===0},
      drain(timeoutMs=2000){
        active=undefined
        if(pending===0) return Promise.resolve(true)
        return new Promise<boolean>(resolve=>{
          let settled=false
          const done=()=>{if(!settled){settled=true;clearTimeout(timer);idleWaiters.delete(done);resolve(pending===0)}}
          const timer=setTimeout(done,Math.max(1,timeoutMs))
          timer.unref()
          idleWaiters.add(done)
        })
      },
    }
  } catch(error) {await close();throw error}
}

export async function openPostgresLoopModelProxy(input:PostgresLoopModelBinding) {
  input.signal.throwIfAborted()
  const proxy=await openPostgresResidentModelProxy()
  const onAbort=()=>{void close()}
  const close=()=>{input.signal.removeEventListener('abort',onAbort);return proxy.close()}
  try{proxy.bind(input);input.signal.addEventListener('abort',onAbort,{once:true});if(input.signal.aborted){await close();input.signal.throwIfAborted()}}
  catch(error){await close();throw error}
  return {...proxy,close}
}
