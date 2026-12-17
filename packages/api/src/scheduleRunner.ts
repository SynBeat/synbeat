/**
 * @synbeat/api — Schedule Runner
 *
 * Sweeps enabled schedules every 30s, claims due rows with a CAS update on
 * last_run_at. Group firings enter the durable room queue; private firings
 * use the normal HTTP submit pipeline with a short-lived owner token.
 * Both paths retain normal authorization, workspace binding and audit events.
 *
 * Advancing the schedule and persisting the firing share one transaction.
 */

import { randomUUID } from 'node:crypto';
import { Cron } from "croner";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDatabase, getRawDatabase, recordEvent, schedules, scheduleRuns, runs, messages, users, type Schedule } from "@synbeat/core";
import { AutomationRunError, readAutomationStream } from './automationStream.js';
import { signToken } from "./middleware/jwt.js";
import { readHubServerConfig } from "./config.js";
import { HubDatabaseAdapter } from "./db/adapter.js";
import type { PrivateExecutionView, PrivateTask } from '@synbeat/types';
import { CloudLoopTaskService } from './services/cloudLoopTaskService.js';
import { PrivateExecutionControlService } from './services/privateExecutionControlService.js';
import { enqueueRoomSchedule, reconcileRoomSchedules } from './services/roomScheduleService.js';
import { withdrawQueuedSchedules } from './services/scheduleToolService.js';

const FIRE_TIMEOUT_MS = 30 * 60 * 1000;

export function computeNextRun(cronExpression: string, timezone: string, from: Date = new Date()): string | null {
  try {
    const next = new Cron(cronExpression, { timezone: timezone || "UTC", paused: true }).nextRun(from);
    return next ? next.toISOString() : null;
  } catch {
    return null;
  }
}

function loopbackBaseUrl(): string {
  const config = readHubServerConfig();
  const host = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  return `http://${host}:${config.port}`;
}

export function startScheduleRunner(intervalMs = 30_000): ReturnType<typeof setInterval> {
  recoverScheduleRuns();
  const timer = setInterval(() => { void sweepOnce() }, intervalMs);
  void sweepOnce();
  return timer;
}

let sweeping = false;
const observedFirings = new Set<string>();

/**
 * Claims and fires every enabled schedule whose next_run_at is in the past.
 * Fires run detached so one long turn never delays other due schedules; the
 * settled promises are returned for callers (tests) that want to await them.
 */
export async function sweepOnce(deps: FireDeps = {}): Promise<{ fired: number; settled: Promise<unknown>[] }> {
  if (sweeping) return { fired: 0, settled: [] };
  sweeping = true;
  let fired = 0;
  const settled: Promise<unknown>[] = [];
  try {
    reconcilePrivateScheduleRuns();
    reconcileRoomSchedules();
    const db = getDatabase();
    for (const row of db.select().from(schedules).where(eq(schedules.enabled,true)).all()) {
      if (row.cancelledAt || row.expiresAt && Date.parse(row.expiresAt)<=Date.now()) {
        db.update(schedules).set({enabled:false,nextRunAt:null}).where(eq(schedules.id,row.id)).run();
        withdrawQueuedSchedules(row.id);
      }
    }
    const due = db.select().from(schedules).where(eq(schedules.enabled, true)).all()
      .filter((row) => row.agentId && row.nextRunAt && Date.parse(row.nextRunAt) <= Date.now());
    for (const row of due) {
      const nowIso = new Date().toISOString();
      const next = computeNextRun(row.cronExpression, row.timezone || "UTC");
      const nextIso = next && (!row.expiresAt || next<=row.expiresAt) ? next : null;
      const claimed = db.transaction(() => {
        const claim = db.update(schedules).set({ lastRunAt: nowIso, nextRunAt: nextIso }).where(and(
          eq(schedules.id, row.id),
          row.lastRunAt ? eq(schedules.lastRunAt, row.lastRunAt) : isNull(schedules.lastRunAt),
          eq(schedules.enabled, true), eq(schedules.nextRunAt, row.nextRunAt!),
        )).run();
        if (!claim.changes) return false;
        enqueueScheduleRun(row, row.nextRunAt!, nowIso);
        return true;
      });
      if (claimed) fired += 1;
    }
    for (const execution of db.select().from(scheduleRuns).where(and(eq(scheduleRuns.status, 'queued'),isNull(scheduleRuns.roomJobId))).all()) {
      const row = db.select().from(schedules).where(eq(schedules.id, execution.scheduleId)).get();
      if (!row?.enabled || !row.agentId) {
        db.update(scheduleRuns).set({ status: 'skipped', error: '计划已停用。', completedAt: new Date().toISOString() })
          .where(and(eq(scheduleRuns.id, execution.id), eq(scheduleRuns.status, 'queued'))).run();
        continue;
      }
      settled.push(executeScheduleRun(row, execution.id, deps).catch(error => {
        console.error(`[scheduleRunner] fire ${row.id} failed:`, error);
      }));
    }
  } finally {
    sweeping = false;
  }
  return { fired, settled };
}

export type FireDeps = { fetchImpl?: typeof fetch; baseUrl?: string; triggerKey?: string; onRunStarted?: (sessionId: string, runId: string) => void };

/** The file/tool task stays durable even if the Hub process or its SSE observer exits. */
function reconcilePrivateScheduleRuns(): Set<string> {
  const raw = getRawDatabase(), db = getDatabase(), attached = new Set<string>();
  const tasks = raw.prepare(`
    SELECT r.id AS firing_id, t.id, t.session_id, t.agent_id, t.user_id, t.organization_id
    FROM schedule_runs r JOIN schedules p ON p.id=r.schedule_id AND p.organization_id=r.organization_id
    JOIN cloud_tool_tasks t ON t.request_id='schedule:'||r.id AND t.user_id=p.user_id AND t.organization_id=r.organization_id AND t.agent_id=p.agent_id
    WHERE r.status IN ('running','interrupted')
      AND (p.session_id IS NULL OR t.session_id=p.session_id)
      AND (r.session_id IS NULL OR t.session_id=r.session_id)
      AND (r.runtime_run_id IS NULL OR t.id=r.runtime_run_id)
    UNION ALL
    SELECT r.id, t.id, t.session_id, t.agent_id, t.user_id, t.organization_id
    FROM schedule_runs r JOIN schedules p ON p.id=r.schedule_id AND p.organization_id=r.organization_id
    JOIN private_execution_tasks t ON t.request_id='schedule:'||r.id AND t.user_id=p.user_id AND t.organization_id=r.organization_id AND t.agent_id=p.agent_id
    WHERE r.status IN ('running','interrupted')
      AND (p.session_id IS NULL OR t.session_id=p.session_id)
      AND (r.session_id IS NULL OR t.session_id=r.session_id)
      AND (r.runtime_run_id IS NULL OR t.id=r.runtime_run_id)
  `).all() as { firing_id: string; id: string; session_id: string; agent_id: string; user_id: number; organization_id: string }[];
  for (const row of tasks) {
    if (observedFirings.has(row.firing_id)) continue;
    const owner = db.select().from(users).where(and(eq(users.id, row.user_id), eq(users.status, 'active'))).get();
    if (!owner) continue;
    const user = { ...owner, __jwtPayload: { org_id: row.organization_id } };
    let task: PrivateTask;
    try {
      const service = row.id.startsWith('local-') ? new PrivateExecutionControlService() : new CloudLoopTaskService();
      task = service.taskProgress(user, row.agent_id, row.session_id, row.id);
    } catch { continue; }
    attached.add(row.firing_id);
    const active = ['queued', 'running', 'cancelling'].includes(task.state);
    db.update(scheduleRuns).set({
      sessionId: task.session_id, runtimeRunId: task.id,
      status: active ? 'running' : task.state as 'completed' | 'cancelled' | 'failed' | 'interrupted',
      resultText: (task.snapshot.final_text ?? task.snapshot.output).slice(0, 100_000) || db.select().from(scheduleRuns).where(eq(scheduleRuns.id,row.firing_id)).get()?.resultText || '',
      error: task.state === 'completed' ? null : task.error || db.select().from(scheduleRuns).where(eq(scheduleRuns.id,row.firing_id)).get()?.error || null, completedAt: active ? null : task.ended_at || new Date().toISOString(),
    }).where(and(eq(scheduleRuns.id, row.firing_id), inArray(scheduleRuns.status, ['running', 'interrupted']))).run();
  }
  return attached;
}

/** Restart recovery records uncertainty; it never replays a possibly side-effecting turn. */
export function recoverScheduleRuns(): void {
  reconcileRoomSchedules();
  const db = getDatabase(), attached = reconcilePrivateScheduleRuns();
  for (const execution of db.select().from(scheduleRuns).where(eq(scheduleRuns.status, 'running')).all()) {
    if (attached.has(execution.id) || execution.roomJobId) continue;
    const runtime = execution.runtimeRunId ? db.select().from(runs).where(and(eq(runs.organizationId, execution.organizationId), eq(runs.id, execution.runtimeRunId))).get() : null;
    const status = runtime?.state === 'completed' ? 'completed' : runtime?.state === 'cancelled' ? 'cancelled' : runtime?.state === 'failed' ? 'failed' : 'interrupted';
    const replies = runtime ? db.select({ role: sql<string>`${messages.role}`, content: messages.content }).from(messages)
      .where(and(eq(messages.organizationId, execution.organizationId), eq(messages.runId, runtime.id), sql`${messages.role} in ('assistant', 'finalAnswer')`))
      .orderBy(messages.id).all() : [];
    const recoveredText = (replies.filter(message => message.role === 'finalAnswer').at(-1)?.content ?? replies.map(message => message.content).join('\n')).slice(0, 100_000);
    db.update(scheduleRuns).set({ status, resultText: recoveredText || execution.resultText, completedAt: runtime?.endedAt || new Date().toISOString(), error: status === 'completed' ? null : '服务已重启，请核对本次执行结果；系统未自动重放任务。' }).where(eq(scheduleRuns.id, execution.id)).run();
  }
}

export interface AgentAutomationInput {
  organizationId: string;
  ownerUserId: number;
  agentId: string;
  roomId?: string | null;
  sessionId?: string | null;
  workspaceId?: string | null;
  name: string;
  description?: string | null;
  prompt: string;
  requestId?: string;
  consentId?: string | null;
  executionMode?: string | null;
}

/**
 * Executes one scheduled firing end-to-end:
 * resolve owner → mint token → locate or create the target session
 * (group room session, or the owner's private session) → submit one turn
 * and drain the stream so the run completes server-side.
 */
export async function fireSchedule(scheduleId: string, deps: FireDeps = {}): Promise<void> {
  const db = getDatabase();
  const row = db.select().from(schedules).where(eq(schedules.id, scheduleId)).get();
  if (!row || !row.enabled || !row.agentId) return;
  const executionId = db.transaction(() => enqueueScheduleRun(row, deps.triggerKey, new Date().toISOString()));
  if (executionId) await executeScheduleRun(row, executionId, deps);
}

function enqueueScheduleRun(row: Schedule, triggerKey: string | undefined, queuedAt: string) {
  const db = getDatabase(), id = randomUUID();
  const busy = db.select({ id: scheduleRuns.id }).from(scheduleRuns).where(and(eq(scheduleRuns.scheduleId, row.id), inArray(scheduleRuns.status, ['queued', 'running']))).get();
  const inserted = db.insert(scheduleRuns).values({
    id, organizationId: row.organizationId, scheduleId: row.id, triggerKey: triggerKey || `manual:${id}`,
    notificationMode:row.notificationMode,promptSnapshot:row.prompt||'',
    status: busy ? 'skipped' : 'queued', queuedAt, completedAt: busy ? queuedAt : null, error: busy ? '上一次执行仍在进行，本次已跳过。' : null,
  }).onConflictDoNothing().run();
  return inserted.changes && !busy ? id : null;
}

async function executeScheduleRun(row: Schedule, executionId: string, deps: FireDeps) {
  const db = getDatabase();
  if (!row.agentId) return;
  if (row.roomId) { enqueueRoomSchedule(row,executionId); return; }
  const claimed = db.update(scheduleRuns).set({ status: 'running', startedAt: new Date().toISOString() })
    .where(and(eq(scheduleRuns.id, executionId), eq(scheduleRuns.status, 'queued'))).run();
  if (!claimed.changes) return;
  observedFirings.add(executionId);
  const firing=db.select().from(scheduleRuns).where(eq(scheduleRuns.id,executionId)).get()!;
  try {
    const outcome = await runAgentAutomation({
      organizationId: row.organizationId, ownerUserId: row.userId, agentId: row.agentId,
      roomId: row.roomId, sessionId: row.sessionId, name: row.name, description: row.description,
      consentId:row.consentId,executionMode:row.executionMode,
      prompt: (firing.promptSnapshot ?? row.prompt ?? "").trim() || `定时任务「${row.name}」触发，请执行相应工作并汇报结果。`,
      requestId: `schedule:${executionId}`,
    }, { ...deps, onRunStarted: (sessionId, runId) => {
      db.update(scheduleRuns).set({ sessionId, runtimeRunId: runId }).where(eq(scheduleRuns.id, executionId)).run();
      deps.onRunStarted?.(sessionId, runId);
    } });
    db.update(scheduleRuns).set({ status: outcome.skipped ? 'skipped' : 'completed', sessionId: outcome.sessionId || null, runtimeRunId: outcome.runId || null, resultText: outcome.text || (firing.notificationMode==='changes'?db.select().from(scheduleRuns).where(eq(scheduleRuns.id,executionId)).get()?.resultText:'') || '', error: outcome.skipped === 'owner_inactive' ? '创建者账号已停用，本次未执行。' : outcome.skipped || (firing.notificationMode==='changes'?db.select().from(scheduleRuns).where(eq(scheduleRuns.id,executionId)).get()?.error:null) || null, completedAt: new Date().toISOString() }).where(eq(scheduleRuns.id, executionId)).run();
    if (outcome.skipped) audit(row, "schedule.skipped", { reason: outcome.skipped });
    else audit(row, "schedule.fired", { session_id: outcome.sessionId, runtime_run_id: outcome.runId, room_id: row.roomId || null });
  } catch (error) {
    db.update(scheduleRuns).set({ status: error instanceof AutomationRunError ? error.status : 'failed', ...(error instanceof AutomationRunError ? { runtimeRunId: error.runId, resultText: error.text } : {}), error: error instanceof AutomationRunError ? error.message.slice(0, 1000) : '本次执行未能启动，请检查智能体与目标会话配置。', completedAt: new Date().toISOString() }).where(eq(scheduleRuns.id, executionId)).run();
    audit(row, "schedule.failed", { reason: error instanceof Error ? error.message : String(error) });
    console.error(`[scheduleRunner] schedule ${row.name} (${row.id}) failed:`, error instanceof Error ? error.message : error);
  } finally {
    observedFirings.delete(executionId);
  }
}

/** Execute one durable automation through the normal authenticated submit path. */
export async function runAgentAutomation(input: AgentAutomationInput, deps: FireDeps = {}): Promise<{ sessionId?: string; runId?: string; text?: string; skipped?: string }> {
  const fetchImpl = deps.fetchImpl || fetch;
  const baseUrl = deps.baseUrl || loopbackBaseUrl();
  const owner = getDatabase().select().from(users).where(eq(users.id, input.ownerUserId)).get();
  if (!owner || owner.status !== "active") return { skipped: "owner_inactive" };
  const token = await signToken({
    sub: owner.username, uid: owner.publicId, org_id: input.organizationId,
    role: owner.role, token_use: "user",
  }, 10 * 60);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const api = async (path: string, init?: RequestInit): Promise<any> => {
    const method = init?.method || "GET";
    let response: Response;
    let text = "";
    try {
      response = await fetchImpl(`${baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(15_000), headers: { ...headers, ...(init?.headers || {}) } });
      text = await response.text();
      const data = text ? JSON.parse(text) : {};
      if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${data.detail || text}`);
      return data;
    } catch (error) {
      throw new Error(`${method} ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const session = await ensureSession(input, api);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FIRE_TIMEOUT_MS);
  const sessionPath = `/api/agents/${encodeURIComponent(input.agentId)}/sessions/${encodeURIComponent(session.id)}`;
  try {
    if (session.execution_kind === 'hub-loop' || session.execution_kind === 'hub-device') {
      const view: PrivateExecutionView = session.execution ?? await api(`${sessionPath}/execution`);
      if (input.consentId && (view.binding?.consent_id!==input.consentId || view.binding?.execution_mode!==input.executionMode)) throw new AutomationRunError('原执行授权已变化，请在原会话核对并重新创建计划。','failed');
      if (!view.binding?.enabled) throw new AutomationRunError('请在目标会话中选择并授权执行环境后再运行定时任务。', 'failed');
      const response = await fetchImpl(`${baseUrl}${sessionPath}/execution/tasks`, {
        method: 'POST', headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        body: JSON.stringify({ message: input.prompt, request_id: input.requestId ?? `routine:${randomUUID()}`, expected_consent_id: input.consentId ?? view.binding.consent_id }),
      }).catch(() => { throw new AutomationRunError('未收到任务提交回执，请到目标会话核对是否已经执行。', 'interrupted'); });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { detail?: unknown } | null;
        throw new AutomationRunError(typeof body?.detail === 'string' ? body.detail : '定时任务未能启动，请检查目标会话的执行环境。', response.status >= 500 ? 'interrupted' : 'failed');
      }
      const task = await response.json().catch(() => null) as PrivateTask | null;
      if (!task?.id || task.session_id !== session.id) throw new AutomationRunError('未收到有效任务回执，请到目标会话核对执行结果。', 'interrupted');
      deps.onRunStarted?.(session.id, task.id);
      const events = await fetchImpl(`${baseUrl}${sessionPath}/execution/tasks/${encodeURIComponent(task.id)}/events`, {
        headers, signal: controller.signal,
      }).catch(() => null);
      if (!events?.ok) throw new AutomationRunError('任务已提交，请到目标会话核对执行结果。', 'interrupted', task.id);
      return { sessionId: session.id, ...await readAutomationStream(events, undefined, task.id) };
    }
    const submit = await fetchImpl(`${baseUrl}${sessionPath}/submit`, {
      method: "POST", headers, signal: controller.signal,
      body: JSON.stringify({ message: input.prompt, workspace_id: session.workspace_id, timeout_seconds: 0 }),
    });
    if (!submit.ok) {
      const detail = await submit.text().catch(() => "");
      throw new Error(`submit → ${submit.status}: ${detail.slice(0, 300)}`);
    }
    const outcome = await readAutomationStream(submit, runId => deps.onRunStarted?.(session.id, runId));
    return { sessionId: session.id, ...outcome };
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

type ApiFn = (path: string, init?: RequestInit) => Promise<any>;
type AutomationSession = {
  id: string; workspace_id: string; room_id?: string | null; scope?: string;
  closed_at?: string | null; created_at?: string | null; work_delegation?: unknown;
  execution_kind?: string; execution?: PrivateExecutionView;
};

async function ensureSession(row: AgentAutomationInput, api: ApiFn): Promise<AutomationSession> {
  const agentPath = `/api/agents/${encodeURIComponent(row.agentId)}`;
  const list = await api(`${agentPath}/sessions`);
  const open = (list.items || []) as AutomationSession[];
  if (row.roomId) {
    const existing = open
      .filter((session) => session.scope === "group" && session.room_id === row.roomId && !session.closed_at)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
    if (existing) return existing;
    const rooms = await api("/api/hub/rooms");
    const room = (rooms.items || []).find((item: any) => item.id === row.roomId);
    if (!room) throw new Error(`目标群聊不存在：${row.roomId}`);
    const created = await api(`/api/agents/${encodeURIComponent(row.agentId)}/sessions`, {
      method: "POST",
      body: JSON.stringify({ workspace_id: room.workspace_id, room_id: row.roomId }),
    });
    return { id: created.system_session_id, workspace_id: created.workspace_id };
  }
  const unified = open.filter(session => session.scope === 'private' && !session.closed_at && !session.work_delegation
    && (session.execution_kind === 'hub-loop' || session.execution_kind === 'hub-device'))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  if (row.sessionId) {
    const session = unified.find(item => item.id === row.sessionId);
    if (!session) throw new AutomationRunError('此计划绑定的私人会话不可用，请在目标会话中新建计划。', 'failed');
    return session;
  }
  if (!row.workspaceId && unified.length) return unified[0]!;
  if (row.workspaceId) {
    for (const session of unified) {
      const execution: PrivateExecutionView = await api(`${agentPath}/sessions/${encodeURIComponent(session.id)}/execution`);
      if (execution.binding?.enabled && execution.binding.execution_target === 'cloud_sandbox'
        && execution.binding.workspace_ref === row.workspaceId) return { ...session, execution };
    }
    if (unified.length) throw new AutomationRunError('请为此智能体授权使用指定空间的云端执行环境。', 'failed');
  }
  const workspaces = await api("/api/hub/organizations/current/workspaces");
  const available = (workspaces.items || []) as Array<{ id: string; kind: string; relationship: string | null; status: string }>;
  const personal = row.workspaceId
    ? available.find((workspace) => workspace.id === row.workspaceId && workspace.status === "active")
    : available.find((workspace) => workspace.status === "active" && (workspace.relationship === "personal" || workspace.kind === "personal"));
  if (!personal) throw new Error("当前账号没有可用的个人 Workspace");
  const existing = open
    .filter((session) => session.scope !== "group" && !session.closed_at && !session.work_delegation && session.workspace_id === personal.id)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
  if (existing) return existing;
  const task = await api("/api/hub/tasks/self", {
    method: "POST",
    body: JSON.stringify({ workspace_id: personal.id, title: `定时任务：${row.name}`, description: row.description || row.prompt || "" }),
  });
  const created = await api(`/api/agents/${encodeURIComponent(row.agentId)}/sessions`, {
    method: "POST",
    body: JSON.stringify({ workspace_id: personal.id, task_id: task.id }),
  });
  return { id: created.system_session_id, workspace_id: created.workspace_id };
}

function audit(row: Schedule, type: string, payload: Record<string, unknown>): void {
  try {
    const db = getDatabase();
    const owner = db.select().from(users).where(eq(users.id, row.userId)).get();
    recordEvent(new HubDatabaseAdapter(db, row.organizationId), owner?.username || `user-${row.userId}`, "", type, "schedule", row.id, {
      schedule_name: row.name,
      cron_expression: row.cronExpression,
      agent_id: row.agentId,
      ...payload,
    });
  } catch (error) {
    console.error(`[scheduleRunner] audit ${type} failed:`, error);
  }
}
