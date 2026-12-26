import { privateScheduleTool } from '../services/privateScheduleService.js'
import { privateFollowupTool } from '../services/privateFollowupService.js'
import { AgentMemoryService } from '../services/agentMemoryService.js'
import { publishNodeArtifacts } from '../services/nodeArtifactService.js'
import { Hono } from 'hono'
import { getRawDatabase, HttpError } from '@synbeat/core'
import type { ExecutorEvent, NodeRunEnvelope } from '@synbeat/types'
import { modelFamily,modelRequestByteLimit } from '@synbeat/types'
import { requireUser } from '../middleware/auth.js'
import { PrivateExecutionControlService } from '../services/privateExecutionControlService.js'
import { RemoteToolQueueService } from '../services/remoteToolQueueService.js'
import { ExecutionNodeService } from '../services/executionNodeService.js'
import { DeviceFileService } from '../services/deviceFileService.js'
import { DeviceWorkspaceService } from '../services/deviceWorkspaceService.js'
import { NativeRuntimeTaskService } from '../services/nativeRuntimeTaskService.js'
import { createDesktopModelRoutes } from './desktopModel.js'
import { usageContextForRun } from '../services/modelUsageService.js'
import {sharedInputSnapshot} from '../services/nodeSharedFiles.js'
import {roomSharedDir} from '../workspacePaths.js'

async function boundedJson(request:Request,limit=2*1024*1024):Promise<any>{
  const reader=request.body?.getReader(),chunks:Uint8Array[]=[];let size=0
  try{if(reader)while(true){const next=await reader.read();if(next.done)break;size+=next.value.length;if(size>limit)throw new HttpError(413,'请求过大。');chunks.push(next.value)}}finally{reader?.releaseLock()}
  const bytes=Buffer.concat(chunks);try{const value=JSON.parse(bytes.toString());if(!value||typeof value!=='object'||Array.isArray(value))throw new Error();return value}catch{throw new HttpError(422,'请求格式无效。')}
}
export function createExecutionNodeRoutes(db:Parameters<typeof createDesktopModelRoutes>[0],transport:typeof fetch=fetch,nativeTasks=new NativeRuntimeTaskService()){
  const router=new Hono(),service=new ExecutionNodeService(),privateTasks=new PrivateExecutionControlService(),tools=new RemoteToolQueueService()
  const authenticated=(c:any)=>service.authenticate(requireUser(c),c.req.param('nodeId'),c.req.header('x-synbeat-node-epoch')||'',c.req.header('x-synbeat-node-token')||'')
  const devices = new DeviceWorkspaceService(), files = new DeviceFileService()
  router.get('/devices', c => c.json(devices.devices(requireUser(c)), 200, { 'Cache-Control': 'no-store' }))
  router.delete('/devices/mobile-presence/:id', c => {
    devices.removePhone(requireUser(c), c.req.param('id'))
    return c.json({ ok: true })
  })
  router.post('/devices/mobile-presence', async c => {
    devices.touchPhone(requireUser(c), await boundedJson(c.req.raw, 1024))
    return c.json({ ok: true })
  })
  router.post('/nodes/:nodeId/agent-workspaces', async c => {
    const node = authenticated(c)
    return c.json(devices.authorize(requireUser(c), node, await boundedJson(c.req.raw, 4096)))
  })
  router.post('/nodes/register',async c=>{const body=await boundedJson(c.req.raw,4096);if(body.version!==2||!body.capabilities)throw new HttpError(422,'Device protocol and capabilities required');return c.json(service.register(requireUser(c),String(body.deviceId||''),String(body.name||'我的电脑'),body.capabilities))})
  router.post('/nodes/:nodeId/poll',async c=>{const node=authenticated(c),body=await boundedJson(c.req.raw,64*1024)
    const cursors=body.commandCursors
    if(!cursors||typeof cursors!=='object'||Array.isArray(cursors)||Object.keys(cursors).length>256||Object.entries(cursors).some(([id,value])=>!id||id.length>256||!Number.isSafeInteger(value)||Number(value)<0))throw new HttpError(422,'Invalid per-run command cursors')
    const result=service.poll(node,cursors)
    const remoteOwner=body.native_execution&&c.req.header('X-Synbeat-Native-Remote')==='1'?nativeTasks.remoteOwner(requireUser(c),node):undefined
    // Leave commands for the device's long poll instead of claiming them here.
    const remote=remoteOwner&&!nativeTasks.remote.waiting(remoteOwner)?nativeTasks.remote.poll(remoteOwner):undefined
    return c.json({...result,remote,remoteWait:remoteOwner!==undefined,...(body.file_access?.version===1?{file_requests:files.poll(requireUser(c),node,body.file_access.busy)}:{}),...(body.private_execution?{private_tasks:privateTasks.poll(requireUser(c),node,body.private_execution)}:{}),...(body.tool_execution?{tool_execution:tools.poll(requireUser(c),node,body.tool_execution)}:{}),...(body.native_execution?{native_tasks:nativeTasks.poll(requireUser(c),node,body.native_execution)}:{})},200,{'Cache-Control':'no-store'})})
  router.post('/nodes/:nodeId/files/:requestId/input', c => c.json(files.input(requireUser(c), authenticated(c), c.req.param('requestId')), 200, { 'Cache-Control': 'no-store' }))
  router.post('/nodes/:nodeId/files/:requestId/result', async c => {
    const node = authenticated(c)
    return c.json(files.report(requireUser(c), node, c.req.param('requestId'), await boundedJson(c.req.raw, 29 * 1024 * 1024)), 200, { 'Cache-Control': 'no-store' })
  })
  router.post('/nodes/:nodeId/native-tasks/remote-wait',async c=>{
    const owner=()=>nativeTasks.remoteOwner(requireUser(c),authenticated(c))
    return c.json({remote:await nativeTasks.remote.wait(owner,c.req.raw.signal)},200,{'Cache-Control':'no-store'})
  })
  router.post('/nodes/:nodeId/native-tasks/remote/:id',async c=>{
    const owner=nativeTasks.remoteOwner(requireUser(c),authenticated(c))
    return c.json(await nativeTasks.remote.answer(owner,c.req.param('id'),await boundedJson(c.req.raw,12*1024*1024)),200,{'Cache-Control':'no-store'})
  })
  router.post('/nodes/:nodeId/native-tasks/:taskId/report',async c=>c.json(nativeTasks.report(requireUser(c),authenticated(c),c.req.param('taskId'),await boundedJson(c.req.raw,1024)),200,{'Cache-Control':'no-store'}))
  router.post('/nodes/:nodeId/native-configurations',async c=>c.json(nativeTasks.prepare(requireUser(c),authenticated(c),await boundedJson(c.req.raw,8192)),200,{'Cache-Control':'no-store'}))
  router.post('/nodes/:nodeId/tool-bindings',async c=>c.json(tools.bind(requireUser(c),authenticated(c),await boundedJson(c.req.raw,8192))))
  router.post('/nodes/:nodeId/tool-calls/:callId/result',async c=>c.json(tools.report(requireUser(c),authenticated(c),c.req.param('callId'),await boundedJson(c.req.raw,2*1024*1024))))
  router.post('/nodes/:nodeId/private-bindings',async c=>c.json(privateTasks.bind(requireUser(c),authenticated(c),await boundedJson(c.req.raw,8192))))
  router.post('/nodes/:nodeId/private-tasks/:taskId/report',async c=>c.json(privateTasks.report(requireUser(c),authenticated(c),c.req.param('taskId'),await boundedJson(c.req.raw,10*1024*1024))))
  router.post('/nodes/:nodeId/private-tasks/:taskId/schedule',async c=>{
    const user=requireUser(c),node=authenticated(c),run=c.req.param('taskId'),input=await boundedJson(c.req.raw,32768)
    const authority=privateTasks.deviceMemoryAuthority(user,node,run)
    c.req.raw.signal.throwIfAborted()
    return c.json(privateScheduleTool(run,input.call_id,input.operation,authority.readOnly))
  })
  router.post('/nodes/:nodeId/private-tasks/:taskId/followup',async c=>{
    const user=requireUser(c),node=authenticated(c),run=c.req.param('taskId'),input=await boundedJson(c.req.raw,32768)
    privateTasks.deviceMemoryAuthority(user,node,run)
    c.req.raw.signal.throwIfAborted()
    return c.json(privateFollowupTool(run,input.call_id,input.operation))
  })
  router.post('/nodes/:nodeId/private-tasks/:taskId/memory',async c=>{
    const user=requireUser(c),node=authenticated(c),run=c.req.param('taskId'),input=await boundedJson(c.req.raw,16384)
    const validate=()=>privateTasks.deviceMemoryAuthority(user,node,run)
    const {agentId,sessionId}=validate(),memory=new AgentMemoryService(),snapshot=memory.snapshot(user,agentId,sessionId)
    if(input.type==='snapshot')return c.json({prompt:snapshot.prompt})
    if(input.type!=='operation')throw new HttpError(422,'无效的记忆请求。')
    return c.json(memory.invoke(user,agentId,sessionId,run,input.call_id,input.operation,{signal:c.req.raw.signal,deviceLoop:true,validate}))
  })
  router.post('/nodes/:nodeId/revoke',c=>{service.revoke(authenticated(c));return c.json({ok:true})})
  router.post('/nodes/:nodeId/bindings',async c=>{const node=authenticated(c),body=await boundedJson(c.req.raw,4096);if(typeof body.enabled!=='boolean')throw new HttpError(422,'请选择执行方式。');return c.json(service.bind(requireUser(c),node,String(body.roomId||''),String(body.agentId||''),body.enabled,body.automatic===true))})
  router.post('/nodes/:nodeId/runs/:runId/events',async c=>{const node=authenticated(c),body=await boundedJson(c.req.raw);if(!Array.isArray(body.events))throw new HttpError(422,'Invalid events');return c.json(service.append(node,c.req.param('runId'),body.events as Array<{sequence:number;event:ExecutorEvent}>))})
  router.get('/nodes/:nodeId/runs/:runId/shared-files',c=>{
    const node=authenticated(c),run=service.owned(node,c.req.param('runId'))
    if(run.state!=='claimed')throw new HttpError(409,'本轮执行已结束。')
    const envelope=JSON.parse(run.payload_json) as NodeRunEnvelope
    return c.json(sharedInputSnapshot(roomSharedDir(envelope.grant.payload.workspaceId)),200,{'Cache-Control':'no-store'})
  })
  router.get('/nodes/:nodeId/runs/:runId/artifacts',c=>{
    const node=authenticated(c),raw=getRawDatabase(),runId=c.req.param('runId')
    const run=raw.prepare('SELECT 1 FROM desktop_execution_runs WHERE run_id=? AND node_id=? AND organization_id=?').get(runId,node.id,node.organization_id)
    if(!run)throw new HttpError(404,'执行记录不存在。')
    const items=raw.prepare('SELECT p.source_path AS path,a.sha256,a.size FROM desktop_execution_publications p JOIN desktop_execution_artifacts a ON a.run_id=p.run_id AND a.path=p.path WHERE p.run_id=?').all(runId)
    return c.json({items})
  })
  router.post('/nodes/:nodeId/runs/:runId/publish',async c=>{const node=authenticated(c),body=await boundedJson(c.req.raw,30*1024*1024);return c.json(await publishNodeArtifacts(requireUser(c),node,c.req.param('runId'),body.files))})
  router.post('/nodes/:nodeId/runs/:runId/model/:family',async c=>{
    const node=authenticated(c),runId=c.req.param('runId'),run=service.owned(node,runId),envelope=JSON.parse(run.payload_json) as NodeRunEnvelope
    const grant=getRawDatabase().prepare("SELECT 1 FROM run_grants WHERE run_id=? AND payload_digest=? AND status='issued' AND expires_at>?").get(runId,envelope.grant.payloadDigest,new Date().toISOString())
    if(run.state!=='claimed'||!grant)throw new HttpError(403,'本轮模型授权已结束。')
    const provider=(db.forOrganization?.(node.organization_id)||db).getLlmProvider(envelope.providerId)
    if(c.req.param('family')!==modelFamily(envelope.grant.payload.harness,envelope.agent.llmProvider))throw new HttpError(422,'模型接口不在本轮引擎授权内。')
    if(provider?.kind!==envelope.agent.llmProvider)throw new HttpError(403,'模型协议已变化，请重新发起执行。')
    const allowed=envelope.grant.payload.secrets.find(secret=>secret.alias===`model-provider:${envelope.providerId}`)?.allowedHosts||[]
    try{if(!provider||!allowed.includes(new URL(provider.baseUrl).hostname))throw new Error()}catch{throw new HttpError(403,'模型服务地址已变化，请重新发起执行。')}
    const body=await boundedJson(c.req.raw,modelRequestByteLimit(envelope.agent.harnessConfig.modelSupportsImages===true))
    if(body.model!==envelope.agent.llmModel)throw new HttpError(403,'模型不在本轮授权内。')
    const modelHeaders:Record<string,string>={'Content-Type':'application/json'}
    for(const name of ['accept','anthropic-version','anthropic-beta']){const value=c.req.header(name);if(value&&value.length<=512)modelHeaders[name]=value}
    const controller=new AbortController()
    const timer=setInterval(()=>{if(service.live(runId)?.state!=='claimed')controller.abort()},200);timer.unref()
    const broker=new Hono();broker.use('*',async(ctx,next)=>{ctx.set('user',requireUser(c));await next()});broker.route('/',createDesktopModelRoutes(db,transport,usageContextForRun(node.organization_id,runId,envelope.requesterUserId)))
    try{
      const response=await broker.fetch(new Request(`https://broker.invalid/${encodeURIComponent(envelope.providerId)}/${encodeURIComponent(c.req.param('family'))}`,{method:'POST',headers:modelHeaders,body:JSON.stringify(body),signal:AbortSignal.any([c.req.raw.signal,controller.signal])}))
      if(!response.body){clearInterval(timer);return response}
      const reader=response.body.getReader()
      return new Response(new ReadableStream({async pull(target){try{const next=await reader.read();if(next.done){clearInterval(timer);reader.releaseLock();target.close()}else target.enqueue(next.value)}catch(error){clearInterval(timer);target.error(error)}},async cancel(){clearInterval(timer);controller.abort();await reader.cancel().catch(()=>undefined)}}),{status:response.status,headers:response.headers})
    }catch(error){clearInterval(timer);throw error}
  })
  return router
}
