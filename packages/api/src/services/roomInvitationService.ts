import { createHash, randomBytes } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { getDatabase, HttpError, memberships, newId, nowIso, organizations, roomInvitations, users, workspaceMembers, type AuthUserRow } from '@synbeat/core'
import { requireRoomPermission, requireWorkspacePermission } from '../middleware/auth.js'
import { invitationManager } from './organizationInvitationService.js'
import { appendRoomEvent } from './roomEventService.js'

function scopedUser(user: AuthUserRow, organizationId: string): AuthUserRow {
  const membership = getDatabase().select().from(memberships).where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, user.id), eq(memberships.status, 'active'))).get()
  if (!membership || user.status !== 'active') throw new HttpError(403, '组织成员资格已失效。')
  return { ...user, __jwtPayload: { org_id: organizationId }, __membership: membership } as AuthUserRow
}

function invitationAuthority(user: AuthUserRow, roomId: string) {
  const authorization = requireRoomPermission(user, roomId)
  const { room } = authorization
  if (room.status !== 'active' || room.conversationKind !== 'collaboration' || room.spaceMode !== 'dedicated') throw new HttpError(409, '邀请链接仅用于使用独立空间的活跃协作群。')
  requireWorkspacePermission(user, room.workspaceId, 'participate')
  return authorization
}

function publicInvitation(row: typeof roomInvitations.$inferSelect) {
  return { id: row.id, room_id: row.roomId, organization_id: row.organizationId, join_organization: row.joinOrganization,
    status: row.status === 'pending' && Date.parse(row.expiresAt) <= Date.now() ? 'expired' : row.status, expires_at: row.expiresAt }
}

export function createRoomInvitation(user: AuthUserRow, roomId: string, joinOrganization = false) {
  const { organizationId } = invitationAuthority(user, roomId)
  if (organizationId.startsWith('personal-')) throw new HttpError(403, '请在组织中创建协作群后邀请同事。')
  if (joinOrganization) invitationManager(user, organizationId)
  const code = randomBytes(24).toString('base64url')
  const row = { id: newId(), organizationId, roomId, tokenHash: createHash('sha256').update(code).digest('hex'), joinOrganization,
    invitedBy: user.id, status: 'pending' as const, createdAt: nowIso(), expiresAt: new Date(Date.now() + 7 * 86400000).toISOString() }
  getDatabase().insert(roomInvitations).values(row).run()
  return { ...publicInvitation(row as typeof roomInvitations.$inferSelect), code }
}

export function listRoomInvitations(user: AuthUserRow, roomId: string) {
  const { organizationId, role } = invitationAuthority(user, roomId)
  let canInviteOrganization = false
  try { invitationManager(user, organizationId); canInviteOrganization = true } catch { /* room-only invitations remain available */ }
  const rows = getDatabase().select().from(roomInvitations).where(and(eq(roomInvitations.organizationId, organizationId), eq(roomInvitations.roomId, roomId))).all()
  return { can_invite_organization: canInviteOrganization, items: rows.filter(row => role !== 'member' || row.invitedBy === user.id).map(publicInvitation) }
}

export function revokeRoomInvitation(user: AuthUserRow, roomId: string, id: string) {
  const { organizationId, role } = invitationAuthority(user, roomId)
  const db = getDatabase()
  const row = db.select().from(roomInvitations).where(and(eq(roomInvitations.id, id), eq(roomInvitations.roomId, roomId), eq(roomInvitations.organizationId, organizationId))).get()
  if (!row || role === 'member' && row.invitedBy !== user.id) throw new HttpError(404, '邀请不存在。')
  db.update(roomInvitations).set({ status: 'revoked' }).where(and(eq(roomInvitations.id, row.id), eq(roomInvitations.status, 'pending'))).run()
}

function resolveRoomInvitation(user: AuthUserRow, input: unknown) {
  if (typeof input !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(input.trim())) throw new HttpError(422, '请输入有效的群邀请码。')
  const db = getDatabase(), code = input.trim()
  const row = db.select().from(roomInvitations).where(eq(roomInvitations.tokenHash, createHash('sha256').update(code).digest('hex'))).get()
  if (!row) throw new HttpError(404, '群邀请不存在。')
  if (row.status !== 'pending' || Date.parse(row.expiresAt) <= Date.now()) throw new HttpError(409, '邀请已使用、撤销或过期，请联系邀请人。')
  const inviter = db.select().from(users).where(eq(users.id, row.invitedBy)).get()
  if (!inviter) throw new HttpError(409, '邀请人已不可用。')
  const actor = scopedUser(inviter, row.organizationId)
  const { room } = invitationAuthority(actor, row.roomId)
  // Revoking organization invitation authority invalidates the entire combined invitation.
  if (row.joinOrganization) invitationManager(actor, row.organizationId)
  const member = db.select().from(memberships).where(and(eq(memberships.organizationId, row.organizationId), eq(memberships.userId, user.id), eq(memberships.status, 'active'))).get()
  if (!member && !row.joinOrganization) throw new HttpError(403, '此邀请仅供本组织成员使用，请先加入组织。')
  const organization = db.select().from(organizations).where(eq(organizations.id, row.organizationId)).get()
  if (!organization || user.status !== 'active') throw new HttpError(403, '账号或组织不可用。')
  return { row, room, organization, inviter, member }
}

export function previewRoomInvitation(user: AuthUserRow, code: unknown) {
  const { row, room, organization, inviter, member } = resolveRoomInvitation(user, code)
  return { ...publicInvitation(row), room_name: room.name, organization_name: organization.name, invited_by: inviter.username, needs_organization_membership: !member,
    access_description: '加入后可查看本群历史消息、共享文件和工作成果；智能体、私人记忆与本机工具仍需分别授权。' }
}

export function acceptRoomInvitation(user: AuthUserRow, code: unknown) {
  return getDatabase().transaction(tx => {
    const { row, room, member } = resolveRoomInvitation(user, code)
    const claimed = tx.update(roomInvitations).set({ status: 'accepted', acceptedBy: user.id }).where(and(eq(roomInvitations.id, row.id), eq(roomInvitations.status, 'pending'))).run()
    if (claimed.changes !== 1) throw new HttpError(409, '邀请已被使用。')
    const now = nowIso()
    if (!member) {
      const previous = tx.select().from(memberships).where(and(eq(memberships.organizationId, row.organizationId), eq(memberships.userId, user.id))).get()
      if (previous) tx.update(memberships).set({ role: 'member', status: 'active' }).where(eq(memberships.id, previous.id)).run()
      else tx.insert(memberships).values({ id: newId(), organizationId: row.organizationId, userId: user.id, role: 'member', status: 'active', createdAt: now }).run()
    }
    const existing = tx.select().from(workspaceMembers).where(and(eq(workspaceMembers.organizationId, row.organizationId), eq(workspaceMembers.workspaceId, room.workspaceId), eq(workspaceMembers.userId, user.id))).get()
    if (existing?.status !== 'active') {
      if (existing) tx.update(workspaceMembers).set({ role: 'member', status: 'active', updatedAt: now }).where(eq(workspaceMembers.id, existing.id)).run()
      else tx.insert(workspaceMembers).values({ id: newId(), organizationId: row.organizationId, workspaceId: room.workspaceId, userId: user.id, role: 'member', status: 'active', createdBy: user.username, createdAt: now, updatedAt: now }).run()
      appendRoomEvent(tx, row.organizationId, room.id, user.username, `${user.username} 通过邀请加入群聊`, { event: 'member_joined', subject_type: 'user', subject_id: String(user.id) })
    }
    // Existing active members keep their role, including read-only membership.
    return { organization_id: row.organizationId, room_id: room.id, workspace_id: room.workspaceId }
  })
}
