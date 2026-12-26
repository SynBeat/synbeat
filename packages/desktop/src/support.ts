import { localText } from './nativeLanguage.js'
import { isNativeStartupDiagnostic } from './nativeStartupDiagnostics.js'
import { lstat, readFile, rename, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { hubOrigin } from './hubClient.js'
import { assertPrivateStorage, ensurePrivateDirectory } from '@synbeat/local-workspace/privateStorage'

/** Deployment-owned configuration; renderer requests cannot add HTTP exceptions. */
export async function loadTrustedHttpOrigins(directory:string):Promise<string[]> {
  const path=join(directory,'trusted-hubs.json')
  try {
    const stat=await lstat(path)
    if(!stat.isFile()||stat.nlink!==1||stat.size>8192)throw new Error('Unsafe trusted Hub configuration.')
    const value=JSON.parse(await readFile(path,'utf8'))
    if(value.version!==1||!Array.isArray(value.httpOrigins)||value.httpOrigins.length>32)throw new Error('Invalid trusted Hub configuration.')
    return [...new Set<string>(value.httpOrigins.map((entry:unknown)=>{
      if(typeof entry!=='string'||new URL(entry).protocol!=='http:')throw new Error('Trusted HTTP entries must be individual HTTP origins.')
      return hubOrigin(entry,[new URL(entry).origin])
    }))]
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error}
}
export async function loadHubConnection(root:string,override?:string,trustedHttpOrigins:readonly string[]=[]):Promise<{origin:string;managed:boolean}> {
  if(override)return {origin:hubOrigin(override,trustedHttpOrigins),managed:true}
  const path=join(root,'connection.json')
  try{
    const stat=await lstat(path)
    if(!stat.isFile())throw new Error('Unsafe connection settings.')
    assertPrivateStorage(path)
    const value=JSON.parse(await readFile(path,'utf8'))
    return {origin:hubOrigin(value.origin,trustedHttpOrigins),managed:false}
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  return {origin:'http://127.0.0.1:8000',managed:false}
}
export async function saveHubConnection(root:string,value:string,trustedHttpOrigins:readonly string[]=[]) {
  ensurePrivateDirectory(root)
  const origin=hubOrigin(value.trim(),trustedHttpOrigins),temporary=join(root,`connection-${randomUUID()}.tmp`)
  try { await writeFile(temporary,JSON.stringify({version:1,origin}),{flag:'wx',mode:0o600}); await rename(temporary,join(root,'connection.json')) }
  finally { await rm(temporary,{force:true}) }
  return origin
}
export async function connectionResponse(request:Request,input:{root:string;connection:{origin:string;managed:boolean};trustedHttpOrigins?:readonly string[];signedIn:boolean;fetch?:typeof fetch;restart():void}):Promise<Response> {
  if(request.method==='GET')return Response.json(input.connection,{headers:{'Cache-Control':'no-store'}})
  if(request.method!=='POST')return new Response(null,{status:405})
  if(input.connection.managed)return Response.json({detail:localText("Server address supplied by launch configuration.", "服务器地址由启动配置指定。")},{status:403})
  if(input.signedIn)return Response.json({detail:localText("Sign out before changing servers.", "请先退出登录，再更换服务器。")},{status:409})
  try{
    const text=await request.text();if(text.length>2048)return new Response(null,{status:413})
    const body=JSON.parse(text);if(typeof body.origin!=='string')throw new Error('Invalid origin')
    let origin:string
    try{origin=hubOrigin(body.origin.trim(),input.trustedHttpOrigins)}catch{return Response.json({detail:localText("Enter an HTTPS server URL without paths or credentials. HTTP is allowed only for localhost or explicitly trusted servers.", "请输入 HTTPS 服务器地址；HTTP 仅支持本机或设备明确配置的可信服务器。地址不能包含路径或账号。")},{status:422})}
    const response=await(input.fetch??fetch)(origin+'/api/hub/health',{redirect:'error',signal:AbortSignal.any([request.signal,AbortSignal.timeout(5000)])})
    if(!response.ok)return Response.json({detail:localText("Cannot connect. Check the server address.", "无法连接这个服务器，请检查地址。")},{status:502})
    const health=await response.json() as {status?:string;service?:string}
    if(health.status!=='ok'||health.service!=='synbeat-hub')return Response.json({detail:localText("No SynBeat service found at this address.", "这个地址没有返回可用的 SynBeat 服务。")},{status:502})
    request.signal.throwIfAborted()
    await saveHubConnection(input.root,origin,input.trustedHttpOrigins)
    input.restart()
    return Response.json({ok:true,restarting:true})
  }catch{return Response.json({detail:localText("Cannot save connection settings. Check server and local permissions.", "无法保存连接设置，请检查服务器和本机权限。")},{status:502})}
}
export function desktopSupportReport(input:{appVersion:string;electronVersion:string;nodeVersion?:string;harnesses:string[];packaged:boolean;origin:string;signedIn:boolean;diagnostics:string[]}) {
  const url=new URL(input.origin)
  return {version:1,createdAt:new Date().toISOString(),app:{version:input.appVersion,platform:process.platform,arch:process.arch,electron:input.electronVersion,packaged:input.packaged},runtime:{nodeVersion:input.nodeVersion||null,harnesses:input.harnesses},connection:{protocol:url.protocol,loopback:['localhost','127.0.0.1','[::1]'].includes(url.hostname),signedIn:input.signedIn},diagnostics:input.diagnostics.filter(code=>code==='node-start-failed'||isNativeStartupDiagnostic(code)).slice(-20)}
}
