import { createServer } from 'node:http'
import { chmod, mkdir, mkdtemp, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {modelRequestByteLimit} from '@synbeat/types'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { ensurePrivateDirectory } from '@synbeat/local-workspace'

/** Per-run Unix endpoint: fixed provider/model, no generic HTTP proxy and no user token in child. */
export async function localModelChannel(input: { imageInput?:boolean;root?:string;capability:string; model:string; families?:readonly string[]; reauthorizable?:boolean; nativeTool?(operation:unknown,signal:AbortSignal):Promise<unknown>; forward(family:string,body:Uint8Array,signal:AbortSignal,headers?:Record<string,string>):Promise<Response> }) {
  const root = input.root ? await mkdir(input.root,{mode:0o700}).then(()=>realpath(input.root!)) : await realpath(await mkdtemp(process.platform==='win32'?join(tmpdir(),'ax-model-'):'/private/tmp/ax-model-'))
  ensurePrivateDirectory(root)
  const socket = process.platform==='win32'?'\\\\.\\pipe\\LOCAL\\SynBeat-'+randomUUID()+'-model':join(root,'m.sock'), controller = new AbortController()
  let active = 0
  let authorization: {controller:AbortController;expiresAt:number}|undefined = input.reauthorizable ? undefined : {controller:new AbortController(),expiresAt:Infinity}
  let expiry:ReturnType<typeof setTimeout>|undefined
  const responses=new Set<import('node:http').ServerResponse>()
  const nativeOperations=new Set<Promise<unknown>>()
  const clear=()=>{if(expiry)clearTimeout(expiry);authorization?.controller.abort();authorization=undefined;for(const response of responses)response.destroy();return active===0}
  const server = createServer(async(req,res) => {
    const family = ({ '/v1/chat/completions':'chat','/v1/responses':'responses','/v1/messages':'messages' } as Record<string,string>)[req.url || '']
    const nativeTool=req.url==='/native-tools'&&Boolean(input.nativeTool)
    const key = req.headers.authorization?.replace(/^Bearer /,'') || req.headers['x-api-key']
    const authority=authorization
    if (!authority || authority.expiresAt<=Date.now() || controller.signal.aborted || !nativeTool&&(!family || !(input.families||['chat']).includes(family)) || req.method !== 'POST' || key !== input.capability || active >= 2) { res.writeHead(403).end(); return }
    active++;responses.add(res)
    const disconnected = new AbortController(); res.once('close',()=>disconnected.abort())
    try {
      const chunks:Buffer[]=[];let size=0
      for await(const chunk of req) { size+=chunk.length;if(size>(nativeTool?2*1024*1024:modelRequestByteLimit(input.imageInput))){res.writeHead(413,{'Content-Type':'application/json'}).end(JSON.stringify({error:{message:'模型请求过大，请缩小图片、减少图片数量，或检查模型的图片能力设置。',type:'invalid_request_error'}}));return}chunks.push(Buffer.from(chunk)) }
      if(nativeTool){
        try{
          if(authority!==authorization||authority.controller.signal.aborted)throw new Error('Run authorization expired.')
          const operation=input.nativeTool!(JSON.parse(Buffer.concat(chunks).toString()),AbortSignal.any([controller.signal,disconnected.signal,authority.controller.signal]))
          nativeOperations.add(operation)
          let result:unknown
          try{result=await operation}finally{nativeOperations.delete(operation)}
          res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(result))
        }catch(error){res.writeHead(422,{'Content-Type':'application/json'}).end(JSON.stringify({error:error instanceof Error?error.message:'Native tool failed.'}))}
        return
      }
      let body:Record<string,unknown>
      try { body=JSON.parse(Buffer.concat(chunks).toString());if(!body || typeof body!=='object' || Array.isArray(body) || body.model!==input.model)throw new Error() } catch {res.writeHead(422,{'Content-Type':'application/json'}).end(JSON.stringify({error:{message:'Local model request must be valid JSON with the authorized model.',type:'invalid_request_error'}}));return}
      if(authority!==authorization || authority.controller.signal.aborted){res.writeHead(403).end();return}
      const modelHeaders:Record<string,string>={}
      for(const name of ['accept','anthropic-version','anthropic-beta']){const value=req.headers[name];if(typeof value==='string'&&value.length<=512)modelHeaders[name]=value}
      const response=await input.forward(family,new Uint8Array(Buffer.concat(chunks)),AbortSignal.any([controller.signal,disconnected.signal,authority.controller.signal]),modelHeaders)
      res.writeHead(response.status,{'Content-Type':response.headers.get('content-type')||'application/json'})
      if(response.body)await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),res);else res.end()
    }catch{if(!res.headersSent)res.writeHead(502).end();else res.destroy()}finally{active--;responses.delete(res)}
  })
  try { await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve)});if(process.platform!=='win32')await chmod(socket,0o600) }
  catch(error){server.close();await rm(root,{recursive:true,force:true});throw error}
  return {socket,clear,renew:(expiresAt:number)=>{
    if(!authorization||controller.signal.aborted||authorization.controller.signal.aborted||authorization.expiresAt<=Date.now()||!Number.isFinite(expiresAt)||expiresAt<=authorization.expiresAt)throw new Error('Model channel renewal is invalid.')
    if(expiry)clearTimeout(expiry);authorization.expiresAt=expiresAt;expiry=setTimeout(clear,Math.max(1,expiresAt-Date.now()));expiry.unref()
  },authorize:(expiresAt:number)=>{
    if(!input.reauthorizable || controller.signal.aborted || !Number.isFinite(expiresAt) || expiresAt<=Date.now())throw new Error('Model channel authorization is invalid.')
    clear();authorization={controller:new AbortController(),expiresAt};expiry=setTimeout(clear,Math.max(1,expiresAt-Date.now()));expiry.unref()
  },close:async()=>{clear();controller.abort();await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections()});await Promise.allSettled([...nativeOperations]);await rm(root,{recursive:true,force:true})}}
}
