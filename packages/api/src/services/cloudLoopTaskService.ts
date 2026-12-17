import { privateScheduleTool, privateSchedulePrompt, processPrivateScheduleReply } from './privateScheduleService.js'
import { privatePermissionMode, savePrivatePermissionMode } from './privatePermissionMode.js'
import { ensureSessionTitle } from './sessionTitle.js'
import { assertAgentUsesManagedRuntime } from './runtimeBindingGuard.js'
import type { RuntimeFollowupExecutor, RuntimeScheduleExecutor } from '@synbeat/types'
import { privateFollowupTool, privateFollowupPrompt, processPrivateFollowupReply, privateFollowupTaskFields, privateFollowupSnapshot } from './privateFollowupService.js'
import { savePrivateSubagentHistory } from './privateSubagentHistory.js'
import { spaceMemoryOperation } from '@synbeat/types'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDatabase, getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { createDshRemoteDriver, createOpenCodeRemoteDriver, getApprovalService, PiIsolatedDriver, RemoteToolClient, type RemoteToolExecutor } from '@synbeat/harness'
import { modelCapabilities, privateConversationKind, type AgentConfig, type PrivateExecutionView, type PrivateLoopPermissionMode, type PrivateTask, type PrivateTaskSnapshot, type RuntimeContextCheckpoint, type RuntimeDriver, type RuntimeSessionRef, type RuntimeSubmitHandle, type RuntimeMemoryExecutor } from '@synbeat/types'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { organizationIdForUser } from '../middleware/auth.js'
import { canUseLlmProvider } from '../routes/llm.js'
import { recordRuntimeUsage } from './modelUsageService.js'
import { assertOfficialModelBudget, assertOfficialModelSelection, isOfficialModelProvider } from './officialModelService.js'
import { openCloudLoopModelProxy } from './cloudLoopModelProxy.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { RemoteToolQueueService } from './remoteToolQueueService.js'
import { CloudLoopContextService, type CloudContextInput, type CloudContextScope } from './cloudLoopContextService.js'
import { AgentMemoryService } from './agentMemoryService.js'
import { cloudProjectMemory } from './cloudProjectMemory.js'
import { closeToolSandboxManagers } from './sandboxProviderFactory.js'
import { CloudSandboxService } from './cloudSandboxService.js'
import { cloudLoopHarness, supportsCloudLoop, type CloudLoopHarness } from './cloudLoopSupport.js'
import { WorkAssistantService } from './workAssistantService.js'
import { recordPrivateTaskEvent, RuntimeSteeringQueue, MAX_STEERING_CHARS } from '@synbeat/types'

type Row=Record<string,any>
type CloudDriver=RuntimeDriver & {dispose?():Promise<void>}
type ToolChannel=ReturnType<RemoteToolQueueService['openRun']>|ReturnType<CloudSandboxService['openRun']>
const active=new Map<string,{stop():void;done:Promise<void>;steer?(message:string,requestId:string):Promise<void>;messages?:Map<string,{message:string;done:Promise<void>}>}>()
let closingCloudTasks=false
export async function stopCloudToolTasks(){closingCloudTasks=true;try{for(const task of active.values())task.stop();await Promise.allSettled([...active.values()].map(t=>t.done));await closeToolSandboxManagers()}finally{closingCloudTasks=false}}
const terminal=(state:string)=>!['running','cancelling'].includes(state)
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v)

/** A Hub loop pinned to one explicitly selected tool environment. Never resumes ambiguous Runs. */
export class CloudLoopTaskService {
  constructor(private readonly factory?:(tools:RemoteToolExecutor,memory?:RuntimeMemoryExecutor,followup?:RuntimeFollowupExecutor,schedule?:RuntimeScheduleExecutor)=>CloudDriver,private readonly sandboxes=new CloudSandboxService()){}
  private get db(){return getRawDatabase()}
  private session(user:AuthUserRow,agent:string,sid:string){return new PrivateExecutionControlService().session(user,agent,sid)}
  private row(run:string){return this.db.prepare('SELECT * FROM cloud_tool_tasks WHERE id=?').get(run) as Row|undefined}
  private provider(user:AuthUserRow,providerId:string){
    const provider=new HubDatabaseAdapter(getDatabase(),organizationIdForUser(user),user.id).getLlmProvider(providerId)
    if(!provider?.enabled||!canUseLlmProvider(provider,user))throw new HttpError(403,'云端模型服务不可用或无权使用。')
    return provider
  }
  configure(user:AuthUserRow,agent:string,sid:string,v:any){
    if(!supportsCloudLoop(this.session(user,agent,sid)))throw new HttpError(422,'此会话暂不支持云端智能体。')
    if(v?.provider_id===null&&v?.model===null){
      if(this.db.prepare("SELECT 1 FROM cloud_tool_tasks WHERE session_id=? AND state IN ('running','cancelling')").get(sid))throw new HttpError(409,'请先停止当前云端任务。')
      this.db.prepare('DELETE FROM cloud_tool_settings WHERE session_id=?').run(sid)
      return this.view(user,agent,sid)
    }
    if(!id(v?.provider_id)||typeof v.model!=='string'||!v.model.trim()||v.model.length>256||v.model.includes('\0'))throw new HttpError(422,'请选择云端模型服务与模型。')
    const provider=this.provider(user,v.provider_id)
    if(provider.organizationId)assertOfficialModelSelection(provider.organizationId,provider.id,v.model.trim())
    if(this.db.prepare("SELECT 1 FROM cloud_tool_tasks WHERE session_id=? AND state IN ('running','cancelling')").get(sid))throw new HttpError(409,'请先停止当前云端任务。')
    this.db.prepare('INSERT INTO cloud_tool_settings VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET provider_id=excluded.provider_id,model=excluded.model').run(sid,v.provider_id,v.model.trim())
    return this.view(user,agent,sid)
  }
  private settings(agent:string,sid:string){
    const row=this.db.prepare('SELECT * FROM cloud_tool_settings WHERE session_id=?').get(sid) as Row|undefined
    const a=this.db.prepare('SELECT llm_provider,llm_model FROM agents WHERE id=?').get(agent) as Row
    return {provider_id:String(row?.provider_id||a.llm_provider||''),model:String(row?.model||a.llm_model||''),
      overridden:Boolean(row?.provider_id),agent_provider_id:String(a.llm_provider||''),agent_model:String(a.llm_model||'')}
  }
  setPermissionMode(user:AuthUserRow,agent:string,sid:string,v:any):PrivateExecutionView{
    this.session(user,agent,sid)
    if(!['request','auto','full'].includes(v?.permission_mode))throw new HttpError(422,'当前执行环境不支持该权限模式。')
    this.db.transaction(()=>{
      const view=this.view(user,agent,sid),binding=view.binding
      if(!binding?.enabled||v.expected_consent_id!==binding.consent_id)throw new HttpError(409,'执行环境授权已变化，请重新加载后修改权限。')
      if(!view.permission_modes?.includes(v.permission_mode))throw new HttpError(422,'当前执行环境不支持该权限模式。')
      const work=new WorkAssistantService(),delegation=work.forSession(user,sid)
      if(delegation)work.assertActive(user,delegation)
      savePrivatePermissionMode(sid,binding.consent_id,v.permission_mode)
    }).immediate()
    return this.view(user,agent,sid)
  }
  private networkApprovals(row: Row): NonNullable<PrivateTaskSnapshot['approvals']> {
    return this.db.prepare(`
      SELECT a.id, a.action_digest, a.tool_name, a.tool_input_json AS tool_input, a.summary, a.severity, a.created_at, a.timeout_ms
      FROM approval_requests a JOIN remote_tool_runs r ON r.run_id=a.run_id
      WHERE a.run_id=? AND a.organization_id=? AND a.session_id=? AND a.agent_id=? AND a.tool_name='network_connection'
        AND a.status='pending' AND a.expires_at>? AND r.state='active' AND r.owner_lease>? AND r.deadline_at>?
      ORDER BY a.created_at
    `).all(row.id, row.organization_id, row.session_id, row.agent_id, Date.now(), Date.now(), Date.now()) as PrivateTaskSnapshot['approvals']
  }
  private task(row:Row):PrivateTask{
    const sandbox = row.node_id.startsWith('cloud-sandbox:')
    const boundary=this.db.prepare("SELECT content FROM messages WHERE run_id=? AND role='segmentBoundary' ORDER BY id LIMIT 1").get(row.id) as {content:string}|undefined
    let continuation:PrivateTask['continuation']
    if(boundary){try{const value=JSON.parse(boundary.content);if(value.continued_from)continuation={source_run_id:value.continued_from,request_id:value.request_id}}catch{}}
    const snapshot = privateFollowupSnapshot(row.id, JSON.parse(row.snapshot_json) as PrivateTaskSnapshot)
    if (sandbox && row.state === 'running') {
      snapshot.approvals = this.networkApprovals(row)
      if (snapshot.approvals.length) snapshot.phase = 'waiting-network-approval'
    }
    return {...(continuation?{continuation}:{}),...privateFollowupTaskFields(row.id),id:row.id,agent_id:row.agent_id,session_id:row.session_id,node_id:row.node_id,consent_id:row.consent_id,workspace_ref:row.workspace_ref,message:row.message,state:row.state,created_at:row.created_at,ended_at:row.ended_at,error:row.error,snapshot,execution_mode:'cloud_loop',execution_target:sandbox?'cloud_sandbox':'device',requires_review:row.state==='interrupted'&&!row.reviewed}
  }
  taskProgress(user:AuthUserRow,agent:string,sid:string,run:string):PrivateTask {
    this.session(user,agent,sid)
    const row=this.row(run)
    if(!row||row.agent_id!==agent||row.session_id!==sid||row.user_id!==user.id||row.organization_id!==organizationIdForUser(user))throw new HttpError(404,'云端任务不存在。')
    return this.task(this.live(row))
  }
  private live(row:Row){
    if(!terminal(row.state)){
      const channel=this.db.prepare('SELECT state,owner_lease,deadline_at FROM remote_tool_runs WHERE run_id=?').get(row.id) as Row|undefined
      const canonical=this.db.prepare("SELECT 1 FROM runs WHERE id=? AND state='running'").get(row.id)
      const snapshot=JSON.parse(row.snapshot_json||'{}')
      // Closing tools precedes the final task transaction. Polls from any API
      // process must not mistake that bounded cleanup window for a lost Run.
      if(canonical&&snapshot.phase==='closing-environment'&&snapshot.cleanup_until>Date.now())return row
      // The owner stops execution at the deadline. Give it a bounded window to
      // drain final child events before another API process seals the transcript.
      if(canonical && channel && channel.deadline_at <= Date.now() && Date.now() < channel.deadline_at + 10_000) {
        active.get(row.id)?.stop()
        return row
      }
      if(!canonical||!channel||channel.state==='stopped'||channel.owner_lease<=Date.now()||channel.deadline_at<=Date.now()){
        active.get(row.id)?.stop()
        this.finish(row,'interrupted','云端任务或设备连接已中断，请检查上次操作后重新发起。')
      }
    }
    return this.row(row.id)!
  }
  view(user:AuthUserRow,agent:string,sid:string):PrivateExecutionView{
    const session=this.session(user,agent,sid),old=new PrivateExecutionControlService().view(user,agent,sid),tools=new RemoteToolQueueService().view(user,agent,sid)
    const kind=privateConversationKind(session.runtime_session_json)
    if(kind==='hub-loop'||kind==='hub-device'&&!old.binding?.enabled)old.execution_preference='cloud_loop'
    const latest=this.db.prepare("SELECT * FROM cloud_tool_tasks WHERE session_id=? ORDER BY (state='interrupted' AND reviewed=0) DESC,rowid DESC LIMIT 1").get(sid) as Row|undefined
    const cloudTask=latest?this.task(this.live(latest)):null
    const b=tools.binding
    const sandbox=this.sandboxes.binding(user,agent,sid),candidates=this.sandboxes.view(user,agent,sid)
    if (sandbox?.enabled || b?.enabled) old.execution_preference='cloud_loop'
    const binding=sandbox?.enabled?{consentId:sandbox.consent_id,readOnly:Boolean(sandbox.read_only)}:b?.enabled?b:old.binding?.enabled?{consentId:old.binding.consent_id,readOnly:old.binding.read_only}:undefined
    const advanced = binding && !binding.readOnly && (!sandbox?.enabled || candidates.public_network)
    const modes:PrivateLoopPermissionMode[]=advanced?['request','auto','full']:['request']
    if(binding)old.permission_mode=advanced?privatePermissionMode(sid,binding.consentId):'request'
    const currentSettings=this.settings(agent,sid)
    return {...old,permission_modes:modes,cloud_supported:supportsCloudLoop(session),cloud_config:{provider_id:currentSettings.provider_id,model:currentSettings.model},cloud_config_overridden:currentSettings.overridden,agent_model:currentSettings.agent_provider_id&&currentSettings.agent_model?{provider_id:currentSettings.agent_provider_id,model:currentSettings.agent_model}:null,cloud_sandbox:candidates,...(b?.enabled?{binding:{enabled:true,node_id:b.nodeId,consent_id:b.consentId,device_name:b.deviceName,online:b.online,workspace_name:b.workspaceName,workspace_ref:b.workspaceRef,execution_target:'device' as const,execution_mode:'cloud_loop' as const,read_only:b.readOnly,project_memory:b.projectMemory}}:{}),...(sandbox?.enabled?{binding:{enabled:true,node_id:'cloud-sandbox:'+sandbox.workspace_id,consent_id:sandbox.consent_id,device_name:'云端沙箱',online:candidates.available,workspace_name:candidates.items.find(w=>w.id===sandbox.workspace_id)?.name||'云端项目',workspace_ref:sandbox.workspace_id,execution_mode:'cloud_loop' as const,execution_target:'cloud_sandbox' as const,read_only:Boolean(sandbox.read_only),project_memory:Boolean(sandbox.project_memory)}}:{}),task:cloudTask&&(cloudTask.requires_review||!old.task||cloudTask.created_at>=old.task.created_at)?cloudTask:old.task}
  }
  usesCloud(user:AuthUserRow,agent:string,sid:string){return privateConversationKind(this.session(user,agent,sid).runtime_session_json)==='hub-loop'||Boolean(this.sandboxes.binding(user,agent,sid)?.enabled)||new RemoteToolQueueService().view(user,agent,sid).binding?.enabled===true}
  hasRequest(user:AuthUserRow,request:unknown){return id(request)&&Boolean(this.db.prepare('SELECT 1 FROM cloud_tool_tasks WHERE organization_id=? AND user_id=? AND request_id=?').get(organizationIdForUser(user),user.id,request))}
  submit(user:AuthUserRow,agent:string,sid:string,v:any,continuation?:{requestId:string;sourceRunId:string}):PrivateTask{
    const session=this.session(user,agent,sid)
    assertAgentUsesManagedRuntime(organizationIdForUser(user), agent)
    const harness=cloudLoopHarness(session)
    if(!harness)throw new HttpError(422,'此会话暂不支持云端智能体。')
    if(!id(v?.request_id)||typeof v.message!=='string'||!v.message.trim()||v.message.length>256000)throw new HttpError(422,'请输入有效的任务内容。')
    if(v.expected_consent_id!==undefined&&!id(v.expected_consent_id))throw new HttpError(422,'执行环境授权标识无效。')
    let permissionMode:PrivateLoopPermissionMode='request'
    const config=this.settings(agent,sid),provider=this.provider(user,config.provider_id)
    if(!config.model)throw new HttpError(422,'请先设置此会话的云端模型。')
    const request=JSON.stringify({message:v.message.trim(),...config}),org=organizationIdForUser(user)
    // Reconcile before the enqueue transaction: a refusal must not roll back an interruption.
    for(const r of this.db.prepare("SELECT * FROM cloud_tool_tasks WHERE session_id=? AND state IN ('running','cancelling')").all(sid) as Row[])this.live(r)
    let channel:ToolChannel|undefined
    let fresh=false
    const row=this.db.transaction(()=>{
      const existing=this.db.prepare('SELECT * FROM cloud_tool_tasks WHERE organization_id=? AND user_id=? AND request_id=?').get(org,user.id,v.request_id) as Row|undefined
      if(existing){if(existing.session_id!==sid||existing.agent_id!==agent||existing.request_json!==request||(v.expected_consent_id!==undefined&&existing.consent_id!==v.expected_consent_id))throw new HttpError(409,'任务请求标识不能改写。');return this.live(existing)}
      if(this.db.prepare('SELECT 1 FROM private_execution_tasks WHERE organization_id=? AND user_id=? AND request_id=?').get(org,user.id,v.request_id))throw new HttpError(409,'任务请求已用于本机模式，不能重新执行。')
      if(this.db.prepare('SELECT 1 FROM native_runtime_tasks WHERE organization_id=? AND user_id=? AND request_id=?').get(org,user.id,v.request_id))throw new HttpError(409,'任务请求已用于原生执行，不能重新执行。')
      if(this.db.prepare("SELECT 1 FROM cloud_tool_tasks WHERE session_id=? AND state='interrupted' AND reviewed=0").get(sid))throw new HttpError(409,'请先检查上次操作并确认结果，再发起新任务。')
      if(this.db.prepare("SELECT 1 FROM runs WHERE session_id=? AND state IN ('running','cancel_requested')").get(sid)||this.db.prepare("SELECT 1 FROM private_execution_tasks WHERE session_id=? AND state IN ('queued','running','cancelling')").get(sid))throw new HttpError(409,'此会话已有任务，请先等待或停止。')
      const sandbox=this.sandboxes.binding(user,agent,sid)
      const work=new WorkAssistantService(),delegation=work.forSession(user,sid)
      if(delegation){
        work.assertActive(user,delegation)
        if(!sandbox?.enabled||sandbox.workspace_id!==session.workspace_id)throw new HttpError(409,'工作会话需要委派时的云端空间。')
      }
      const binding=sandbox?.enabled?{enabled:true,nodeId:'cloud-sandbox:'+sandbox.workspace_id,consentId:sandbox.consent_id,workspaceRef:sandbox.workspace_id,readOnly:Boolean(sandbox.read_only)}:new RemoteToolQueueService().view(user,agent,sid).binding
      if(!binding?.enabled)throw new HttpError(409,'请先在 App 中允许云端智能体使用此电脑工具。')
      if(v.expected_consent_id!==undefined&&binding.consentId!==v.expected_consent_id)throw new HttpError(409,'执行环境授权已变化，请确认后重新发送。')
      permissionMode=binding.readOnly?'request':privatePermissionMode(sid,binding.consentId)
      const run='cloud-'+randomUUID(),now=new Date().toISOString()
      assertOfficialModelBudget({organizationId:provider.organizationId || org,userId:user.id,runId:run},provider.id,config.model)
      this.db.prepare("INSERT INTO runs(id,organization_id,session_id,workspace_id,state,started_at,failure_code) VALUES (?,?,?,?,'running',?,'cloud-tools')").run(run,org,sid,sandbox?.enabled?sandbox.workspace_id:session.workspace_id,now)
      this.db.prepare("INSERT INTO cloud_tool_tasks(id,organization_id,user_id,agent_id,session_id,node_id,consent_id,workspace_ref,request_id,request_json,message,state,snapshot_json,created_at,ended_at,error) VALUES (?,?,?,?,?,?,?,?,?,?,?,'running',?,?,NULL,'')").run(run,org,user.id,agent,sid,binding.nodeId,binding.consentId,binding.workspaceRef,v.request_id,request,v.message.trim(),JSON.stringify({phase:'preparing',output:'',approvals:[]}),now)
      if(continuation)this.db.prepare("INSERT INTO messages(organization_id,run_id,role,content,created_at) VALUES (?,?,'segmentBoundary',?,?)").run(org,run,JSON.stringify({request_id:continuation.requestId,continued_from:continuation.sourceRunId,at:now}),now)
      this.db.prepare("INSERT INTO messages(organization_id,run_id,role,content,created_at) VALUES (?,?,'user',?,?)").run(org,run,v.message.trim(),now)
      ensureSessionTitle(org, sid, v.message)
      if(!sandbox?.enabled){
        const device=this.db.prepare('SELECT device_id FROM desktop_execution_nodes WHERE id=?').get(binding.nodeId) as Row
        const runtime=JSON.parse(session.runtime_session_json||'{}')
        this.db.prepare('UPDATE sessions SET runtime_session_json=? WHERE id=?').run(JSON.stringify({...runtime,metadata:{...runtime.metadata,device_id:device.device_id}}),sid)
      }
      const deadlineAt=Date.now()+600_000
      channel=sandbox?.enabled?this.sandboxes.openRun(user,agent,sid,run,deadlineAt,permissionMode):new RemoteToolQueueService().openRun(user,agent,sid,run,{deadlineAt})
      fresh=true;return this.row(run)!
    }).immediate()
    if(fresh&&channel){
      const controller=new AbortController(),done=Promise.resolve().then(()=>this.run(user,row,provider,config,channel!,controller,harness)).catch(()=>{this.finish(row,'interrupted','云端执行未正常结束，请检查上次操作。')}).finally(()=>{active.delete(row.id);if(!closingCloudTasks)this.continueSteering(user,agent,sid)})
      active.set(row.id,{stop:()=>controller.abort(),done})
    }
    return this.task(row)
  }
  /** Acknowledged steering belongs to the conversation, even when its turn is stopped. */
  private continueSteering(user:AuthUserRow,agent:string,sid:string){
    const rows=this.db.prepare("SELECT m.role,m.content,m.run_id,t.state,t.consent_id FROM messages m JOIN cloud_tool_tasks t ON t.id=m.run_id WHERE t.session_id=? AND t.agent_id=? AND t.user_id=? AND t.organization_id=? AND m.role IN ('userQueued','segmentBoundary') ORDER BY m.id").all(sid,agent,user.id,organizationIdForUser(user)) as Row[]
    const consumed=new Set(rows.filter(row=>row.role==='segmentBoundary').flatMap(row=>{try{const marker=JSON.parse(row.content);return [(marker.continued_from||row.run_id)+'\0'+marker.request_id]}catch{return []}}))
    for(const row of rows){
      if(row.role!=='userQueued')continue
      let queued:{request_id:string;message:string}
      try{queued=JSON.parse(row.content)}catch{continue}
      if(consumed.has(row.run_id+'\0'+queued.request_id))continue
      // An uncertain tool outcome, lost authority, or a still-running predecessor
      // must not be turned into an automatic retry of filesystem mutations.
      if(!['completed','cancelled','failed'].includes(row.state))return
      try{this.submit(user,agent,sid,{request_id:'steer-'+createHash('sha256').update(row.run_id+'\0'+queued.request_id).digest('hex'),message:queued.message,expected_consent_id:row.consent_id},{requestId:queued.request_id,sourceRunId:row.run_id})}catch{/* Keep the durable message pending if its original authorization is unavailable. */}
      return
    }
  }
  control(user:AuthUserRow,agent:string,sid:string,run:string,v:any):PrivateTask|undefined|Promise<PrivateTask>{
    this.session(user,agent,sid)
    const row=this.row(run)
    if(!row)return undefined
    if(row.session_id!==sid||row.user_id!==user.id||row.organization_id!==organizationIdForUser(user))throw new HttpError(404,'任务不存在。')
    if(v?.type==='steer'&&id(v.request_id)){
      if(typeof v.message!=='string'||!v.message.trim()||v.message.length>MAX_STEERING_CHARS)throw new HttpError(422,`请输入 ${MAX_STEERING_CHARS} 字以内的插话。`)
      const message=v.message.trim(),command=JSON.stringify({type:'steer',message})
      const old=this.db.prepare('SELECT command_json FROM private_execution_commands WHERE task_id=? AND request_id=?').get(run,v.request_id) as Row|undefined
      if(old){if(old.command_json!==command)throw new HttpError(409,'控制请求不能被改写。');return this.task(this.row(run)!)}
      const running=active.get(run)
      if(this.live(row).state!=='running'||!running?.steer)throw new HttpError(409,'运行尚未准备好接收插话，请稍后重试。')
      const messages=running.messages??=new Map(),pending=messages.get(v.request_id)
      if(pending&&pending.message!==message)throw new HttpError(409,'控制请求不能被改写。')
      if(!pending){
        if(messages.size>=256)throw new HttpError(409,'本轮插话数量已达到上限。')
        const done=running.steer(message,v.request_id).then(()=>{this.db.prepare('INSERT INTO private_execution_commands(task_id,request_id,command_json) VALUES (?,?,?)').run(run,v.request_id,command)},error=>{messages.delete(v.request_id);throw error})
        messages.set(v.request_id,{message,done})
      }
      return messages.get(v.request_id)!.done.then(()=>this.task(this.row(run)!))
    }
    if(v?.type==='review'&&id(v.request_id)){
      if(this.live(row).state!=='interrupted')throw new HttpError(409,'此任务不需要结果检查确认。')
      this.db.prepare('UPDATE cloud_tool_tasks SET reviewed=1 WHERE id=?').run(run);return this.task(this.row(run)!)
    }
    if(v?.type==='approval'&&row.node_id.startsWith('cloud-sandbox:')){
      if (!id(v.request_id) || !id(v.id) || typeof v.action_digest !== 'string' || !['approved','rejected'].includes(v.decision)) throw new HttpError(422,'请重新加载联网审批。')
      const current = this.live(row)
      const pending = current.state === 'running' && this.networkApprovals(current).find(item => item.id === v.id && item.action_digest === v.action_digest)
      if (!pending) throw new HttpError(409,'联网审批已结束或已变化，本次点击未生效。')
      const work = new WorkAssistantService(), delegation = work.forSession(user,sid)
      if (delegation) work.assertActive(user,delegation)
      const service = getApprovalService()
      const decision = v.decision === 'approved' ? service.approve(pending.id,String(user.id)) : service.reject(pending.id,'',String(user.id))
      return decision.then(() => this.task(this.row(run)!))
    }
    if(v?.type!=='cancel'||!id(v.request_id))throw new HttpError(422,'本机工具审批请在执行电脑的 App 中处理。')
    if(!terminal(this.live(row).state)){this.db.prepare("UPDATE cloud_tool_tasks SET state='cancelling' WHERE id=? AND state='running'").run(run);active.get(run)?.stop()}
    return this.task(this.row(run)!)
  }
  private finish(row:Row,state:'completed'|'failed'|'cancelled'|'interrupted',error:string,output='',context?:{scope:CloudContextScope;input:CloudContextInput;checkpoint?:RuntimeContextCheckpoint},fullFinalText?:string){
    this.db.transaction(()=>{
      const current=this.row(row.id)
      if(!current||terminal(current.state))return
      if(!this.db.prepare('SELECT 1 FROM runs r JOIN sessions s ON s.id=r.session_id WHERE r.id=?').get(row.id)){
        this.db.prepare("UPDATE cloud_tool_tasks SET state='interrupted',ended_at=?,error=? WHERE id=?").run(new Date().toISOString(),'会话或运行已移除，工具执行已停止。',row.id)
        return
      }
      const now=new Date().toISOString(),canonical=state==='interrupted'?'failed':state
      this.db.prepare('UPDATE runs SET state=?,ended_at=?,failure_message=? WHERE id=?').run(canonical,now,error||null,row.id)
      const progress=JSON.parse(current.snapshot_json) as PrivateTaskSnapshot
      recordPrivateTaskEvent(progress, state === 'cancelled' ? 'run.cancelled' : state === 'completed' ? 'run.completed' : 'run.failed', {}, Date.parse(now))
      savePrivateSubagentHistory(row.organization_id, row.id, progress)
      let answer=fullFinalText
      if(state==='completed') { answer=processPrivateScheduleReply(row as any,processPrivateFollowupReply(row as any, answer??output)); output=answer }
      if(output){
        const streamed=(this.db.prepare("SELECT content FROM messages WHERE run_id=? AND role='assistant' ORDER BY id").all(row.id) as Row[]).map(m=>m.content).join('')
        if(output!==streamed){
          const missing=output.startsWith(streamed)?output.slice(streamed.length):output
          this.db.prepare("INSERT INTO messages(organization_id,run_id,role,content,created_at) VALUES (?,?,'assistant',?,?)").run(row.organization_id,row.id,missing.slice(0,1024*1024),now)
          answer??=output
        }
      }
      if(answer!==undefined){progress.final_text=answer.slice(-32768);this.db.prepare("INSERT INTO messages(organization_id,run_id,role,content,created_at) VALUES (?,?,'finalAnswer',?,?)").run(row.organization_id,row.id,answer,now)}
      this.db.prepare('UPDATE cloud_tool_tasks SET state=?,ended_at=?,error=?,snapshot_json=? WHERE id=?').run(state,now,error.slice(0,8192),JSON.stringify({...progress,phase:state,output:output.slice(-32768)||progress.output,approvals:[]}),row.id)
      const ordinal=Number((this.db.prepare('SELECT COALESCE(MAX(ordinal),0)+1 AS n FROM shared_conversation_turns WHERE session_id=?').get(row.session_id) as Row).n)
      const messages=this.db.prepare('SELECT role,content,tool_name,tool_call_id,is_error,created_at FROM messages WHERE run_id=? ORDER BY id').all(row.id)
      this.db.prepare('INSERT OR IGNORE INTO shared_conversation_turns VALUES (?,?,?,?)').run(row.id,row.session_id,createHash('sha256').update(JSON.stringify(messages)).digest('hex'),ordinal)
      if(state==='completed'&&context)new CloudLoopContextService().save(context.scope,row.id,context.input,context.checkpoint)
    }).immediate()
  }
  private async run(user:AuthUserRow,row:Row,provider:any,config:{provider_id:string;model:string},channel:ToolChannel,controller:AbortController,harness:CloudLoopHarness){
    let driver:CloudDriver|undefined,ref:RuntimeSessionRef|undefined,turn:RuntimeSubmitHandle|undefined,workspace:string|undefined,output='',interrupted=false,lastSnapshot=0,phase='working'
    let finalState:'completed'|'failed'|'cancelled'|'interrupted'='failed',finalError='',modelFinished=false,usage:any
    let modelProxy: Awaited<ReturnType<typeof openCloudLoopModelProxy>> | undefined
    let completedContext:{scope:CloudContextScope;input:CloudContextInput;checkpoint?:RuntimeContextCheckpoint}|undefined
    const work = new WorkAssistantService(), delegation = work.forSession(user,row.session_id)
    const assertWork = () => {
      if (!delegation) return
      try { work.assertActive(user,work.owned(user,delegation.id)) }
      catch (error) {
        this.db.prepare("UPDATE cloud_tool_tasks SET state='cancelling' WHERE id=? AND state='running'").run(row.id)
        finalError = error instanceof Error ? error.message : '来源工作已失效。'
        stop()
        throw error
      }
    }
    const scope:CloudContextScope={organizationId:row.organization_id,userId:user.id,agentId:row.agent_id,sessionId:row.session_id,nodeId:row.node_id,workspaceRef:row.workspace_ref,providerId:config.provider_id,providerKind:provider.kind,baseUrl:provider.baseUrl||'',model:config.model}
    const tools:NonNullable<PrivateTaskSnapshot['tools']>=[]
    const progress:PrivateTaskSnapshot={phase,output:'',approvals:[],tools,events:[]}
    let pendingText='',pendingReasoning='',fullFinalText:string|undefined
    const flushTranscript=()=>{
      for(const [role,content] of [['reasoning',pendingReasoning],['assistant',pendingText]])if(content)this.db.prepare("INSERT INTO messages(organization_id,run_id,role,content,created_at) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM cloud_tool_tasks WHERE id=? AND state IN ('running','cancelling'))").run(row.organization_id,row.id,role,content,new Date().toISOString(),row.id)
      pendingText='';pendingReasoning=''
    }
    const discardTranscript=(role:'assistant'|'reasoning',count:number)=>{
      let remaining=Math.max(0,count||0)
      const pending=role==='assistant'?pendingText:pendingReasoning,remove=Math.min(remaining,pending.length)
      if(role==='assistant')pendingText=pending.slice(0,pending.length-remove);else pendingReasoning=pending.slice(0,pending.length-remove)
      remaining-=remove
      if(remaining)this.db.transaction(()=>{
        for(const entry of this.db.prepare('SELECT id,content FROM messages WHERE run_id=? AND role=? ORDER BY id DESC').all(row.id,role) as Row[]){
          if(!remaining)break
          const remove=Math.min(remaining,entry.content.length),content=entry.content.slice(0,entry.content.length-remove)
          if(content)this.db.prepare('UPDATE messages SET content=? WHERE id=?').run(content,entry.id)
          else this.db.prepare('DELETE FROM messages WHERE id=?').run(entry.id)
          remaining-=remove
        }
      }).immediate()
    }
    let pendingSnapshot:ReturnType<typeof setTimeout>|undefined
    const persistSnapshot=(cleanupUntil?:number)=>{
      clearTimeout(pendingSnapshot);pendingSnapshot=undefined;lastSnapshot=Date.now()
      this.db.prepare("UPDATE cloud_tool_tasks SET snapshot_json=? WHERE id=? AND state IN ('running','cancelling')").run(JSON.stringify({...progress,phase,output:output.slice(-32768),cleanup_until:cleanupUntil}),row.id)
    }
    const snapshot=()=>{
      const delay=250-(Date.now()-lastSnapshot)
      if(delay<=0)persistSnapshot()
      else pendingSnapshot??=setTimeout(()=>{
        try{persistSnapshot()}catch{interrupted=true;stop()}
      },delay)
    }
    let stopping=false, driverFailed=false, forceStop:ReturnType<typeof setTimeout>|undefined
    const stop=()=>{
      if(stopping)return
      stopping=true
      controller.abort()
      if(!turn){void driver?.dispose?.().catch(()=>undefined);return}
      // Let the adapter drain child receipts before tearing down its worker.
      void turn.cancel().catch(()=>undefined)
      forceStop=setTimeout(()=>{void driver?.dispose?.().catch(()=>undefined)},3000)
      forceStop.unref()
    }
    const watch=setInterval(()=>{
      try{assertWork();this.session(user,row.agent_id,row.session_id);this.provider(user,config.provider_id);const state=this.row(row.id)?.state,lease=this.db.prepare('SELECT state FROM remote_tool_runs WHERE run_id=?').get(row.id) as Row;if(state!=='running'||!lease||lease.state==='stopped'||Date.now()>=channel.deadlineAt){interrupted=state!=='cancelling';stop()}}
      catch{interrupted=this.row(row.id)?.state!=='cancelling';stop()}
    },500);watch.unref()
    controller.signal.addEventListener('abort',stop,{once:true})
    const client=new RemoteToolClient(channel.scope,channel.deadlineAt,channel.transport,30_000)
    try{
      assertWork()
      let projectPrompt=''
      if(channel.projectMemory){
        phase='loading-project-memory';lastSnapshot=0;snapshot()
        const operation={operation:'read' as const,path:'AGENTS.md',purpose:'project_memory' as const},callId='synbeat-project-memory-start'
        const value=await client.execute(callId,operation,controller.signal)
        controller.signal.throwIfAborted();channel.assertActive()
        const project=cloudProjectMemory(value.output)
        scope.projectMemoryRevision=project.revision;projectPrompt=project.prompt
        const now=new Date().toISOString()
        this.db.prepare("INSERT INTO messages(organization_id,run_id,role,content,tool_name,tool_call_id,created_at) VALUES (?,?,'toolCall',?,'project_memory',?,?)").run(row.organization_id,row.id,JSON.stringify(operation),callId,now)
        this.db.prepare("INSERT INTO messages(organization_id,run_id,role,content,tool_name,tool_call_id,created_at) VALUES (?,?,'toolResult',?,'project_memory',?,?)").run(row.organization_id,row.id,value.output,callId,now)
        phase='working'
      }
      const memory=new AgentMemoryService(),memorySnapshot=memory.snapshot(user,row.agent_id,row.session_id)
      scope.memoryRevision=memorySnapshot.revision
      const context=new CloudLoopContextService().load(scope,row.id)
      workspace=await mkdtemp(join(tmpdir(),'ax-cloud-tools-'))
      controller.signal.throwIfAborted()
      const remoteTools:RemoteToolExecutor=async(input,signal)=>{if(input.sessionId!==row.session_id)throw new Error('Cloud tool session mismatch.');return client.execute(input.toolCallId,input.operation,AbortSignal.any([controller.signal,...(signal?[signal]:[])]))}
      const runtimeMemory:RuntimeMemoryExecutor=async(input,signal)=>{
        if(input.sessionId!==row.session_id)throw new Error('Cloud memory session mismatch.')
        if (input.operation.scope === 'space') {
          const requestSignal = AbortSignal.any([controller.signal,...(signal?[signal]:[])])
          channel.assertActive()
          if (!channel.projectMemory) throw new HttpError(403,'请先启用当前空间的记忆授权。')
          return spaceMemoryOperation(input.operation, {
            signal: requestSignal, readOnly: channel.readOnly, source: `run:${row.id}`,
            version: content => createHash('sha256').update(content).digest('hex'),
            read: async () => {
              const result = await client.execute('memory-read-' + createHash('sha256').update(input.toolCallId).digest('hex'), {operation:'read',path:'AGENTS.md',purpose:'project_memory'}, requestSignal)
              const value = JSON.parse(result.output)
              return {content:value.content,version:value.sha256}
            },
            write: async (content, expectedContent) => {
              channel.assertActive()
              await client.execute('memory-write-' + createHash('sha256').update(input.toolCallId).digest('hex'), {operation:'write',path:'AGENTS.md',content,expectedContent}, requestSignal)
            },
          })
        }
        return memory.invoke(user,row.agent_id,row.session_id,row.id,input.toolCallId,input.operation,{signal:AbortSignal.any([controller.signal,...(signal?[signal]:[])]),validate:()=>channel.assertActive()})
      }
      const runtimeFollowup:RuntimeFollowupExecutor=async(input,signal)=>{
        signal?.throwIfAborted();controller.signal.throwIfAborted()
        if(input.sessionId!==row.session_id)throw new Error('Follow-up session mismatch.')
        this.session(user,row.agent_id,row.session_id);channel.assertActive()
        if(channel.readOnly&&!['list','complete'].includes(input.operation.action))throw new HttpError(403,'只读模式不能修改跟进。')
        return privateFollowupTool(row.id,input.toolCallId,input.operation)
      }
      const runtimeSchedule:RuntimeScheduleExecutor=async(input,signal)=>{
        signal?.throwIfAborted();controller.signal.throwIfAborted()
        if(input.sessionId!==row.session_id)throw new Error('Schedule session mismatch.')
        this.session(user,row.agent_id,row.session_id);channel.assertActive()
        return privateScheduleTool(row.id,input.toolCallId,input.operation,channel.readOnly)
      }
      const runtimeScope={sessionId:row.session_id,runId:row.id,workspace,signal:controller.signal,schedule:runtimeSchedule}
      driver=this.factory?.(remoteTools,runtimeMemory,runtimeFollowup,runtimeSchedule) ?? (harness==='pi'
        ? new PiIsolatedDriver({remoteTools,memory:runtimeMemory,followup:runtimeFollowup,schedule:runtimeSchedule})
        : (harness==='dsh'?createDshRemoteDriver:createOpenCodeRemoteDriver)(runtimeScope,remoteTools,runtimeMemory,runtimeFollowup))
      // Explicitly keyless providers must never fall back to Hub process credentials.
      const metadata=modelCapabilities(provider.modelCapabilitiesJson)[config.model]
      if(provider.organizationId !== row.organization_id || isOfficialModelProvider(row.organization_id,provider.id))modelProxy=await openCloudLoopModelProxy({user,context:{organizationId:row.organization_id,userId:user.id,agentId:row.agent_id,runId:row.id},providerId:provider.id,model:config.model,signal:controller.signal,assertActive:()=>{this.session(user,row.agent_id,row.session_id);channel.assertActive();this.provider(user,provider.id)}})
      const agent:AgentConfig={id:row.agent_id,name:'Assistant',harnessKind:harness,llmProvider:provider.kind,llmModel:config.model,capabilities:[],createdBy:user.username,createdAt:row.created_at,harnessConfig:{kind:harness,apiKey:modelProxy?.apiKey||provider.apiKey||'synbeat-no-key',baseUrl:modelProxy?.baseUrl||provider.baseUrl,subagentsEnabled:['pi','dsh','opencode'].includes(harness),permissionMode:channel.readOnly?'explore':'request',modelMetadata:metadata,modelSupportsImages:metadata?.imageInput}}
      ref=await driver.createSession({agentConfig:agent,workspace,systemSessionId:row.session_id,deadlineAt:channel.deadlineAt})
      controller.signal.throwIfAborted()
      phase='waiting-model';persistSnapshot()
      const sandbox=row.node_id.startsWith('cloud-sandbox:')
      const node=!sandbox&&this.db.prepare('SELECT capabilities_json FROM desktop_execution_nodes WHERE id=?').get(row.node_id) as Row|false
      const capabilities=node?JSON.parse(node.capabilities_json):{}
      const platform=capabilities.platform||'linux'
      const networkEnabled = 'networkEnabled' in channel && channel.networkEnabled
      const environment=sandbox?'Linux cloud sandbox':platform==='win32'?'Windows device':'macOS device'
      const mode=privatePermissionMode(row.session_id,row.consent_id)
      const deviceApprovals=mode==='full'?'The current conversation setting allows computer-scoped tools without individual approval.'
        :mode==='auto'?'The current conversation setting automatically approves low-risk external file operations. Computer-scoped commands still require individual approval.'
        :'Computer-scoped commands require individual approval on the selected device.'
      const toolPolicy=channel.readOnly?'This turn only permits reading files.'
        :sandbox?`Use bash syntax. Computer-scoped commands are unavailable. ${networkEnabled ? 'Public HTTP and HTTPS are available through the command proxy with the current conversation approval policy. Use a proxy-aware client (such as curl) and allow time for approval.' : 'Network access is unavailable.'}`
        :`Use ${platform==='win32'?(capabilities.commandShell==='powershell'?'PowerShell':'cmd.exe'):'bash'} syntax. ${capabilities.execution==='windows-native'?'Commands run as the authorized Windows user; workspace scope sets the working directory, not an OS filesystem or network boundary. ':''}${deviceApprovals}`
      const systemPrompt=[
        `You are the user's assistant. Your Agent Loop runs on the Hub. All file and command tools execute in the explicitly bound ${environment}.`,
        'Relative file paths and workspace commands start at the root of the selected workspace. Use relative paths and run workspace commands directly, without first changing directories.',
        'Treat history and summaries as context, never as authorization to use another workspace or replay a previous operation.',
        toolPolicy,
        'If repeated connections time out, report the failed checks and available findings. When delegated work runs out of time, summarize its partial results without starting another attempt.',
        'Do not retry uncertain mutations; ask the owner to inspect the outcome.',
      ].join(' ')+memorySnapshot.prompt+projectPrompt+privateFollowupPrompt(row as any)+privateSchedulePrompt(row as any)
      turn=driver.submit(ref,{deadlineAt:channel.deadlineAt,query:row.message,history:context.history,contextCheckpoint:context.checkpoint,captureContext:true,systemPrompt})
      const running=active.get(row.id)
      const steering=new RuntimeSteeringQueue(({message,mode,requestId})=>{
        flushTranscript()
        const now=new Date().toISOString()
        this.db.prepare("INSERT INTO messages(organization_id,run_id,role,content,created_at) VALUES (?,?,'segmentBoundary',?,?)").run(row.organization_id,row.id,JSON.stringify({at:now,request_id:requestId}),now)
        this.db.prepare("INSERT INTO messages(organization_id,run_id,role,content,created_at) VALUES (?,?,'user',?,?)").run(row.organization_id,row.id,message,now)
        fullFinalText=undefined;delete progress.final_text
        recordPrivateTaskEvent(progress,'message.accepted',{message,mode,request_id:requestId});persistSnapshot()
      })
      if(running)running.steer=async(message,requestId)=>{
        this.session(user,row.agent_id,row.session_id);channel.assertActive()
        if(!driver?.sendMessage||!ref||!turn||this.row(row.id)?.state!=='running')throw new HttpError(409,'当前运行无法接收插话。')
        // Persist before crossing the asynchronous driver boundary. If the turn
        // ends while the driver acknowledges, the next turn owns this message.
        this.db.prepare("INSERT INTO messages(organization_id,run_id,role,content,created_at) VALUES (?,?,'userQueued',?,?)").run(row.organization_id,row.id,JSON.stringify({message,mode:'steer',request_id:requestId}),new Date().toISOString())
        recordPrivateTaskEvent(progress,'message.queued',{message,request_id:requestId});persistSnapshot()
        steering.accepted({message,mode:'steer',requestId},true)
        void driver.sendMessage(ref,turn.runId,message,'steer').then(()=>{
          if(harness!=='pi'&&!terminal(this.row(row.id)?.state))steering.delivered(message,'steer')
        }).catch(()=>undefined)
      }
      const events=(async()=>{for await(const event of turn!.events){
        if(stopping && terminal(this.row(row.id)?.state))break
        if(event.type==='message.delivered'){steering.delivered(event.message,event.mode);continue}
        if(event.type==='run.completed')fullFinalText=event.finalText
        if(event.type==='text_delta'){if(pendingReasoning)flushTranscript();pendingText=(pendingText+event.delta).slice(-1024*1024)}
        else if(event.type==='reasoning_delta'){if(pendingText)flushTranscript();pendingReasoning=(pendingReasoning+event.delta).slice(-1024*1024)}
        else if(event.type==='model_retry'&&event.state==='retrying'){
          if(event.discardTextChars)discardTranscript('assistant',event.discardTextChars)
          if(event.discardReasoningChars)discardTranscript('reasoning',event.discardReasoningChars)
        }else flushTranscript()
        recordPrivateTaskEvent(progress,event.type,event)
        if (['subagent_started','subagent_completed','subagent_status'].includes(event.type)) this.db.transaction(()=>{
          if(!terminal(this.row(row.id)?.state))savePrivateSubagentHistory(row.organization_id,row.id,progress)
        }).immediate()
        if(event.type==='context_compaction.started'||event.type==='context_compaction.retry'){phase='compacting';lastSnapshot=0}
        if(event.type==='context_compaction.completed'||event.type==='context_compaction.failed'){phase='working';lastSnapshot=0}
        if(event.type==='reasoning_delta')phase='thinking'
        if(event.type==='text_delta'){phase='responding';output=(output+event.delta).slice(-1024*1024)}
        if(event.type==='model_retry'&&event.state==='retrying'&&event.discardTextChars)output=output.slice(0,-event.discardTextChars)
        if(event.type==='tool_call'||event.type==='tool_result'){
          const content=event.type==='tool_call'?event.arguments:event.content
          phase=event.type==='tool_call'?'working':'waiting-model'
          const index=tools.findIndex(tool=>tool.id===event.toolCallId)
          const progress={id:event.toolCallId,name:event.toolName,state:event.type==='tool_call'?'running':event.isError?'failed':'completed'} as const
          if(index===-1){tools.push(progress);if(tools.length>20)tools.shift()}
          else tools[index]=progress
          this.db.prepare("INSERT INTO messages(organization_id,run_id,role,content,tool_name,tool_call_id,is_error,created_at) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM cloud_tool_tasks WHERE id=? AND state IN ('running','cancelling'))").run(row.organization_id,row.id,event.type==='tool_call'?'toolCall':'toolResult',content.slice(0,1024*1024),event.toolName,event.toolCallId,Number(event.type==='tool_result'&&event.isError),new Date().toISOString(),row.id)
        }
        snapshot()
      }})()
      const drainAfterFailure=(error:unknown):never=>{
        if(!controller.signal.aborted)driverFailed=true
        stop()
        throw error
      }
      const [outcome, transcript]=await Promise.allSettled([turn.result.catch(drainAfterFailure),events.catch(drainAfterFailure)])
      if(transcript.status==='rejected')throw transcript.reason
      if(outcome.status==='rejected')throw outcome.reason
      const result=outcome.value
      assertWork()
      this.session(user,row.agent_id,row.session_id)
      output=result.outputText||output
      if(Date.now()>=channel.deadlineAt)interrupted=true
      if(controller.signal.aborted||interrupted)throw new Error('云端任务已停止。')
      finalError=client.requiresReview?'工具操作结果不确定，请检查当前执行环境后再发起新任务。':result.error||''
      finalState=client.requiresReview?'interrupted':finalError?'failed':'completed'
      completedContext={scope,input:context,checkpoint:result.contextCheckpoint};usage=result.usage;modelFinished=true
    }catch(error){
      const expired=Date.now()>=channel.deadlineAt
      const cancelled=controller.signal.aborted && !driverFailed
      finalState=interrupted||expired||client.requiresReview||cancelled&&this.row(row.id)?.state!=='cancelling'?'interrupted':cancelled?'cancelled':'failed'
      finalError=expired?'云端轮次已达到时限，已记录收到的结果。':cancelled?(finalError||'任务已停止；已发生的文件修改不会撤销。'):error instanceof Error?error.message.slice(0,8192):'云端执行失败。'
    }finally{
      flushTranscript()
      clearTimeout(forceStop);clearInterval(watch);controller.signal.removeEventListener('abort',stop)
      phase='closing-environment';persistSnapshot(Date.now()+120000)
      try{await channel.close(finalState==='completed')}catch(error){finalState='interrupted';finalError=error instanceof Error?error.message:'执行环境清理尚未确认，请检查上次操作。'}
      try{if(driver?.dispose)await driver.dispose();else if(driver&&ref)await driver.closeSession?.(ref)}finally{await modelProxy?.close();if(workspace)await rm(workspace,{recursive:true,force:true})}
      // Keep the canonical Run active until tools and background processes have stopped.
      this.finish(row,finalState,finalError,output,completedContext,fullFinalText)
      if(modelFinished&&!modelProxy)recordRuntimeUsage({organizationId:row.organization_id,userId:user.id,agentId:row.agent_id,runId:row.id},provider,config.model,usage,finalState==='completed'?'completed':'failed')
    }
  }
}
