import {MAX_MODEL_REQUEST_BYTES} from '@synbeat/types'
import { request } from 'node:http'
import { Readable } from 'node:stream'

/** Used by the trusted OpenCode plugin; no public network is opened for the child. */
export function installNativeModelFetch(socket=process.env.SYNBEAT_EXECUTOR_MODEL_SOCKET) {
  if(!socket)return
  const native=globalThis.fetch
  globalThis.fetch=async(input,init)=>{
    const original=new Request(input,init),url=new URL(original.url)
    if(url.origin!=='https://model.synbeat.invalid')return native(original)
    const betaMessages=url.pathname==='/v1/messages'&&url.search==='?beta=true'
    if(original.method!=='POST'||url.search&&!betaMessages||!['/v1/chat/completions','/v1/messages','/v1/responses'].includes(url.pathname))throw new Error('Unauthorized model request')
    const body=new Uint8Array(await original.arrayBuffer());if(body.length>MAX_MODEL_REQUEST_BYTES)return Response.json({error:{message:'模型请求超过 24 MiB，请缩小图片或减少图片数量。',type:'invalid_request_error'}},{status:413})
    return new Promise<Response>((resolve,reject)=>{
      const headers:Record<string,string>={'content-type':'application/json'}
      for(const name of ['authorization','x-api-key','accept','anthropic-version','anthropic-beta']){const value=original.headers.get(name);if(value)headers[name]=value}
      const outgoing=request({socketPath:socket,path:url.pathname,method:'POST',headers,signal:original.signal},incoming=>resolve(new Response(Readable.toWeb(incoming)as ReadableStream<Uint8Array>,{status:incoming.statusCode||502,headers:{'content-type':incoming.headers['content-type']||'application/json'}})))
      outgoing.on('error',reject);outgoing.end(body)
    })
  }
}
