import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {PostgresApprovalStore,PostgresToolExecutionStore,type PostgresDatabase} from '@synbeat/core/postgres'
import {PostgresApprovalService} from '../services/postgresApprovalService.js'
import type {PostgresExecutionAuthorizationService} from '../services/postgresExecutionAuthorization.js'
import {PostgresToolAuthorizationService} from '../services/postgresToolAuthorization.js'
import {decodeRunGrantCapability} from '@synbeat/security'

export interface StoredEgressPolicy {enabled:boolean;proxyOrigin:string;protectedHosts:string[]}
export function mcpNetworkOrigin(operation:{kind:'http'|'connect';target:string},mcps:readonly {url:string}[]=[]):string|undefined {
  const target=new URL(operation.kind==='connect'?'https://'+operation.target:operation.target)
  // CONNECT identifies a TCP destination, not the protocol inside the tunnel.
  // Take the scheme from the pinned grant only when that destination is unambiguous.
  const origins=new Set(mcps.map(m=>new URL(m.url)).filter(endpoint=>operation.kind==='connect'
    ?endpoint.hostname===target.hostname&&(endpoint.port||(endpoint.protocol==='https:'?'443':'80'))===(target.port||'443')
    :endpoint.origin===target.origin).map(endpoint=>endpoint.origin))
  return origins.size===1?[...origins][0]:undefined
}
/** The gateway opens sockets. This endpoint only checks a SQL-backed capability
 * and obtains a durable human decision; a catalog URL alone is never authority. */
export function createStoredEgressRoutes(database:PostgresDatabase,authorization:PostgresExecutionAuthorizationService,policy:()=>StoredEgressPolicy,tools=new PostgresToolAuthorizationService(database)){
  const router=new Hono(),pending=new Map<string,number>()
  let total=0
  router.use('*',bodyLimit({maxSize:8192,onError:c=>c.json({error:'Network operation is too large'},413)}))
  router.post('/:action',async c=>{
    c.header('Cache-Control','no-store')
    const action=c.req.param('action')
    if(!['authorize','check'].includes(action))return c.json({error:'Unknown operation'},404)
    const header=c.req.header('authorization')??''
    if(!header.startsWith('Bearer '))return c.json({error:'Run capability required'},401)
    const capability=header.slice(7)
    const active=async()=>{
      if(capability.length>65536)throw new Error('Invalid capability')
      // Decode only to select the verifier. Both verifiers check the signature
      // and their own SQL grant table; there is no fallback on verification failure.
      const tool=decodeRunGrantCapability(capability).payload.harness==='tools-only'
      const settings=policy(),current=await(tool?tools.checkActive(capability):authorization.checkActive(capability)),g=current.grant.payload
      if(!settings.enabled||!g.network.egress||g.network.mode!=='restricted'||g.network.egress.proxyOrigin!==settings.proxyOrigin
        ||g.executionTarget||!g.approvalPolicy)throw new Error('Inactive egress authority')
      const mcp=g.toolExecution?.mcpOnly?await new PostgresToolExecutionStore(database,{organizationId:current.context.organizationId,userId:current.context.userId})
        .activeMcpServer({jobId:g.runId,attempt:g.attempt,toolGrantDigest:current.grant.payloadDigest}):undefined
      return {current,settings,g,tool,mcp}
    }
    let initial:Awaited<ReturnType<typeof active>>
    try{initial=await active()}catch{return c.json({error:'Network authority is no longer active'},403)}
    const info=(checked:typeof initial)=>({runId:checked.g.runId,expiresAt:checked.g.expiresAt,protectedHosts:checked.settings.protectedHosts})
    if(action==='check')return c.json(info(initial))
    let operation:{kind:'http'|'connect';target:string;method:string}
    try{
      const value=await c.req.json()
      if(!value||!['http','connect'].includes(value.kind)||typeof value.target!=='string'||value.target.length>4096
        ||Object.keys(value).some(k=>!['kind','target','method'].includes(k)))throw new Error()
      const url=new URL(value.kind==='connect'?'https://'+value.target:value.target)
      if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hash
        ||value.kind==='connect'&&(url.pathname!=='/'||url.search))throw new Error()
      const method=value.kind==='connect'?'CONNECT':String(value.method??'').toUpperCase()
      if(!/^[A-Z]{1,20}$/.test(method)||value.kind!=='connect'&&['CONNECT','TRACE'].includes(method))throw new Error()
      operation={kind:value.kind,target:value.kind==='connect'?`${url.hostname}:${url.port||443}`:url.href,method}
    }catch{return c.json({error:'Invalid network operation'},400)}
    if(initial.mcp){
      const endpoint=new URL(initial.mcp.url),target=new URL(operation.kind==='connect'?'https://'+operation.target:operation.target)
      if(operation.kind==='connect'?endpoint.protocol!=='https:'||endpoint.host!==target.host:endpoint.origin!==target.origin)return c.json({error:'MCP destination does not match the dispatched call'},403)
      // The exact MCP operation already has a durable human decision. This
      // connection cannot expand it to any other server or a later call.
      try{const checked=await active();if(checked.mcp?.id!==initial.mcp.id)throw new Error();return c.json(info(checked))}catch{return c.json({error:'MCP authority is no longer active'},403)}
    }
    if((initial.current.context.environment?.effectivePermissionMode??initial.g.approvalPolicy!.mode)==='full'){
      try{
        const checked=await active()
        if((checked.current.context.environment?.effectivePermissionMode??checked.g.approvalPolicy!.mode)==='full')return c.json(info(checked))
        initial=checked
      }catch{return c.json({error:'Network authority is no longer active'},403)}
    }
    const {g,current}=initial,key=g.organizationId+':'+g.runId+':'+g.attempt,count=pending.get(key)??0
    if(count>=8||total>=128)return c.json({error:'Too many pending network approvals'},429)
    pending.set(key,count+1);total++
    const service=new PostgresApprovalService(new PostgresApprovalStore(database,{organizationId:current.context.organizationId,userId:current.context.userId}),
      {jobId:g.runId,attempt:g.attempt,...(initial.tool?{toolGrantDigest:current.grant.payloadDigest}:{grantDigest:current.grant.payloadDigest})},g.systemSessionId,c.req.raw.signal)
    const networkOrigin=mcpNetworkOrigin(operation,g.mcps)
    let requestId:string|undefined
    try{
      const request=await service.createRequest({sessionId:g.systemSessionId,toolName:'network_connection',
        toolInput:networkOrigin?{...operation,connection_scope:'run',origin:networkOrigin}:operation,severity:'high',
        summary:networkOrigin?`允许在本次运行中连接 MCP ${networkOrigin} 并收发数据`:`允许连接 ${operation.target}，在本次连接中收发数据`,
        timeoutMs:Math.max(1,Math.min(300000,Date.parse(g.expiresAt)-Date.now()))},g.runId,networkOrigin)
      requestId=request.id
      const decision=await service.waitForDecision(request.id,request.timeoutMs,Boolean(networkOrigin))
      if(decision!=='approved'||c.req.raw.signal.aborted)return c.json({error:'Network operation was not approved'},403)
      return c.json(info(await active()))
    }catch{return c.json({error:'Network authority is no longer active'},403)}
    finally{
      // A shared decision belongs to the run; disconnecting one HTTP request
      // must not cancel another request waiting for the same MCP destination.
      if(requestId&&!networkOrigin)await service.cancelRequest(requestId,'Network approval finished').catch(()=>undefined)
      const remaining=(pending.get(key)??1)-1
      if(remaining)pending.set(key,remaining);else pending.delete(key)
      total--
    }
  })
  return router
}
