import { followupQuery, followupSource } from './services/followupService.js'
import { roomScheduleQuery, reconcileRoomSchedules } from './services/roomScheduleService.js'
import { roomWorkspaceId } from './services/conversationWorkspaceBindings.js'
import { and, asc, desc, eq, gt, inArray, isNull, lte, or } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { agents, getDatabase, getRawDatabase, memberships, nowIso, recordEvent, runs as runtimeRuns, teamRoomAgentJobs, teamRoomMessages, teamRooms, users } from '@synbeat/core'
import { signToken } from './middleware/jwt.js'
import { readHubServerConfig, readRuntimeSecurityConfig, SERVER_NATIVE_EXECUTION_DISABLED } from './config.js'
import { wsHub } from './ws/hub.js'
import { HubDatabaseAdapter } from './db/adapter.js'
import { runtimeStartupProgress, type RuntimeStartupProgress } from './services/runtimeStartupProgress.js'
import { ExecutionNodeService } from './services/executionNodeService.js'
import { RoomExecutionAdmission } from './services/roomExecutionAdmission.js'
import { runtimeLifecycle } from './services/runtimeLifecycleService.js'
import { roomMessageRuntimeText } from './services/roomMessageText.js'
import { RoomWorkService } from './services/roomWorkService.js'
import { WorkAssistantService } from './services/workAssistantService.js'
import { reconcileRoomWorkflows } from './services/roomWorkflowService.js'

const active = new Set<string>()
let sweeping = false
let scanAfter: {createdAt:string;id:string}|undefined
const SCAN_BATCH = 200
const LEASE_MS = 45_000
const HEARTBEAT_MS = 10_000
const LEGACY_STALE_MS = 32 * 60 * 1000
const RUNNER_ID = `hub-${randomUUID()}`
// Room runs are headless; without a Hub-side cap a hung harness call would
// keep the run (and the room session it locks) in `running` forever. This
// fires slightly before the runner's own 30-min connection abort so the Hub
// timer cancels the native run gracefully first.
const RUN_TIMEOUT_SECONDS = 29 * 60

type RunnerDeps = { fetchImpl?: typeof fetch; baseUrl?: string; now?: () => Date }

class LoopbackRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'LoopbackRequestError'
  }
}

function loopbackBaseUrl() {
  const config = readHubServerConfig()
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host
  return `http://${host}:${config.port}`
}

function addMs(date: Date, milliseconds: number): string {
  return new Date(date.getTime() + milliseconds).toISOString()
}

function retryDelay(attempt: number): number {
  return Math.min(60_000, 2_000 * (2 ** Math.max(0, attempt - 1)))
}

function progress(value: string): Record<string, unknown> {
  try { return JSON.parse(value || '{}') as Record<string, unknown> } catch { return {} }
}

type JobProgressEvent =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; id: string; name: string; input: string; result?: string; state: 'running' | 'completed' | 'failed' }

function progressText(value: unknown, limit = 8_000): string {
  let text = ''
  if (typeof value === 'string') text = value
  else if (value != null) {
    try { text = JSON.stringify(value, null, 2) } catch { text = String(value) }
  }
  return text.slice(0, limit)
}

function isTransientPreRunFailure(error: unknown): boolean {
  if (error instanceof LoopbackRequestError) return error.status === 408 || error.status === 429 || error.status >= 500
  return error instanceof Error && error.name==='TimeoutError' || error instanceof TypeError || (error instanceof Error && /fetch|network|socket|ECONN|reset/i.test(error.message))
}

/**
 * Map loopback failures to actionable messages. Upstream bodies may echo
 * provider secrets, so only the status and recognized phrases are used —
 * never raw response text.
 */
function describeLoopbackFailure(error: LoopbackRequestError): string {
  if (error.status === 409 && /active run/i.test(error.message)) {
    return '该智能体在此群的上一次执行仍在进行中。请稍等其完成（最长约 30 分钟超时）后再重试。'
  }
  if (error.status === 409 && /sleeping/i.test(error.message)) {
    return '智能体正在休眠，请先在智能体主页唤醒后再试。'
  }
  if (error.status === 409 && error.message.includes('此引擎尚不支持群云端沙箱')) return '此引擎尚不支持群云端沙箱，请更换智能体引擎或执行设备。'
  if (error.status === 409 && error.message.includes('群云端沙箱尚不支持此智能体的 Catalog Skill 或 MCP')) return '群云端沙箱尚不支持此智能体的 Catalog Skill 或 MCP，请改用支持的执行环境。'
  if (error.status === 503 && error.message.includes('服务器尚未启用群云端沙箱')) return '服务器尚未启用群云端沙箱，请联系管理员。'
  if (error.status === 409) return '会话状态冲突，请稍后重试。'
  if (error.status === 403) return '智能体执行权限不足（403），请检查智能体归属或群成员状态。'
  if (error.status === 422) return '智能体配置校验未通过（422），请检查模型或提示词配置。'
  return `智能体执行失败（HTTP ${error.status}）。`
}

async function broadcastJob(organizationId: string, roomId: string, jobId: string): Promise<void> {
  await wsHub.broadcastGlobal(organizationId, { type: 'team.room.agent_job', room_id: roomId, job_id: jobId })
}

function hasPersistedAgentReply(job: typeof teamRoomAgentJobs.$inferSelect): boolean {
  if (!job.runId) return false
  return getDatabase().select().from(teamRoomMessages).where(and(
    eq(teamRoomMessages.organizationId, job.organizationId),
    eq(teamRoomMessages.roomId, job.roomId),
    eq(teamRoomMessages.senderType, 'agent'),
    eq(teamRoomMessages.senderId, job.agentId),
  )).all().some((message) => String(progress(message.metadataJson).runtime_run_id || '') === job.runId)
}

/** Reconcile jobs whose runner disappeared. Never replay a run that may have caused side effects. */
export async function reconcileRoomAgentJobs(now = new Date()): Promise<number> {
  const db = getDatabase()
  const expired = db.select().from(teamRoomAgentJobs).where(inArray(teamRoomAgentJobs.status, ['running', 'cancel_requested'])).all().filter((job) => {
    if (job.runId) {
      const runtime = db.select().from(runtimeRuns).where(and(eq(runtimeRuns.organizationId, job.organizationId), eq(runtimeRuns.id, job.runId))).get()
      if (runtime?.state === 'failed' && runtime.failureCode === 'hub_restart_interrupted') return true
    }
    if (job.leaseExpiresAt) return Date.parse(job.leaseExpiresAt) <= now.getTime()
    return Boolean(job.startedAt && Date.parse(job.startedAt) <= now.getTime() - LEGACY_STALE_MS)
  })
  let reconciled = 0
  for (const job of expired) {
    const current = db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.id, job.id), inArray(teamRoomAgentJobs.status, ['running', 'cancel_requested']))).get()
    if (!current) continue
    const runtime = current.runId ? db.select().from(runtimeRuns).where(and(eq(runtimeRuns.organizationId, current.organizationId), eq(runtimeRuns.id, current.runId))).get() : null
    if (current.status === 'cancel_requested') {
      let cancellationFailed = false
      let recoveredStatus: 'completed' | 'cancelled' | 'interrupted' = runtime?.state === 'completed' || hasPersistedAgentReply(current) ? 'completed' : runtime?.state === 'cancelled' ? 'cancelled' : 'interrupted'
      if (runtime && ['running', 'cancel_requested', 'cancel_failed'].includes(runtime.state)) {
        try {
          await runtimeLifecycle.cancelRuntimeRun(runtime.id, 'cancelled_by_user', { finalizeIfNotStarted: true, actorUser: 'room-recovery', source: 'room-recovery' })
          const afterCancel = db.select().from(runtimeRuns).where(and(eq(runtimeRuns.organizationId, current.organizationId), eq(runtimeRuns.id, runtime.id))).get()
          recoveredStatus = afterCancel?.state === 'completed' ? 'completed' : afterCancel?.state === 'cancelled' ? 'cancelled' : 'interrupted'
          cancellationFailed = recoveredStatus === 'interrupted'
        } catch { cancellationFailed = true; recoveredStatus = 'interrupted' }
      } else if (!runtime && !current.runId) {
        recoveredStatus = 'cancelled'
      }
      db.update(teamRoomAgentJobs).set(recoveredStatus === 'completed' ? {
        status: 'completed', error: null, completedAt: now.toISOString(), nextAttemptAt: null,
        leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(current.progressJson), phase: 'completed', recovered: true }),
      } : recoveredStatus === 'cancelled' ? {
        status: 'cancelled', error: null, completedAt: now.toISOString(), nextAttemptAt: null,
        leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(current.progressJson), phase: 'cancelled', recovered: true }),
      } : {
        status: 'interrupted', error: '停止请求未能确认完成，请检查智能体状态后重试。', completedAt: now.toISOString(),
        leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(current.progressJson), phase: 'interrupted', cancel_failed: cancellationFailed || undefined, recovered: true }),
      }).where(and(eq(teamRoomAgentJobs.id, current.id), eq(teamRoomAgentJobs.status, 'cancel_requested'))).run()
      reconciled += 1
      new RoomExecutionAdmission().releaseJob(current.id)
      await broadcastJob(current.organizationId, current.roomId, current.id)
      continue
    }
    if (current.taskId && runtime?.state === 'completed') {
      const task = new HubDatabaseAdapter(db, current.organizationId).getTask(current.taskId)
      if (task && !['submitted', 'acknowledged'].includes(task.status)) {
        db.update(teamRoomAgentJobs).set({ status: 'interrupted', error: '执行结束后提交连接中断，请重试提交已有成果。', completedAt: now.toISOString(), leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null, progressJson: JSON.stringify({ ...progress(current.progressJson), phase: 'interrupted', delivery_pending: true }) }).where(eq(teamRoomAgentJobs.id, current.id)).run()
        reconciled += 1; new RoomExecutionAdmission().releaseJob(current.id); await broadcastJob(current.organizationId, current.roomId, current.id); continue
      }
    }
    const completed = runtime?.state === 'completed' || (!current.taskId && hasPersistedAgentReply(current))
    if (completed) {
      db.update(teamRoomAgentJobs).set({
        status: 'completed', error: null, completedAt: now.toISOString(), leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(current.progressJson), phase: 'completed', recovered: true }),
      }).where(and(eq(teamRoomAgentJobs.id, current.id), eq(teamRoomAgentJobs.status, 'running'))).run()
    } else if (!current.runId && progress(current.progressJson).phase !== 'execution_requested' && current.attempt < current.maxAttempts) {
      db.update(teamRoomAgentJobs).set({
        status: 'retry_wait', error: '执行尚未启动，后台将自动重试。', nextAttemptAt: addMs(now, retryDelay(current.attempt)),
        leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(current.progressJson), phase: 'retry_wait', recovered: true }),
      }).where(and(eq(teamRoomAgentJobs.id, current.id), eq(teamRoomAgentJobs.status, 'running'))).run()
    } else {
      if (runtime?.state === 'running') {
        db.update(runtimeRuns).set({
          state: 'failed', failureCode: 'room_job_interrupted',
          failureMessage: '群任务执行器失去租约，运行状态无法安全恢复。', endedAt: now.toISOString(),
        }).where(and(eq(runtimeRuns.organizationId, current.organizationId), eq(runtimeRuns.id, runtime.id), eq(runtimeRuns.state, 'running'))).run()
      }
      db.update(teamRoomAgentJobs).set({
        status: 'interrupted', error: '执行连接中断。由于任务可能已经调用工具，系统没有自动重放；请确认后重试。', completedAt: now.toISOString(),
        leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(current.progressJson), phase: 'interrupted', recovered: true }),
      }).where(and(eq(teamRoomAgentJobs.id, current.id), eq(teamRoomAgentJobs.status, 'running'))).run()
    }
    reconciled += 1
    new RoomExecutionAdmission().releaseJob(current.id)
    await broadcastJob(current.organizationId, current.roomId, current.id)
  }
  return reconciled
}

export function startRoomAgentRunner(intervalMs = 2_000) {
  const timer = setInterval(() => { void sweepRoomAgentJobs() }, intervalMs)
  void sweepRoomAgentJobs()
  return timer
}

export async function sweepRoomAgentJobs(deps: RunnerDeps = {}): Promise<{ claimed: number; settled: Promise<void>[] }> {
  if (sweeping) return { claimed: 0, settled: [] }
  sweeping = true
  const settled: Promise<void>[] = []
  try {
    const now = deps.now?.() || new Date()
    for (const changed of reconcileRoomWorkflows()) await wsHub.broadcastGlobal(changed.organizationId, { type: 'team.room.work_linked', room_id: changed.roomId })
    await reconcileRoomAgentJobs(now)
    const db = getDatabase()
    const nodes=new ExecutionNodeService(()=>now.getTime()),admissions=new RoomExecutionAdmission(()=>now.getTime())
    const security=readRuntimeSecurityConfig()
    const jobs = db.select().from(teamRoomAgentJobs).where(and(
      inArray(teamRoomAgentJobs.status, ['queued', 'retry_wait']),
      or(isNull(teamRoomAgentJobs.nextAttemptAt),lte(teamRoomAgentJobs.nextAttemptAt,now.toISOString())),
      scanAfter?or(gt(teamRoomAgentJobs.createdAt,scanAfter.createdAt),and(eq(teamRoomAgentJobs.createdAt,scanAfter.createdAt),gt(teamRoomAgentJobs.id,scanAfter.id))):undefined,
    )).orderBy(asc(teamRoomAgentJobs.createdAt),asc(teamRoomAgentJobs.id)).limit(SCAN_BATCH).all()
    // Bounded keyset scan moves past blocked devices instead of revisiting the same first page.
    scanAfter=jobs.length===SCAN_BATCH?{createdAt:jobs[jobs.length-1].createdAt,id:jobs[jobs.length-1].id}:undefined
    for (const job of jobs) {
      if (job.taskId) try { new RoomWorkService().assertJob(job) }
      catch {
        db.update(teamRoomAgentJobs).set({ status: 'cancelled', error: '原工作已不可执行。', completedAt: nowIso(), progressJson: JSON.stringify({ phase: 'cancelled' }) }).where(and(eq(teamRoomAgentJobs.id, job.id), inArray(teamRoomAgentJobs.status, ['queued', 'retry_wait']))).run()
        await broadcastJob(job.organizationId, job.roomId, job.id); continue
      }
      if (job.workDelegationId) try { new WorkAssistantService().teamJob(job.organizationId, job.roomId, job.workDelegationId, job.requestedByUserId) }
      catch {
        db.update(teamRoomAgentJobs).set({ status: 'cancelled', error: '来源工作已不可执行。', completedAt: nowIso(), nextAttemptAt: null, progressJson: JSON.stringify({ phase: 'cancelled' }) }).where(and(eq(teamRoomAgentJobs.id, job.id), inArray(teamRoomAgentJobs.status, ['queued', 'retry_wait']))).run()
        await broadcastJob(job.organizationId, job.roomId, job.id)
        continue
      }
      const old=progress(job.progressJson),target=nodes.availability(job.organizationId,job.roomId,job.agentId,job.requestedByUserId,job.workspaceId||undefined)
      const targetChanged=(old.execution_target==='desktop-node'&&old.execution_node_id!==target?.node.id)||(old.execution_target==='server'&&Boolean(target))
      const backend=target?'desktop-sandbox':security.executionMode==='sandbox'?'room-hub-loop':security.unsafeLocalRuntimeAllowed?'server-native':'unconfigured'
      const targetProgress={...old,execution_target:target?'desktop-node':'server',execution_node_id:target?.node.id||null,execution_backend:backend}
      const setWaiting=async(reason:string)=>{
        const next={...targetProgress,phase:reason==='device_offline'||reason==='device_busy'?'waiting_device':'queued',waiting_reason:reason}
        if(JSON.stringify(next)===job.progressJson)return
        const changed=db.update(teamRoomAgentJobs).set({progressJson:JSON.stringify(next)}).where(and(eq(teamRoomAgentJobs.id,job.id),eq(teamRoomAgentJobs.status,job.status))).run()
        if(changed.changes)await broadcastJob(job.organizationId,job.roomId,job.id)
      }
      if(targetChanged||target?.state==='unavailable'){
        const changed=db.update(teamRoomAgentJobs).set({status:'interrupted',error:targetChanged?'执行设备授权已改变，请确认后重试。':target?.reason==='workspace_changed'?'工作空间已切换，请在 App 中重新开启这个空间的本机执行后重试。':'群成员或智能体执行授权已失效，请检查后重试。',completedAt:now.toISOString(),nextAttemptAt:null,
          progressJson:JSON.stringify({...old,phase:'interrupted'}),leaseOwner:null,leaseExpiresAt:null,lastHeartbeatAt:null,
        }).where(and(eq(teamRoomAgentJobs.id,job.id),eq(teamRoomAgentJobs.status,job.status))).run()
        if(changed.changes)await broadcastJob(job.organizationId,job.roomId,job.id)
        continue
      }
      if(target&&target.state!=='ready'){await setWaiting(target.state==='offline'?'device_offline':'agent_busy');continue}
      // Never allocate a Run/slot or invoke the Hub toolchain without an explicit backend.
      if(backend==='unconfigured'){
        const changed=db.update(teamRoomAgentJobs).set({status:'interrupted',error:SERVER_NATIVE_EXECUTION_DISABLED,completedAt:now.toISOString(),nextAttemptAt:null,
          progressJson:JSON.stringify({...targetProgress,phase:'interrupted',waiting_reason:undefined}),leaseOwner:null,leaseExpiresAt:null,lastHeartbeatAt:null,
        }).where(and(eq(teamRoomAgentJobs.id,job.id),eq(teamRoomAgentJobs.status,job.status))).run()
        if(changed.changes)await broadcastJob(job.organizationId,job.roomId,job.id)
        continue
      }
      const key = `${job.roomId}:${job.agentId}`
      if (active.has(key) || db.select({ id: teamRoomAgentJobs.id }).from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.roomId, job.roomId), eq(teamRoomAgentJobs.agentId, job.agentId), inArray(teamRoomAgentJobs.status, ['running','cancel_requested']))).get()) {await setWaiting('agent_busy');continue}
      const admission=admissions.reserveJob(job.id,target?.node.id,RUNNER_ID)
      if(admission!=='reserved'){await setWaiting(admission);continue}
      const claimedAt = now.toISOString()
      const claimed = db.update(teamRoomAgentJobs).set({
        status: 'running', error: null, attempt: job.attempt + 1, nextAttemptAt: null, startedAt: claimedAt, completedAt: null,
        leaseOwner: RUNNER_ID, leaseExpiresAt: addMs(new Date(claimedAt), LEASE_MS), lastHeartbeatAt: claimedAt,
        progressJson: JSON.stringify({ ...targetProgress, waiting_reason: undefined, phase: 'running', tool_calls: 0, tools_completed: 0, current_tool: '', tools: [], events: [] }),
      }).where(and(eq(teamRoomAgentJobs.id, job.id), eq(teamRoomAgentJobs.status, job.status))).run()
      if (!claimed.changes) {admissions.releaseJob(job.id,RUNNER_ID);continue}
      active.add(key)
      settled.push(runRoomAgentJob(job.id, deps).catch((error) => {
        console.error(`[roomAgentRunner] unhandled job ${job.id}:`, error)
      }).finally(() => {active.delete(key);new RoomExecutionAdmission().releaseJob(job.id,RUNNER_ID)}))
    }
  } finally { sweeping = false }
  return { claimed: settled.length, settled }
}

async function runRoomAgentJob(jobId: string, deps: RunnerDeps): Promise<void> {
  const db = getDatabase()
  const job = db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, jobId)).get()
  if (!job) return
  const broadcast = async () => broadcastJob(job.organizationId, job.roomId, job.id)
  const heartbeat = () => {
    const at = nowIso()
    new RoomExecutionAdmission().heartbeat(job.id,RUNNER_ID)
    db.update(teamRoomAgentJobs).set({ lastHeartbeatAt: at, leaseExpiresAt: addMs(new Date(at), LEASE_MS) }).where(and(
      eq(teamRoomAgentJobs.id, job.id), eq(teamRoomAgentJobs.status, 'running'), eq(teamRoomAgentJobs.leaseOwner, RUNNER_ID),
    )).run()
  }
  const heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS)
  heartbeatTimer.unref?.()
  let executionRequestStarted = false
  try {
    await broadcast()
    const room = db.select().from(teamRooms).where(and(eq(teamRooms.organizationId, job.organizationId), eq(teamRooms.id, job.roomId), eq(teamRooms.status, 'active'))).get()
    const agent = db.select().from(agents).where(and(eq(agents.organizationId, job.organizationId), eq(agents.id, job.agentId))).get()
    const message = db.select().from(teamRoomMessages).where(and(eq(teamRoomMessages.organizationId, job.organizationId), eq(teamRoomMessages.id, followupSource(job.id, job.messageId)))).get()
    const requester = db.select().from(users).where(eq(users.id, job.requestedByUserId)).get()
    if (!room || !agent || !message || !requester || requester.status !== 'active') throw new Error('群聊、智能体、原消息或发起人已不可用。')
    if (!db.select({id:memberships.id}).from(memberships).where(and(eq(memberships.organizationId, job.organizationId),eq(memberships.userId, requester.id),eq(memberships.status,'active'))).get()) throw new Error('发起人已退出组织。')
    const published = getRawDatabase().prepare('SELECT owner_user_id,source_agent_id FROM organization_agent_sources WHERE agent_id=?').get(agent.id) as {owner_user_id:number;source_agent_id:string}|undefined
    if (published && !getRawDatabase().prepare("SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id JOIN agents a ON a.created_by=u.username WHERE m.organization_id=? AND m.user_id=? AND m.status='active' AND u.status='active' AND a.id=?").get(job.organizationId,published.owner_user_id,published.source_agent_id)) throw new Error('智能体共享已失效。')
    if (job.taskId) new RoomWorkService().assertJob(job)
    if (job.workDelegationId) new WorkAssistantService().teamJob(job.organizationId, job.roomId, job.workDelegationId, job.requestedByUserId)
    const token = await signToken({ sub: requester.username, uid: requester.publicId, org_id: job.organizationId, role: requester.role, token_use: 'user' }, 10 * 60)
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const baseUrl = deps.baseUrl || loopbackBaseUrl()
    const fetchImpl = deps.fetchImpl || fetch
    const request = async (path: string, init: RequestInit = {}) => {
      const response = await fetchImpl(`${baseUrl}${path}`, { ...init, signal:init.signal||AbortSignal.timeout(15_000), headers: { ...headers, ...init.headers } })
      if (!response.ok) throw new LoopbackRequestError(response.status, `${response.status}: ${(await response.text()).slice(0, 400)}`)
      return response
    }
    const deliver = async () => {
      if (!job.taskId) return
      const task = new HubDatabaseAdapter(db, job.organizationId).getTask(job.taskId)
      if (task?.status === 'submitted' || task?.status === 'acknowledged') return
      const latestJob = new RoomWorkService().deliveryCandidate(job)
      if (!latestJob) return
      const reply = db.select().from(teamRoomMessages).where(and(eq(teamRoomMessages.organizationId, job.organizationId), eq(teamRoomMessages.roomId, job.roomId), eq(teamRoomMessages.senderType, 'agent'), eq(teamRoomMessages.senderId, latestJob.agentId))).orderBy(desc(teamRoomMessages.sequence)).all().find(row => progress(row.metadataJson).runtime_run_id === latestJob.runId)
      if (!reply?.body.trim()) throw new Error('work_delivery_missing')
      const form = new FormData()
      form.set('room_job_id', latestJob.id); form.set('message', reply.body)
      if (!(progress(reply.metadataJson).deliverables as unknown[] | undefined)?.length) form.set('file', new File([reply.body], `工作成果-${job.taskId}.md`, { type: 'text/markdown' }))
      const response = await fetchImpl(`${baseUrl}/api/hub/tasks/${encodeURIComponent(job.taskId)}/submit`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new LoopbackRequestError(response.status, 'work_delivery_failed')
    }
    const savedRuntime = job.runId ? db.select().from(runtimeRuns).where(and(eq(runtimeRuns.organizationId, job.organizationId), eq(runtimeRuns.id, job.runId))).get() : null
    if (job.taskId && savedRuntime?.state === 'completed') {
      db.update(teamRoomAgentJobs).set({ status: 'completed', error: null, completedAt: nowIso(), leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null, progressJson: JSON.stringify({ ...progress(job.progressJson), phase: 'completed' }) }).where(eq(teamRoomAgentJobs.id, job.id)).run()
      await deliver()
      return
    }
    let sessionId = job.sessionId
    if (!sessionId) {
      const created = await request(`/api/agents/${encodeURIComponent(agent.id)}/sessions`, { method: 'POST', body: JSON.stringify({ workspace_id: job.workspaceId || roomWorkspaceId(room), room_id: room.id }) })
      const session = await created.json() as { system_session_id: string }
      sessionId = session.system_session_id
      db.update(teamRoomAgentJobs).set({ sessionId }).where(eq(teamRoomAgentJobs.id, job.id)).run()
    }
    const beforeSubmit = db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, job.id)).get()
    if (beforeSubmit?.status === 'cancel_requested' || beforeSubmit?.status === 'cancelled') {
      db.update(teamRoomAgentJobs).set({
        status: 'cancelled', error: null, completedAt: nowIso(), nextAttemptAt: null,
        leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(beforeSubmit.progressJson), phase: 'cancelled' }),
      }).where(and(eq(teamRoomAgentJobs.id, job.id), inArray(teamRoomAgentJobs.status, ['cancel_requested', 'cancelled']))).run()
      return
    }
    const previousRuntime = job.runId ? db.select().from(runtimeRuns).where(and(eq(runtimeRuns.organizationId, job.organizationId), eq(runtimeRuns.id, job.runId))).get() : null
    const retryExistingRun = Boolean(job.runId && previousRuntime?.state === 'failed')
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 30 * 60 * 1000)
    let terminal: 'completed' | 'failed' | 'cancelled' | null = null
    let failure = ''
    let toolCalls = 0
    let toolsCompleted = 0
    let currentTool = ''
    const toolSteps: Array<{ id: string; name: string; status: 'running' | 'completed' | 'failed' }> = []
    const progressEvents: JobProgressEvent[] = []
    let startup: RuntimeStartupProgress | undefined
    let lastProgressBroadcast = 0
    let outputText = ''
    const persistExecutionProgress = async (force = false) => {
      const timestamp = Date.now()
      if (!force && timestamp - lastProgressBroadcast < 400) return
      const current = db.select({ status: teamRoomAgentJobs.status }).from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, job.id)).get()
      if (current?.status !== 'running' && current?.status !== 'cancel_requested') return
      const phase = current.status
      db.update(teamRoomAgentJobs).set({ progressJson: JSON.stringify({
        ...progress(job.progressJson), waiting_reason: undefined, phase, startup, tool_calls: toolCalls, tools_completed: toolsCompleted, current_tool: currentTool,
        tools: toolSteps.slice(-20), events: progressEvents.slice(-40), output_text: outputText,
      }) }).where(and(eq(teamRoomAgentJobs.id, job.id), inArray(teamRoomAgentJobs.status, ['running', 'cancel_requested']))).run()
      lastProgressBroadcast = timestamp
      await broadcast()
    }
    try {
      const path = retryExistingRun
        ? `/api/agents/${encodeURIComponent(agent.id)}/sessions/${encodeURIComponent(sessionId!)}/retry/${encodeURIComponent(job.runId!)}?room_job_id=${encodeURIComponent(job.id)}&timeout_seconds=${RUN_TIMEOUT_SECONDS}&permission_mode=${encodeURIComponent(room.permissionMode || 'default')}`
        : `/api/agents/${encodeURIComponent(agent.id)}/sessions/${encodeURIComponent(sessionId!)}/submit`
      if (job.taskId) await new RoomWorkService().start(job)
      // From this point on delivery is ambiguous if the connection drops: the
      // Runtime may already have caused external side effects. Never auto-replay.
      executionRequestStarted = true
      db.update(teamRoomAgentJobs).set({
        progressJson: JSON.stringify({ ...progress(job.progressJson), phase: 'execution_requested' }),
      }).where(eq(teamRoomAgentJobs.id, job.id)).run()
      const response = await request(path, {
        method: 'POST',
        // room_job_id lets the submit endpoint derive the relay chain context
        // (chain/hop/requester) from the job row itself — never from the body.
        body: retryExistingRun ? '{}' : JSON.stringify({
          message: roomScheduleQuery(job.chainId,followupQuery(job.id, roomMessageRuntimeText(message)),job.id),
          workspace_id: job.workspaceId || roomWorkspaceId(room),
          timeout_seconds: RUN_TIMEOUT_SECONDS,
          room_job_id: job.id,
          permission_mode: room.permissionMode || 'default',
        }),
        signal: controller.signal,
      })
      const reader = response.body?.getReader()
      if (!reader) throw new Error('智能体执行没有返回事件流。')
      const decoder = new TextDecoder()
      let buffer = ''
      let event = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        heartbeat()
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''
        for (const raw of lines) {
          const line = raw.trim()
          if (line.startsWith('event:')) event = line.slice(6).trim()
          else if (line.startsWith('data:') && event) {
            let data: Record<string, unknown> = {}
            try { data = JSON.parse(line.slice(5).trim()) as Record<string, unknown> } catch { /* malformed event */ }
            const nextStartup = runtimeStartupProgress(startup, event, data, nowIso())
            if (nextStartup !== startup) {
              startup = nextStartup
              await persistExecutionProgress(true)
            }
            if (event === 'run.started') {
              const runtimeRunId = String(data.run_id || '')
              db.update(teamRoomAgentJobs).set({ runId: runtimeRunId || null }).where(eq(teamRoomAgentJobs.id, job.id)).run()
              const current = db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, job.id)).get()
              if (runtimeRunId && current?.status === 'cancel_requested') {
                try {
                  await runtimeLifecycle.cancelRuntimeRun(runtimeRunId, 'cancelled_by_user', { finalizeIfNotStarted: true, actorUser: 'room', source: 'room' })
                } catch {
                  db.update(teamRoomAgentJobs).set({
                    status: 'running', error: '停止失败，智能体可能仍在执行，请重试。',
                    progressJson: JSON.stringify({ ...progress(current.progressJson), phase: 'running', cancel_failed: true }),
                  }).where(and(eq(teamRoomAgentJobs.id, job.id), eq(teamRoomAgentJobs.status, 'cancel_requested'))).run()
                }
              }
              await persistExecutionProgress(true)
            }
            if(event==='context_compaction.started'){
              currentTool='context_compaction'
              progressEvents.push({kind:'tool',id:`compaction:${progressEvents.filter(item=>item.kind==='tool'&&item.name==='context_compaction').length}`,name:'context_compaction',input:'',state:'running'})
              await persistExecutionProgress(true)
            }
            if(['context_compaction.completed','context_compaction.failed','context_compaction.retry'].includes(event)){
              const item=[...progressEvents].reverse().find((item):item is Extract<JobProgressEvent,{kind:'tool'}>=>item.kind==='tool'&&item.name==='context_compaction'&&item.state==='running')
              if(item){item.result=event==='context_compaction.retry'?`压缩请求正在重试（${data.attempt}/${data.maxAttempts}）`:event==='context_compaction.failed'?String(data.message||'压缩失败'):`${data.tokensBefore||''} → ${data.estimatedTokensAfter||''} tokens`;if(event!=='context_compaction.retry'){item.state=event==='context_compaction.failed'?'failed':'completed';currentTool=''}}
              await persistExecutionProgress(true)
            }
            if (event === 'reasoning_delta') {
              const delta = progressText(data.delta, 4_000)
              const last = progressEvents[progressEvents.length - 1]
              if (last?.kind === 'thinking') last.text = `${last.text}${delta}`.slice(-12_000)
              else if (delta) progressEvents.push({ kind: 'thinking', text: delta })
              await persistExecutionProgress(false)
            }
            if (event === 'text_delta') {
              const delta = String(data.delta || '')
              outputText = (outputText + delta).slice(-200_000)
              const last = progressEvents[progressEvents.length - 1]
              if (last?.kind === 'text') last.text += delta
              else if (delta) progressEvents.push({ kind: 'text', text: delta })
              await persistExecutionProgress(false)
            }
            if (event === 'tool_call') {
              toolCalls += 1
              currentTool = String(data.toolName || '工具')
              const id = String(data.toolCallId || toolCalls)
              toolSteps.push({ id, name: currentTool, status: 'running' })
              progressEvents.push({ kind: 'tool', id, name: currentTool, input: progressText(data.arguments), state: 'running' })
              await persistExecutionProgress(true)
            }
            if (event === 'tool_result') {
              toolsCompleted += 1
              const id = String(data.toolCallId || '')
              const step = [...toolSteps].reverse().find((item) => item.status === 'running' && (!id || item.id === id))
              if (step) step.status = data.isError ? 'failed' : 'completed'
              const eventStep = [...progressEvents].reverse().find((item): item is Extract<JobProgressEvent, { kind: 'tool' }> => item.kind === 'tool' && item.state === 'running' && (!id || item.id === id))
              if (eventStep) { eventStep.state = data.isError ? 'failed' : 'completed'; eventStep.result = progressText(data.content) }
              else progressEvents.push({ kind: 'tool', id, name: String(data.toolName || '工具'), input: '', result: progressText(data.content), state: data.isError ? 'failed' : 'completed' })
              currentTool = [...toolSteps].reverse().find((item) => item.status === 'running')?.name || ''
              await persistExecutionProgress(true)
            }
            if (event === 'run.completed') terminal = 'completed'
            if (event === 'run.failed') { terminal = 'failed'; failure = String(data.message || '智能体执行未完成。') }
            if (event === 'run.cancelled') terminal = 'cancelled'
            event = ''
          }
        }
      }
    } finally { clearTimeout(timeout); controller.abort() }
    if (terminal === 'cancelled') {
      db.update(teamRoomAgentJobs).set({
        status: 'cancelled', error: null, completedAt: nowIso(), leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(job.progressJson), phase: 'cancelled', tool_calls: toolCalls, tools_completed: toolsCompleted, current_tool: '', tools: toolSteps.slice(-20), events: progressEvents.slice(-40) }),
      }).where(and(eq(teamRoomAgentJobs.id, job.id), inArray(teamRoomAgentJobs.status, ['running', 'cancel_requested']))).run()
      return
    }
    if (terminal !== 'completed') throw new Error(failure || '智能体连接中断，未收到完成事件。')
    db.update(teamRoomAgentJobs).set({
      status: 'completed', error: null, completedAt: nowIso(), leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
      progressJson: JSON.stringify({ ...progress(job.progressJson), phase: 'completed', tool_calls: toolCalls, tools_completed: toolsCompleted, current_tool: '', tools: toolSteps.slice(-20), events: progressEvents.slice(-40) }),
    }).where(and(eq(teamRoomAgentJobs.id, job.id), inArray(teamRoomAgentJobs.status, ['running', 'cancel_requested']))).run()
    await deliver()
  } catch (error) {
    const latest = db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, job.id)).get()
    const runtime = latest?.runId ? db.select().from(runtimeRuns).where(and(eq(runtimeRuns.organizationId, job.organizationId), eq(runtimeRuns.id, latest.runId))).get() : null
    if (latest?.status === 'cancelled') return
    if(latest?.status==='cancel_requested'&&!executionRequestStarted&&(!runtime||!['running','cancel_requested','cancel_failed'].includes(runtime.state))){
      db.update(teamRoomAgentJobs).set({status:'cancelled',error:null,completedAt:nowIso(),nextAttemptAt:null,leaseOwner:null,leaseExpiresAt:null,lastHeartbeatAt:null,progressJson:JSON.stringify({...progress(latest.progressJson),phase:'cancelled'})}).where(eq(teamRoomAgentJobs.id,job.id)).run()
      return
    }
    if (latest?.status === 'cancel_requested' && runtime?.state === 'cancelled') {
      db.update(teamRoomAgentJobs).set({ status: 'cancelled', error: null, completedAt: nowIso(), leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null, progressJson: JSON.stringify({ ...progress(latest.progressJson), phase: 'cancelled' }) }).where(eq(teamRoomAgentJobs.id, job.id)).run()
      return
    }
    if (latest?.taskId && runtime?.state === 'completed') {
      const task = new HubDatabaseAdapter(db, job.organizationId).getTask(latest.taskId)
      if (task && !['submitted', 'acknowledged'].includes(task.status)) {
        db.update(teamRoomAgentJobs).set({ status: 'interrupted', error: '智能体已完成，成果尚未提交；重试只重新提交已有结果。', completedAt: nowIso(), leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null, progressJson: JSON.stringify({ ...progress(latest.progressJson), phase: 'interrupted', delivery_pending: true }) }).where(eq(teamRoomAgentJobs.id, job.id)).run()
        return
      }
    }
    if (latest && (runtime?.state === 'completed' || (!latest.taskId && hasPersistedAgentReply(latest)))) {
      db.update(teamRoomAgentJobs).set({ status: 'completed', error: null, completedAt: nowIso(), leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null }).where(eq(teamRoomAgentJobs.id, job.id)).run()
      return
    }
    const detail = error instanceof Error ? error.message : String(error)
    if (latest && !executionRequestStarted && !latest.runId && latest.attempt < latest.maxAttempts && isTransientPreRunFailure(error)) {
      const nextAttemptAt = addMs(new Date(), retryDelay(latest.attempt))
      db.update(teamRoomAgentJobs).set({
        status: 'retry_wait', error: '暂时无法连接执行服务，后台将自动重试。', nextAttemptAt,
        leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(latest.progressJson), phase: 'retry_wait', next_attempt_at: nextAttemptAt }),
      }).where(eq(teamRoomAgentJobs.id, job.id)).run()
    } else if (latest && executionRequestStarted && !latest.runId && isTransientPreRunFailure(error)) {
      db.update(teamRoomAgentJobs).set({
        status: 'interrupted', error: '执行请求已经发出，但连接在返回运行编号前中断。为避免重复操作，系统没有自动重放；请确认后重试。', completedAt: nowIso(),
        leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(latest.progressJson), phase: 'interrupted' }),
      }).where(eq(teamRoomAgentJobs.id, job.id)).run()
    } else if (latest?.runId && runtime?.state === 'running') {
      db.update(runtimeRuns).set({
        state: 'failed', failureCode: 'room_job_interrupted',
        failureMessage: '群任务事件流中断，运行状态无法安全恢复。', endedAt: nowIso(),
      }).where(and(eq(runtimeRuns.organizationId, job.organizationId), eq(runtimeRuns.id, runtime.id), eq(runtimeRuns.state, 'running'))).run()
      db.update(teamRoomAgentJobs).set({
        status: 'interrupted', error: '执行连接中断。由于任务可能已经调用工具，系统没有自动重放；请确认后重试。', completedAt: nowIso(),
        leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(latest.progressJson), phase: 'interrupted' }),
      }).where(eq(teamRoomAgentJobs.id, job.id)).run()
    } else if (latest?.runId && runtime?.state==='failed' && (['hub_restart_interrupted','desktop_node_interrupted'].includes(runtime.failureCode||'')||new ExecutionNodeService().delivery(latest.runId)?.state==='interrupted')) {
      db.update(teamRoomAgentJobs).set({status:'interrupted',error:'执行设备连接已中断。任务没有自动重放，请确认后重试。',completedAt:nowIso(),leaseOwner:null,leaseExpiresAt:null,lastHeartbeatAt:null,progressJson:JSON.stringify({...progress(latest.progressJson),phase:'interrupted'})}).where(eq(teamRoomAgentJobs.id,job.id)).run()
    } else {
      const publicError = detail.includes('群聊、智能体、原消息或发起人已不可用') ? detail
        : detail.includes('aborted') ? '智能体执行超时或连接中断。'
          : error instanceof LoopbackRequestError ? describeLoopbackFailure(error)
            : '智能体执行失败，请检查权限或配置后重试。'
      db.update(teamRoomAgentJobs).set({
        status: 'failed', error: publicError, completedAt: nowIso(), leaseOwner: null, leaseExpiresAt: null, lastHeartbeatAt: null,
        progressJson: JSON.stringify({ ...progress(latest?.progressJson || '{}'), phase: 'failed' }),
      }).where(eq(teamRoomAgentJobs.id, job.id)).run()
      const failureKind = error instanceof LoopbackRequestError ? `http_${error.status}` : 'runner_error'
      console.error(`[roomAgentRunner] job ${job.id} failed:`, publicError, '| kind:', failureKind)
    }
  } finally {
    clearInterval(heartbeatTimer)
    reconcileRoomSchedules()
    await broadcast()
  }
}
