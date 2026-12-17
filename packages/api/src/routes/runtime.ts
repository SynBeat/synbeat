/**
 * @synbeat/api — Runtime Routes
 *
 * Agent endpoint registration, heartbeat, listing, disable.
 */

import { Hono } from 'hono'
import { agents, agentCatalogUsages, getDatabase, agentEndpoints, workstations, workspaceMounts, memberships, sessions, runs as runtimeRuns, messages as runtimeMessages, tasks as pipelineTasks, pipelineRuns, events, organizationPolicies, runtimeAlerts, notifications, policyDecisions, eventOutbox, teamRoomReadCursors, teamRooms } from '@synbeat/core'
import { eq, and, asc, desc, gte, inArray, isNotNull, isNull, type SQL } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { requireRoomPermission, requireRuntimeResourcePermission, requireRuntimeRunPermission, requireUser, requireScope, requireWorkspacePermission, organizationIdForUser } from '../middleware/auth.js'
import { canUseAgent } from './agents.js'
import type { AuthUserRow } from '@synbeat/core'
import { HttpError, nowIso, recordEvent, normalizedCapabilities } from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { EventOutboxService } from '../services/eventOutboxService.js'
import { WorkerRuntimeEvidenceService, type WorkerEvidenceEvent } from '../services/workerRuntimeEvidenceService.js'

const router = new Hono()

// Constructed per call — a cached adapter would outlive database re-initialization.
function getAdapter(organizationId = ''): HubDatabaseAdapter {
  return new HubDatabaseAdapter(getDatabase(), organizationId || null)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeCapabilities(values: unknown[]): string[] {
  const result: string[] = []
  for (const raw of values) {
    const value = String(raw).trim().toLowerCase()
    if (value && value.length <= 64 && !result.includes(value)) {
      result.push(value)
    }
  }
  return result.slice(0, 64)
}

function parseCapabilities(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? normalizeCapabilities(parsed) : []
  } catch {
    return []
  }
}

function getOfflineSeconds(): number {
  try {
    return Math.max(5, parseInt(process.env.HUB_WORKSTATION_OFFLINE_SECONDS || '45', 10))
  } catch {
    return 45
  }
}

function endpointDict(endpoint: any, ws: any): Record<string, unknown> {
  const capabilities = parseCapabilities(endpoint.capabilitiesJson)
  const offlineSec = getOfflineSeconds()
  const cutoff = Date.now() - offlineSec * 1000

  const wsOnline = Boolean(
    ws?.online &&
    ws?.lastHeartbeat &&
    new Date(ws.lastHeartbeat).getTime() >= cutoff
  )
  const epOnline = Boolean(
    endpoint.lastSeen && new Date(endpoint.lastSeen).getTime() >= cutoff
  )

  return {
    agent_endpoint_id: endpoint.id,
    workstation_id: endpoint.workstationId,
    owner_membership_id: endpoint.ownerMembershipId,
    organization_id: endpoint.organizationId,
    local_agent_id: endpoint.localAgentId,
    name: endpoint.name || endpoint.localAgentId,
    kind: endpoint.kind,
    capabilities,
    enabled: Boolean(endpoint.enabled),
    online: wsOnline && epOnline,
    last_seen: endpoint.lastSeen || null,
  }
}

function ensureMembership(db: any, user: AuthUserRow): { id: string; organizationId: string; role: string } {
  const organizationId = organizationIdForUser(user)

  const existing = db.select().from(memberships)
    .where(and(
      eq(memberships.userId, user.id),
      eq(memberships.organizationId, organizationId),
      eq(memberships.status, 'active'),
    ))
    .get()

  if (existing) {
    return { id: existing.id, organizationId, role: existing.role }
  }

  throw new HttpError(403, 'No active membership')
}

function hostOnline(host: any): boolean {
  return Boolean(host?.online && host?.lastHeartbeat && new Date(host.lastHeartbeat).getTime() >= Date.now() - getOfflineSeconds() * 1000)
}

function mountDict(mount: any, host: any): Record<string, unknown> {
  const online = hostOnline(host) && mount.status === 'active' && Boolean(
    mount.lastSeen && new Date(mount.lastSeen).getTime() >= Date.now() - getOfflineSeconds() * 1000,
  )
  return {
    mount_id: mount.id,
    mount_key: mount.mountKey,
    workspace_id: mount.workspaceId,
    runtime_host_id: mount.workstationId,
    label: mount.label,
    kind: mount.kind,
    access_mode: mount.accessMode,
    capabilities: parseCapabilities(mount.capabilitiesJson),
    root_fingerprint: mount.rootFingerprint || null,
    status: mount.status,
    online,
    last_seen: mount.lastSeen || null,
  }
}

function hostDict(host: any, mounts: any[], endpointCount: number, activeTaskCount: number, includePrivate: boolean): Record<string, unknown> {
  return {
    runtime_host_id: host.workstationId,
    device_id: host.publicId,
    owner_user: host.ownerUser,
    name: host.name || host.workstationId,
    hostname: includePrivate ? (host.hostname || '') : null,
    platform: host.platform || '',
    device_type: host.deviceType || 'desktop',
    app_version: host.appVersion || '',
    capabilities: parseCapabilities(host.capabilitiesJson),
    remote_dispatch_enabled: Boolean(host.remoteDispatchEnabled),
    approved: Boolean(host.approved),
    online: hostOnline(host),
    last_heartbeat: host.lastHeartbeat || null,
    agent_endpoint_count: endpointCount,
    active_task_count: activeTaskCount,
    mounts: mounts.map((mount) => mountDict(mount, host)),
  }
}

type RuntimeAlertSignal = { code: string; severity: 'warning' | 'critical'; message: string }

function alertDict(alert: any): Record<string, unknown> {
  return {
    id: alert.id,
    code: alert.code,
    severity: alert.severity,
    message: alert.message,
    status: alert.status,
    first_seen_at: alert.firstSeenAt,
    last_seen_at: alert.lastSeenAt,
    acknowledged_by: alert.acknowledgedBy || null,
    acknowledged_at: alert.acknowledgedAt || null,
  }
}

function notificationDict(notification: any): Record<string, unknown> {
  let metadata: Record<string, unknown> = {}
  try { metadata = JSON.parse(notification.metadataJson || '{}') } catch { /* old rows */ }
  const channelTarget = String(metadata.channel_target || '')
  return {
    id: notification.id,
    kind: notification.kind,
    title: notification.title,
    body: notification.body,
    source_type: notification.sourceType,
    source_id: notification.sourceId,
    target_path: notification.sourceType === 'task'
      ? `/work?task_id=${encodeURIComponent(notification.sourceId)}`
      : notification.sourceType === 'work_item'
        ? `/work?item_id=${encodeURIComponent(notification.sourceId)}${notification.kind === 'work_item_message' ? `&view=channel${channelTarget ? `&channel_target=${encodeURIComponent(channelTarget)}` : ''}&notification=${encodeURIComponent(notification.id)}` : ''}`
        : notification.sourceType === 'workspace_invitation'
          ? '/workspaces'
          : notification.sourceType === 'runtime_alert'
            ? '/operations'
            : null,
    read_at: notification.readAt || null,
    created_at: notification.createdAt,
    metadata,
  }
}

function policyDecisionDict(decision: any): Record<string, unknown> {
  let checks: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(decision.checksJson || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) checks = parsed
  } catch { /* keep the decision readable even if legacy JSON is malformed */ }
  return {
    id: decision.id,
    workspace_id: decision.workspaceId || null,
    agent_id: decision.agentId,
    session_id: decision.sessionId || null,
    run_id: decision.runId || null,
    task_id: decision.taskId || null,
    decision: decision.decision,
    reason: decision.reason,
    policy_source: decision.policySource,
    checks,
    actor_user: decision.actorUser || '',
    created_at: decision.createdAt,
  }
}

function notifyRuntimeAlert(db: any, organizationId: string, alert: any): void {
  const recipients = db.select().from(memberships).where(and(
    eq(memberships.organizationId, organizationId),
    eq(memberships.status, 'active'),
    inArray(memberships.role, ['owner', 'admin']),
  )).all()
  for (const recipient of recipients) {
    db.insert(notifications).values({
      id: nanoid(16), organizationId, userId: recipient.userId, kind: 'runtime_alert',
      title: alert.severity === 'critical' ? 'Runtime 严重告警' : 'Runtime 告警',
      body: alert.message, sourceType: 'runtime_alert', sourceId: alert.id,
      readAt: null, createdAt: nowIso(),
    }).run()
  }
}

function syncRuntimeAlerts(db: any, organizationId: string, signals: RuntimeAlertSignal[]): any[] {
  const now = nowIso()
  const existing = db.select().from(runtimeAlerts).where(eq(runtimeAlerts.organizationId, organizationId)).all()
  const byFingerprint = new Map<string, any>(existing.map((alert: any) => [alert.fingerprint, alert] as [string, any]))
  const active = new Map<string, any>()

  for (const signal of signals) {
    const fingerprint = signal.code
    const current = byFingerprint.get(fingerprint)
    if (current) {
      const nextStatus = current.status === 'acknowledged' ? 'acknowledged' : 'open'
      db.update(runtimeAlerts).set({
        severity: signal.severity,
        message: signal.message,
        status: nextStatus,
        lastSeenAt: now,
        ...(nextStatus === 'open' ? { acknowledgedBy: null, acknowledgedAt: null } : {}),
      }).where(and(eq(runtimeAlerts.id, current.id), eq(runtimeAlerts.organizationId, organizationId))).run()
      const nextAlert = { ...current, severity: signal.severity, message: signal.message, status: nextStatus, lastSeenAt: now, ...(nextStatus === 'open' ? { acknowledgedBy: null, acknowledgedAt: null } : {}) }
      active.set(fingerprint, nextAlert)
      if (current.status === 'resolved') notifyRuntimeAlert(db, organizationId, nextAlert)
    } else {
      const row = {
        id: nanoid(16), organizationId, code: signal.code, severity: signal.severity, message: signal.message,
        status: 'open' as const, fingerprint, firstSeenAt: now, lastSeenAt: now,
        acknowledgedBy: null, acknowledgedAt: null,
      }
      db.insert(runtimeAlerts).values(row).run()
      active.set(fingerprint, row)
      notifyRuntimeAlert(db, organizationId, row)
    }
  }

  for (const alert of existing) {
    if (!active.has(alert.fingerprint) && alert.status !== 'resolved') {
      db.update(runtimeAlerts).set({ status: 'resolved', lastSeenAt: now }).where(and(eq(runtimeAlerts.id, alert.id), eq(runtimeAlerts.organizationId, organizationId))).run()
    }
  }
  return [...active.values()]
}

function currentRuntimeAlertSignals(db: any, organizationId: string): RuntimeAlertSignal[] {
  const rows = db.select().from(runtimeRuns).where(eq(runtimeRuns.organizationId, organizationId)).all()
  const running = rows.filter((row: any) => ['running', 'cancel_requested', 'cancel_failed'].includes(row.state))
  const recentCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const recentFailures = rows.filter((row: any) => ['failed', 'dead_letter'].includes(row.state) && row.startedAt >= recentCutoff).length
  const policy = db.select().from(organizationPolicies).where(eq(organizationPolicies.organizationId, organizationId)).get()
  const deniedEvents = db.select().from(events).where(and(
    eq(events.organizationId, organizationId),
    eq(events.action, 'runtime.policy_denied'),
    gte(events.ts, recentCutoff),
  )).limit(10).all()
  const signals: RuntimeAlertSignal[] = []
  const maxConcurrentRuns = policy?.maxConcurrentRuns ?? 0
  if (maxConcurrentRuns > 0 && running.length >= maxConcurrentRuns) signals.push({ code: 'concurrency_limit', severity: 'critical', message: '组织 Agent 并发已达到上限' })
  else if (maxConcurrentRuns > 0 && running.length >= Math.max(1, Math.floor(maxConcurrentRuns * 0.8))) signals.push({ code: 'concurrency_pressure', severity: 'warning', message: '组织 Agent 并发接近上限' })
  if (recentFailures >= 5) signals.push({ code: 'failure_spike', severity: 'warning', message: '近 24 小时 Agent 失败次数较高' })
  if (deniedEvents.length >= 3) signals.push({ code: 'policy_denials', severity: 'warning', message: '近期策略拒绝较集中，请检查 Agent 与 Workspace 配置' })
  return signals
}

// ---------------------------------------------------------------------------
// GET /overview — organization runtime control-plane summary
// ---------------------------------------------------------------------------

router.get('/overview', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  ensureMembership(db, user)
  const rows = db.select().from(runtimeRuns).where(eq(runtimeRuns.organizationId, organizationId)).all()
  const running = rows.filter((row: any) => ['running', 'cancel_requested', 'cancel_failed'].includes(row.state))
  const recentCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const recentFailures = rows.filter((row: any) => ['failed', 'dead_letter'].includes(row.state) && row.startedAt >= recentCutoff).length
  const recentStarts = rows.filter((row: any) => row.startedAt >= new Date(Date.now() - 60_000).toISOString()).length
  const workspaceCounts = new Map<string, number>()
  for (const row of running) {
    const key = row.workspaceId || '__organization__'
    workspaceCounts.set(key, (workspaceCounts.get(key) || 0) + 1)
  }
  const policy = db.select().from(organizationPolicies).where(eq(organizationPolicies.organizationId, organizationId)).get()
  const deniedEvents = db.select().from(events).where(and(
    eq(events.organizationId, organizationId),
    eq(events.action, 'runtime.policy_denied'),
    gte(events.ts, recentCutoff),
  )).orderBy(desc(events.id)).limit(10).all()
  const alerts = syncRuntimeAlerts(db, organizationId, currentRuntimeAlertSignals(db, organizationId))
  const maxConcurrentRuns = policy?.maxConcurrentRuns ?? 0
  return c.json({
    organization_id: organizationId,
    running_count: running.length,
    recent_failure_count: recentFailures,
    max_concurrent_runs: maxConcurrentRuns,
    max_run_seconds: policy?.maxRunSeconds ?? 86400,
    max_run_starts_per_minute: policy?.maxRunStartsPerMinute ?? 0,
    recent_starts_per_minute: recentStarts,
    alerts: alerts.map(alertDict),
    workspace_running: [...workspaceCounts.entries()].map(([workspace_id, count]) => ({ workspace_id: workspace_id === '__organization__' ? null : workspace_id, count })),
    recent_policy_denials: deniedEvents.map((event: any) => ({ id: event.id, ts: event.ts, actor_user: event.actorUser || '', object_type: event.objectType, object_id: event.objectId, payload: event.payloadJson || '' })),
  })
})

// ---------------------------------------------------------------------------
// GET /alerts — durable runtime alerts for operations and audit review
// ---------------------------------------------------------------------------

router.get('/alerts', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  ensureMembership(db, user)
  const alerts = syncRuntimeAlerts(db, organizationId, currentRuntimeAlertSignals(db, organizationId))
  const includeResolved = c.req.query('include_resolved') === 'true'
  const rows = db.select().from(runtimeAlerts).where(and(
    eq(runtimeAlerts.organizationId, organizationId),
    ...(includeResolved ? [] : [inArray(runtimeAlerts.status, ['open', 'acknowledged'])]),
  )).orderBy(desc(runtimeAlerts.lastSeenAt)).all()
  return c.json({ items: rows.map(alertDict), active_count: alerts.length })
})

// ---------------------------------------------------------------------------
// POST /alerts/:id/acknowledge — acknowledge one operational signal
// ---------------------------------------------------------------------------

router.post('/alerts/:id/acknowledge', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  ensureMembership(db, user)
  const alertId = c.req.param('id')
  const alert = db.select().from(runtimeAlerts).where(and(eq(runtimeAlerts.id, alertId), eq(runtimeAlerts.organizationId, organizationId))).get()
  if (!alert) return c.json({ detail: 'Runtime alert not found' }, 404)
  if (alert.status === 'resolved') return c.json({ detail: 'Resolved runtime alert cannot be acknowledged' }, 409)
  const acknowledgedAt = nowIso()
  db.update(runtimeAlerts).set({ status: 'acknowledged', acknowledgedBy: user.username, acknowledgedAt }).where(and(eq(runtimeAlerts.id, alertId), eq(runtimeAlerts.organizationId, organizationId))).run()
  recordEvent(getAdapter(organizationId), user.username, '', 'runtime.alert_acknowledged', 'runtime_alert', alertId, { code: alert.code, message: alert.message })
  const updated = db.select().from(runtimeAlerts).where(and(eq(runtimeAlerts.id, alertId), eq(runtimeAlerts.organizationId, organizationId))).get()
  return c.json(alertDict(updated))
})

// ---------------------------------------------------------------------------
// GET /notifications — user inbox, scoped to the current organization
// ---------------------------------------------------------------------------

router.get('/notifications', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  ensureMembership(db, user)
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit') || '30', 10) || 30))
  const unreadOnly = c.req.query('unread_only') === 'true'
  const ownerConditions = [eq(notifications.organizationId, organizationId), eq(notifications.userId, user.id), isNull(notifications.dismissedAt)]
  // Older room visits advanced the message cursor without consuming the
  // corresponding mention/announcement notifications. Repair those rows so
  // the bell reflects what the user has actually seen.
  const roomCursors = db.select().from(teamRoomReadCursors).where(and(
    eq(teamRoomReadCursors.organizationId, organizationId), eq(teamRoomReadCursors.userId, user.id),
  )).all()
  const readRoomAt = new Map(roomCursors.map((row) => [row.roomId, row.updatedAt]))
  const staleRoomNotices = db.select().from(notifications).where(and(...ownerConditions,
    inArray(notifications.kind, ['room_mention', 'room_announce']), isNull(notifications.readAt),
  )).all().filter((row) => row.sourceType === 'room' && (readRoomAt.get(row.sourceId) || '') >= row.createdAt)
  for (const row of staleRoomNotices) db.update(notifications).set({ readAt: readRoomAt.get(row.sourceId)! }).where(eq(notifications.id, row.id)).run()
  // Never hide unread notifications behind a total limit. `limit` controls
  // only the read-history tail; once an item is read, older history naturally
  // falls out of the menu without deleting its audit record.
  const unreadRows = db.select().from(notifications).where(and(...ownerConditions, isNull(notifications.readAt))).orderBy(desc(notifications.createdAt)).all()
  const readRows = unreadOnly ? [] : db.select().from(notifications).where(and(...ownerConditions, isNotNull(notifications.readAt))).orderBy(desc(notifications.createdAt)).limit(limit).all()
  const rows = [...unreadRows, ...readRows].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const unreadCount = unreadRows.length
  return c.json({ items: rows.map(notificationDict), unread_count: unreadCount })
})

// Preserve the record for producer deduplication while removing it from the inbox.
// Bulk clearing covers the entire inbox, including read history outside the GET limit.
router.post('/notifications/clear', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  ensureMembership(db, user)
  const body = await c.req.json().catch(() => null)
  if (body?.scope !== 'read' && body?.scope !== 'all') return c.json({ detail: 'scope must be read or all' }, 422)
  const conditions = [eq(notifications.organizationId, organizationId), eq(notifications.userId, user.id), isNull(notifications.dismissedAt)]
  if (body.scope === 'read') conditions.push(isNotNull(notifications.readAt))
  const rows = db.update(notifications).set({ dismissedAt: nowIso() }).where(and(...conditions)).returning({ id: notifications.id }).all()
  return c.json({ cleared_ids: rows.map(row => row.id) })
})

router.delete('/notifications/:id', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  ensureMembership(db, user)
  const rows = db.update(notifications).set({ dismissedAt: nowIso() }).where(and(
    eq(notifications.id, c.req.param('id')), eq(notifications.organizationId, organizationId), eq(notifications.userId, user.id),
  )).returning({ id: notifications.id }).all()
  if (!rows.length) return c.json({ detail: 'Notification not found' }, 404)
  return c.json({ cleared_ids: rows.map(row => row.id) })
})

// ---------------------------------------------------------------------------
// POST /notifications/:id/read — mark one inbox record read
// ---------------------------------------------------------------------------

router.post('/notifications/:id/read', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  ensureMembership(db, user)
  const notificationId = c.req.param('id')
  const notification = db.select().from(notifications).where(and(
    eq(notifications.id, notificationId), eq(notifications.organizationId, organizationId), eq(notifications.userId, user.id), isNull(notifications.dismissedAt),
  )).get()
  if (!notification) return c.json({ detail: 'Notification not found' }, 404)
  const readAt = notification.readAt || nowIso()
  db.update(notifications).set({ readAt }).where(and(
    eq(notifications.id, notificationId), eq(notifications.organizationId, organizationId), eq(notifications.userId, user.id),
  )).run()
  return c.json(notificationDict({ ...notification, readAt }))
})

// ---------------------------------------------------------------------------
// GET /policy-decisions — explainable Agent execution policy history
// ---------------------------------------------------------------------------

router.get('/policy-decisions', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  ensureMembership(db, user)
  const decision = c.req.query('decision')
  const workspaceId = c.req.query('workspace_id')
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit') || '30', 10) || 30))
  const conditions: SQL[] = [eq(policyDecisions.organizationId, organizationId)]
  if (decision && ['allow', 'deny'].includes(decision)) conditions.push(eq(policyDecisions.decision, decision as any))
  if (workspaceId) conditions.push(eq(policyDecisions.workspaceId, workspaceId))
  const rows = db.select().from(policyDecisions).where(and(...conditions)).orderBy(desc(policyDecisions.createdAt)).limit(limit).all()
  return c.json({ items: rows.map(policyDecisionDict) })
})

// ---------------------------------------------------------------------------
// GET /outbox — delivery queue health for operations
// ---------------------------------------------------------------------------

router.get('/outbox', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  ensureMembership(db, user)
  const status = c.req.query('status')
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit') || '20', 10) || 20))
  const conditions: SQL[] = [eq(eventOutbox.organizationId, organizationId)]
  if (status && ['pending', 'processing', 'delivered', 'failed', 'dead_letter'].includes(status)) conditions.push(eq(eventOutbox.status, status as any))
  const rows = db.select().from(eventOutbox).where(and(...conditions)).orderBy(desc(eventOutbox.createdAt)).limit(limit).all()
  const all = db.select().from(eventOutbox).where(eq(eventOutbox.organizationId, organizationId)).all()
  const counts = { pending: 0, processing: 0, delivered: 0, failed: 0, dead_letter: 0 }
  for (const row of all) counts[row.status as keyof typeof counts] = (counts[row.status as keyof typeof counts] || 0) + 1
  const dayCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const deliveredLastDay = all.filter((row: any) => row.status === 'delivered' && row.deliveredAt >= dayCutoff).length
  const failedLastDay = all.filter((row: any) => ['failed', 'dead_letter'].includes(row.status) && row.createdAt >= dayCutoff).length
  const pendingRows = all.filter((row: any) => ['pending', 'processing', 'failed'].includes(row.status)).sort((a: any, b: any) => String(a.createdAt).localeCompare(String(b.createdAt)))
  const deliveryDelays = all
    .filter((row: any) => row.status === 'delivered' && row.deliveredAt >= dayCutoff && row.deliveredAt && row.createdAt)
    .map((row: any) => Math.max(0, new Date(row.deliveredAt).getTime() - new Date(row.createdAt).getTime()) / 1000)
    .sort((a: number, b: number) => a - b)
  const attemptedLastDay = deliveredLastDay + failedLastDay
  const processingRows = all.filter((row: any) => row.status === 'processing')
  const activeConsumers = [...new Set(processingRows
    .filter((row: any) => row.leaseOwner && row.leaseUntil && row.leaseUntil > new Date().toISOString())
    .map((row: any) => row.leaseOwner))]
  const staleProcessing = processingRows.filter((row: any) => !row.leaseUntil || row.leaseUntil <= new Date().toISOString()).length
  const p95Index = deliveryDelays.length === 0 ? -1 : Math.min(deliveryDelays.length - 1, Math.ceil(deliveryDelays.length * 0.95) - 1)
  return c.json({ counts, metrics: {
    delivered_last_24h: deliveredLastDay,
    failed_last_24h: failedLastDay,
    success_rate_24h: attemptedLastDay === 0 ? null : deliveredLastDay / attemptedLastDay,
    avg_delivery_delay_seconds: deliveryDelays.length === 0 ? null : deliveryDelays.reduce((sum, value) => sum + value, 0) / deliveryDelays.length,
    p95_delivery_delay_seconds: p95Index < 0 ? null : deliveryDelays[p95Index],
    oldest_pending_at: pendingRows[0]?.createdAt || null,
    active_consumers: activeConsumers.length,
    stale_processing: staleProcessing,
  }, items: rows.map((row: any) => ({ id: row.id, action: row.action, object_type: row.objectType, object_id: row.objectId, status: row.status, attempts: row.attempts, available_at: row.availableAt, lease_until: row.leaseUntil || null, last_error: row.lastError || null, created_at: row.createdAt })) })
})

// ---------------------------------------------------------------------------
// POST /outbox/:id/requeue — manually recover a dead-letter event
// ---------------------------------------------------------------------------

router.post('/outbox/:id/requeue', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  ensureMembership(db, user)
  const membershipRole = (user as any).__membership?.role
  if (user.role !== 'admin' && membershipRole !== 'owner' && membershipRole !== 'admin') return c.json({ detail: '只有组织管理员可以重新入队。' }, 403)
  const outboxId = c.req.param('id')
  const row = db.select().from(eventOutbox).where(and(eq(eventOutbox.id, outboxId), eq(eventOutbox.organizationId, organizationId))).get()
  if (!row) return c.json({ detail: 'Outbox 记录不存在。' }, 404)
  if (!['failed', 'dead_letter'].includes(row.status)) return c.json({ detail: `当前状态 ${row.status} 不需要重新入队。` }, 409)
  const updated = new EventOutboxService(db).requeue(organizationId, outboxId)
  recordEvent(getAdapter(organizationId), user.username, '', 'runtime.outbox_requeued', 'event_outbox', outboxId, { action: row.action, object_type: row.objectType, object_id: row.objectId })
  return c.json({ id: updated?.id, status: updated?.status, attempts: updated?.attempts, available_at: updated?.availableAt })
})

// ---------------------------------------------------------------------------
// GET /runs — recent runtime queue for operations and audit review
// ---------------------------------------------------------------------------

export function resolveRuntimeRunIds(organizationId: string, id: string): string[] | null {
  const db = getDatabase()
  const direct = db.select({ id: runtimeRuns.id }).from(runtimeRuns).where(and(eq(runtimeRuns.organizationId, organizationId), eq(runtimeRuns.id, id))).get()
  if (direct) return [direct.id]
  const pipelineRun = db.select({ id: pipelineRuns.id }).from(pipelineRuns).where(and(eq(pipelineRuns.organizationId, organizationId), eq(pipelineRuns.id, id))).get()
  if (!pipelineRun) return null
  const taskRows = db.select({ id: pipelineTasks.id }).from(pipelineTasks).where(and(eq(pipelineTasks.organizationId, organizationId), eq(pipelineTasks.runId, id))).all()
  if (taskRows.length === 0) return []
  return db.select({ id: runtimeRuns.id }).from(runtimeRuns).where(and(
    eq(runtimeRuns.organizationId, organizationId),
    inArray(runtimeRuns.taskId, taskRows.map((row) => row.id)),
  )).orderBy(asc(runtimeRuns.startedAt)).all().map((row) => row.id)
}

router.get('/runs/:id/catalog-usage', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const runId = c.req.param('id')
  requireRuntimeResourcePermission(user, runId)
  const runtimeRunIds = resolveRuntimeRunIds(organizationId, runId)
  if (runtimeRunIds === null) return c.json({ detail: 'Runtime Run 或流程实例不存在。' }, 404)
  if (runtimeRunIds.length === 0) return c.json({ run_id: runId, items: [] })
  const rows = db.select().from(agentCatalogUsages).where(and(
    eq(agentCatalogUsages.organizationId, organizationId),
    inArray(agentCatalogUsages.runId, runtimeRunIds),
  )).orderBy(asc(agentCatalogUsages.createdAt)).all()
  return c.json({ run_id: runId, items: rows.map((row: any) => ({ id: row.id, runtime_run_id: row.runId, session_id: row.sessionId, agent_id: row.agentId, workspace_id: row.workspaceId, catalog_item_id: row.itemId, version: row.version, usage_type: row.usageType, created_at: row.createdAt })) })
})

router.get('/runs/:id/tool-calls', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const runId = c.req.param('id')
  requireRuntimeResourcePermission(user, runId)
  const runtimeRunIds = resolveRuntimeRunIds(organizationId, runId)
  if (runtimeRunIds === null) return c.json({ detail: 'Runtime Run 或流程实例不存在。' }, 404)
  if (runtimeRunIds.length === 0) return c.json({ run_id: runId, items: [] })
  const rows = db.select().from(runtimeMessages).where(and(
    eq(runtimeMessages.organizationId, organizationId),
    inArray(runtimeMessages.runId, runtimeRunIds),
    inArray(runtimeMessages.role, ['toolCall', 'toolResult']),
  )).orderBy(asc(runtimeMessages.id)).all()
  return c.json({ run_id: runId, items: rows.map((row: any) => ({ id: row.id, runtime_run_id: row.runId, role: row.role, tool_name: row.toolName, tool_call_id: row.toolCallId, content: row.content, is_error: row.isError, created_at: row.createdAt })) })
})

router.get('/runs', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  ensureMembership(db, user)
  const status = c.req.query('status')
  const workspaceId = c.req.query('workspace_id')
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit') || '30', 10) || 30))
  const conditions: SQL[] = [eq(runtimeRuns.organizationId, organizationId)]
  if (status && ['running', 'completed', 'failed', 'cancel_requested', 'cancel_failed', 'cancelled', 'dead_letter'].includes(status)) conditions.push(eq(runtimeRuns.state, status as any))
  if (workspaceId) conditions.push(eq(runtimeRuns.workspaceId, workspaceId))
  const rows = db.select().from(runtimeRuns).where(and(...conditions)).orderBy(desc(runtimeRuns.startedAt)).limit(100).all()
    .filter((row) => { try { requireRuntimeRunPermission(user, row.id); return true } catch { return false } })
    .slice(0, limit)
  return c.json({ items: rows.map((row: any) => ({
    run_id: row.id,
    session_id: row.sessionId,
    agent_id: db.select({ agentId: sessions.agentId }).from(sessions).where(and(eq(sessions.id, row.sessionId), eq(sessions.organizationId, organizationId))).get()?.agentId || null,
    workspace_id: row.workspaceId || null,
    state: row.state,
    attempt: row.attempt ?? 1,
    task_id: row.taskId || null,
    failure_code: row.failureCode || null,
    failure_message: row.failureMessage || null,
    timeout_at: row.timeoutAt || null,
    started_at: row.startedAt,
    ended_at: row.endedAt || null,
  })) })
})

// ---------------------------------------------------------------------------
// Runtime Hosts — the public control-plane name for legacy workstations
// ---------------------------------------------------------------------------

router.get('/hosts', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const membership = ensureMembership(db, user)
  const workspaceId = String(c.req.query('workspace_id') || '').trim()
  if (workspaceId) requireWorkspacePermission(user, workspaceId, 'read')

  const allHosts = db.select().from(workstations).where(eq(workstations.organizationId, organizationId)).orderBy(asc(workstations.createdAt)).all()
  const allMounts = db.select().from(workspaceMounts).where(eq(workspaceMounts.organizationId, organizationId)).all()
  const allEndpoints = db.select().from(agentEndpoints).where(eq(agentEndpoints.organizationId, organizationId)).all()
  const activeTasks = db.select().from(pipelineTasks).where(eq(pipelineTasks.organizationId, organizationId)).all()
    .filter((task) => (task.status === 'claimed' || task.status === 'running') && task.claimedBy)
  const canSeeAll = user.role === 'admin' || membership.role === 'owner' || membership.role === 'admin'

  const hosts = allHosts.filter((host) => {
    if (workspaceId) return allMounts.some((mount) => mount.workstationId === host.workstationId && mount.workspaceId === workspaceId && mount.status !== 'revoked')
    return canSeeAll || host.ownerMembershipId === membership.id
  })
  return c.json({ items: hosts.map((host) => {
    const mounts = allMounts.filter((mount) => mount.workstationId === host.workstationId && mount.status !== 'revoked' && (!workspaceId || mount.workspaceId === workspaceId))
    return hostDict(
      host,
      mounts,
      allEndpoints.filter((endpoint) => endpoint.workstationId === host.workstationId && endpoint.enabled).length,
      activeTasks.filter((task) => task.claimedBy === host.workstationId).length,
      canSeeAll || host.ownerMembershipId === membership.id,
    )
  }) })
})

router.get('/hosts/:hostId/mounts', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const membership = ensureMembership(db, user)
  const hostId = c.req.param('hostId')
  const host = db.select().from(workstations).where(and(eq(workstations.organizationId, organizationId), eq(workstations.workstationId, hostId))).get()
  if (!host) throw new HttpError(404, 'Runtime Host 不存在。')
  const canSeeAll = user.role === 'admin' || membership.role === 'owner' || membership.role === 'admin'
  const rows = db.select().from(workspaceMounts).where(and(eq(workspaceMounts.organizationId, organizationId), eq(workspaceMounts.workstationId, hostId))).all()
    .filter((mount) => {
      if (canSeeAll || host.ownerMembershipId === membership.id) return true
      try { requireWorkspacePermission(user, mount.workspaceId, 'read'); return true } catch { return false }
    })
  return c.json({ runtime_host_id: hostId, items: rows.map((mount) => mountDict(mount, host)) })
})

// User-authenticated context probe before the trusted desktop opens a picker.
// A worker credential alone cannot establish private-chat directory consent.
router.get('/directory-context', (c) => {
  const user = requireUser(c)
  if ((user as any).token_use === 'worker') return c.json({ detail: 'User token required' }, 403)
  const kind = c.req.query('kind'), id = c.req.query('id'), workspaceId = c.req.query('workspace_id')
  const access = c.req.query('access') || 'write'
  if (!['room', 'agent'].includes(kind || '') || !id || id.length > 128 || !workspaceId || workspaceId.length > 128 || !['read', 'write'].includes(access)) return c.json({ detail: 'Invalid directory context' }, 422)
  if (kind === 'room') {
    const { room } = requireRoomPermission(user, id)
    if (room.workspaceId !== workspaceId) return c.json({ detail: 'Room workspace mismatch' }, 409)
  } else {
    const agent = getDatabase().select().from(agents).where(and(eq(agents.organizationId, organizationIdForUser(user)), eq(agents.id, id))).get()
    if (!agent || !canUseAgent(agent, user)) return c.json({ detail: 'Agent not found' }, 404)
  }
  requireWorkspacePermission(user, workspaceId, access as 'read' | 'write')
  return c.json({ context: { kind, id }, workspace_id: workspaceId })
})

router.post('/hosts/:hostId/mounts', async (c) => {
  const user = requireUser(c)
  if ((user as any).token_use !== 'worker') return c.json({ detail: 'Worker token required' }, 403)
  requireScope(user, 'workspace:mount:write')
  const organizationId = organizationIdForUser(user)
  const hostId = c.req.param('hostId')
  if ((user as any).workstation_id !== hostId) return c.json({ detail: 'Worker Token 与 Runtime Host 不匹配。' }, 403)
  const body = await c.req.json<{
    workspace_id?: string
    room_id?: string
    mount_key?: string
    label?: string
    kind?: 'local' | 'managed' | 'cache'
    access_mode?: 'read' | 'write'
    capabilities?: string[]
    root_fingerprint?: string
  }>()
  const roomId = String(body.room_id || '').trim()
  const room = roomId ? getDatabase().select().from(teamRooms).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId))).get() : null
  if (roomId && !room) return c.json({ detail: '群聊不存在。' }, 404)
  if (room && body.workspace_id && body.workspace_id !== room.workspaceId) return c.json({ detail: '群聊与 Workspace 不匹配。' }, 409)
  const workspaceId = String(room?.workspaceId || body.workspace_id || '').trim()
  const mountKey = String(body.mount_key || '').trim()
  if (!workspaceId) return c.json({ detail: 'workspace_id is required' }, 422)
  if (!mountKey || mountKey.length > 128 || !/^[A-Za-z0-9_.-]+$/.test(mountKey)) return c.json({ detail: 'mount_key 格式无效。' }, 422)
  const accessMode: 'read' | 'write' = body.access_mode === 'read' ? 'read' : 'write'
  requireWorkspacePermission(user, workspaceId, accessMode)
  const db = getDatabase()
  const membership = ensureMembership(db, user)
  const host = db.select().from(workstations).where(and(eq(workstations.organizationId, organizationId), eq(workstations.workstationId, hostId))).get()
  if (!host) throw new HttpError(404, 'Runtime Host 不存在。')
  const now = nowIso()
  const capabilities = normalizeCapabilities(body.capabilities || [])
  const fingerprint = String(body.root_fingerprint || '').trim().slice(0, 128) || null
  const existing = db.select().from(workspaceMounts).where(and(
    eq(workspaceMounts.organizationId, organizationId),
    eq(workspaceMounts.workstationId, hostId),
    eq(workspaceMounts.mountKey, mountKey),
  )).get()
  const values = {
    workspaceId,
    ownerMembershipId: membership.id,
    label: String(body.label || 'Workspace').trim().slice(0, 120) || 'Workspace',
    kind: body.kind === 'managed' || body.kind === 'cache' ? body.kind : 'local' as const,
    accessMode,
    capabilitiesJson: JSON.stringify(capabilities),
    rootFingerprint: fingerprint,
    status: 'active' as const,
    lastSeen: now,
    updatedAt: now,
  }
  const id = existing?.id || nanoid(16)
  db.transaction((tx) => {
    if (existing) tx.update(workspaceMounts).set(values).where(and(eq(workspaceMounts.id, existing.id), eq(workspaceMounts.organizationId, organizationId))).run()
    else tx.insert(workspaceMounts).values({ id, organizationId, workstationId: hostId, mountKey, createdAt: now, ...values }).run()
    recordEvent(getAdapter(organizationId), user.username, hostId, 'runtime_host.mount_registered', 'workspace_mount', id, {
      workspace_id: workspaceId,
      ...(roomId ? { room_id: roomId } : {}),
      mount_key: mountKey,
      kind: values.kind,
      access_mode: accessMode,
      root_fingerprint: fingerprint,
    }, tx)
  })
  const row = db.select().from(workspaceMounts).where(and(eq(workspaceMounts.id, id), eq(workspaceMounts.organizationId, organizationId))).get()!
  return c.json(mountDict(row, host), 201)
})

router.post('/hosts/:hostId/heartbeat', async (c) => {
  const user = requireUser(c)
  if ((user as any).token_use !== 'worker') return c.json({ detail: 'Worker token required' }, 403)
  requireScope(user, 'workstation:heartbeat')
  const organizationId = organizationIdForUser(user)
  const hostId = c.req.param('hostId')
  if ((user as any).workstation_id !== hostId) return c.json({ detail: 'Worker Token 与 Runtime Host 不匹配。' }, 403)
  const body = await c.req.json<{ mount_keys?: string[]; agent_endpoint_ids?: string[] }>()
    .catch(() => ({ mount_keys: [], agent_endpoint_ids: [] } as { mount_keys?: string[]; agent_endpoint_ids?: string[] }))
  const db = getDatabase()
  const host = db.select().from(workstations).where(and(eq(workstations.organizationId, organizationId), eq(workstations.workstationId, hostId))).get()
  if (!host) throw new HttpError(404, 'Runtime Host 不存在。')
  const now = nowIso()
  db.transaction((tx) => {
    tx.update(workstations).set({ online: true, lastHeartbeat: now }).where(and(eq(workstations.organizationId, organizationId), eq(workstations.workstationId, hostId))).run()
    const mountKeys: string[] = [...new Set((body.mount_keys || []).map((item: string) => String(item).trim()).filter(Boolean))].slice(0, 128)
    if (mountKeys.length) tx.update(workspaceMounts).set({ status: 'active', lastSeen: now, updatedAt: now }).where(and(eq(workspaceMounts.organizationId, organizationId), eq(workspaceMounts.workstationId, hostId), inArray(workspaceMounts.mountKey, mountKeys))).run()
    const endpointIds: string[] = [...new Set((body.agent_endpoint_ids || []).map((item: string) => String(item).trim()).filter(Boolean))].slice(0, 128)
    if (endpointIds.length) tx.update(agentEndpoints).set({ lastSeen: now, updatedAt: now }).where(and(eq(agentEndpoints.organizationId, organizationId), eq(agentEndpoints.workstationId, hostId), inArray(agentEndpoints.id, endpointIds))).run()
  })
  const mounts = db.select().from(workspaceMounts).where(and(eq(workspaceMounts.organizationId, organizationId), eq(workspaceMounts.workstationId, hostId), eq(workspaceMounts.status, 'active'))).all()
  return c.json({ runtime_host_id: hostId, online: true, last_heartbeat: now, mounts: mounts.map((mount) => mountDict(mount, { ...host, online: true, lastHeartbeat: now })) })
})

router.delete('/hosts/:hostId/mounts/:mountId', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const hostId = c.req.param('hostId')
  const mountId = c.req.param('mountId')
  const mount = db.select().from(workspaceMounts).where(and(eq(workspaceMounts.id, mountId), eq(workspaceMounts.organizationId, organizationId), eq(workspaceMounts.workstationId, hostId))).get()
  if (!mount) throw new HttpError(404, 'Workspace Mount 不存在。')
  const workerOwnsHost = (user as any).token_use === 'worker' && (user as any).workstation_id === hostId
  if (workerOwnsHost) requireScope(user, 'workspace:mount:write')
  else requireWorkspacePermission(user, mount.workspaceId, 'manage')
  const now = nowIso()
  db.transaction((tx) => {
    tx.update(workspaceMounts).set({ status: 'revoked', updatedAt: now }).where(and(eq(workspaceMounts.id, mountId), eq(workspaceMounts.organizationId, organizationId))).run()
    recordEvent(getAdapter(organizationId), user.username, workerOwnsHost ? hostId : '', 'runtime_host.mount_revoked', 'workspace_mount', mountId, { workspace_id: mount.workspaceId, mount_key: mount.mountKey }, tx)
  })
  return c.json({ ok: true })
})

// ---------------------------------------------------------------------------
// POST /worker-runs/:id/complete — persist autonomous Worker evidence
// ---------------------------------------------------------------------------

router.post('/worker-runs/:id/complete', async (c) => {
  const user = requireUser(c)
  if ((user as any).token_use !== 'worker') return c.json({ detail: 'Worker token required' }, 403)
  requireScope(user, 'task:execute')
  const organizationId = organizationIdForUser(user)
  const body = await c.req.json<{
    success?: boolean
    text?: string
    error?: string
    events?: WorkerEvidenceEvent[]
  }>().catch(() => ({} as { success?: boolean; text?: string; error?: string; events?: WorkerEvidenceEvent[] }))
  if (typeof body.success !== 'boolean') return c.json({ detail: 'success is required' }, 422)
  if (body.events && !Array.isArray(body.events)) return c.json({ detail: 'events must be an array' }, 422)
  const result = await new WorkerRuntimeEvidenceService().complete({
    organizationId,
    runtimeRunId: c.req.param('id'),
    workstationId: (user as any).workstation_id || '',
    actorUser: user.username,
    success: body.success,
    text: body.text,
    error: body.error,
    events: (body.events || []).slice(0, 1000),
  })
  if (!result) return c.json({ detail: 'Worker Runtime Run 不存在或不属于当前工位。' }, 404)
  return c.json(result)
})

// ---------------------------------------------------------------------------
// POST /agent-endpoints — register
// ---------------------------------------------------------------------------

router.post('/agent-endpoints', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()

  if ((user as any).token_use !== 'worker') {
    return c.json({ detail: 'Worker token required' }, 403)
  }
  requireScope(user, 'agent:endpoint:write')

  const body = await c.req.json<{
    local_agent_id: string
    name?: string
    kind?: string
    capabilities?: string[]
  }>()

  if (!body.local_agent_id || body.local_agent_id.length > 128) {
    return c.json({ detail: 'local_agent_id is required (max 128)' }, 422)
  }

  const workstationId = (user as any).workstation_id || ''
  const membership = ensureMembership(db, user)
  const capabilities = normalizeCapabilities(body.capabilities || [])
  const now = nowIso()

  // Find existing endpoint
  const existing = db.select().from(agentEndpoints)
    .where(and(
      eq(agentEndpoints.workstationId, workstationId),
      eq(agentEndpoints.organizationId, organizationId),
      eq(agentEndpoints.localAgentId, body.local_agent_id.trim()),
    ))
    .get()

  if (existing) {
    db.update(agentEndpoints)
      .set({
        name: (body.name || body.local_agent_id).trim(),
        kind: (body.kind || 'local').trim() as any,
        capabilitiesJson: JSON.stringify(capabilities),
        enabled: true,
        lastSeen: now,
        updatedAt: now,
      })
      .where(and(eq(agentEndpoints.id, existing.id), eq(agentEndpoints.organizationId, organizationId)))
      .run()

    const updated = db.select().from(agentEndpoints)
      .where(and(eq(agentEndpoints.id, existing.id), eq(agentEndpoints.organizationId, organizationId))).get()!
    const ws = db.select().from(workstations)
      .where(and(eq(workstations.workstationId, workstationId), eq(workstations.organizationId, organizationId))).get()

    recordEvent(getAdapter(organizationId), user.username, workstationId, 'agent_endpoint.registered', 'agent_endpoint', existing.id, {
      local_agent_id: updated.localAgentId,
      capabilities,
    })

    return c.json(endpointDict(updated, ws), 201)
  }

  // Create new
  const id = nanoid(16)
  db.insert(agentEndpoints).values({
    id,
    workstationId,
    ownerMembershipId: membership.id,
    organizationId: membership.organizationId,
    localAgentId: body.local_agent_id.trim(),
    name: (body.name || body.local_agent_id).trim(),
    kind: (body.kind || 'local').trim() as any,
    capabilitiesJson: JSON.stringify(capabilities),
    enabled: true,
    lastSeen: now,
  }).run()

  const created = db.select().from(agentEndpoints)
    .where(and(eq(agentEndpoints.id, id), eq(agentEndpoints.organizationId, organizationId))).get()!
  const ws = db.select().from(workstations)
    .where(and(eq(workstations.workstationId, workstationId), eq(workstations.organizationId, organizationId))).get()

  recordEvent(getAdapter(organizationId), user.username, workstationId, 'agent_endpoint.registered', 'agent_endpoint', id, {
    local_agent_id: created.localAgentId,
    capabilities,
  })

  return c.json(endpointDict(created, ws), 201)
})

// ---------------------------------------------------------------------------
// POST /agent-endpoints/:id/heartbeat
// ---------------------------------------------------------------------------

router.post('/agent-endpoints/:id/heartbeat', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const endpointId = c.req.param('id')

  if ((user as any).token_use !== 'worker') {
    return c.json({ detail: 'Worker token required' }, 403)
  }
  requireScope(user, 'agent:endpoint:write')

  const endpoint = db.select().from(agentEndpoints)
    .where(and(eq(agentEndpoints.id, endpointId), eq(agentEndpoints.organizationId, organizationId)))
    .get()

  if (!endpoint) {
    return c.json({ detail: 'Agent Endpoint 不存在。' }, 404)
  }
  if (endpoint.workstationId !== (user as any).workstation_id) {
    return c.json({ detail: 'Agent Endpoint 不属于本设备。' }, 403)
  }

  db.update(agentEndpoints)
    .set({ lastSeen: nowIso(), updatedAt: nowIso() })
    .where(and(eq(agentEndpoints.id, endpointId), eq(agentEndpoints.organizationId, organizationId)))
    .run()

  const updated = db.select().from(agentEndpoints)
    .where(and(eq(agentEndpoints.id, endpointId), eq(agentEndpoints.organizationId, organizationId))).get()!
  const ws = db.select().from(workstations)
    .where(and(eq(workstations.workstationId, endpoint.workstationId), eq(workstations.organizationId, organizationId)))
    .get()

  return c.json(endpointDict(updated, ws))
})

// ---------------------------------------------------------------------------
// GET /agent-endpoints — list
// ---------------------------------------------------------------------------

router.get('/agent-endpoints', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const workstationIdFilter = c.req.query('workstation_id')

  const membership = ensureMembership(db, user)

  // Build workstation filter conditions
  const wsConditions: SQL[] = [eq(workstations.organizationId, membership.organizationId)]
  if (user.role !== 'admin') {
    wsConditions.push(eq(workstations.ownerMembershipId, membership.id))
  }
  if (workstationIdFilter) {
    wsConditions.push(eq(workstations.workstationId, workstationIdFilter))
  }

  const wsRows = db.select().from(workstations)
    .where(and(...wsConditions))
    .all()

  if (wsRows.length === 0) {
    return c.json({ items: [] })
  }

  const wsIds = wsRows.map((w) => w.workstationId)
  const wsById = new Map(wsRows.map((w) => [w.workstationId, w]))

  const endpoints = db.select().from(agentEndpoints)
    .where(and(inArray(agentEndpoints.workstationId, wsIds), eq(agentEndpoints.organizationId, organizationId)))
    .orderBy(asc(agentEndpoints.createdAt))
    .all()

  return c.json({
    items: endpoints.map((ep) => endpointDict(ep, wsById.get(ep.workstationId))),
  })
})

// ---------------------------------------------------------------------------
// DELETE /agent-endpoints/:id — disable
// ---------------------------------------------------------------------------

router.delete('/agent-endpoints/:id', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const endpointId = c.req.param('id')

  const endpoint = db.select().from(agentEndpoints)
    .where(and(eq(agentEndpoints.id, endpointId), eq(agentEndpoints.organizationId, organizationId)))
    .get()

  if (!endpoint) {
    return c.json({ detail: 'Agent Endpoint 不存在。' }, 404)
  }

  const ws = db.select().from(workstations)
    .where(and(eq(workstations.workstationId, endpoint.workstationId), eq(workstations.organizationId, organizationId)))
    .get()

  if (!ws) {
    return c.json({ detail: '所属工位不存在。' }, 404)
  }

  // Authorization check
  if ((user as any).token_use === 'worker') {
    requireScope(user, 'agent:endpoint:write')
    if ((user as any).workstation_id !== endpoint.workstationId) {
      return c.json({ detail: '无权停用该 Agent Endpoint。' }, 403)
    }
  } else {
    const membership = ensureMembership(db, user)
    if (user.role !== 'admin' && membership.id !== endpoint.ownerMembershipId) {
      return c.json({ detail: '无权停用该 Agent Endpoint。' }, 403)
    }
  }

  db.update(agentEndpoints)
    .set({ enabled: false, updatedAt: nowIso() })
    .where(and(eq(agentEndpoints.id, endpointId), eq(agentEndpoints.organizationId, organizationId)))
    .run()

  recordEvent(
    getAdapter(organizationId),
    user.username,
    (user as any).token_use === 'worker' ? ((user as any).workstation_id || '') : '',
    'agent_endpoint.disabled',
    'agent_endpoint',
    endpointId,
    { membership_id: endpoint.ownerMembershipId },
  )

  return c.json({ status: 'ok' })
})

export default router
