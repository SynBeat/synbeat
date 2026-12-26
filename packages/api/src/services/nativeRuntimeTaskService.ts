import {NativeRemoteRelay,type RemoteTarget} from './nativeRemote.js'
import { randomUUID } from 'node:crypto'
import { ensureSessionTitle } from './sessionTitle.js'
import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { assertNativeRuntimeRunGrant, canonicalJson, nativeRuntimeRequestDigest, signNativeRuntimeRunGrant } from '@synbeat/security'
import { NATIVE_DRAFT_SESSION_ID } from '@synbeat/types'
import type { NativeRuntimeConfiguration, NativeRuntimeRunGrant, NativeRuntimeTask, NativeRuntimeTaskDelivery, NativeRuntimeTaskState, SignedNativeRuntimeRunGrant } from '@synbeat/types'
import { organizationIdForUser } from '../middleware/auth.js'
import type { ExecutionNode } from './executionNodeService.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'

const LEASE_MS = 45_000
const TASK_LIFETIME_MS = 30 * 60_000
const terminal = (state: NativeRuntimeTaskState) => !['queued', 'running', 'cancelling'].includes(state)
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value)
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))

export type { NativeRuntimeConfiguration } from '@synbeat/types'
export interface NativeRuntimeTarget {
  harness?: NativeRuntimeRunGrant['harness']
  organizationId: string; ownerUserId: number; agentId: string; sessionId: string
  nodeId: string; nodeEpoch: string; connectionId: string; bindingRevision: number
  workspaceGrantId: string; workspaceRef: string; permissionMode: NativeRuntimeRunGrant['permissionMode']
}
export interface NativeRuntimeTaskServiceOptions {
  now?: () => number
  /** Trusted server integration only. It must validate a supported launcher and live device
   * configuration. A setup probe or client-supplied ready flag is not sufficient.
   * Tests/embedded hosts may supply a resolver. Otherwise use short-lived metadata
   * published by the authenticated device host, never the ordinary user API. */
  resolveConfiguration?: (target: Readonly<NativeRuntimeTarget>) => NativeRuntimeConfiguration | undefined
}
interface TaskRow {
  id: string; organization_id: string; user_id: number; agent_id: string; session_id: string
  node_id: string; node_epoch: string; connection_id: string; binding_revision: number
  workspace_grant_id: string; workspace_ref: string; request_id: string; message: string; configuration_json: string
  state: NativeRuntimeTaskState; created_at: string; deadline_at: string; lease_until: string | null
  ended_at: string | null; grant_json: string | null; report_json: string | null
}

/** Hub control plane for a personal native runtime. No Provider, native login or local path. */
export class NativeRuntimeTaskService {
  readonly remote=new NativeRemoteRelay()
  remoteTarget(user:AuthUserRow,agent:string,session:string):RemoteTarget{
    const org=this.account(user)
    if(session!==NATIVE_DRAFT_SESSION_ID)this.session(user,agent,session)
    const row=this.db.prepare(`SELECT b.connection_id,b.revision,n.id,n.epoch,r.harness_kind,n.heartbeat_at
      FROM agent_runtime_bindings b JOIN native_runtime_connections r ON r.id=b.connection_id
      AND r.owner_user_id=b.owner_user_id AND r.organization_id=b.organization_id AND r.revoked_at IS NULL
      JOIN desktop_execution_nodes n ON n.id=r.node_id AND n.user_id=r.owner_user_id AND n.organization_id=r.organization_id
      WHERE b.organization_id=? AND b.owner_user_id=? AND b.agent_id=? AND n.revoked=0`).get(org,user.id,agent) as
      {connection_id:string;revision:number;id:string;epoch:string;harness_kind:RemoteTarget['harness'];heartbeat_at:string}|undefined
    if(!row||!(Date.parse(row.heartbeat_at)>this.now()-LEASE_MS))throw new HttpError(409,'请确认已连接的电脑在线，且智能体仍使用该连接。')
    return {organizationId:org,userId:user.id,nodeId:row.id,epoch:row.epoch,connectionId:row.connection_id,bindingRevision:row.revision,harness:row.harness_kind}
  }
  remoteOwner(user:AuthUserRow,supplied:ExecutionNode){
    const node=this.node(user,supplied)
    return {organizationId:node.organization_id,userId:user.id,nodeId:node.id,epoch:node.epoch}
  }
  private readonly prepared = new Map<string, { configuration: NativeRuntimeConfiguration; expires: number }>()
  constructor(private readonly options: NativeRuntimeTaskServiceOptions = {}) {}
  private get db() { return getRawDatabase() }
  private now() { return this.options.now?.() ?? Date.now() }
  private iso() { return new Date(this.now()).toISOString() }
  private account(user: AuthUserRow) {
    if (user.token_use === 'worker' || (user as AuthUserRow & { __jwtPayload?: { token_use?: string } }).__jwtPayload?.token_use === 'worker') throw new HttpError(403, '原生任务需要用户身份。')
    return organizationIdForUser(user)
  }
  private row(id: string) { return this.db.prepare('SELECT * FROM native_runtime_tasks WHERE id=?').get(id) as TaskRow | undefined }
  private view(row: TaskRow): NativeRuntimeTask {
    return { id: row.id, agentId: row.agent_id, sessionId: row.session_id, connectionId: row.connection_id,
      nodeId: row.node_id, workspaceRef: row.workspace_ref, state: row.state, createdAt: row.created_at,
      endedAt: row.ended_at, requiresReview: row.state === 'unknown' }
  }
  private node(user: AuthUserRow, supplied: ExecutionNode) {
    const org = this.account(user)
    const node = this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE id=? AND organization_id=? AND user_id=? AND epoch=? AND revoked=0')
      .get(supplied.id, org, user.id, supplied.epoch) as ExecutionNode | undefined
    if (!node || supplied.organization_id !== org || supplied.user_id !== user.id) throw new HttpError(403, '设备授权已失效。')
    return node
  }
  private session(user: AuthUserRow, agent: string, session: string) {
    this.account(user)
    new PrivateExecutionControlService(() => this.now()).session(user, agent, session)
  }
  private target(user: AuthUserRow, row: Pick<TaskRow, 'agent_id' | 'session_id' | 'organization_id' | 'connection_id' | 'binding_revision' | 'node_id' | 'node_epoch' | 'workspace_grant_id' | 'workspace_ref'>): NativeRuntimeTarget {
    this.session(user, row.agent_id, row.session_id)
    const binding = this.db.prepare('SELECT connection_id,revision FROM agent_runtime_bindings WHERE organization_id=? AND agent_id=? AND owner_user_id=?')
      .get(row.organization_id, row.agent_id, user.id) as { connection_id: string; revision: number } | undefined
    const connection = this.db.prepare("SELECT harness_kind FROM native_runtime_connections WHERE id=? AND organization_id=? AND owner_user_id=? AND node_id=? AND revoked_at IS NULL")
      .get(row.connection_id, row.organization_id, user.id, row.node_id) as {harness_kind: NativeRuntimeRunGrant['harness']} | undefined
    const node = this.db.prepare('SELECT heartbeat_at FROM desktop_execution_nodes WHERE id=? AND organization_id=? AND user_id=? AND epoch=? AND revoked=0')
      .get(row.node_id, row.organization_id, user.id, row.node_epoch) as { heartbeat_at: string } | undefined
    const workspace = this.db.prepare('SELECT read_only FROM agent_device_workspace_grants WHERE id=? AND organization_id=? AND user_id=? AND agent_id=? AND node_id=? AND workspace_ref=?')
      .get(row.workspace_grant_id, row.organization_id, user.id, row.agent_id, row.node_id, row.workspace_ref) as { read_only: number } | undefined
    if (binding?.connection_id !== row.connection_id || binding.revision !== row.binding_revision || !connection || !node
      || !(Date.parse(node.heartbeat_at) > this.now() - LEASE_MS) || !workspace) throw new HttpError(409, '原生执行来源、设备或工作空间授权已变化。')
    return { ...(connection.harness_kind === 'claude-code' ? {harness: connection.harness_kind} : {}), organizationId: row.organization_id, ownerUserId: user.id, agentId: row.agent_id, sessionId: row.session_id,
      nodeId: row.node_id, nodeEpoch: row.node_epoch, connectionId: row.connection_id, bindingRevision: row.binding_revision,
      workspaceGrantId: row.workspace_grant_id, workspaceRef: row.workspace_ref, permissionMode: workspace.read_only ? 'read-only' : 'workspace-write' }
  }
  private configuration(target: NativeRuntimeTarget): NativeRuntimeConfiguration {
    const entry = this.prepared.get(canonicalJson(target))
    const configuration = this.options.resolveConfiguration
      ? this.options.resolveConfiguration(Object.freeze({ ...target }))
      : entry && entry.expires > this.now() ? entry.configuration : undefined
    if (!configuration) throw new HttpError(503, '此设备尚无通过验收的原生启动器，暂不能派发任务。')
    const keys = ['credentialGeneration', 'runtimeVersion', 'binaryDigest', 'permissionProfileId', 'permissionProfileDigest', 'nativeModelId', 'instructionsDigest']
    if (!exact(configuration, keys)) throw new HttpError(503, '原生启动器配置无效。')
    return structuredClone(configuration)
  }
  /** Called only behind node epoch/token authentication. A renderer cannot register runtime metadata. */
  prepare(user: AuthUserRow, supplied: ExecutionNode, input: unknown) {
    const node = this.node(user, supplied), org = this.account(user)
    if (!exact(input, ['version', 'agentId', 'sessionId', 'connectionId', 'bindingRevision', 'workspaceGrantId', 'configuration'])
      || input.version !== 1 || ![input.agentId, input.sessionId, input.connectionId, input.workspaceGrantId].every(identifier)
      || !Number.isSafeInteger(input.bindingRevision) || Number(input.bindingRevision) < 1) throw new HttpError(422, '原生配置登记格式无效。')
    const keys = ['credentialGeneration', 'runtimeVersion', 'binaryDigest', 'permissionProfileId', 'permissionProfileDigest', 'nativeModelId', 'instructionsDigest']
    if (!exact(input.configuration, keys)) throw new HttpError(422, '原生配置登记格式无效。')
    const workspace = this.db.prepare('SELECT workspace_ref FROM agent_device_workspace_grants WHERE id=? AND organization_id=? AND user_id=? AND agent_id=? AND node_id=?')
      .get(input.workspaceGrantId, org, user.id, input.agentId, node.id) as { workspace_ref: string } | undefined
    if (!workspace) throw new HttpError(409, '工作空间授权已失效。')
    const target = this.target(user, { agent_id: input.agentId as string, session_id: input.sessionId as string, organization_id: org,
      connection_id: input.connectionId as string, binding_revision: input.bindingRevision as number, node_id: node.id, node_epoch: node.epoch,
      workspace_grant_id: input.workspaceGrantId as string, workspace_ref: workspace.workspace_ref })
    const configuration = structuredClone(input.configuration) as NativeRuntimeConfiguration
    try { assertNativeRuntimeRunGrant(this.payload({ id: 'configuration-check', message: 'configuration-check', deadline_at: new Date(this.now() + LEASE_MS).toISOString() }, target, configuration)) }
    catch { throw new HttpError(422, '原生配置登记格式无效。') }
    for (const [key, value] of this.prepared) if (value.expires <= this.now()) this.prepared.delete(key)
    const key = canonicalJson(target)
    if (!this.prepared.has(key) && this.prepared.size >= 4096) throw new HttpError(503, '原生配置登记繁忙，请稍后重试。')
    this.prepared.set(key, { configuration, expires: this.now() + LEASE_MS })
    return { expiresAt: new Date(this.now() + LEASE_MS).toISOString() }
  }
  private payload(row: Pick<TaskRow, 'id' | 'message' | 'deadline_at'>, target: NativeRuntimeTarget, configuration: NativeRuntimeConfiguration): NativeRuntimeRunGrant {
    const issued = this.now()
    return { version: 1, kind: 'native-runtime', organizationId: target.organizationId, ownerUserId: target.ownerUserId,
      nodeId: target.nodeId, nodeEpoch: target.nodeEpoch, connectionId: target.connectionId, bindingRevision: target.bindingRevision,
      agentId: target.agentId, systemSessionId: target.sessionId, runId: row.id, workspaceRef: target.workspaceRef,
      permissionMode: target.permissionMode, harness: target.harness ?? 'codex', ...configuration, requestDigest: nativeRuntimeRequestDigest(row.message),
      issuedAt: new Date(issued).toISOString(), expiresAt: new Date(Math.min(issued + LEASE_MS, Date.parse(row.deadline_at))).toISOString() }
  }
  private invalidate(row: TaskRow) {
    if (!terminal(row.state)) this.db.prepare("UPDATE native_runtime_tasks SET state=?,ended_at=? WHERE id=? AND state IN ('queued','running','cancelling')")
      .run(row.state === 'queued' ? 'cancelled' : 'unknown', this.iso(), row.id)
    return this.row(row.id)!
  }
  private live(user: AuthUserRow, row: TaskRow) {
    if (terminal(row.state)) return row
    if (Date.parse(row.deadline_at) <= this.now() || row.state !== 'queued' && !(Date.parse(row.lease_until || '') > this.now())) return this.invalidate(row)
    try {
      const target = this.target(user, row), configuration = this.configuration(target)
      if (canonicalJson({ ...configuration, permissionMode: target.permissionMode }) !== row.configuration_json) return this.invalidate(row)
    } catch { return this.invalidate(row) }
    return row
  }
  private owned(user: AuthUserRow, agent: string, session: string, id: string) {
    const org = this.account(user), row = this.row(id)
    if (!row || row.organization_id !== org || row.user_id !== user.id || row.agent_id !== agent || row.session_id !== session) throw new HttpError(404, '原生任务不存在。')
    return row
  }
  private assertIdle(org: string, agent: string, node: string, workspace: string) {
    const queries = [
      "SELECT 1 FROM runs r JOIN sessions s ON s.id=r.session_id AND s.organization_id=r.organization_id WHERE s.organization_id=? AND s.agent_id=? AND r.state IN ('running','cancel_requested','cancel_failed')",
      "SELECT 1 FROM desktop_execution_runs WHERE organization_id=? AND agent_id=? AND state IN ('queued','claimed','cancel_requested')",
      "SELECT 1 FROM private_execution_tasks WHERE organization_id=? AND agent_id=? AND state IN ('queued','running','cancelling')",
      "SELECT 1 FROM cloud_tool_tasks WHERE organization_id=? AND agent_id=? AND (state IN ('running','cancelling') OR state='interrupted' AND reviewed=0)",
      "SELECT 1 FROM remote_tool_runs WHERE organization_id=? AND agent_id=? AND state IN ('active','review')",
      "SELECT 1 FROM team_room_agent_jobs WHERE organization_id=? AND agent_id=? AND status IN ('queued','retry_wait','running','cancel_requested')",
    ]
    if (queries.some(sql => this.db.prepare(sql + ' LIMIT 1').get(org, agent)) || this.db.prepare("SELECT 1 FROM native_runtime_tasks WHERE organization_id=? AND (agent_id=? OR node_id=? AND workspace_ref=?) AND state IN ('queued','running','cancelling','unknown')").get(org, agent, node, workspace)) {
      throw new HttpError(409, '智能体或工作空间有在途任务或待检查结果。')
    }
  }
  submit(user: AuthUserRow, agent: string, session: string, input: unknown): NativeRuntimeTask {
    this.session(user, agent, session)
    if (!exact(input, ['request_id', 'message', 'connection_id', 'binding_revision', 'workspace_grant_id'])
      || !identifier(input.request_id) || !identifier(input.connection_id) || !identifier(input.workspace_grant_id)
      || !Number.isSafeInteger(input.binding_revision) || Number(input.binding_revision) < 1
      || typeof input.message !== 'string' || !input.message.trim() || input.message.length > 256_000) throw new HttpError(422, '原生任务请求格式无效。')
    const org = this.account(user)
    return this.db.transaction(() => {
      const previous = this.db.prepare('SELECT * FROM native_runtime_tasks WHERE organization_id=? AND user_id=? AND request_id=?').get(org, user.id, input.request_id) as TaskRow | undefined
      if (previous) {
        if (previous.agent_id !== agent || previous.session_id !== session || previous.message !== input.message || previous.connection_id !== input.connection_id || previous.binding_revision !== input.binding_revision || previous.workspace_grant_id !== input.workspace_grant_id) throw new HttpError(409, '任务请求标识不能被改写。')
        return this.view(this.live(user, previous))
      }
      for (const table of ['private_execution_tasks', 'cloud_tool_tasks']) if (this.db.prepare('SELECT 1 FROM ' + table + ' WHERE organization_id=? AND user_id=? AND request_id=?').get(org, user.id, input.request_id)) throw new HttpError(409, '任务请求已用于其他执行来源。')
      const connection = this.db.prepare('SELECT node_id FROM native_runtime_connections WHERE id=? AND organization_id=? AND owner_user_id=? AND revoked_at IS NULL').get(input.connection_id, org, user.id) as { node_id: string } | undefined
      const node = connection ? this.db.prepare('SELECT epoch FROM desktop_execution_nodes WHERE id=? AND organization_id=? AND user_id=? AND revoked=0').get(connection.node_id, org, user.id) as { epoch: string } | undefined : undefined
      const workspace = this.db.prepare('SELECT workspace_ref FROM agent_device_workspace_grants WHERE id=? AND organization_id=? AND user_id=? AND agent_id=? AND node_id=?').get(input.workspace_grant_id, org, user.id, agent, connection?.node_id || '') as { workspace_ref: string } | undefined
      if (!connection || !node || !workspace) throw new HttpError(409, '原生连接或工作空间授权已失效。')
      const row: TaskRow = { id: 'native-' + randomUUID(), organization_id: org, user_id: user.id, agent_id: agent, session_id: session,
        node_id: connection.node_id, node_epoch: node.epoch, connection_id: input.connection_id as string, binding_revision: input.binding_revision as number,
        workspace_grant_id: input.workspace_grant_id as string, workspace_ref: workspace.workspace_ref, request_id: input.request_id as string, message: input.message as string,
        configuration_json: '', state: 'queued', created_at: this.iso(), deadline_at: new Date(this.now() + TASK_LIFETIME_MS).toISOString(), lease_until: null, ended_at: null, grant_json: null, report_json: null }
      const target = this.target(user, row), configuration = this.configuration(target)
      assertNativeRuntimeRunGrant(this.payload(row, target, configuration))
      // Fail before queueing if signing is not provisioned; no development fallback key.
      signNativeRuntimeRunGrant(this.payload(row, target, configuration))
      row.configuration_json = canonicalJson({ ...configuration, permissionMode: target.permissionMode })
      for (const pending of this.db.prepare("SELECT * FROM native_runtime_tasks WHERE organization_id=? AND user_id=? AND (agent_id=? OR node_id=? AND workspace_ref=?) AND state IN ('queued','running','cancelling')").all(org, user.id, agent, row.node_id, row.workspace_ref) as TaskRow[]) this.live(user, pending)
      this.assertIdle(org, agent, row.node_id, row.workspace_ref)
      const columns = Object.keys(row)
      this.db.prepare('INSERT INTO native_runtime_tasks(' + columns.join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')').run(...Object.values(row))
      ensureSessionTitle(org, session, row.message)
      return this.view(row)
    }).immediate()
  }
  get(user: AuthUserRow, agent: string, session: string, id: string) {
    return this.db.transaction(() => this.view(this.live(user, this.owned(user, agent, session, id)))).immediate()
  }
  cancel(user: AuthUserRow, agent: string, session: string, id: string) {
    return this.db.transaction(() => {
      const row = this.live(user, this.owned(user, agent, session, id))
      if (row.state === 'queued') this.db.prepare("UPDATE native_runtime_tasks SET state='cancelled',ended_at=? WHERE id=?").run(this.iso(), id)
      if (row.state === 'running') this.db.prepare("UPDATE native_runtime_tasks SET state='cancelling' WHERE id=?").run(id)
      return this.view(this.row(id)!)
    }).immediate()
  }
  poll(user: AuthUserRow, supplied: ExecutionNode, input: unknown): NativeRuntimeTaskDelivery[] {
    const node = this.node(user, supplied)
    if (!exact(input, ['version', 'active']) || input.version !== 1 || !Array.isArray(input.active) || input.active.length > 16 || input.active.some(id => !identifier(id)) || new Set(input.active).size !== input.active.length) throw new HttpError(422, '原生任务轮询格式无效。')
    const active = input.active as string[]
    return this.db.transaction(() => {
      this.node(user, node)
      const rows = new Map<string, TaskRow>()
      for (const id of active) {
        const row = this.row(id)
        if (!row || row.node_id !== node.id || row.node_epoch !== node.epoch || row.organization_id !== node.organization_id || row.user_id !== user.id) throw new HttpError(404, '原生任务不存在或设备实例已变化。')
        rows.set(id, row)
      }
      for (const row of this.db.prepare("SELECT * FROM native_runtime_tasks WHERE node_id=? AND organization_id=? AND user_id=? AND node_epoch=? AND state IN ('queued','running','cancelling') ORDER BY rowid LIMIT 64").all(node.id, node.organization_id, user.id, node.epoch) as TaskRow[]) rows.set(row.id, row)
      let claimed = false
      const deliveries: NativeRuntimeTaskDelivery[] = []
      for (const original of rows.values()) {
        let row = this.live(user, original)
        const delivery: NativeRuntimeTaskDelivery = { task: this.view(row) }
        if (row.state === 'queued' && !claimed && active.length < 16) {
          const target = this.target(user, row), configuration = this.configuration(target)
          if (canonicalJson({ ...configuration, permissionMode: target.permissionMode }) !== row.configuration_json) throw new HttpError(409, '原生配置已变化。')
          const grant = signNativeRuntimeRunGrant(this.payload(row, target, configuration))
          this.db.prepare("UPDATE native_runtime_tasks SET state='running',grant_json=?,lease_until=? WHERE id=? AND state='queued'").run(JSON.stringify(grant), grant.payload.expiresAt, row.id)
          row = this.row(row.id)!; delivery.task = this.view(row)
          delivery.start = { query: row.message, grant }; claimed = true
        } else if (row.state === 'running' && active.includes(row.id)) {
          const old = JSON.parse(row.grant_json!) as SignedNativeRuntimeRunGrant
          const target = this.target(user, row), configuration = this.configuration(target)
          if (canonicalJson({ ...configuration, permissionMode: target.permissionMode }) !== row.configuration_json) throw new HttpError(409, '原生配置已变化。')
          const payload = this.payload(row, target, configuration)
          if (payload.issuedAt > old.payload.issuedAt && payload.expiresAt > old.payload.expiresAt) {
            const grant = signNativeRuntimeRunGrant(payload)
            this.db.prepare('UPDATE native_runtime_tasks SET grant_json=?,lease_until=? WHERE id=?').run(JSON.stringify(grant), grant.payload.expiresAt, row.id)
            delivery.renewal = grant
          }
        }
        deliveries.push(delivery)
      }
      return deliveries
    }).immediate()
  }
  report(user: AuthUserRow, supplied: ExecutionNode, id: string, input: unknown) {
    const node = this.node(user, supplied)
    if (!exact(input, ['version', 'outcome']) || input.version !== 1 || !['completed', 'failed', 'cancelled', 'unknown'].includes(String(input.outcome))) throw new HttpError(422, '原生任务结果格式无效。')
    return this.db.transaction(() => {
      const original = this.row(id)
      if (!original || original.node_id !== node.id || original.node_epoch !== node.epoch || original.user_id !== user.id || original.organization_id !== node.organization_id || !original.grant_json) throw new HttpError(404, '原生任务不存在或尚未领取。')
      const row = this.live(user, original), report = canonicalJson(input)
      if (row.report_json) {
        if (row.report_json !== report) throw new HttpError(409, '任务结果不能被改写。')
        return this.view(row)
      }
      if (terminal(row.state) && row.state !== 'unknown') throw new HttpError(409, '此任务已经结束。')
      // A late success cannot erase revocation, a lease gap or an uncertain attempt.
      const state = row.state === 'unknown' ? 'unknown' : input.outcome
      this.db.prepare('UPDATE native_runtime_tasks SET state=?,ended_at=COALESCE(ended_at,?),report_json=? WHERE id=?').run(state, this.iso(), report, id)
      return this.view(this.row(id)!)
    }).immediate()
  }
}
