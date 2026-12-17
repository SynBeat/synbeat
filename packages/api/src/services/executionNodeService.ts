import { readRuntimeSecurityConfig } from '../config.js'
import { assertAgentUsesManagedRuntime, nativeRuntimeConnectionId } from './runtimeBindingGuard.js'
import { roomWorkspaceId } from './conversationWorkspaceBindings.js'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { getDatabase, getRawDatabase, recordEvent, HttpError, type AuthUserRow } from '@synbeat/core'
import { desktopNodeCapabilities } from '@synbeat/types'
import { canonicalJson, runGrantPublicKeyPem } from '@synbeat/security'
import type { ExecutorCommand, ExecutorEvent, NodeRunEnvelope, NodePollResponse, RuntimeTurnResult } from '@synbeat/types'
import { RoomExecutionAdmission } from './roomExecutionAdmission.js'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { organizationIdForUser, requireRoomPermission } from '../middleware/auth.js'

export const NODE_LEASE_MS = 45_000
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
export interface ExecutionNode { id: string; organization_id: string; user_id: number; device_id: string; epoch: string; token_hash: string; name: string; heartbeat_at: string; revoked: number; capabilities_json: string }
export interface NodeDelivery { run_id: string; organization_id: string; room_id: string; agent_id: string; node_id: string; epoch: string | null; state: string; payload_json: string; lease_until: string | null; result_json: string | null; last_sequence: number; event_bytes: number; expires_at: string }
const validCapabilities=(value:unknown)=>{
  try {
    const caps=value as Record<string,unknown>,kinds=caps.harnesses as string[],platform=caps.platform as 'darwin'|'win32'
    if(!Array.isArray(kinds))return false
    const expected:Record<string,unknown>=desktopNodeCapabilities(kinds,platform,caps.privateTaskControl===1,caps.remoteToolExecution===1,caps.deviceFiles===1,caps.localExecutionConsent==='accepted')
    // Older Windows Apps retain their original contract while users upgrade.
    if(platform==='win32'&&caps.sandbox==='windows-appcontainer'){
      expected.sandbox='windows-appcontainer'
      for(const key of ['execution','commandShell','filesystemIsolation','localExecutionConsent'])delete expected[key]
    }
    return canonicalJson(expected)===canonicalJson(value)
  }catch{return false}
}
export const nodeSupportsHarness=(node:ExecutionNode,harness:string)=>{try{const caps=JSON.parse(node.capabilities_json);return validCapabilities(caps)&&caps.localExecutionConsent!=='required'&&caps.harnesses.includes(harness)}catch{return false}}
export const nodeSupportsRemoteTools=(node:ExecutionNode)=>{try{const caps=JSON.parse(node.capabilities_json);return validCapabilities(caps)&&caps.localExecutionConsent!=='required'&&caps.remoteToolExecution===1}catch{return false}}
const terminal = new Set(['completed','failed','cancelled','interrupted'])
export class ExecutionNodeService {
  constructor(private readonly now = () => Date.now()) {}
  private get db() { return getRawDatabase() }
  private iso(offset = 0) { return new Date(this.now() + offset).toISOString() }
  register(user: AuthUserRow, deviceId: string, name: string, capabilities:unknown=desktopNodeCapabilities(['pi'])) {
    if(!validCapabilities(capabilities))throw new HttpError(422,'Unsupported device execution capabilities')
    if (user.token_use === 'worker' || !/^desktop-[a-f0-9-]{36}$/.test(deviceId)) throw new HttpError(422, 'Invalid execution device')
    const publicKey=runGrantPublicKeyPem()
    const org = organizationIdForUser(user), epoch = randomUUID(), token = randomBytes(32).toString('base64url')
    const old = this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE organization_id=? AND user_id=? AND device_id=?').get(org,user.id,deviceId) as ExecutionNode | undefined
    const id = old?.id || randomUUID()
    this.db.transaction(() => {
      if (old) {
        // A new application instance cannot replay an ambiguously delivered Run.
        for (const run of this.db.prepare("SELECT * FROM desktop_execution_runs WHERE node_id=? AND state IN ('claimed','cancel_requested')").all(id) as NodeDelivery[]) this.interrupt(run,'设备已重新连接，上次执行已中断，请确认后重试。')
        this.db.prepare('UPDATE desktop_execution_nodes SET epoch=?,token_hash=?,name=?,heartbeat_at=?,capabilities_json=?,revoked=0 WHERE id=?').run(epoch,hash(token),name.slice(0,80),this.iso(),JSON.stringify(capabilities),id)
      } else this.db.prepare('INSERT INTO desktop_execution_nodes(id,organization_id,user_id,device_id,epoch,token_hash,name,heartbeat_at,revoked,capabilities_json) VALUES (?,?,?,?,?,?,?,?,0,?)').run(id,org,user.id,deviceId,epoch,hash(token),name.slice(0,80),this.iso(),JSON.stringify(capabilities))
    })()
    return { version: 2 as const, nodeId:id, epoch, token, publicKey, leaseMs:NODE_LEASE_MS,
      ...(user.publicId ? { nativeIdentity: { organizationId: org, ownerUserId: user.id, publicUserId: user.publicId } } : {}) }
  }
  authenticate(user: AuthUserRow, id: string, epoch: string, token: string): ExecutionNode {
    const node = this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE id=? AND organization_id=? AND user_id=? AND revoked=0').get(id,organizationIdForUser(user),user.id) as ExecutionNode | undefined
    const actual = Buffer.from(hash(token)), expected = Buffer.from(node?.token_hash || '')
    if (user.token_use === 'worker' || !node || node.epoch !== epoch || expected.length !== actual.length || !timingSafeEqual(expected,actual)) throw new HttpError(403,'设备授权已失效。')
    return node
  }
  target(org: string, roomId: string, agentId: string) {
    return this.db.prepare('SELECT n.* FROM desktop_execution_bindings b JOIN desktop_execution_nodes n ON n.id=b.node_id WHERE b.organization_id=? AND b.room_id=? AND b.agent_id=? AND b.enabled=1').get(org,roomId,agentId) as ExecutionNode | undefined
  }
  availability(org:string,roomId:string,agentId:string,requesterUserId:number,workspaceId?:string) {
    const node=this.target(org,roomId,agentId)
    if(!node)return undefined
    const room = this.db.prepare('SELECT id,organization_id AS organizationId,workspace_id AS workspaceId FROM team_rooms WHERE organization_id=? AND id=?').get(org,roomId) as {id:string;organizationId:string;workspaceId:string}|undefined
    const consent = this.db.prepare('SELECT workspace_id FROM desktop_binding_workspaces WHERE organization_id=? AND room_id=? AND agent_id=?').get(org,roomId,agentId) as {workspace_id:string}|undefined
    if(room && (consent?.workspace_id || room.workspaceId) !== (workspaceId || roomWorkspaceId(room)))return {node,state:'unavailable' as const,reason:'workspace_changed' as const}
    const authorized=this.allowed(node,{organization_id:org,room_id:roomId,agent_id:agentId,node_id:node.id,state:'queued',payload_json:JSON.stringify({requesterUserId})})
    if(!authorized)return {node,state:'unavailable' as const}
    if(node.revoked||!Number.isFinite(Date.parse(node.heartbeat_at))||Date.parse(node.heartbeat_at)<=this.now()-NODE_LEASE_MS)return {node,state:'offline' as const}
    const pending=this.db.prepare("SELECT run_id FROM desktop_execution_runs WHERE node_id=? AND state IN ('queued','claimed','cancel_requested') AND agent_id=?").all(node.id,agentId) as Array<{run_id:string}>
    if(pending.some(run=>!terminal.has(this.live(run.run_id)?.state||'interrupted')))return {node,state:'busy' as const}
    return {node,state:'ready' as const}
  }
  bind(user: AuthUserRow, node: ExecutionNode, roomId: string, agentId: string, enabled: boolean, automatic = false) {
    if(node.user_id!==user.id||node.organization_id!==organizationIdForUser(user))throw new HttpError(403,'Device owner mismatch')
    const {room}=requireRoomPermission(user,roomId)
    const agent = this.db.prepare('SELECT created_by,harness_kind FROM agents WHERE organization_id=? AND id=?').get(node.organization_id,agentId) as {created_by:string;harness_kind:string}|undefined
    const member = this.db.prepare("SELECT 1 FROM team_room_members WHERE organization_id=? AND room_id=? AND subject_type='agent' AND subject_id=? AND status='active'").get(node.organization_id,roomId,agentId)
    if (!agent || agent.created_by !== user.username || !member) throw new HttpError(403,'只能设置自己拥有且已入群的智能体。')
    if (enabled && (!nodeSupportsHarness(node,agent.harness_kind))) throw new HttpError(422,'这个设备的运行环境尚不支持该引擎，请更新应用。')
    if (automatic) {
      if (!enabled) throw new HttpError(422, '自动配置只能启用执行。')
      const configured = this.db.prepare('SELECT enabled FROM desktop_execution_bindings WHERE organization_id=? AND room_id=? AND agent_id=?').get(node.organization_id,roomId,agentId) as {enabled:number}|undefined
      const security = readRuntimeSecurityConfig()
      if (configured || security.executionMode === 'sandbox' || security.unsafeLocalRuntimeAllowed) return { enabled: Boolean(configured?.enabled), skipped: true }
    }
    const existing = this.target(node.organization_id,roomId,agentId)
    if (existing && existing.id !== node.id && !enabled) throw new HttpError(409,'请在已授权的设备上停止本机执行。')
    this.db.prepare('INSERT INTO desktop_execution_bindings VALUES (?,?,?,?,?) ON CONFLICT(organization_id,room_id,agent_id) DO UPDATE SET node_id=excluded.node_id,enabled=excluded.enabled').run(node.organization_id,roomId,agentId,node.id,enabled?1:0)
    if (!enabled) for (const run of this.db.prepare("SELECT * FROM desktop_execution_runs WHERE organization_id=? AND room_id=? AND agent_id=? AND state IN ('queued','claimed')").all(node.organization_id,roomId,agentId) as NodeDelivery[]) this.cancel(run.run_id)
    this.db.prepare('INSERT INTO desktop_binding_workspaces VALUES (?,?,?,?) ON CONFLICT(organization_id,room_id,agent_id) DO UPDATE SET workspace_id=excluded.workspace_id').run(node.organization_id,roomId,agentId,roomWorkspaceId(room))
    recordEvent(new HubDatabaseAdapter(getDatabase(),node.organization_id),user.username,node.id,'runtime.node.binding_changed','agent',agentId,{room_id:roomId,node_id:node.id,enabled})
    return { enabled, node_id:node.id, online: !node.revoked && Date.parse(node.heartbeat_at)>this.now()-NODE_LEASE_MS }
  }
  private interrupt(run: NodeDelivery, message: string) {
    this.db.prepare("UPDATE desktop_execution_runs SET state='interrupted',result_json=? WHERE run_id=? AND state NOT IN ('completed','failed','cancelled','interrupted')").run(JSON.stringify({error:message}),run.run_id)
    this.db.prepare("UPDATE run_grants SET status='revoked' WHERE run_id=?").run(run.run_id)
    new RoomExecutionAdmission(this.now).releaseRun(run.run_id)
  }
  delivery(runId: string) { return this.db.prepare('SELECT * FROM desktop_execution_runs WHERE run_id=?').get(runId) as NodeDelivery | undefined }
  enqueue(envelope: NodeRunEnvelope) {
    return this.db.transaction(()=>this.enqueueWithinTransaction(envelope)).immediate()
  }
  private enqueueWithinTransaction(envelope: NodeRunEnvelope) {
    if(!Number.isSafeInteger(envelope.requesterUserId)||envelope.requesterUserId<1)throw new HttpError(422,'Dispatch requester is required')
    const g = envelope.grant.payload, existing = this.delivery(g.runId), payload = JSON.stringify(envelope)
    assertAgentUsesManagedRuntime(g.organizationId, g.agentId)
    if(g.executionTarget?.kind!=='desktop-node'||g.executionTarget.nodeId!==envelope.nodeId||g.executionTarget.roomId!==envelope.roomId)throw new HttpError(422,'Signed execution target mismatch')
    if(Buffer.byteLength(payload)>4*1024*1024)throw new HttpError(413,'群上下文过大，请先压缩会话。')
    if (existing) { if(canonicalJson(JSON.parse(existing.payload_json))!==canonicalJson(JSON.parse(payload)))throw new HttpError(409,'Run dispatch identity changed'); return }
    this.db.prepare("INSERT INTO desktop_execution_runs(run_id,organization_id,room_id,agent_id,node_id,state,payload_json,created_at,expires_at) VALUES (?,?,?,?,?,'queued',?,?,?)").run(g.runId,g.organizationId,envelope.roomId,g.agentId,envelope.nodeId,payload,this.iso(),g.expiresAt)
    new RoomExecutionAdmission(this.now).waitForDevice(g.runId)
  }
  private allowed(node: ExecutionNode, run: Pick<NodeDelivery,'organization_id'|'room_id'|'agent_id'|'node_id'|'state'|'payload_json'>): boolean {
    if (nativeRuntimeConnectionId(run.organization_id, run.agent_id) !== null) return false
    const snapshot=JSON.parse(run.payload_json) as NodeRunEnvelope
    const currentHarness=(this.db.prepare('SELECT harness_kind FROM agents WHERE id=? AND organization_id=?').get(run.agent_id,run.organization_id) as {harness_kind:string}|undefined)?.harness_kind||''
    if (!nodeSupportsHarness(node,currentHarness)||(snapshot.grant&&snapshot.grant.payload.harness!==currentHarness) || (node.revoked && run.state !== 'queued') || run.node_id!==node.id || run.organization_id!==node.organization_id) return false
    const binding = this.target(run.organization_id,run.room_id,run.agent_id)
    const consent = this.db.prepare('SELECT workspace_id FROM desktop_binding_workspaces WHERE organization_id=? AND room_id=? AND agent_id=?').get(run.organization_id,run.room_id,run.agent_id) as {workspace_id:string}|undefined
    const base = this.db.prepare('SELECT workspace_id FROM team_rooms WHERE organization_id=? AND id=?').get(run.organization_id,run.room_id) as {workspace_id:string}|undefined
    if(snapshot.grant && snapshot.grant.payload.workspaceId !== (consent?.workspace_id || base?.workspace_id))return false

    const room = this.db.prepare("SELECT 1 FROM team_rooms WHERE organization_id=? AND id=? AND status='active'").get(run.organization_id,run.room_id)
    const agent = this.db.prepare("SELECT 1 FROM team_room_members WHERE organization_id=? AND room_id=? AND subject_type='agent' AND subject_id=? AND status='active'").get(run.organization_id,run.room_id,run.agent_id)
    const requesterId=(JSON.parse(run.payload_json) as NodeRunEnvelope).requesterUserId
    const roomAccess=(userId:number)=>{
      const actor=this.db.prepare("SELECT id,username,role,status FROM users WHERE id=? AND status='active'").get(userId) as AuthUserRow|undefined
      if(!actor)return false
      try{requireRoomPermission({...actor,__jwtPayload:{org_id:run.organization_id}} as AuthUserRow,run.room_id);return true}catch{return false}
    }
    const currentOwner=this.db.prepare("SELECT 1 FROM agents a JOIN users u ON u.username=a.created_by WHERE a.id=? AND a.organization_id=? AND u.id=? AND u.status='active' AND a.harness_kind IN ('pi','dsh','opencode','hermes')").get(run.agent_id,run.organization_id,node.user_id)
    return Boolean(binding?.id===node.id && room && agent && currentOwner && roomAccess(node.user_id) && roomAccess(requesterId))
  }

  live(runId: string): NodeDelivery | undefined {
    const run = this.delivery(runId)
    if (!run || terminal.has(run.state)) return run
    const runtime = this.db.prepare('SELECT state FROM runs WHERE id=? AND organization_id=?').get(run.run_id,run.organization_id) as {state:string}|undefined
    const node = this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE id=?').get(run.node_id) as ExecutionNode|undefined
    if (!node || !this.allowed(node,run) || !runtime || !['running','cancel_requested'].includes(runtime.state) || Date.parse(run.expires_at)<=this.now() || (run.state!=='queued' && (!Number.isFinite(Date.parse(run.lease_until||''))||Date.parse(run.lease_until||'')<=this.now()))) {
      this.interrupt(run,'本机执行授权或连接已失效，请确认后重试。')
      return this.delivery(runId)
    }
    return run
  }
  poll(node:ExecutionNode,cursors:Record<string,number>={}):NodePollResponse {
    return this.db.transaction(()=>{
      this.db.prepare('UPDATE desktop_execution_nodes SET heartbeat_at=? WHERE id=? AND epoch=?').run(this.iso(),node.id,node.epoch)
      return this.pollParallel(node,cursors)
    }).immediate()
  }
  private pollParallel(node:ExecutionNode,cursors:Record<string,number>){
    const active:NodeDelivery[]=[],agents=new Set<string>(),leaseUntil=this.iso(NODE_LEASE_MS)
    for(const current of this.db.prepare("SELECT * FROM desktop_execution_runs WHERE node_id=? AND state IN ('claimed','cancel_requested') ORDER BY created_at").all(node.id) as NodeDelivery[]){
      const live=this.live(current.run_id)
      if(!live||terminal.has(live.state))continue
      if(live.epoch!==node.epoch){this.interrupt(live,'设备运行实例已改变。');continue}
      active.push(live);agents.add(live.agent_id)
    }
    for(const candidate of this.db.prepare("SELECT * FROM desktop_execution_runs WHERE node_id=? AND state='queued' ORDER BY created_at LIMIT 32").all(node.id) as NodeDelivery[]){
      if(this.db.prepare("SELECT 1 FROM remote_tool_runs WHERE node_id=? AND state IN ('active','review') AND owner_lease>? AND deadline_at>?").get(node.id,this.now(),this.now()))break
      if(agents.has(candidate.agent_id)||this.live(candidate.run_id)?.state!=='queued'||!new RoomExecutionAdmission(this.now).admitRun(candidate.run_id,node.id))continue
      const claimed=this.db.prepare("UPDATE desktop_execution_runs SET state='claimed',epoch=?,lease_until=? WHERE run_id=? AND state='queued'").run(node.epoch,leaseUntil,candidate.run_id)
      if(claimed.changes){active.push(this.delivery(candidate.run_id)!);agents.add(candidate.agent_id)}
    }
    const deliveries=active.map(run=>{
      this.db.prepare('UPDATE desktop_execution_runs SET lease_until=? WHERE run_id=?').run(leaseUntil,run.run_id)
      new RoomExecutionAdmission(this.now).renewRun(run.run_id)
      const cursor=Object.hasOwn(cursors,run.run_id)?cursors[run.run_id]:0
      const commands=this.db.prepare('SELECT sequence,command_json FROM desktop_execution_commands WHERE run_id=? AND sequence>? ORDER BY sequence LIMIT 100').all(run.run_id,cursor) as Array<{sequence:number;command_json:string}>
      return {runId:run.run_id,...(Object.hasOwn(cursors,run.run_id)?{}:{run:{...JSON.parse(run.payload_json),epoch:node.epoch}}),commands:commands.map(item=>({sequence:item.sequence,command:JSON.parse(item.command_json)}))}
    })
    return {leaseUntil,runs:deliveries}
  }
  owned(node: ExecutionNode, runId: string, requireLive=true) {
    const run=requireLive?this.live(runId):this.delivery(runId)
    if (!run || run.node_id!==node.id || run.organization_id!==node.organization_id || run.epoch!==node.epoch || (requireLive && !['claimed','cancel_requested'].includes(run.state))) throw new HttpError(409,'本轮执行已结束或设备租约已失效。')
    return run
  }
  append(node: ExecutionNode, runId: string, items:Array<{sequence:number;event:ExecutorEvent}>) {
    if (!items.length || items.length>100) throw new HttpError(422,'Invalid event batch')
    return this.db.transaction(()=>{
      let run=this.owned(node,runId,false)
      for (const item of items) {
        if(!item||!item.event||typeof item.event!=='object'||Array.isArray(item.event))throw new HttpError(422,'Invalid execution event')
        const text=JSON.stringify(item.event), digest=hash(canonicalJson(item.event))
        if (!Number.isSafeInteger(item.sequence)||item.sequence<1||text.length>2*1024*1024)throw new HttpError(422,'Invalid execution event')
        const old=this.db.prepare('SELECT digest FROM desktop_execution_events WHERE run_id=? AND sequence=?').get(runId,item.sequence) as {digest:string}|undefined
        if (old) {if(old.digest!==digest)throw new HttpError(409,'Event sequence content changed');continue}
        run=this.owned(node,runId)
        if(item.sequence!==run.last_sequence+1||run.event_bytes+Buffer.byteLength(text)>8*1024*1024)throw new HttpError(409,'Execution event sequence or budget exceeded')
        if (!['ready','agent_event','approval_request','relay_request','status','result','fatal'].includes(item.event.type))throw new HttpError(422,'Unsupported execution event')
        if(item.event.type==='ready'&&item.event.runId!==runId)throw new HttpError(422,'Executor identity mismatch')
        if(item.event.type==='approval_request'&&item.event.request.sessionId!==JSON.parse(run.payload_json).grant.payload.systemSessionId)throw new HttpError(422,'Approval session mismatch')
        if(run.result_json && !(item.event.type==='status'&&item.event.state==='completed'))throw new HttpError(409,'Executor emitted after its result')
        if(item.event.type==='result')this.db.prepare('UPDATE desktop_execution_runs SET result_json=? WHERE run_id=?').run(JSON.stringify(item.event.result),runId)
        if(item.event.type==='status'&&item.event.state==='completed') {
          const current=this.delivery(runId)!
          if(!current.result_json)throw new HttpError(409,'Completion barrier requires a result')
          const result=JSON.parse(current.result_json) as RuntimeTurnResult
          this.db.prepare('UPDATE desktop_execution_runs SET state=? WHERE run_id=?').run(current.state==='cancel_requested'?'cancelled':result.error?'failed':'completed',runId)
          this.db.prepare("UPDATE run_grants SET status='revoked' WHERE run_id=?").run(runId)
          new RoomExecutionAdmission(this.now).releaseRun(runId)
        }
        this.db.prepare('INSERT INTO desktop_execution_events VALUES (?,?,?,?)').run(runId,item.sequence,digest,text)
        this.db.prepare('UPDATE desktop_execution_runs SET last_sequence=?,event_bytes=event_bytes+? WHERE run_id=?').run(item.sequence,Buffer.byteLength(text),runId)
      }
      return {ack:this.delivery(runId)!.last_sequence}
    })()
  }
  events(runId:string,after:number) { return this.db.prepare('SELECT sequence,event_json FROM desktop_execution_events WHERE run_id=? AND sequence>? ORDER BY sequence LIMIT 100').all(runId,after) as Array<{sequence:number;event_json:string}> }
  command(runId:string,command:ExecutorCommand) { this.db.prepare('INSERT INTO desktop_execution_commands(run_id,command_json) VALUES (?,?)').run(runId,JSON.stringify(command)) }
  cancel(runId:string) {
    const run=this.delivery(runId);if(!run||terminal.has(run.state))return
    this.db.prepare("UPDATE desktop_execution_runs SET state=?,result_json=? WHERE run_id=?").run(run.state==='queued'?'cancelled':'cancel_requested',run.state==='queued'?JSON.stringify({error:'cancelled'}):run.result_json,runId)
    this.db.prepare("UPDATE run_grants SET status='revoked' WHERE run_id=?").run(runId)
    this.command(runId,{type:'cancel',reason:'cancelled_by_user'})
    if(run.state==='queued')new RoomExecutionAdmission(this.now).releaseRun(runId)
  }
  revoke(node:ExecutionNode) {
    this.db.prepare('UPDATE desktop_execution_nodes SET revoked=1 WHERE id=? AND epoch=?').run(node.id,node.epoch)
    for(const run of this.db.prepare("SELECT * FROM desktop_execution_runs WHERE node_id=? AND state IN ('queued','claimed','cancel_requested')").all(node.id) as NodeDelivery[])this.interrupt(run,'设备已退出登录，执行已中断。')
  }
}
