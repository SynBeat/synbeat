import { scheduleView, scheduleTiming, withdrawQueuedSchedules } from '../services/scheduleToolService.js'
import { preservePrivateScheduleHistory } from '../services/privateScheduleService.js'
import { reconcileRoomSchedules } from '../services/roomScheduleService.js'
/**
 * @synbeat/api — Schedule Routes
 *
 * CRUD for cron schedules stored in the `schedules` table. Firing is handled
 * by scheduleRunner in the same hub process: it claims due rows with a CAS
 * update and executes the agent turn through the regular submit pipeline.
 */

import { Hono } from "hono";
import { and, eq, isNull, desc, inArray } from "drizzle-orm";
import { Cron } from "croner";
import { randomUUID } from "node:crypto";
import { getDatabase, schedules, scheduleRuns } from "@synbeat/core";
import { PrivateExecutionControlService } from '../services/privateExecutionControlService.js';
import { requireUser, organizationIdForUser, requireRoomPermission } from "../middleware/auth.js";
import { canUseAgent } from "./agents.js";
import { computeNextRun } from "../scheduleRunner.js";

const dict = scheduleView

/** Returns an error message for an invalid cron/timezone pair, or null. */
export function cronValidationError(cronExpression: string, timezone: string): string | null {
  try {
    new Cron(cronExpression, { timezone, paused: true });
  } catch (error) {
    return `无效的 cron 表达式：${error instanceof Error ? error.message : String(error)}`;
  }
  // croner silently ignores unknown timezone names; validate via Intl instead.
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return null;
  } catch {
    return `无效的时区：${timezone}`;
  }
}

function ownedSchedule(user: any, organizationId: string, id: string): typeof schedules.$inferSelect | undefined {
  return getDatabase().select().from(schedules).where(and(
    eq(schedules.id, id),
    eq(schedules.organizationId, organizationId),
    eq(schedules.userId, user.id),
  )).get();
}

/** Validates that the agent exists and belongs to the requesting user. */
function agentBindingError(db: any, user: any, agentId: string): string | null {
  if (!agentId) return null;
  const agent = db.getAgent(agentId);
  if (!agent || !canUseAgent(agent, user)) return "无权使用该智能体。";
  return null;
}

export function createScheduleRoutes(_db: any) {
  const router = new Hono();

  // ── GET / — List schedules for the current user ─────────────────────
  router.get("/", (c) => {
    const user = requireUser(c);
    reconcileRoomSchedules();
    const organizationId = organizationIdForUser(user);
    const roomId = c.req.query('room_id');
    const agentId = c.req.query('agent_id');
    if (roomId) {
      try { requireRoomPermission(user, roomId) } catch { return c.json({ detail: '无权访问该群聊。' }, 403) }
    }
    const rows = getDatabase().select().from(schedules).where(and(
      eq(schedules.organizationId, organizationId),
      roomId ? eq(schedules.roomId, roomId) : eq(schedules.userId, user.id),
      agentId ? eq(schedules.agentId, agentId) : undefined,
      agentId && !roomId ? isNull(schedules.roomId) : undefined,
    )).all().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return c.json({ items: rows.map(row => {
      const latest = getDatabase().select().from(scheduleRuns).where(and(eq(scheduleRuns.organizationId, organizationId), eq(scheduleRuns.scheduleId, row.id))).orderBy(desc(scheduleRuns.queuedAt), desc(scheduleRuns.id)).limit(1).get();
      return { ...dict(row), can_manage: row.userId === user.id, latest_run: latest ? { status: latest.status, queued_at: latest.queuedAt } : null };
    }) });
  });

  router.get('/:id/runs', (c) => {
    const user = requireUser(c), organizationId = organizationIdForUser(user);
    const row = getDatabase().select().from(schedules).where(and(eq(schedules.id, c.req.param('id')), eq(schedules.organizationId, organizationId))).get();
    if (!row) return c.json({ detail: 'Not found' }, 404);
    // A room-bound result is visible to room members; private results remain owner-only.
    if (row.roomId) {
      try { requireRoomPermission(user, row.roomId) } catch { return c.json({ detail: 'Not found' }, 404) }
    } else if (row.userId !== user.id) return c.json({ detail: 'Not found' }, 404);
    const items = getDatabase().select().from(scheduleRuns).where(and(eq(scheduleRuns.organizationId, organizationId), eq(scheduleRuns.scheduleId, row.id))).orderBy(desc(scheduleRuns.queuedAt), desc(scheduleRuns.id)).limit(30).all();
    return c.json({ items: items.map(run => ({ id: run.id, status: run.status, session_id: run.sessionId, runtime_run_id: run.runtimeRunId, result_text: run.resultText, error: run.error, queued_at: run.queuedAt, started_at: run.startedAt, completed_at: run.completedAt })) });
  });

  // ── POST / — Create schedule ────────────────────────────────────────
  router.post("/", async (c) => {
    const user = requireUser(c);
    reconcileRoomSchedules();
    const organizationId = organizationIdForUser(user);
    const body = (await c.req.json().catch(() => ({}))) as {
      name?: string; description?: string; cron_expression?: string;
      timezone?: string; agent_id?: string; room_id?: string; session_id?: string;
      prompt?: string; enabled?: boolean; expires_at?: string | null; notification_mode?: string;
    };
    const name = String(body.name || "").trim();
    const cronExpression = String(body.cron_expression || "").trim();
    const timezone = String(body.timezone || "UTC").trim() || "UTC";
    if (!name) return c.json({ detail: "Name required" }, 400);
    if (!cronExpression) return c.json({ detail: "Cron expression required" }, 400);
    const cronError = cronValidationError(cronExpression, timezone);
    if (cronError) return c.json({ detail: cronError }, 422);
    const agentId = String(body.agent_id || "").trim() || null;
    const agentError = agentBindingError(_db.forOrganization(organizationId), user, agentId || "");
    if (agentError) return c.json({ detail: agentError }, 403);
    const roomId = String(body.room_id || "").trim() || null;
    const sessionId = String(body.session_id || '').trim() || null;
    if (sessionId) {
      if (roomId || !agentId) return c.json({ detail: '请选择有效的私人会话。' }, 422);
      new PrivateExecutionControlService().session(user, agentId, sessionId);
    }
    if (roomId) {
      try { requireRoomPermission(user, roomId) } catch { return c.json({ detail: "无权访问该群聊。" }, 403) }
    }
    let timing;
    try { timing=scheduleTiming(cronExpression,timezone,body.expires_at??null,new Date(),false); } catch(error) { return c.json({detail:error instanceof Error?error.message:'定时设置无效。'},422); }
    if (body.notification_mode!==undefined && !['always','changes'].includes(body.notification_mode)) return c.json({detail:'通知策略无效。'},422);
    if (!roomId && body.notification_mode==='changes' && !sessionId) return c.json({detail:'静默巡检需要绑定具体的私人会话。'},422);
    const row = {
      id: randomUUID(),
      organizationId,
      userId: user.id,
      name,
      description: String(body.description || "").trim(),
      cronExpression,
      timezone,
      enabled: body.enabled !== false,
      agentId,
      roomId,
      sessionId,
      prompt: String(body.prompt || "").trim(),
      expiresAt:timing.expires, notificationMode:body.notification_mode||'always',
      lastRunAt: null as string | null,
      nextRunAt: null as string | null,
      createdAt: new Date().toISOString(),
    };
    if (row.enabled) row.nextRunAt = computeNextRun(cronExpression, timezone);
    getDatabase().insert(schedules).values(row).run();
    return c.json(dict(getDatabase().select().from(schedules).where(eq(schedules.id,row.id)).get()!), 201);
  });

  // ── PATCH /:id — Update schedule ────────────────────────────────────
  router.patch("/:id", async (c) => {
    const user = requireUser(c);
    reconcileRoomSchedules();
    const organizationId = organizationIdForUser(user);
    const existing = ownedSchedule(user, organizationId, c.req.param("id"));
    if (!existing) return c.json({ detail: "Not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      name?: string; description?: string; cron_expression?: string;
      timezone?: string; agent_id?: string; room_id?: string;
      prompt?: string; enabled?: boolean; expires_at?: string | null; notification_mode?: string;
    };
    if (existing.cancelledAt) return c.json({detail:'计划已取消，请新建计划。'},409);
    const patch: Partial<typeof schedules.$inferInsert> = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return c.json({ detail: "Name required" }, 400);
      patch.name = name;
    }
    if (body.description !== undefined) patch.description = String(body.description).trim();
    if (body.prompt !== undefined) patch.prompt = String(body.prompt).trim();
    if (body.cron_expression !== undefined) patch.cronExpression = String(body.cron_expression).trim();
    if (body.timezone !== undefined) patch.timezone = String(body.timezone).trim() || "UTC";
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
    if (body.agent_id !== undefined) {
      const agentId = String(body.agent_id || "").trim() || null;
      const agentError = agentBindingError(_db.forOrganization(organizationId), user, agentId || "");
      if (agentError) return c.json({ detail: agentError }, 403);
      patch.agentId = agentId;
    }
    if (body.room_id !== undefined) {
      const roomId = String(body.room_id || "").trim() || null;
      if (roomId) {
        try { requireRoomPermission(user, roomId) } catch { return c.json({ detail: "无权访问该群聊。" }, 403) }
      }
      patch.roomId = roomId;
    }
    const nextCron = patch.cronExpression ?? existing.cronExpression;
    if (existing.sessionId && (patch.roomId || (patch.agentId !== undefined && patch.agentId !== existing.agentId))) {
      return c.json({ detail: '此计划已绑定私人会话，请新建计划以使用其他会话。' }, 409);
    }
    if ((patch.agentId !== undefined && patch.agentId !== existing.agentId) || (patch.roomId !== undefined && patch.roomId !== existing.roomId)) {
      const recorded = getDatabase().select({ id: scheduleRuns.id }).from(scheduleRuns).where(eq(scheduleRuns.scheduleId, existing.id)).limit(1).get();
      if (recorded) return c.json({ detail: '已有运行记录的计划不能更换智能体或目标会话，请新建计划，以免旧结果出现在其他会话中。' }, 409);
    }
    const nextTimezone = patch.timezone ?? (existing.timezone || "UTC");
    const cronError = cronValidationError(nextCron, nextTimezone);
    if (cronError) return c.json({ detail: cronError }, 422);
    if (existing.createdByAgentId && (patch.agentId!==undefined && patch.agentId!==existing.agentId || patch.roomId!==undefined && patch.roomId!==existing.roomId)) return c.json({detail:'智能体安排的计划已绑定来源会话和执行者，请新建计划。'},409);
    if (body.notification_mode!==undefined) {
      if (!['always','changes'].includes(body.notification_mode) || !(patch.roomId??existing.roomId) && body.notification_mode==='changes' && !existing.sessionId) return c.json({detail:'通知策略无效或当前会话不支持。'},422);
      patch.notificationMode=body.notification_mode;
    }
    let timing;
    try { timing=scheduleTiming(nextCron,nextTimezone,body.expires_at===undefined?existing.expiresAt:body.expires_at,new Date(),Boolean(existing.createdByAgentId)); } catch(error) { return c.json({detail:error instanceof Error?error.message:'定时设置无效。'},422); }
    if (body.expires_at!==undefined) patch.expiresAt=timing.expires;
    const nextEnabled = patch.enabled ?? existing.enabled;
    if (patch.cronExpression !== undefined || patch.timezone !== undefined || patch.enabled !== undefined || body.expires_at !== undefined) {
      patch.nextRunAt = nextEnabled ? computeNextRun(nextCron, nextTimezone) : null;
    }
    getDatabase().update(schedules).set(patch).where(eq(schedules.id, existing.id)).run();
    if (patch.enabled===false) withdrawQueuedSchedules(existing.id);
    return c.json(dict({ ...existing, ...patch } as typeof schedules.$inferSelect));
  });

  // ── DELETE /:id — Delete schedule ───────────────────────────────────
  router.delete("/:id", (c) => {
    const user = requireUser(c);
    reconcileRoomSchedules();
    const organizationId = organizationIdForUser(user);
    const existing = ownedSchedule(user, organizationId, c.req.param("id"));
    if (!existing) return c.json({ detail: "Not found" }, 404);
    const db = getDatabase();
    const deleted = db.transaction(tx => {
      if (tx.select({ id: scheduleRuns.id }).from(scheduleRuns).where(and(eq(scheduleRuns.scheduleId, existing.id), inArray(scheduleRuns.status, ['queued', 'running']))).get()) return false;
      preservePrivateScheduleHistory(existing.id);
      tx.delete(scheduleRuns).where(eq(scheduleRuns.scheduleId, existing.id)).run();
      tx.delete(schedules).where(eq(schedules.id, existing.id)).run();
      return true;
    });
    if (!deleted) return c.json({ detail: '任务正在执行，请先暂停后续触发，待本次执行结束后再删除。' }, 409);
    return c.json({ deleted: existing.id });
  });

  // ── POST /:id/toggle — Enable/disable ───────────────────────────────
  router.post("/:id/toggle", (c) => {
    const user = requireUser(c);
    reconcileRoomSchedules();
    const organizationId = organizationIdForUser(user);
    const existing = ownedSchedule(user, organizationId, c.req.param("id"));
    if (!existing) return c.json({ detail: "Not found" }, 404);
    if (existing.cancelledAt) return c.json({detail:'计划已取消，请新建计划。'},409);
    if (!existing.enabled) { try { scheduleTiming(existing.cronExpression,existing.timezone||'UTC',existing.expiresAt,new Date(),Boolean(existing.createdByAgentId)); } catch(error) { return c.json({detail:error instanceof Error?error.message:'定时设置无效。'},422); } }
    const enabled = !existing.enabled;
    const nextRunAt = enabled ? computeNextRun(existing.cronExpression, existing.timezone || "UTC") : null;
    getDatabase().update(schedules).set({ enabled, nextRunAt }).where(eq(schedules.id, existing.id)).run();
    if (!enabled) withdrawQueuedSchedules(existing.id);
    return c.json(dict({ ...existing, enabled, nextRunAt }));
  });

  return router;
}
