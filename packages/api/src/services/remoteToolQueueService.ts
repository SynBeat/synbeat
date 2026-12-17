import { privatePermissionMode } from './privatePermissionMode.js'
import { createHash, randomUUID } from 'node:crypto'
import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { deviceWorkspaceGrantId, parseRemoteToolCall, parseRemoteToolResult, privateConversationKind, remoteToolCallJson, REMOTE_TOOL_GRANT_MAX_TTL_MS } from '@synbeat/types'
import type { RemoteToolCall, RemoteToolResult, RemoteToolRun, RemoteToolDelivery, RemoteToolPoll, RemoteToolBindingView } from '@synbeat/types'
import { organizationIdForUser } from '../middleware/auth.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { NODE_LEASE_MS, nodeSupportsRemoteTools, type ExecutionNode } from './executionNodeService.js'
import { leaveCloudSandbox } from './deviceEnvironmentBoundary.js'
import { supportsCloudLoop } from './cloudLoopSupport.js'
import { nativeRuntimeConnectionId } from './runtimeBindingGuard.js'

type Row = Record<string, any>
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const identifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(v)
const OWNER_LEASE_MS = 15_000

/** Durable tool transport, not a scheduler: only trusted cloud Run owners may open a channel. */
export class RemoteToolQueueService {
  constructor(private readonly now = () => Date.now()) {}
  private get db() { return getRawDatabase() }
  private session(user: AuthUserRow, agent: string, sid: string) { return new PrivateExecutionControlService(this.now).session(user, agent, sid) }
  private binding(sid: string): Row | undefined { return this.db.prepare('SELECT * FROM remote_tool_bindings WHERE session_id=?').get(sid) as Row | undefined }
  private projectMemory(sid:string,consent:string) { return Boolean(this.db.prepare('SELECT 1 FROM remote_project_memory_consents WHERE session_id=? AND consent_id=? AND enabled=1').get(sid,consent)) }
  private permissionMode(runId:string):RemoteToolRun['permissionMode'] {
    const run=this.row(runId)
    const mode=run&&!run.read_only?privatePermissionMode(run.session_id,run.consent_id):'request'
    return mode==='request'?undefined:mode
  }
  private row(id: string): Row | undefined { return this.db.prepare('SELECT * FROM remote_tool_runs WHERE run_id=?').get(id) as Row | undefined }
  private owner(user: AuthUserRow, node: ExecutionNode, offlineSelection = false) {
    const current = this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE id=?').get(node.id) as ExecutionNode | undefined
    if (!current || (!offlineSelection && current.revoked) || current.epoch !== node.epoch || current.user_id !== user.id || current.organization_id !== organizationIdForUser(user)) throw new HttpError(403, '设备授权已失效。')
    return current
  }
  view(user: AuthUserRow, agent: string, sid: string): RemoteToolBindingView {
    this.session(user, agent, sid)
    const b = this.binding(sid), node = b && this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE id=?').get(b.node_id) as ExecutionNode | undefined
    return { available: true, binding: b ? { enabled: Boolean(b.enabled), nodeId: b.node_id, consentId: b.consent_id, workspaceRef: b.workspace_ref, workspaceName: b.workspace_name, readOnly: Boolean(b.read_only), projectMemory:this.projectMemory(sid,b.consent_id),  deviceName: node?.name || '已授权设备', online: Boolean(node && !node.revoked && nodeSupportsRemoteTools(node) && Date.parse(node.heartbeat_at) > this.now() - NODE_LEASE_MS) } : null }
  }
  bind(user: AuthUserRow, node: ExecutionNode, v: any, registeredGrant = false) {
    if (!registeredGrant && typeof v?.consent_id === 'string' && deviceWorkspaceGrantId(v.consent_id)) throw new HttpError(422, '请从会话中选择已授权的工作空间。')
    return this.db.transaction(() => {
      if (!identifier(v?.agent_id) || !identifier(v?.session_id)) throw new HttpError(422, '工具执行会话标识无效。')
      node = this.owner(user, node, registeredGrant); const session=this.session(user, v.agent_id, v.session_id)
      const kind=privateConversationKind(session.runtime_session_json)
      // A native connection reuses only the registered directory selection. Managed submit
      // remains guarded independently; this does not authorize a cloud model or tool run.
      const nativeDirectory = registeredGrant && nativeRuntimeConnectionId(organizationIdForUser(user), v.agent_id) !== null
      if(v.enabled&&!nativeDirectory&&(kind==='hub-device'||kind==='hub-loop')&&!supportsCloudLoop(session))throw new HttpError(422,'此会话暂不支持云端智能体。')
      if (typeof v.enabled !== 'boolean' || typeof v.read_only !== 'boolean' || !identifier(v.consent_id) || !identifier(v.workspace_ref) || typeof v.workspace_name !== 'string' || v.workspace_name.length > 120) throw new HttpError(422, '工具执行授权格式无效。')
      if(v.project_memory!==undefined&&typeof v.project_memory!=='boolean')throw new HttpError(422,'项目记忆授权格式无效。')
      if (v.enabled && !nodeSupportsRemoteTools(node)) throw new HttpError(422, '请先在电脑 App 中开启本机执行权限；此设备当前不能执行工具。')
      if (v.enabled && this.db.prepare('SELECT 1 FROM private_execution_bindings WHERE session_id=? AND enabled=1').get(v.session_id)) throw new HttpError(409, '请先关闭此会话的本机 Agent Loop 授权。')
      if(v.enabled)leaveCloudSandbox(v.session_id)
      const old = this.binding(v.session_id)
      if (old && old.node_id !== node.id && !v.enabled) throw new HttpError(409, '请在已授权的设备上关闭执行。')
      // Every authority change ends the old Run; no in-flight rebinding.
      if (old && (old.node_id !== node.id || old.consent_id !== v.consent_id || old.workspace_ref !== v.workspace_ref || old.read_only !== Number(v.read_only) || this.projectMemory(v.session_id,old.consent_id)!==Boolean(v.enabled&&v.project_memory) || !v.enabled)) {
        for (const r of this.db.prepare("SELECT * FROM remote_tool_runs WHERE session_id=? AND state IN ('active','review')").all(v.session_id) as Row[]) this.stop(r, '本机工具授权已变更。')
      }
      this.db.prepare('INSERT INTO remote_tool_bindings VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET node_id=excluded.node_id,consent_id=excluded.consent_id,workspace_ref=excluded.workspace_ref,workspace_name=excluded.workspace_name,read_only=excluded.read_only,enabled=excluded.enabled').run(v.session_id, node.organization_id, user.id, v.agent_id, node.id, v.consent_id, v.workspace_ref, v.workspace_name, Number(v.read_only), Number(v.enabled))
      this.db.prepare('INSERT INTO remote_project_memory_consents VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET consent_id=excluded.consent_id,enabled=excluded.enabled').run(v.session_id,v.consent_id,Number(Boolean(v.enabled&&v.project_memory)))
      return this.view(user, v.agent_id, v.session_id)
    }).immediate()
  }
  private finish(call: Row, status: 'denied' | 'uncertain', message: string) {
    const result: RemoteToolResult = { version: 1, id: call.id, digest: call.digest, status, error: message }
    this.db.prepare("UPDATE remote_tool_calls SET result_json=?,result_source='server',state=? WHERE id=? AND result_json IS NULL").run(JSON.stringify(result), call.state === 'queued' ? 'done' : 'cancel_requested', call.id)
    if (status === 'uncertain' && JSON.parse(call.call_json).operation.operation !== 'read') this.db.prepare("UPDATE remote_tool_runs SET state='review' WHERE run_id=? AND state='active'").run(call.run_id)
  }
  private stop(row: Row, error: string) {
    for (const call of this.db.prepare('SELECT * FROM remote_tool_calls WHERE run_id=? AND result_json IS NULL').all(row.run_id) as Row[]) this.finish(call, call.state === 'queued' ? 'denied' : 'uncertain', error)
    this.db.prepare("UPDATE remote_tool_runs SET state='stopped',error=? WHERE run_id=?").run(error, row.run_id)
  }
  revokeWorkspaceGrant(consentId: string) {
    const selection = `workspace-grant:${consentId}:%`
    this.db.prepare('UPDATE remote_tool_bindings SET enabled=0 WHERE consent_id LIKE ?').run(selection)
    for (const run of this.db.prepare("SELECT * FROM remote_tool_runs WHERE consent_id LIKE ? AND state IN ('active','review')").all(selection) as Row[]) {
      this.stop(run, '智能体的工作空间授权已撤销。')
    }
  }
  private live(user: AuthUserRow, row: Row): Row {
    if (row.state === 'stopped' || row.state === 'completed') return row
    const b = this.binding(row.session_id), n = this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE id=?').get(row.node_id) as ExecutionNode | undefined
    let allowed = true
    try { this.session(user, row.agent_id, row.session_id) } catch { allowed = false }
    const canonical = this.db.prepare("SELECT 1 FROM runs WHERE id=? AND organization_id=? AND session_id=? AND state='running'").get(row.run_id, row.organization_id, row.session_id)
    if (!allowed || !canonical || !b?.enabled || b.node_id !== row.node_id || b.consent_id !== row.consent_id || b.workspace_ref !== row.workspace_ref || Boolean(b.read_only) && !row.read_only || !n || n.revoked || n.epoch !== row.epoch || !nodeSupportsRemoteTools(n) || Date.parse(n.heartbeat_at) <= this.now() - NODE_LEASE_MS || row.owner_lease <= this.now() || row.deadline_at <= this.now()) this.stop(row, '云端 Run、连接租约或本机授权已结束；不会自动重放工具。')
    return this.row(row.run_id)!
  }
  /** Internal-only. The caller already owns the canonical running Run and model loop. */
  openRun(user: AuthUserRow, agent: string, sid: string, runId: string, options: { deadlineAt: number; readOnly?: boolean }) {
    const nonce = randomUUID()
    const descriptor = this.db.transaction((): RemoteToolRun => {
      this.session(user, agent, sid)
      if (!identifier(runId) || !Number.isSafeInteger(options.deadlineAt) || options.deadlineAt <= this.now() || options.deadlineAt > this.now() + REMOTE_TOOL_GRANT_MAX_TTL_MS) throw new HttpError(422, '云端工具 Run 期限无效。')
      if (!this.db.prepare("SELECT 1 FROM runs WHERE id=? AND organization_id=? AND session_id=? AND state='running'").get(runId, organizationIdForUser(user), sid)) throw new HttpError(409, '需要正在运行的规范 Run。')
      if (this.row(runId)) throw new HttpError(409, '工具 Run 不能重新打开或重放。')
      const b = this.binding(sid), node = b && this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE id=?').get(b.node_id) as ExecutionNode | undefined
      if (!b?.enabled || !node || node.revoked || !nodeSupportsRemoteTools(node) || Date.parse(node.heartbeat_at) <= this.now() - NODE_LEASE_MS) throw new HttpError(409, '请先在在线 App 上单独允许云端工具执行。')
      for (const previous of this.db.prepare("SELECT * FROM remote_tool_runs WHERE node_id=? AND state IN ('active','review')").all(node.id) as Row[]) this.live(user, previous)
      if (this.db.prepare("SELECT 1 FROM remote_tool_runs WHERE node_id=? AND state IN ('active','review')").get(node.id) || this.db.prepare("SELECT 1 FROM desktop_execution_runs WHERE node_id=? AND state IN ('claimed','cancel_requested')").get(node.id) || this.db.prepare("SELECT 1 FROM private_execution_tasks WHERE node_id=? AND state IN ('running','cancelling')").get(node.id)) throw new HttpError(409, '目标设备正在执行其他任务。')
      const scope = { organizationId: node.organization_id, userId: user.publicId, agentId: agent, sessionId: sid, runId, nodeId: node.id, nodeEpoch: node.epoch, consentId: b.consent_id, workspaceRef: b.workspace_ref }
      const readOnly = Boolean(b.read_only || options.readOnly)
      this.db.prepare("INSERT INTO remote_tool_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,'')").run(runId, node.organization_id, user.id, agent, sid, node.id, node.epoch, b.consent_id, b.workspace_ref, JSON.stringify(scope), Number(readOnly), options.deadlineAt, nonce, this.now() + OWNER_LEASE_MS, new Date(this.now()).toISOString())
      return { version: 1, scope, deadlineAt: options.deadlineAt, readOnly, ...(this.projectMemory(sid,b.consent_id)?{projectMemory:true}:{}) }
    }).immediate()
    let closed = false
    const heartbeat = setInterval(() => {
      try {
        this.db.transaction(() => {
          const row = this.live(user, this.row(runId)!)
          if (!closed && row.state !== 'stopped' && row.owner_nonce === nonce) this.db.prepare('UPDATE remote_tool_runs SET owner_lease=? WHERE run_id=? AND owner_nonce=?').run(this.now() + OWNER_LEASE_MS, runId, nonce)
        }).immediate()
      } catch { closed = true; clearInterval(heartbeat) }
    }, 2000)
    heartbeat.unref()
    return { ...descriptor, assertActive: () => {
      const row=this.row(runId)
      if(closed||!row||row.owner_nonce!==nonce)throw new HttpError(409,'云端工具通道已结束。')
      const current=this.live(user,row)
      if(current.state!=='active')throw new HttpError(409,'本轮执行已结束或需要检查操作结果。')
      return {readOnly:Boolean(current.read_only)}
    }, transport: { execute: (call: RemoteToolCall, signal?: AbortSignal) => this.execute(user, runId, nonce, call, signal) }, close: (reuse = false) => {
      if (closed) return
      closed = true; clearInterval(heartbeat)
      this.db.transaction(() => { const row = this.row(runId); if (row?.owner_nonce === nonce) {
        const retain = reuse && this.live(user, row).state === 'active' && !this.db.prepare('SELECT 1 FROM remote_tool_calls WHERE run_id=? AND result_json IS NULL').get(runId)
        this.stop(row, '云端工具通道已关闭。')
        if (retain) this.db.prepare("UPDATE remote_tool_runs SET state='completed' WHERE run_id=?").run(runId)
      } }).immediate()
    } }
  }
  private async execute(user: AuthUserRow, runId: string, nonce: string, value: unknown, signal?: AbortSignal): Promise<RemoteToolResult> {
    const call = parseRemoteToolCall(value), json = remoteToolCallJson(call), digest = hash(json)
    this.db.transaction(() => {
      const row = this.row(runId)
      if (!row || row.owner_nonce !== nonce) throw new HttpError(403, '云端工具通道不匹配。')
      const current = this.live(user, row)
      if (JSON.stringify(call.scope) !== current.scope_json || call.deadlineAt !== current.deadline_at) throw new HttpError(403, '工具请求超出本轮授权。')
      const old = this.db.prepare('SELECT * FROM remote_tool_calls WHERE id=?').get(call.id) as Row | undefined
      if (old) {
        if (old.digest !== digest || old.run_id !== runId) throw new HttpError(409, '工具调用标识不能改写。')
        if ((current.state === 'stopped' || current.state === 'completed') && old.result_source === 'device') throw new HttpError(409, '工具通道已停止，不能继续读取缓存结果。')
        return
      }
      if ((current.state === 'stopped' || current.state === 'completed') || call.operation.operation !== 'read' && current.state === 'review') throw new HttpError(409, '工具通道已停止或需要检查上次操作。')
      if(call.operation.operation==='read'&&call.operation.purpose==='project_memory'&&!this.projectMemory(current.session_id,current.consent_id))throw new HttpError(403,'本轮未允许自动读取项目记忆。')
      if(current.read_only&&call.operation.operation!=='read'){
        const result:RemoteToolResult={version:1,id:call.id,digest,status:'denied',error:'此工具通道只读，未开始修改或命令。'}
        this.db.prepare("INSERT INTO remote_tool_calls VALUES (?,?,?,?,?,'done',?,'server',?)").run(call.id,runId,current.node_id,digest,json,JSON.stringify(result),new Date(this.now()).toISOString())
        return
      }
      if (this.db.prepare("SELECT 1 FROM remote_tool_calls WHERE run_id=? AND state IN ('queued','dispatched','cancel_requested')").get(runId)) throw new HttpError(409, '上一个工具调用尚未结束。')
      this.db.prepare("INSERT INTO remote_tool_calls VALUES (?,?,?,?,?,'queued',NULL,NULL,?)").run(call.id, runId, current.node_id, digest, json, new Date(this.now()).toISOString())
    }).immediate()
    while (true) {
      const result = this.db.transaction(() => {
        const row = this.row(runId)!
        const current = this.live(user, row)
        const item = this.db.prepare('SELECT * FROM remote_tool_calls WHERE id=?').get(call.id) as Row
        if ((current.state === 'stopped' || current.state === 'completed') && item.result_source === 'device') throw new HttpError(409, '工具通道已停止，不能继续读取缓存结果。')
        if (signal?.aborted && !item.result_json) this.finish(item, item.state === 'queued' ? 'denied' : 'uncertain', '工具调用已取消；已派发操作的结果可能未知。')
        return (this.db.prepare('SELECT result_json FROM remote_tool_calls WHERE id=?').get(call.id) as Row).result_json as string | null
      }).immediate()
      if (result) return parseRemoteToolResult(JSON.parse(result))
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
  poll(user: AuthUserRow, node: ExecutionNode, v: RemoteToolPoll): RemoteToolDelivery[] {
    this.owner(user, node)
    if (!v || v.version !== 1 || !Array.isArray(v.active) || v.active.length > 16 || v.active.some(id => !identifier(id)) || !Array.isArray(v.busyAgents) || v.busyAgents.length > 256 || v.busyAgents.some(id => !identifier(id)) || v.stopped !== undefined && (!Array.isArray(v.stopped) || v.stopped.length > 16 || v.stopped.some(id => !identifier(id)))) throw new HttpError(422, '工具轮询格式无效。')
    return this.db.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM remote_tool_runs WHERE node_id=? AND user_id=? AND organization_id=? AND (state IN ('active','review') OR run_id IN (SELECT value FROM json_each(?)))").all(node.id, user.id, node.organization_id, JSON.stringify([...v.active, ...(v.stopped || [])])) as Row[]
      return rows.map(row => {
        if (v.stopped?.includes(row.run_id)) this.stop(row, '设备已停止工具环境；不会重新授权本轮执行。')
        row = this.live(user, row)
        const permissionMode=this.permissionMode(row.run_id)
        const run: RemoteToolRun = { version: 1, scope: JSON.parse(row.scope_json), deadlineAt: row.deadline_at, readOnly: Boolean(row.read_only), ...(permissionMode?{permissionMode}:{}), ...(this.projectMemory(row.session_id,row.consent_id)?{projectMemory:true}:{}) }
        const delivery: RemoteToolDelivery = { run, leaseUntil: Math.min(this.now() + NODE_LEASE_MS, row.owner_lease, row.deadline_at), stopped: row.state === 'stopped' || row.state === 'completed', ...(row.state === 'completed' ? { completed: true as const } : {}) }
        if (delivery.stopped) return delivery
        let call = this.db.prepare("SELECT * FROM remote_tool_calls WHERE run_id=? AND state IN ('dispatched','cancel_requested') ORDER BY rowid LIMIT 1").get(row.run_id) as Row | undefined
        if (!call && !v.busyAgents.includes(row.agent_id)) {
          call = this.db.prepare("SELECT * FROM remote_tool_calls WHERE run_id=? AND state='queued' ORDER BY rowid LIMIT 1").get(row.run_id) as Row | undefined
          if (call) this.db.prepare("UPDATE remote_tool_calls SET state='dispatched' WHERE id=?").run(call.id)
        }
        if (call) { delivery.call = JSON.parse(call.call_json); delivery.cancel = call.state === 'cancel_requested' }
        return delivery
      })
    }).immediate()
  }
  report(user: AuthUserRow, node: ExecutionNode, callId: string, value: unknown) {
    this.owner(user, node)
    let result: RemoteToolResult
    try { result = parseRemoteToolResult(value) } catch { throw new HttpError(422, '工具结果格式无效。') }
    const json = JSON.stringify(result)
    return this.db.transaction(() => {
      const item = this.db.prepare('SELECT c.* FROM remote_tool_calls c JOIN remote_tool_runs r ON r.run_id=c.run_id WHERE c.id=? AND c.node_id=? AND r.user_id=? AND r.organization_id=?').get(callId, node.id, user.id, node.organization_id) as Row | undefined
      if (!item || result.id !== callId || result.digest !== item.digest) throw new HttpError(403, '工具结果不匹配。')
      const run = this.live(user, this.row(item.run_id)!)
      const current = this.db.prepare('SELECT * FROM remote_tool_calls WHERE id=?').get(callId) as Row
      if (current.state === 'queued' || current.result_source === 'device' && current.result_json !== json) throw new HttpError(409, '工具结果不能改写或先于派发。')
      if (!current.result_json) {
        this.db.prepare("UPDATE remote_tool_calls SET state='done',result_json=?,result_source='device' WHERE id=?").run(json, callId)
        if (result.status === 'uncertain' && JSON.parse(item.call_json).operation.operation !== 'read') this.db.prepare("UPDATE remote_tool_runs SET state='review' WHERE run_id=? AND state='active'").run(item.run_id)
      } else if (current.result_source === 'server') this.db.prepare("UPDATE remote_tool_calls SET state='done' WHERE id=?").run(callId)
      // Late device completion never changes a server uncertainty/stop tombstone.
      const saved = this.db.prepare('SELECT result_json FROM remote_tool_calls WHERE id=?').get(callId) as Row
      return { id: callId, digest: item.digest, result_digest: hash(json), status: JSON.parse(saved.result_json).status as RemoteToolResult['status'], stopped: run.state === 'stopped' }
    }).immediate()
  }
}
