import { requireRoomPermission, requireRunPermission, requireTaskPermission } from '../middleware/auth.js'
/**
 * @synbeat/api — WebSocket Hub
 *
 * Dual-channel push:
 * - /ws/tasks/:workstation_id — per-workstation (task updates)
 * - /ws/global — market/pipeline/roster changes (frontend subscription)
 */

import { WebSocket, WebSocketServer } from 'ws'
import type { IncomingMessage } from 'http'
import type { Server } from 'http'
import type { Socket } from 'net'
import { URL } from 'url'
import { getDatabase } from '@synbeat/core'
import { workstations, users, memberships } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { verifyToken } from '../middleware/jwt.js'

// ---------------------------------------------------------------------------
// WSHub — connection registry + broadcast
// ---------------------------------------------------------------------------

export class WSHub {
  private _byWs: Map<string, Set<WebSocket>> = new Map()
  private _byUser: Map<string, Set<WebSocket>> = new Map()
  private _global: Map<string, Set<WebSocket>> = new Map()

  private socketScopes = new WeakMap<WebSocket, string>()
  private globalUsers = new WeakMap<WebSocket, string>()

  // ---- Registration ----

  registerTask(ws: WebSocket, workstationId: string, user: string, organizationId?: string): void {
    if (organizationId) this.socketScopes.set(ws, organizationId)
    if (!this._byWs.has(workstationId)) this._byWs.set(workstationId, new Set())
    this._byWs.get(workstationId)!.add(ws)

    if (!this._byUser.has(user)) this._byUser.set(user, new Set())
    this._byUser.get(user)!.add(ws)
  }

  registerGlobal(ws: WebSocket, organizationId: string, userId?: string): void {
    if (!organizationId) return
    if (!this.socketScopes.has(ws)) this.socketScopes.set(ws, organizationId)
    if (!this._global.has(organizationId)) this._global.set(organizationId, new Set())
    this._global.get(organizationId)!.add(ws)
    if (userId) this.globalUsers.set(ws, userId)
  }

  unregister(ws: WebSocket): void {
    for (const bucket of this._byWs.values()) bucket.delete(ws)
    for (const bucket of this._byUser.values()) bucket.delete(ws)
    for (const [organizationId, bucket] of this._global.entries()) {
      bucket.delete(ws)
      if (bucket.size === 0) this._global.delete(organizationId)
    }
  }

  // ---- Push ----

  async pushTaskToUser(user: string, payload: Record<string, unknown>, organization?: string): Promise<void> {
    const sockets = this._byUser.get(user)
    if (!sockets) return
    for (const ws of [...sockets]) {
      if (organization && this.socketScopes.get(ws) !== organization) continue
      await safeSend(ws, payload)
    }
  }

  async pushTaskToWorkstation(workstationId: string, payload: Record<string, unknown>): Promise<void> {
    const sockets = this._byWs.get(workstationId)
    if (!sockets) return
    for (const ws of [...sockets]) {
      await safeSend(ws, payload)
    }
  }

  async broadcastGlobal(organizationId: string, payload: Record<string, unknown>): Promise<void> {
    const sockets = this._global.get(organizationId)
    if (!sockets) return
    for (const ws of [...sockets]) {
      if (payload.room_id || payload.task_id || payload.run_id) {
        const uid = this.globalUsers.get(ws)
        const viewer = uid && getDatabase().select().from(users).where(eq(users.publicId, uid)).get()
        if (!viewer) continue
        Object.assign(viewer, { __jwtPayload: { org_id:organizationId } })
        try {
          if (payload.room_id) requireRoomPermission(viewer, String(payload.room_id))
          else if (payload.task_id) requireTaskPermission(viewer, String(payload.task_id))
          else requireRunPermission(viewer, String(payload.run_id))
        } catch { continue }
      }
      await safeSend(ws, { ...payload, organization_id:organizationId })
    }
  }

  async pushGlobalToUser(organizationId: string, userId: string, payload: Record<string, unknown>): Promise<void> {
    await Promise.all([...this._global.get(organizationId) || []]
      .filter(ws => this.globalUsers.get(ws) === userId).map(ws => safeSend(ws, { ...payload, organization_id:organizationId })))
  }

  subscribeOrganizationMember(organizationId: string, userId: string) {
    for (const sockets of this._global.values()) for (const ws of sockets) {
      if (this.globalUsers.get(ws) === userId) this.registerGlobal(ws, organizationId, userId)
    }
  }

  disconnectOrganizationMember(organizationId: string, userId: string, username?: string): void {
    for (const ws of username ? [...this._byUser.get(username) || []] : []) {
      if (this.socketScopes.get(ws) === organizationId) {
        try { ws.close(4403, 'Organization membership revoked') } finally { this.unregister(ws) }
      }
    }
    for (const ws of [...this._global.get(organizationId) || []]) {
      if (this.globalUsers.get(ws) !== userId) continue
      if (this.socketScopes.get(ws) !== organizationId) {
        this._global.get(organizationId)?.delete(ws)
        void safeSend(ws, { type:'team.organization.changed', organization_id:organizationId })
        continue
      }
      try { ws.close(4403, 'Organization membership revoked') } finally { this.unregister(ws) }
    }
  }

  async disconnectWorkstation(workstationId: string): Promise<void> {
    const sockets = this._byWs.get(workstationId)
    if (!sockets) return
    for (const ws of [...sockets]) {
      try {
        ws.close(4403, 'Worker credential rotated or revoked')
      } catch {
        // ignore
      } finally {
        this.unregister(ws)
      }
    }
  }
}

async function safeSend(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
  try {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload))
    }
  } catch {
    wsHub.unregister(ws)
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

export const wsHub = new WSHub()

/**
 * Publish a normalized task event to the organization stream and the most
 * specific recipients we know about. Route handlers call this after the
 * database write succeeds, so clients can treat the event as a refresh hint.
 */
export async function emitTaskEvent(
  organizationId: string,
  task: Record<string, any>,
  type: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const payload: Record<string, unknown> = {
    type,
    task_id: task.id,
    run_id: task.run_id ?? task.runId,
    station_id: task.station_id ?? task.stationId,
    status: task.status,
    round: task.round,
    message: task.message ?? '',
    ...extra,
  }
  await Promise.all([
    wsHub.broadcastGlobal(organizationId, payload),
    task.to_user ? wsHub.pushTaskToUser(String(task.to_user), payload, organizationId) : Promise.resolve(),
    task.claimed_by ? wsHub.pushTaskToWorkstation(String(task.claimed_by), payload) : Promise.resolve(),
  ])
}

/** Publish a run-level event to every client in the organization. */
export async function emitRunEvent(
  organizationId: string,
  run: Record<string, any>,
  type: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await wsHub.broadcastGlobal(organizationId, {
    type,
    run_id: run.id,
    status: run.status,
    ...extra,
  })
}

// ---------------------------------------------------------------------------
// Token verification (lightweight, for WS upgrade)
// ---------------------------------------------------------------------------

async function verifyWsToken(token: string): Promise<Record<string, unknown> | null> {
  try {
    return await verifyToken(token)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// HTTP → WebSocket upgrade handler
// ---------------------------------------------------------------------------

export function setupWsRoutes(server: Server): void {
  const wss = new WebSocketServer({ noServer: true })

  server.on('upgrade', (request: IncomingMessage, socket: Socket, head: Buffer) => {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`)
    const path = url.pathname

    // Extract token from query param (browsers can't set WS headers)
    const token = url.searchParams.get('token') || ''

    // Route: /api/hub/ws/tasks/:workstation_id
    const taskMatch = path.match(/^\/api\/hub\/ws\/tasks\/([^/]+)$/)
    if (taskMatch) {
      const workstationId = taskMatch[1]
      handleWsUpgrade(wss, request, socket, head, token, 'task', workstationId)
      return
    }

    // Route: /api/hub/ws/global
    if (path === '/api/hub/ws/global') {
      handleWsUpgrade(wss, request, socket, head, token, 'global')
      return
    }

    socket.destroy()
  })

  wss.on('connection', (ws: WebSocket, _req: IncomingMessage, context: { mode: string; workstationId?: string; organizationId: string; user: { uid?: string } }) => {
    if (context.mode === 'task') {
      handleTaskConnection(ws, context.workstationId!, context.organizationId)
    } else {
      handleGlobalConnection(ws, context.organizationId, context.user.uid)
    }
  })
}

function handleWsUpgrade(
  wss: WebSocketServer,
  request: IncomingMessage,
  socket: Socket,
  head: Buffer,
  token: string,
  mode: string,
  workstationId?: string,
): void {
  verifyWsToken(token).then((payload) => {
    if (!payload) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }

    const organizationId = String(payload.org_id || '')
    const member = typeof payload.uid === 'string' && (mode !== 'global' || payload.token_use !== 'worker')
      ? getDatabase().select({ id: users.id }).from(users).innerJoin(memberships, eq(memberships.userId, users.id)).where(and(eq(users.publicId, payload.uid), eq(users.status, 'active'), eq(memberships.organizationId, organizationId), eq(memberships.status, 'active'))).get()
      : undefined
    if (!organizationId || !member) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }

    // Attach user payload for the connection handler
    const context = { user: payload, mode, workstationId, organizationId }

    wss.handleUpgrade(request, socket, head, (ws) => {
      ;(ws as any).__authContext = context
      wss.emit('connection', ws, request, context)
    })
  }).catch(() => {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
    socket.destroy()
  })
}

function handleTaskConnection(ws: WebSocket, workstationId: string, organizationId: string): Promise<void> {
  const context = (ws as any).__authContext as { user: Record<string, unknown>; organizationId: string }
  const user = context.user
  const username = user.sub as string
  const tokenUse = user.token_use as string | undefined

  // Verify workstation exists and is approved
  const db = getDatabase()
  const rows = db.select().from(workstations).where(eq(workstations.workstationId, workstationId)).all()
  const wsRow = rows[0]

  if (!wsRow || !wsRow.approved || wsRow.organizationId !== organizationId) {
    ws.close(4404, 'Workstation not found or not approved')
    return Promise.resolve()
  }

  // Ownership check
  if (tokenUse === 'worker') {
    const workerWsId = user.workstation_id as string
    if (workerWsId !== workstationId) {
      ws.close(4403, 'Workstation does not belong to user')
      return Promise.resolve()
    }
  } else {
    if (wsRow.ownerUser !== username) {
      ws.close(4403, 'Workstation does not belong to user')
      return Promise.resolve()
    }
  }

  wsHub.registerTask(ws, workstationId, username, organizationId)

  try {
    ws.send(JSON.stringify({ type: 'hello', workstationId }))
  } catch {
    wsHub.unregister(ws)
    return Promise.resolve()
  }

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(String(data))
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }))
      }
    } catch {
      // ignore malformed messages
    }
  })

  ws.on('close', () => wsHub.unregister(ws))
  ws.on('error', () => wsHub.unregister(ws))

  return Promise.resolve()
}

function handleGlobalConnection(ws: WebSocket, organizationId: string, userId?: string): Promise<void> {
  wsHub.registerGlobal(ws, organizationId, userId)
  if (userId) {
    const rows = getDatabase().select({id:memberships.organizationId}).from(memberships).innerJoin(users,eq(users.id,memberships.userId))
      .where(and(eq(users.publicId,userId),eq(memberships.status,'active'))).all()
    for (const row of rows) wsHub.registerGlobal(ws,row.id,userId)
  }

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(String(data))
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }))
      }
    } catch {
      // ignore
    }
  })

  ws.on('close', () => wsHub.unregister(ws))
  ws.on('error', () => wsHub.unregister(ws))

  return Promise.resolve()
}
