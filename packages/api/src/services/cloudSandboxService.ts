import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { canonicalJson, runGrantPublicKeyPem, sandboxApprovalPolicy } from '@synbeat/security'
import { parseRemoteToolCall, parseRemoteToolResult, remoteToolCallJson, type PrivateLoopPermissionMode, type RemoteToolCall, type RemoteToolResult, type RunGrantV1 } from '@synbeat/types'
import { cloudPermissionModesAvailable, readCloudToolsPidsLimit, readRuntimeSecurityConfig } from '../config.js'
import { organizationIdForUser, requireWorkspacePermission } from '../middleware/auth.js'
import { issueRunGrant } from '../security/runGrant.js'
import { workspaceDir } from '../workspacePaths.js'
import { DockerGvisorSandboxProvider } from '../worker/dockerGvisorSandboxProvider.js'
import type { SandboxToolRun } from '../worker/sandboxProvider.js'
import { ConversationWorkspaceService } from './conversationWorkspaceService.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { SandboxOrchestratorService } from './sandboxOrchestratorService.js'
import { supportsCloudLoop } from './cloudLoopSupport.js'
import { releaseIdleSandboxWriters, registerToolSandboxManager } from './sandboxProviderFactory.js'
import { WorkspaceRunLeaseConflict } from './workspaceRunLeaseService.js'
import { assertRoomHubAuthorization, type RoomHubAuthorization } from './roomHubAuthorization.js'
import { WorkAssistantService } from './workAssistantService.js'

type Row = Record<string, any>
const OWNER_LEASE_MS = 15000
/** Keep actionable startup causes without exposing command arguments or grants. */
export function cloudSandboxStartupReason(error:unknown,stage:string):string{
  if (error instanceof WorkspaceRunLeaseConflict) return '该项目仍被另一个会话的沙箱占用，请等待该任务结束或手动停止后重试。'
  const stderr=error instanceof Error && 'stderr' in error && typeof error.stderr==='string' ? error.stderr.trim() : ''
  const diagnostic=stderr || (error instanceof Error?error.message:'')
  const helperFailure=/^quota helper failed:\s*/im
  const message=diagnostic.replace(helperFailure,'')
  if(/workspace path must be an absolute path with safe characters/i.test(message))return '云端项目目录路径未通过校验，请联系管理员检查路径中的字符。'
  if(/workspace path is outside the configured .*workspace roots/i.test(message))return '云端项目目录超出配置的工作空间范围，请联系管理员检查目录配置。'
  if(/workspace directory does not exist/i.test(message))return '云端项目目录不存在，请联系管理员检查目录。'
  if(/symlink|hard.?link|unsafe.*(?:path|mode|owner)|outside.*root|workspace.*(?:wrong owner|nested filesystem|special file|filesystem boundary|pinned to Hub UID)/i.test(message))return '云端项目目录未通过安全校验，请联系管理员检查链接文件、挂载和目录权限。'
  if(/EACCES|EPERM|permission denied|access.*denied/i.test(message))return '云端项目或工具通道的访问权限不足。'
  if(/quota|xfs|disk.*limit/i.test(message))return '云端项目磁盘配额准备失败，请检查该项目的配额配置。'
  if(helperFailure.test(diagnostic))return '云端磁盘配额助手执行失败，请联系管理员查看服务日志。'
  if(/image|manifest|pull access/i.test(message))return '云端沙箱镜像不可用，请检查镜像配置。'
  if(/runsc|gvisor|runtime.*registered/i.test(message))return '云端隔离运行时不可用，请检查沙箱运行时配置。'
  return `${stage}失败，请检查云端沙箱服务和当前项目配置。`
}
function toolCapacity(env: NodeJS.ProcessEnv): number {
  const count = Number(env.SYNBEAT_CLOUD_TOOLS_MAX_RUNS)
  return Number.isSafeInteger(count) && count >= 1 && count <= 32 ? count : 4
}
function positiveIdleMs(value: string | undefined): number {
  const seconds = Number(value)
  return (Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 86400 ? seconds : 600) * 1000
}
let productionManager: SandboxOrchestratorService | undefined
export interface CloudSandboxOptions {
  // Trusted test/embedding dependencies, never accepted from HTTP or model input.
  manager?: SandboxOrchestratorService
  releaseIdleWriters?: typeof releaseIdleSandboxWriters
  image?: string
  workspace?(id: string): string
  enabled?: boolean
  env?: NodeJS.ProcessEnv
  idleMs?: number
  now?(): number
}
interface CloudToolRunInput {
  user: AuthUserRow
  organizationId: string
  agent: string
  sid: string
  runId: string
  attempt: number
  deadlineAt: number
  permissionMode?: PrivateLoopPermissionMode
  workspaceId: string
  consentId: string
  policyDecisionId?: string
  readOnly: boolean
  projectMemory: boolean
  assertBinding(checkWork: boolean): void
  workspaceSource(): string
  room?: { roomId: string; jobId: string; sharedSource(): string }
}
export class CloudSandboxService {
  constructor(private readonly options: CloudSandboxOptions = {}) {}
  private get db() { return getRawDatabase() }
  private now() { return this.options.now?.() ?? Date.now() }
  private get env() { return this.options.env ?? process.env }
  available() {
    try {
      readCloudToolsPidsLimit(this.env)
      if (this.options.enabled !== undefined) return this.options.enabled
      const c = readRuntimeSecurityConfig(this.env)
      return this.env.SYNBEAT_CLOUD_TOOLS_ENABLED?.trim() === 'true' && process.platform === 'linux' && c.executionMode === 'sandbox'
        && /@sha256:[a-f0-9]{64}$/i.test(c.sandboxImage) && /^runsc(?:[-_.][a-z0-9]+)*$/i.test(c.gvisorRuntime)
        && isAbsolute(c.sandboxWorkspaceQuotaCommand)
    } catch { return false }
  }
  private session(user: AuthUserRow, agent: string, sid: string) { return new PrivateExecutionControlService().session(user, agent, sid) }
  binding(user: AuthUserRow, agent: string, sid: string): Row | undefined {
    this.session(user, agent, sid)
    return this.db.prepare('SELECT * FROM cloud_sandbox_bindings WHERE session_id=? AND organization_id=? AND user_id=? AND agent_id=?').get(sid, organizationIdForUser(user), user.id, agent) as Row | undefined
  }
  networkAvailable(): boolean {
    return this.available() && cloudPermissionModesAvailable(this.env)
  }
  view(user: AuthUserRow, agent: string, sid: string) {
    const session = this.session(user, agent, sid), available = supportsCloudLoop(session) && this.available()
    return { available, public_network: available && this.networkAvailable(), ...(!available ? { reason: 'Hub 尚未启用云端工具沙箱，请由管理员完成 Linux、gVisor 和磁盘配额配置。' } : {}),
      items: new ConversationWorkspaceService().agentView(user, agent).items.map(({ id, name }) => ({ id, name })) }
  }
  private workspace(user: AuthUserRow, agent: string, workspace: string, readOnly: boolean) {
    if (!new ConversationWorkspaceService().agentView(user, agent).items.some(w => w.id === workspace)) throw new HttpError(403, '请选择本人拥有的云端项目工作空间。')
    requireWorkspacePermission(user, workspace, readOnly ? 'read' : 'write')
  }
  bind(user: AuthUserRow, agent: string, sid: string, value: any) {
    return this.db.transaction(() => {
      const session = this.session(user, agent, sid)
      if (typeof value?.enabled !== 'boolean') throw new HttpError(422, '云端沙箱授权格式无效。')
      if (new WorkAssistantService().forSession(user,sid)) throw new HttpError(409, '工作会话使用委派时的云端空间。')
      if (this.db.prepare("SELECT 1 FROM runs WHERE session_id=? AND state IN ('running','cancel_requested','cancel_failed')").get(sid)
        || this.db.prepare("SELECT 1 FROM private_execution_tasks WHERE session_id=? AND state IN ('queued','running','cancelling')").get(sid)
        || this.db.prepare("SELECT 1 FROM cloud_tool_tasks WHERE session_id=? AND (state IN ('running','cancelling') OR state='interrupted' AND reviewed=0)").get(sid)) throw new HttpError(409, '请先停止当前任务并完成结果检查，再切换环境。')
      if (!value.enabled) { this.db.prepare('UPDATE cloud_sandbox_bindings SET enabled=0 WHERE session_id=?').run(sid); return }
      if (!supportsCloudLoop(session) || !this.available()) throw new HttpError(503, '云端工具沙箱尚未配置，不会改用宿主或本机执行。')
      if (typeof value.workspace_id !== 'string' || typeof value.read_only !== 'boolean' || typeof value.project_memory !== 'boolean'
        || value.workspace_id.length > 160) throw new HttpError(422, '请选择有效的云端工作空间与权限。')
      this.workspace(user, agent, value.workspace_id, value.read_only)
      // Revokes server routing only. An App selection also closes its independent local consent first.
      this.db.prepare('UPDATE remote_tool_bindings SET enabled=0 WHERE session_id=?').run(sid)
      this.db.prepare('UPDATE private_execution_bindings SET enabled=0 WHERE session_id=?').run(sid)
      this.db.prepare(`INSERT INTO cloud_sandbox_bindings VALUES (?,?,?,?,?,?,?,?,1) ON CONFLICT(session_id) DO UPDATE SET
        workspace_id=excluded.workspace_id,consent_id=excluded.consent_id,read_only=excluded.read_only,project_memory=excluded.project_memory,enabled=1`)
        .run(sid, organizationIdForUser(user), user.id, agent, value.workspace_id, randomUUID(), Number(value.read_only), Number(value.project_memory))
    }).immediate()
  }
  private manager() {
    if (this.options.manager) { registerToolSandboxManager(this.options.manager); return this.options.manager }
    const c = readRuntimeSecurityConfig(this.env)
    const manager = productionManager ??= new SandboxOrchestratorService(new DockerGvisorSandboxProvider({
      runtime: c.gvisorRuntime, workspaceQuotaCommand: c.sandboxWorkspaceQuotaCommand, runGrantPublicKey: runGrantPublicKeyPem(this.env),
      ...(this.networkAvailable() ? { gatewayContainer: c.sandboxGatewayContainer, gatewayAlias: new URL(c.modelGatewayUrl).hostname, gatewayCaCert: c.modelGatewayCaCert } : {}),
    }))
    registerToolSandboxManager(manager)
    return manager
  }
  /** Internal only: reserve after the canonical Run has been inserted, in the same transaction. */
  openRun(user: AuthUserRow, agent: string, sid: string, runId: string, deadlineAt: number, permissionMode: PrivateLoopPermissionMode = 'request') {
    const binding = this.binding(user, agent, sid)
    const work = new WorkAssistantService(), delegation = work.forSession(user,sid)
    if (!binding?.enabled || !this.available()) throw new HttpError(409, delegation ? '工作会话的云端沙箱不可用，请联系管理员。' : '请先选择可用的云端沙箱。')
    if (delegation && this.session(user,agent,sid).workspace_id !== binding.workspace_id) throw new HttpError(409, '工作会话的云端空间已变化。')
    return this.openTools({
      user, organizationId: organizationIdForUser(user), agent, sid, runId, attempt: 1, deadlineAt, permissionMode,
      workspaceId: binding.workspace_id, consentId: binding.consent_id, readOnly: Boolean(binding.read_only), projectMemory: Boolean(binding.project_memory),
      workspaceSource: () => (this.options.workspace ?? workspaceDir)(binding.workspace_id),
      assertBinding: checkWork => {
        const b = this.binding(user,agent,sid)
        if (!b?.enabled || b.consent_id !== binding.consent_id || b.workspace_id !== binding.workspace_id
          || b.read_only !== binding.read_only || b.project_memory !== binding.project_memory) throw new HttpError(409,'云端工具授权已变化。')
        this.workspace(user,agent,binding.workspace_id,Boolean(binding.read_only))
        if (checkWork && delegation) work.assertActive(user,work.owned(user,delegation.id))
      },
    })
  }

  openRoomRun(scope: RoomHubAuthorization, input: { attempt: number; deadlineAt: number; policyDecisionId: string; permissionMode?: PrivateLoopPermissionMode; readOnly: boolean;
    workspaceSource(): string; sharedSource(): string }) {
    return this.db.transaction(() => {
      const user = assertRoomHubAuthorization(scope)
      return this.openTools({
        user, organizationId: scope.organizationId, agent: scope.agentId, sid: scope.sessionId, runId: scope.runId,
        attempt: input.attempt, deadlineAt: input.deadlineAt, permissionMode: input.permissionMode, workspaceId: scope.workspaceId,
        consentId: scope.jobId, policyDecisionId: input.policyDecisionId, readOnly: input.readOnly, projectMemory: false, workspaceSource: input.workspaceSource,
        assertBinding: () => { assertRoomHubAuthorization(scope) },
        room: { roomId: scope.roomId, jobId: scope.jobId, sharedSource: input.sharedSource },
      })
    }).immediate()
  }

  private openTools(input: CloudToolRunInput) {
    const { user, organizationId: org, agent, sid, runId, attempt, deadlineAt, permissionMode, workspaceId, consentId, readOnly, projectMemory, room } = input
    const nonce = randomUUID()
    if (!this.available()) throw new HttpError(503,'Hub 尚未配置云端工具沙箱。')
    input.assertBinding(true)
    const networkEnabled = !readOnly && permissionMode !== undefined && this.networkAvailable()
    const gateway = networkEnabled ? new URL(readRuntimeSecurityConfig(this.env).modelGatewayUrl) : undefined
    const maximumDuration = room ? 30 * 60_000 : 600_000
    if (!Number.isSafeInteger(deadlineAt) || deadlineAt <= this.now() || deadlineAt > this.now() + maximumDuration) throw new HttpError(422, '云端工具期限无效。')
    const canonical = () => this.db.prepare("SELECT 1 FROM runs WHERE id=? AND organization_id=? AND session_id=? AND workspace_id=? AND attempt=? AND state='running'").get(runId,org,sid,workspaceId,attempt)
    if (!canonical()) throw new HttpError(409,'需要匹配的规范 Run。')
    const nodeId = room ? 'cloud-sandbox:room:' + createHash('sha256').update(JSON.stringify([org,workspaceId,agent])).digest('hex') : 'cloud-sandbox:' + workspaceId
    // Use the durable task index to protect each private project or group Agent's directory.
    for (const row of this.db.prepare("SELECT * FROM remote_tool_runs WHERE node_id=? AND state IN ('active','review')").all(nodeId) as Row[]) {
      if (row.owner_lease <= this.now() || row.deadline_at <= this.now()) this.stop(row.run_id, '旧云端工具 Run 已中断；不会重新执行。')
    }
    if (this.db.prepare("SELECT 1 FROM remote_tool_runs WHERE node_id=? AND state IN ('active','review')").get(nodeId)) throw new HttpError(409, '此云端项目已有工具任务，请先等待或停止。')
    if (room && this.db.prepare(`
      SELECT 1 FROM sandbox_instances sandbox JOIN remote_tool_runs tools ON tools.run_id=sandbox.run_id
      WHERE tools.node_id=? AND sandbox.destroyed_at IS NULL AND sandbox.state <> 'idle'
    `).get(nodeId)) throw new HttpError(409,'该智能体的上一个群沙箱仍在清理。')
    // Room jobs already hold a durable room execution slot. Do not consume a
    // private-chat slot as well or a queued room job would fail at admission.
    if (!room) {
      const capacity=toolCapacity(this.env)
      const occupied=this.db.prepare(`SELECT COUNT(*) AS n FROM (
        SELECT run_id FROM remote_tool_runs WHERE node_id LIKE 'cloud-sandbox:%' AND node_id NOT LIKE 'cloud-sandbox:room:%'
          AND state IN ('active','review') AND owner_lease>? AND deadline_at>?
        UNION SELECT s.run_id FROM sandbox_instances s JOIN run_grants g ON g.run_id=s.run_id WHERE s.destroyed_at IS NULL AND s.state <> 'idle'
          AND json_extract(g.payload_json,'$.harness')='tools-only' AND json_extract(g.payload_json,'$.toolExecution.room') IS NULL
      )`).get(this.now(),this.now()) as {n:number}
      if(occupied.n>=capacity)throw new HttpError(409,'云端沙箱当前已满，请等待任务结束。')
    }
    const scope = { organizationId: org, userId: user.publicId, agentId: agent, sessionId: sid, runId,
      nodeId: 'cloud-sandbox', nodeEpoch: nonce, consentId, workspaceRef: workspaceId }
    this.db.prepare("INSERT INTO remote_tool_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,'')").run(runId,org,user.id,agent,sid,nodeId,nonce,consentId,workspaceId,
      JSON.stringify(scope),Number(readOnly),deadlineAt,nonce,this.now()+OWNER_LEASE_MS,new Date(this.now()).toISOString())
    let closed = false, closing: Promise<void> | undefined, channel: SandboxToolRun | undefined, instance: string | undefined, launch: Promise<SandboxToolRun> | undefined, startupStage='准备云端工具'
    const abort = new AbortController()
    const assertActive = (checkWork = true) => {
      const current = this.db.prepare('SELECT * FROM remote_tool_runs WHERE run_id=?').get(runId) as Row | undefined
      if (closed || !this.available() || !current || current.owner_nonce !== nonce || current.owner_lease <= this.now() || current.deadline_at <= this.now()
        || current.state !== 'active' || !canonical()) throw new HttpError(409,'云端工具授权或运行租约已结束。')
      input.assertBinding(checkWork)
      return { readOnly }
    }
    const connect = () => launch ??= (async () => {
      assertActive()
      startupStage='准备云端项目目录'
      const workspaceSource=input.workspaceSource()
      startupStage='启动云端沙箱'
      const manager = this.manager()
      await (this.options.releaseIdleWriters ?? releaseIdleSandboxWriters)(org, scope.workspaceRef, sid)
      assertActive()
      const issuedAt = this.now(), payload: RunGrantV1 = { version: 1, organizationId: org, workspaceId: scope.workspaceRef, agentId: agent, systemSessionId: sid, runId, attempt,
        harness: 'tools-only', toolExecution: { scope, projectMemory, ...(room ? { room: { roomId:room.roomId, jobId:room.jobId } } : {}) },
        permissionMode: readOnly ? 'read-only' : 'workspace-write',
        workspace: { access: readOnly ? 'read' : 'write', mountPath: '/workspace' },
        ...(room ? { teamWorkspace: { access: readOnly ? 'read' as const : 'write' as const, mountPath: '/team' as const } } : {}),
        ...(gateway && permissionMode ? { approvalPolicy: sandboxApprovalPolicy(permissionMode) } : {}),
        network: gateway ? { mode: 'restricted', allowedDomains: [gateway.hostname], egress: { proxyOrigin: gateway.origin } } : { mode: 'offline', allowedDomains: [] },
        skills: [], secrets: [],
        limits: { cpu: 1, memoryMb: 1024, diskMb: 4096, pids: readCloudToolsPidsLimit(this.env), timeoutSeconds: Math.max(1, Math.ceil((deadlineAt - issuedAt) / 1000)) },
        policyDecisionId: input.policyDecisionId ?? consentId, issuedAt: new Date(issuedAt).toISOString(), expiresAt: new Date(deadlineAt).toISOString() }
      try {
        const acquired = await manager.acquireTools({ grant: issueRunGrant(payload, this.env), image: this.options.image ?? readRuntimeSecurityConfig(this.env).sandboxImage,
          workspaceSource, ...(room ? { teamWorkspaceSource: room.sharedSource() } : {}), skillSources: [] }, {
          idleMs: this.options.idleMs ?? positiveIdleMs(this.env.SYNBEAT_SANDBOX_IDLE_SECONDS),
          capacity: toolCapacity(this.env),
          valid: () => { try { input.assertBinding(true); return this.available() } catch { return false } },
        })
        instance = acquired.instance.id
        channel = acquired.channel
        assertActive()
        startupStage='连接云端工具通道'
        // The resident pipe has acknowledged this Run's fresh signed grant.
        return channel
      } catch (error) {
        this.revokeGrant(runId)
        throw error
      }
    })()
    const close = (reuse = false) => closing ??= (async () => {
      // A completed, fully drained Run may leave its environment idle. Every other exit destroys it.
      let retain = false
      if (reuse) {
        try { assertActive(); retain = !this.db.prepare('SELECT 1 FROM remote_tool_calls WHERE run_id=? AND result_json IS NULL').get(runId) } catch {}
      }
      if (retain) await launch?.catch(() => { retain = false })
      closed = true; clearInterval(heartbeat)
      if (!retain) abort.abort()
      await launch?.catch(() => undefined)
      try {
        if (channel && retain) await channel.release()
        else if (channel) await channel.close()
        else if (instance) await this.manager().cancel(instance, 'cloud_tool_channel_closed')
      } finally {
        abort.abort()
        this.stop(runId, '云端工具通道已结束，不会重放调用。')
      }
      // Also cover a launch which created an orphan before returning an instance.
      const unsafe = this.db.prepare('SELECT 1 FROM sandbox_instances WHERE run_id=? AND destroyed_at IS NULL AND state <> \'idle\'').get(runId)
      if (unsafe) throw new Error('云端沙箱清理尚未确认，工作空间继续锁定，请检查上次执行结果。')
    })()
    const heartbeat = setInterval(() => {
      try { assertActive(false); this.db.prepare('UPDATE remote_tool_runs SET owner_lease=? WHERE run_id=? AND owner_nonce=?').run(this.now() + OWNER_LEASE_MS, runId, nonce) }
      catch { void close().catch(() => undefined) }
    }, 2000); heartbeat.unref()
    // Claim an existing environment when model work starts, before the first tool.
    // A session without a resident remains lazy and does not provision a container.
    if ((this.options.manager ?? productionManager)?.hasIdleToolSession(org, sid, agent)) {
      void Promise.resolve().then(() => { if (!closed) return connect() }).catch(() => undefined)
    }
    return { version: 1 as const, scope, deadlineAt, networkEnabled, readOnly, projectMemory, assertActive, close,
      transport: { execute: async (value: RemoteToolCall, signal?: AbortSignal): Promise<RemoteToolResult> => {
        const call = parseRemoteToolCall(value), json = remoteToolCallJson(call), digest = createHash('sha256').update(json).digest('hex')
        const cached = this.db.transaction(() => {
          assertActive()
          if (canonicalJson(call.scope) !== canonicalJson(scope) || call.deadlineAt !== deadlineAt) throw new HttpError(403, '工具请求超出本轮云端授权。')
          const prior = this.db.prepare('SELECT * FROM remote_tool_calls WHERE id=?').get(call.id) as Row | undefined
          if (prior) {
            if (prior.run_id !== runId || prior.digest !== digest) throw new HttpError(409, '工具调用标识不能改写。')
            if (!prior.result_json) throw new HttpError(409, '此调用已登记，不能重新派发。')
            return parseRemoteToolResult(JSON.parse(prior.result_json))
          }
          if (this.db.prepare("SELECT 1 FROM remote_tool_calls WHERE run_id=? AND result_json IS NULL").get(runId)) throw new HttpError(409, '上一个工具调用尚未结束。')
          this.db.prepare("INSERT INTO remote_tool_calls VALUES (?,?,?,?,?,'queued',NULL,NULL,?)").run(call.id, runId, nodeId, digest, json, new Date(this.now()).toISOString())
        }).immediate()
        if (cached) return cached
        let result: RemoteToolResult
        const base = { version: 1 as const, id: call.id, digest }
        try {
          signal?.throwIfAborted(); assertActive()
          if (readOnly && call.operation.operation !== 'read' || call.operation.operation === 'command' && call.operation.scope !== 'workspace'
            || call.operation.operation === 'read' && call.operation.purpose === 'project_memory' && !projectMemory) result = { ...base, status: 'denied', error: '本轮未授权此工具操作，尚未开始执行。' }
          else {
            const tools = await connect(); signal?.throwIfAborted(); assertActive()
            this.db.prepare("UPDATE remote_tool_calls SET state='dispatched' WHERE id=? AND state='queued'").run(call.id)
            result = parseRemoteToolResult(await tools.execute(call, signal ? AbortSignal.any([signal, abort.signal]) : abort.signal))
            if (result.id !== call.id || result.digest !== digest) throw new Error('工具回执与调用不匹配。')
            assertActive()
          }
        } catch(error) {
          const row = this.db.prepare('SELECT state FROM remote_tool_calls WHERE id=?').get(call.id) as Row
          result = { ...base, status: row.state === 'queued' || call.operation.operation==='read' ? 'denied' : 'uncertain', error: row.state==='queued'?`工具尚未派发；${signal?.aborted||abort.signal.aborted?'任务已取消。':cloudSandboxStartupReason(error,startupStage)}`:'云端工具未正常结束；不会自动重放，请检查可能已发生的修改。' }
        }
        this.db.transaction(() => {
          this.db.prepare("UPDATE remote_tool_calls SET state='done',result_json=?,result_source='cloud' WHERE id=? AND result_json IS NULL").run(JSON.stringify(result), call.id)
          if (result.status === 'uncertain' && call.operation.operation !== 'read') this.db.prepare("UPDATE remote_tool_runs SET state='review' WHERE run_id=? AND state='active'").run(runId)
        }).immediate()
        const saved = this.db.prepare('SELECT result_json FROM remote_tool_calls WHERE id=?').get(call.id) as Row
        return parseRemoteToolResult(JSON.parse(saved.result_json))
      } } }
  }
  private stop(run: string, error: string) {
    this.db.transaction(() => {
      this.revokeGrant(run)
      for (const row of this.db.prepare('SELECT * FROM remote_tool_calls WHERE run_id=? AND result_json IS NULL').all(run) as Row[]) {
        const result: RemoteToolResult = { version: 1, id: row.id, digest: row.digest, status: row.state === 'queued' ? 'denied' : 'uncertain', error }
        this.db.prepare("UPDATE remote_tool_calls SET result_json=?,result_source='server',state='done' WHERE id=? AND result_json IS NULL").run(JSON.stringify(result), row.id)
      }
      this.db.prepare("UPDATE remote_tool_runs SET state='stopped',error=? WHERE run_id=?").run(error, run)
    }).immediate()
  }
  private revokeGrant(runId: string) {
    this.db.prepare("UPDATE run_grants SET status='revoked', revoked_at=? WHERE run_id=? AND status='issued' AND json_extract(payload_json,'$.harness')='tools-only'")
      .run(new Date(this.now()).toISOString(), runId)
  }
}
