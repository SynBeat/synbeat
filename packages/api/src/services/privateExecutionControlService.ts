import { privateExecutionSession } from './privateExecutionSession.js'
import { privateSchedulePrompt, processPrivateScheduleReply, privateScheduleVisibility } from './privateScheduleService.js'
import { privateFollowupPrompt, processPrivateFollowupReply, privateFollowupTaskFields, privateFollowupSnapshot } from './privateFollowupService.js'
import { followupsEnabled } from './followupService.js'
import { ensureSessionTitle } from './sessionTitle.js'
import { createHash, randomUUID } from 'node:crypto'
import { assertAgentUsesManagedRuntime } from './runtimeBindingGuard.js'
import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import type { PrivateExecutionView, PrivateTask, PrivateTaskPoll, PrivateTaskSnapshot, SharedConversationUpload } from '@synbeat/types'
import { deviceWorkspaceGrantId, PRIVATE_TASK_TERMINAL, privateConversationKind, privateTaskEvents, MAX_STEERING_CHARS } from '@synbeat/types'
import { organizationIdForUser } from '../middleware/auth.js'
import { NODE_LEASE_MS, nodeSupportsHarness, type ExecutionNode } from './executionNodeService.js'
import { SharedConversationService } from './sharedConversationService.js'
import { leaveCloudSandbox } from './deviceEnvironmentBoundary.js'
const terminal = (state:string) => (PRIVATE_TASK_TERMINAL as readonly string[]).includes(state)
const identifier = (v:unknown):v is string => typeof v==='string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(v)
type Row = Record<string,any>
/** Durable private task control; the complete Harness still runs on the authorized device. */
export class PrivateExecutionControlService {
  constructor(private readonly now=()=>Date.now()) {}
  private get db(){return getRawDatabase()}
  private iso(offset=0){return new Date(this.now()+offset).toISOString()}
  session(user:AuthUserRow,agentId:string,sessionId:string){
    return privateExecutionSession(user,agentId,sessionId)
  }
  private nodeOwner(user:AuthUserRow,node:ExecutionNode,offlineSelection=false){if(node.user_id!==user.id||node.organization_id!==organizationIdForUser(user)||(!offlineSelection&&node.revoked))throw new HttpError(403,'设备授权已失效。')}
  private binding(sid:string){return this.db.prepare('SELECT * FROM private_execution_bindings WHERE session_id=?').get(sid) as Row|undefined}
  private row(id:string){return this.db.prepare('SELECT * FROM private_execution_tasks WHERE id=?').get(id) as Row|undefined}
  private interrupt(row:Row,message:string){if(!terminal(row.state))this.db.prepare("UPDATE private_execution_tasks SET state='interrupted',ended_at=?,error=? WHERE id=? AND state IN ('queued','running','cancelling')").run(this.iso(),message,row.id)}
  revokeWorkspaceGrant(consentId: string) {
    const selection = `workspace-grant:${consentId}:%`
    this.db.prepare('UPDATE private_execution_bindings SET enabled=0 WHERE consent_id LIKE ?').run(selection)
    for (const row of this.db.prepare("SELECT * FROM private_execution_tasks WHERE consent_id LIKE ? AND state IN ('queued','running','cancelling')").all(selection) as Row[]) {
      this.interrupt(row, '智能体的工作空间授权已撤销。')
    }
  }
  private live(user:AuthUserRow,row:Row){
    if(terminal(row.state))return row
    const node=this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE id=?').get(row.node_id) as ExecutionNode|undefined,b=this.binding(row.session_id)
    let valid=true
    try{this.session(user,row.agent_id,row.session_id)}catch{valid=false}
    if(!valid||!b?.enabled||b.node_id!==row.node_id||b.consent_id!==row.consent_id||b.workspace_ref!==row.workspace_ref||!node||row.state!=='queued'&&(node.revoked||node.epoch!==row.epoch||!Number.isFinite(Date.parse(row.lease_until||''))||Date.parse(row.lease_until)<=this.now()))this.interrupt(row,'设备连接或会话授权已失效；请检查已执行的操作，再决定是否重新发起。')
    return this.row(row.id)!
  }
  private viewTask(r:Row):PrivateTask{const continuation=this.db.prepare('SELECT source_task_id AS source_run_id,request_id FROM private_execution_continuations WHERE task_id=?').get(r.id) as PrivateTask['continuation'];return {...(continuation?{continuation}:{}),...privateFollowupTaskFields(r.id),id:r.id,agent_id:r.agent_id,session_id:r.session_id,node_id:r.node_id,consent_id:r.consent_id,workspace_ref:r.workspace_ref,message:r.message,state:r.state,created_at:r.created_at,ended_at:r.ended_at,error:r.error,snapshot:privateFollowupSnapshot(r.id,JSON.parse(r.snapshot_json))}}
  taskProgress(user:AuthUserRow,agent:string,sid:string,id:string):PrivateTask{
    const session=this.session(user,agent,sid),task=this.row(id)
    if(privateConversationKind(session.runtime_session_json)!=='hub-device'||!task||task.agent_id!==agent||task.session_id!==sid||task.user_id!==user.id||task.organization_id!==organizationIdForUser(user))throw new HttpError(404,'设备任务不存在。')
    return this.viewTask(this.live(user,task))
  }
  view(user:AuthUserRow,agent:string,sid:string):PrivateExecutionView{
    const session=this.session(user,agent,sid)
    const hubDevice=privateConversationKind(session.runtime_session_json)==='hub-device'
    const b=this.binding(sid),node=b?this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE id=?').get(b.node_id) as ExecutionNode|undefined:undefined
    const grantId = deviceWorkspaceGrantId(b?.consent_id)
    const grant = b && grantId ? this.db.prepare('SELECT read_only,project_memory FROM agent_device_workspace_grants WHERE id=? AND agent_id=? AND node_id=? AND workspace_ref=? AND organization_id=? AND user_id=?').get(grantId,agent,b.node_id,b.workspace_ref,b.organization_id,b.user_id) as { read_only: number; project_memory: number } | undefined : undefined
    const latest=this.db.prepare('SELECT * FROM private_execution_tasks WHERE session_id=? ORDER BY rowid DESC LIMIT 1').get(sid) as Row|undefined
    return {available:true,...(hubDevice?{execution_preference:'device_loop' as const}:{}),binding:b?{enabled:Boolean(b.enabled),node_id:b.node_id,device_name:node?.name||'已授权设备',online:Boolean(node&&!node.revoked&&JSON.parse(node.capabilities_json||'{}').privateTaskControl===1&&(!hubDevice||nodeSupportsHarness(node,'dsh'))&&Date.parse(node.heartbeat_at)>this.now()-NODE_LEASE_MS),workspace_name:b.workspace_name,consent_id:b.consent_id,...(hubDevice?{execution_mode:'device_loop' as const,execution_target:'device' as const,workspace_ref:b.workspace_ref}:{}),...(grant?{read_only:Boolean(grant.read_only),project_memory:Boolean(grant.project_memory)}:{})}:undefined,task:latest?this.viewTask(this.live(user,latest)):null}
  }
  bind(user:AuthUserRow,node:ExecutionNode,v:any,registeredGrant=false){
    if (!registeredGrant && typeof v?.consent_id === 'string' && deviceWorkspaceGrantId(v.consent_id)) throw new HttpError(422,'请从会话中选择已授权的工作空间。')
    return this.db.transaction(()=>this.bindLocked(user,node,v,registeredGrant)).immediate()
  }
  private bindLocked(user:AuthUserRow,node:ExecutionNode,v:any,registeredGrant:boolean){
    this.nodeOwner(user,node,registeredGrant);const session=this.session(user,v.agent_id,v.session_id)
    if(v.enabled&&privateConversationKind(session.runtime_session_json)==='hub-loop')throw new HttpError(409,'此会话由云端智能体执行，请授权所需的本机工具。')
    if(typeof v.enabled!=='boolean'||!identifier(v.consent_id)||!identifier(v.workspace_ref)||typeof v.workspace_name!=='string'||v.workspace_name.length>120)throw new HttpError(422,'会话授权格式无效。')
    if(v.enabled&&JSON.parse(node.capabilities_json||'{}').privateTaskControl!==1)throw new HttpError(422,'请先升级目标设备的 App，启用跨端任务。')
    if(v.enabled&&privateConversationKind(session.runtime_session_json)==='hub-device'&&(session.harness_kind!=='dsh'||!nodeSupportsHarness(node,'dsh')))throw new HttpError(422,'此会话需要支持 DSH 的桌面 App。')
    if(v.enabled&&this.db.prepare('SELECT 1 FROM remote_tool_bindings WHERE session_id=? AND enabled=1').get(v.session_id))throw new HttpError(409,'请先关闭此会话的云端工具执行授权。')
    if(v.enabled)leaveCloudSandbox(v.session_id)
    const current=this.binding(v.session_id)
    if(current&&current.node_id!==node.id&&!v.enabled)throw new HttpError(409,'请在已授权的设备上关闭执行。')
    if(current&&(current.consent_id!==v.consent_id||current.workspace_ref!==v.workspace_ref||!v.enabled))for(const task of this.db.prepare("SELECT * FROM private_execution_tasks WHERE session_id=? AND state IN ('queued','running','cancelling')").all(v.session_id) as Row[])this.interrupt(task,'本机执行授权已变更。')
    this.db.prepare('INSERT INTO private_execution_bindings VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET node_id=excluded.node_id,consent_id=excluded.consent_id,workspace_ref=excluded.workspace_ref,workspace_name=excluded.workspace_name,enabled=excluded.enabled').run(v.session_id,node.organization_id,user.id,v.agent_id,node.id,v.consent_id,v.workspace_ref,v.workspace_name,Number(v.enabled))
    return this.view(user,v.agent_id,v.session_id)
  }
  submit(user:AuthUserRow,agent:string,sid:string,v:any){
    const session=this.session(user,agent,sid)
    assertAgentUsesManagedRuntime(organizationIdForUser(user), agent)
    if(privateConversationKind(session.runtime_session_json)==='hub-device'&&session.harness_kind!=='dsh')throw new HttpError(409,'此会话使用 DSH，请切回 DSH 后继续。')
    if(!identifier(v.request_id)||typeof v.message!=='string'||!v.message.trim()||v.message.length>256000)throw new HttpError(422,'请输入有效的任务内容。')
    if(v.expected_consent_id!==undefined&&!identifier(v.expected_consent_id))throw new HttpError(422,'执行环境授权标识无效。')
    return this.db.transaction(()=>{
      const old=this.db.prepare('SELECT * FROM private_execution_tasks WHERE organization_id=? AND user_id=? AND request_id=?').get(organizationIdForUser(user),user.id,v.request_id) as Row|undefined
      if(old){if(old.session_id!==sid||old.agent_id!==agent||old.message!==v.message.trim()||(v.expected_consent_id!==undefined&&old.consent_id!==v.expected_consent_id))throw new HttpError(409,'任务请求标识已用于其他内容。');return this.viewTask(this.live(user,old))}
      if(this.db.prepare('SELECT 1 FROM cloud_tool_tasks WHERE organization_id=? AND user_id=? AND request_id=?').get(organizationIdForUser(user),user.id,v.request_id))throw new HttpError(409,'任务请求已用于云端模式，不能重新执行。')
      if(this.db.prepare('SELECT 1 FROM native_runtime_tasks WHERE organization_id=? AND user_id=? AND request_id=?').get(organizationIdForUser(user),user.id,v.request_id))throw new HttpError(409,'任务请求已用于原生执行，不能重新执行。')
      if(privateConversationKind(session.runtime_session_json)==='hub-device'&&this.db.prepare("SELECT 1 FROM cloud_tool_tasks WHERE session_id=? AND (state IN ('running','cancelling') OR state='interrupted' AND reviewed=0)").get(sid))throw new HttpError(409,'请先停止云端任务并检查执行结果，再启动本机智能体。')
      const b=this.binding(sid)
      if(!b?.enabled)throw new HttpError(409,'请先在 App 中允许此会话从其他入口发起任务。')
      if(v.expected_consent_id!==undefined&&b.consent_id!==v.expected_consent_id)throw new HttpError(409,'执行环境授权已变化，请确认后重新发送。')
      for(const row of this.db.prepare("SELECT * FROM private_execution_tasks WHERE session_id=? AND state IN ('queued','running','cancelling')").all(sid) as Row[])this.live(user,row)
      if(this.db.prepare("SELECT 1 FROM private_execution_tasks WHERE session_id=? AND state IN ('queued','running','cancelling')").get(sid))throw new HttpError(409,'此会话已有任务，请先等待或停止。')
      const id='local-'+randomUUID()
      this.db.prepare("INSERT INTO private_execution_tasks(id,organization_id,user_id,agent_id,session_id,node_id,consent_id,workspace_ref,request_id,message,state,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,'queued',?)").run(id,organizationIdForUser(user),user.id,agent,sid,b.node_id,b.consent_id,b.workspace_ref,v.request_id,v.message.trim(),this.iso())
      ensureSessionTitle(organizationIdForUser(user), sid, v.message)
      return this.viewTask(this.row(id)!)
    }).immediate()
  }
  control(user:AuthUserRow,agent:string,sid:string,id:string,v:any){
    const session=this.session(user,agent,sid);const row=this.row(id)
    if(!row||row.session_id!==sid||row.user_id!==user.id)throw new HttpError(404,'任务不存在。')
    const task=this.live(user,row)
    if(!identifier(v.request_id))throw new HttpError(422,'控制请求标识无效。')
    if(terminal(task.state))return this.viewTask(task)
    let command:any
    if(v.type==='cancel'){
      if(task.state==='queued'){this.db.prepare("UPDATE private_execution_tasks SET state='cancelled',ended_at=? WHERE id=?").run(this.iso(),id);return this.viewTask(this.row(id)!)}
      command={type:'cancel'}
    }else if(v.type==='steer'&&typeof v.message==='string'&&v.message.trim()&&v.message.length<=MAX_STEERING_CHARS){
      if(task.state!=='running')throw new HttpError(409,'当前任务尚未运行。')
      command={type:'steer',message:v.message.trim()}
    }else if(v.type==='approval'&&identifier(v.id)&&['approved','rejected'].includes(v.decision)){
      if(privateConversationKind(session.runtime_session_json)==='hub-device')throw new HttpError(403,'请在授权设备的 App 确认本机操作。')
      const a=(JSON.parse(task.snapshot_json) as PrivateTaskSnapshot).approvals.find(a=>a.id===v.id)
      if(!a||typeof v.action_digest!=='string'||!v.action_digest||a.created_at+a.timeout_ms<=this.now()||a.action_digest!==v.action_digest||task.state!=='running')throw new HttpError(409,'审批已结束或过期。')
      command={type:'approval',id:v.id,action_digest:v.action_digest,decision:v.decision}
    }else throw new HttpError(422,'任务操作无效。')
    const old=this.db.prepare('SELECT command_json FROM private_execution_commands WHERE task_id=? AND request_id=?').get(id,v.request_id) as {command_json:string}|undefined
    if(old&&old.command_json!==JSON.stringify(command))throw new HttpError(409,'控制请求不能被改写。')
    if(!old)this.db.prepare('INSERT INTO private_execution_commands(task_id,request_id,command_json) VALUES (?,?,?)').run(id,v.request_id,JSON.stringify(command))
    if(command.type==='cancel')this.db.prepare("UPDATE private_execution_tasks SET state='cancelling' WHERE id=?").run(id)
    return this.viewTask(this.row(id)!)
  }
  poll(user:AuthUserRow,node:ExecutionNode,v:PrivateTaskPoll){
    this.nodeOwner(user,node)
    if(!v||v.version!==1||!Array.isArray(v.active)||v.active.length>16||v.active.some(r=>!identifier(r.id)||!Number.isSafeInteger(r.cursor)||r.cursor<0)||!Array.isArray(v.busy_agents)||v.busy_agents.length>256||v.busy_agents.some(id=>!identifier(id)))throw new HttpError(422,'私人任务轮询格式无效。')
    return this.db.transaction(()=>{
      const active:Row[]=[]
      for(const row of this.db.prepare("SELECT * FROM private_execution_tasks WHERE node_id=? AND state IN ('running','cancelling')").all(node.id) as Row[]){const task=this.live(user,row);if(!terminal(task.state))active.push(task)}
      if(!active.length&&!this.db.prepare("SELECT 1 FROM remote_tool_runs WHERE node_id=? AND state IN ('active','review') AND owner_lease>? AND deadline_at>?").get(node.id,this.now(),this.now()))for(const row of this.db.prepare("SELECT * FROM private_execution_tasks WHERE node_id=? AND state='queued' ORDER BY rowid LIMIT 64").all(node.id) as Row[]){
        if(this.live(user,row).state!=='queued'||v.busy_agents.includes(row.agent_id))continue
        if(privateFollowupTaskFields(row.id).automation === 'followup' && !followupsEnabled(row.organization_id,row.agent_id)){this.db.prepare("UPDATE private_execution_tasks SET state='cancelled',ended_at=? WHERE id=?").run(this.iso(),row.id);continue}
        const session=this.session(user,row.agent_id,row.session_id)
        if(privateConversationKind(session.runtime_session_json)==='hub-device'&&(session.harness_kind!=='dsh'||!nodeSupportsHarness(node,'dsh')))continue
        this.db.prepare("UPDATE private_execution_tasks SET state='running',epoch=?,lease_until=? WHERE id=? AND state='queued'").run(node.epoch,this.iso(NODE_LEASE_MS),row.id);active.push(this.row(row.id)!);break
      }
      for(const row of active)if(v.active.some(r=>r.id===row.id))this.db.prepare('UPDATE private_execution_tasks SET lease_until=? WHERE id=?').run(this.iso(NODE_LEASE_MS),row.id)
      return [...new Set([...active.map(r=>r.id),...v.active.map(r=>r.id)])].map(id=>{
        const row=this.row(id)
        if(!row||row.node_id!==node.id||row.user_id!==user.id)return null
        const cursor=v.active.find(r=>r.id===id)?.cursor||0
        const commands=terminal(row.state)?[]:this.db.prepare('SELECT sequence,request_id,command_json FROM private_execution_commands WHERE task_id=? AND sequence>? ORDER BY sequence LIMIT 32').all(id,cursor) as Array<{sequence:number;request_id:string;command_json:string}>
        return {task:{...this.viewTask(row),followup_instructions:privateFollowupPrompt(row as any)+privateSchedulePrompt(row as any)},lease_until:row.lease_until||this.iso(),commands:commands.map(c=>({sequence:c.sequence,request_id:c.request_id,command:JSON.parse(c.command_json)}))}
      }).filter(Boolean)
    }).immediate()
  }
  report(user:AuthUserRow,node:ExecutionNode,id:string,v:any){
    this.nodeOwner(user,node);const row=this.row(id)
    if(!row||row.node_id!==node.id||row.user_id!==user.id||row.organization_id!==node.organization_id)throw new HttpError(404,'任务不存在。')
    const session=this.session(user,row.agent_id,row.session_id),task=this.live(user,row)
    if(!terminal(task.state)&&task.epoch!==node.epoch)throw new HttpError(409,'任务实例已改变。')
    const snapshot=this.snapshot(v.snapshot)
    if(privateConversationKind(session.runtime_session_json)==='hub-device'&&snapshot.approvals.length)throw new HttpError(422,'本机审批详情不能上传。')
    if(!Number.isSafeInteger(v.revision)||v.revision<1)throw new HttpError(422,'任务快照版本无效。')
    const digest=createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
    if(v.revision===task.snapshot_revision&&task.snapshot_digest!==digest)throw new HttpError(409,'任务快照不能被改写。')
    let historyAck:any
    if(v.history){
      const h=v.history as SharedConversationUpload
      if(h.session?.id!==task.session_id||h.run?.id!==id||h.device_id!==node.device_id)throw new HttpError(422,'完成记录与任务不匹配。')
      if(privateConversationKind(session.runtime_session_json)==='hub-device'&&(session.harness_kind!=='dsh'||task.epoch!==node.epoch||!['running','cancelling','completed','failed','cancelled'].includes(task.state)))throw new HttpError(410,'任务授权已结束，不能写入会话历史。')
      historyAck=new SharedConversationService().upload(user,node.organization_id,{id:row.agent_id,createdBy:user.username,harnessKind:session.harness_kind},session.workspace_id,h,id)
      if(h.run.state==='completed'){
        const messages=this.db.prepare("SELECT role,content FROM messages WHERE run_id=? ORDER BY id").all(id) as Array<{role:string;content:string}>
        const answer=messages.filter(m=>m.role==='finalAnswer').at(-1)?.content ?? messages.filter(m=>m.role==='assistant').map(m=>m.content).join('')
        processPrivateScheduleReply(row as any,processPrivateFollowupReply(row as any,answer))
      }
    }
    if(v.revision>task.snapshot_revision)this.db.prepare('UPDATE private_execution_tasks SET snapshot_revision=?,snapshot_digest=?,snapshot_json=? WHERE id=?').run(v.revision,digest,JSON.stringify(snapshot),id)
    if(v.history&&!terminal(task.state))this.db.prepare('UPDATE private_execution_tasks SET state=?,ended_at=?,error=? WHERE id=?').run(v.history.run.state,this.iso(),v.history.run.failure_message||'',id)
    if(v.failure&&!terminal(task.state)&&!v.history)this.interrupt(task,'本机未能开始任务，或执行状态无法确认；没有自动重试。')
    if(v.history)this.continueSteering(user,row.agent_id,row.session_id)
    const followup=(this.db.prepare('SELECT visible FROM private_followups WHERE run_id=?').get(id) as {visible:number}|undefined)||privateScheduleVisibility(id)
    return {ack:v.revision,state:this.row(id)!.state,history:historyAck,...(followup?{followup_visible:Boolean(followup.visible)}:{})}
  }
  private continueSteering(user:AuthUserRow,agent:string,sid:string){
    const commands=this.db.prepare("SELECT c.*,t.state,t.consent_id FROM private_execution_commands c JOIN private_execution_tasks t ON t.id=c.task_id WHERE t.session_id=? AND t.agent_id=? AND t.user_id=? AND t.organization_id=? ORDER BY c.sequence").all(sid,agent,user.id,organizationIdForUser(user)) as Row[]
    for(const row of commands){
      const command=JSON.parse(row.command_json)
      if(command.type!=='steer'||this.db.prepare('SELECT 1 FROM private_execution_continuations WHERE source_task_id=? AND request_id=?').get(row.task_id,row.request_id))continue
      const delivered=(this.db.prepare("SELECT content FROM messages WHERE run_id=? AND role='segmentBoundary'").all(row.task_id) as Row[]).some(m=>{try{return JSON.parse(m.content).request_id===row.request_id}catch{return false}})
      if(delivered)continue
      if(!['completed','cancelled','failed'].includes(row.state))return
      try{this.db.transaction(()=>{
        const next=this.submit(user,agent,sid,{request_id:'steer-'+createHash('sha256').update(row.task_id+'\0'+row.request_id).digest('hex'),message:command.message,expected_consent_id:row.consent_id})
        this.db.prepare('INSERT OR IGNORE INTO private_execution_continuations(task_id,source_task_id,request_id) VALUES (?,?,?)').run(next.id,row.task_id,row.request_id)
      }).immediate()}catch{/* Preserve the command if the original authorization is no longer available. */}
      return
    }
  }
  deviceMemoryAuthority(user:AuthUserRow,node:ExecutionNode,id:string){
    this.nodeOwner(user,node)
    const task=this.row(id)
    if(!task||task.node_id!==node.id||task.user_id!==user.id||task.organization_id!==node.organization_id)throw new HttpError(404,'任务不存在。')
    const session=this.session(user,task.agent_id,task.session_id)
    if(privateConversationKind(session.runtime_session_json)!=='hub-device'||session.harness_kind!=='dsh'||task.epoch!==node.epoch||this.live(user,task).state!=='running')throw new HttpError(409,'记忆工具所属任务已结束。')
    return {agentId:String(task.agent_id),sessionId:String(task.session_id),readOnly:false}
  }
  private snapshot(v:any):PrivateTaskSnapshot{
    if(!v||typeof v.phase!=='string'||v.phase.length>80||typeof v.output!=='string'||v.output.length>262144||!Array.isArray(v.approvals)||v.approvals.length>32)throw new HttpError(422,'任务进度格式无效。')
    const approvals=v.approvals.map((a:any)=>{
      if(!a||!identifier(a.id)||typeof a.action_digest!=='string'||a.action_digest.length<1||a.action_digest.length>256||!['action_digest','tool_name','tool_input','summary','severity'].every(k=>typeof a[k]==='string'&&a[k].length<=8000)||!Number.isFinite(a.created_at)||!Number.isFinite(a.timeout_ms)||a.timeout_ms<1||a.timeout_ms>86400000)throw new HttpError(422,'任务审批格式无效。')
      return {id:a.id,action_digest:a.action_digest,tool_name:a.tool_name,tool_input:a.tool_input,summary:a.summary,severity:a.severity,created_at:a.created_at,timeout_ms:a.timeout_ms}
    })
    let events:PrivateTaskSnapshot['events']
    try{events=privateTaskEvents(v.events)}catch{throw new HttpError(422,'任务过程格式无效。')}
    if(v.final_text!==undefined&&(typeof v.final_text!=='string'||v.final_text.length>32768))throw new HttpError(422,'任务回复格式无效。')
    return {phase:v.phase,output:v.output,approvals,...(events?{events}:{}),...(v.final_text!==undefined?{final_text:v.final_text}:{})}
  }
}
