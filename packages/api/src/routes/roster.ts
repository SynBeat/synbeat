/**
 * @synbeat/api — Roster Routes
 *
 * Workstation registration, heartbeat, token rotation, listing, unregistration.
 */

import { Hono } from 'hono'
import { getDatabase, workstations, agentEndpoints, memberships } from '@synbeat/core'
import { eq, and, asc, type SQL } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { requireUser, requireScope, organizationIdForUser } from '../middleware/auth.js'
import type { AuthUserRow } from '@synbeat/core'
import { signToken } from '../middleware/jwt.js'
import { wsHub } from '../ws/hub.js'
import { HttpError, nowIso, recordEvent, normalizedCapabilities } from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'

const router = new Hono()

// Constructed per call — a cached adapter would outlive database re-initialization.
function getAdapter(organizationId = ''): HubDatabaseAdapter {
  return new HubDatabaseAdapter(getDatabase(), organizationId || null)
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const WORKER_TOKEN_EXPIRE_MINUTES = 60 * 24 // 24 hours
const WS_ID_PATTERN = /^[A-Za-z0-9_.-]*$/
const MAX_CAPABILITIES = 64

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeCapabilities(values: unknown[]): string[] {
  const result: string[] = []
  for (const raw of values) {
    const value = String(raw).trim().toLowerCase()
    if (!value || value.length > 64 || result.includes(value)) continue
    result.push(value)
  }
  return result.slice(0, MAX_CAPABILITIES)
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

function isOnline(ws: {
  online: boolean | null
  lastHeartbeat: string | null
}): boolean {
  if (!ws.online || !ws.lastHeartbeat) return false
  const cutoff = Date.now() - getOfflineSeconds() * 1000
  return new Date(ws.lastHeartbeat).getTime() >= cutoff
}

function wsDict(w: any): Record<string, unknown> {
  return {
    device_id: w.publicId,
    workstation_id: w.workstationId,
    owner_user: w.ownerUser,
    owner_membership_id: w.ownerMembershipId,
    organization_id: w.organizationId,
    name: w.name || '',
    hostname: w.hostname || '',
    platform: w.platform || '',
    device_type: w.deviceType || 'desktop',
    app_version: w.appVersion || '',
    capabilities: parseCapabilities(w.capabilitiesJson),
    remote_dispatch_enabled: Boolean(w.remoteDispatchEnabled),
    approved: Boolean(w.approved),
    online: isOnline(w),
    last_heartbeat: w.lastHeartbeat || null,
  }
}

async function registrationDict(
  w: any,
  user: AuthUserRow,
  membershipId: string,
  organizationId: string,
): Promise<Record<string, unknown>> {
  const token = await signToken(
    {
      sub: user.username,
      uid: user.publicId,
      org_id: organizationId,
      membership_id: membershipId,
      token_use: 'worker',
      workstation_id: w.workstationId,
      ver: w.tokenVersion || 1,
      scopes: [
        'workstation:heartbeat',
        'agent:endpoint:write',
        'workspace:mount:write',
        'task:read',
        'task:execute',
        'file:task:read',
      ],
    },
    WORKER_TOKEN_EXPIRE_MINUTES * 60,
  )
  return {
    ...wsDict(w),
    worker_access_token: token,
    worker_token_type: 'bearer',
    worker_expires_in: WORKER_TOKEN_EXPIRE_MINUTES * 60,
  }
}

function ensureMembership(db: any, user: AuthUserRow): { id: string; organizationId: string } {
  const organizationId = organizationIdForUser(user)

  const existing = db.select().from(memberships)
    .where(and(
      eq(memberships.userId, user.id),
      eq(memberships.organizationId, organizationId),
      eq(memberships.status, 'active'),
    ))
    .get()

  if (existing) {
    return { id: existing.id, organizationId }
  }

  throw new HttpError(403, 'No active membership')
}

// ---------------------------------------------------------------------------
// POST /workstations — register
// ---------------------------------------------------------------------------

router.post('/workstations', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()

  const body = await c.req.json<{
    workstation_id?: string
    owner_user?: string
    name?: string
    hostname?: string
    platform?: string
    device_type?: string
    app_version?: string
    capabilities?: string[]
    remote_dispatch_enabled?: boolean
  }>()

  const owner = (body.owner_user || user.username || '').trim().toLowerCase()
  if (!owner) {
    return c.json({ detail: 'owner_user is required' }, 422)
  }
  if (owner !== user.username?.toLowerCase()) {
    return c.json({ detail: '只能注册自己的工位。' }, 403)
  }

  const membership = ensureMembership(db, user)

  let wsId = (body.workstation_id || '').trim()
  if (!wsId) {
    wsId = nanoid(12)
  } else if (!WS_ID_PATTERN.test(wsId)) {
    return c.json({ detail: 'Invalid workstation_id format' }, 422)
  }
  if ((user as any).token_use === 'worker' && (user as any).workstation_id !== wsId) {
    return c.json({ detail: 'Worker Token 与工位不匹配。' }, 403)
  }

  const capabilities = normalizeCapabilities(body.capabilities || [])
  const now = nowIso()

  // Check existing
  const existing = db.select().from(workstations)
    .where(eq(workstations.workstationId, wsId))
    .get()

  if (existing) {
    if (existing.ownerUser !== owner || (existing.ownerMembershipId && existing.ownerMembershipId !== membership.id)) {
      return c.json({ detail: '工位标识已被他人占用。' }, 409)
    }
    // Same owner re-registering — update
    db.update(workstations)
      .set({
        ownerMembershipId: membership.id,
        organizationId: membership.organizationId,
        name: (body.name || '').trim(),
        hostname: (body.hostname || '').trim(),
        platform: (body.platform || '').trim(),
        deviceType: (body.device_type || 'desktop').trim(),
        appVersion: (body.app_version || '').trim(),
        capabilitiesJson: JSON.stringify(capabilities),
        remoteDispatchEnabled: body.remote_dispatch_enabled ?? true,
        approved: true,
        online: true,
        lastHeartbeat: now,
      })
      .where(and(eq(workstations.workstationId, wsId), eq(workstations.organizationId, organizationId)))
      .run()

    const updated = db.select().from(workstations)
      .where(and(eq(workstations.workstationId, wsId), eq(workstations.organizationId, organizationId))).get()!
    return c.json(await registrationDict(updated, user, membership.id, membership.organizationId), 201)
  }

  // Create new
  const publicId = nanoid(16)
  db.insert(workstations).values({
    publicId,
    workstationId: wsId,
    ownerUser: owner,
    ownerMembershipId: membership.id,
    organizationId: membership.organizationId,
    name: (body.name || '').trim(),
    hostname: (body.hostname || '').trim(),
    platform: (body.platform || '').trim(),
    deviceType: (body.device_type || 'desktop').trim(),
    appVersion: (body.app_version || '').trim(),
    capabilitiesJson: JSON.stringify(capabilities),
    remoteDispatchEnabled: body.remote_dispatch_enabled ?? true,
    approved: true,
    online: true,
    lastHeartbeat: now,
  }).run()

  const created = db.select().from(workstations)
    .where(and(eq(workstations.workstationId, wsId), eq(workstations.organizationId, organizationId))).get()!

  recordEvent(getAdapter(organizationId), user.username, wsId, 'workstation.registered', 'workstation', wsId, {
    owner_user: owner,
    owner_membership_id: membership.id,
    hostname: body.hostname || '',
    capabilities,
  })

  return c.json(await registrationDict(created, user, membership.id, membership.organizationId), 201)
})

// ---------------------------------------------------------------------------
// POST /workstations/heartbeat
// ---------------------------------------------------------------------------

router.post('/workstations/heartbeat', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()

  const body = await c.req.json<{ workstation_id: string }>()
  if (!body.workstation_id) {
    return c.json({ detail: 'workstation_id is required' }, 422)
  }

  const ws = db.select().from(workstations)
    .where(and(eq(workstations.workstationId, body.workstation_id), eq(workstations.organizationId, organizationId)))
    .get()

  if (!ws) {
    return c.json({ detail: '工位不存在' }, 404)
  }

  if ((user as any).token_use === 'worker') {
    requireScope(user, 'workstation:heartbeat')
    if ((user as any).workstation_id !== body.workstation_id) {
      return c.json({ detail: 'Worker Token 与工位不匹配。' }, 403)
    }
  } else if (ws.ownerUser !== user.username) {
    return c.json({ detail: '非本人工位。' }, 403)
  }

  db.update(workstations)
    .set({ online: true, lastHeartbeat: nowIso() })
    .where(and(eq(workstations.workstationId, body.workstation_id), eq(workstations.organizationId, organizationId)))
    .run()

  const updated = db.select().from(workstations)
    .where(and(eq(workstations.workstationId, body.workstation_id), eq(workstations.organizationId, organizationId)))
    .get()!

  return c.json(wsDict(updated))
})

// ---------------------------------------------------------------------------
// POST /workstations/:id/rotate-token
// ---------------------------------------------------------------------------

router.post('/workstations/:id/rotate-token', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const workstationId = c.req.param('id')

  const ws = db.select().from(workstations)
    .where(and(eq(workstations.workstationId, workstationId), eq(workstations.organizationId, organizationId)))
    .get()

  if (!ws) {
    return c.json({ detail: '工位不存在' }, 404)
  }
  if (ws.ownerUser !== user.username) {
    return c.json({ detail: '非本人工位。' }, 403)
  }

  const membership = ensureMembership(db, user)

  db.update(workstations)
    .set({ tokenVersion: (ws.tokenVersion || 1) + 1 })
    .where(and(eq(workstations.workstationId, workstationId), eq(workstations.organizationId, organizationId)))
    .run()

  const updated = db.select().from(workstations)
    .where(and(eq(workstations.workstationId, workstationId), eq(workstations.organizationId, organizationId)))
    .get()!

  await wsHub.disconnectWorkstation(workstationId)

  return c.json(await registrationDict(updated, user, membership.id, membership.organizationId))
})

// ---------------------------------------------------------------------------
// GET /workstations — list
// ---------------------------------------------------------------------------

router.get('/workstations', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()

  const conditions: SQL[] = [eq(workstations.organizationId, organizationId)]
  if (user.role !== 'admin') {
    conditions.push(eq(workstations.ownerUser, user.username))
  }

  let query = db.select().from(workstations)
  if (conditions.length > 0) {
    query = query.where(and(...conditions)) as typeof query
  }

  const rows = query.orderBy(asc(workstations.createdAt)).all()
  return c.json({ items: rows.map(wsDict) })
})

// ---------------------------------------------------------------------------
// DELETE /workstations/:id — unregister
// ---------------------------------------------------------------------------

router.delete('/workstations/:id', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const workstationId = c.req.param('id')

  const ws = db.select().from(workstations)
    .where(and(eq(workstations.workstationId, workstationId), eq(workstations.organizationId, organizationId)))
    .get()

  if (!ws) {
    return c.json({ detail: '工位不存在' }, 404)
  }
  if (user.role !== 'admin' && ws.ownerUser !== user.username) {
    return c.json({ detail: '非本人工位。' }, 403)
  }

  db.update(workstations)
    .set({
      approved: false,
      online: false,
      tokenVersion: (ws.tokenVersion || 1) + 1,
    })
    .where(and(eq(workstations.workstationId, workstationId), eq(workstations.organizationId, organizationId)))
    .run()

  // Disable all agent endpoints on this workstation
  db.update(agentEndpoints)
    .set({ enabled: false })
    .where(and(eq(agentEndpoints.workstationId, workstationId), eq(agentEndpoints.organizationId, organizationId)))
    .run()

  recordEvent(getAdapter(organizationId), user.username, '', 'workstation.disabled', 'workstation', workstationId, {})

  await wsHub.disconnectWorkstation(workstationId)

  return c.json({ status: 'ok' })
})

export default router
