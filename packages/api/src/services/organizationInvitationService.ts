import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { getDatabase, HttpError, memberships, organizationInvitations, organizations, users, type AuthUserRow } from '@synbeat/core'

const hash = (code: string) => createHash('sha256').update(code.trim()).digest('hex')

export function invitationManager(user: AuthUserRow, organizationId: string) {
  if (organizationId.startsWith('personal-')) throw new HttpError(403, '个人空间不能邀请成员或开放加入。')
  const member = getDatabase().select().from(memberships).where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, user.id), eq(memberships.status, 'active'))).get()
  if (!member || !['owner', 'admin'].includes(member.role)) throw new HttpError(403, '只有本组织的所有者或管理员可以邀请成员。')
  return member
}

export function createInvitation(user: AuthUserRow, organizationId: string, input: { username?: unknown; role?: unknown }) {
  const manager = invitationManager(user, organizationId)
  const username = typeof input.username === 'string' ? input.username.trim().toLowerCase() : ''
  if (username.length > 80) throw new HttpError(422, '用户名过长。')
  const role = input.role || 'member'
  if (!username && role !== 'member') throw new HttpError(403, '通用邀请码只能邀请普通成员。')
  if (!['member', 'admin'].includes(String(role)) || role === 'admin' && manager.role !== 'owner') throw new HttpError(403, '只有所有者可以邀请管理员。')
  const db = getDatabase()
  const target = username ? db.select().from(users).where(eq(users.username, username)).get() : undefined
  if (target && db.select().from(memberships).where(and(eq(memberships.userId, target.id), eq(memberships.organizationId, organizationId), eq(memberships.status, 'active'))).get()) throw new HttpError(409, '此账号已经是组织成员。')
  const code = randomBytes(24).toString('base64url')
  const row = { id: randomUUID(), organizationId, tokenHash: hash(code), username: username || null, role: role as 'member' | 'admin', invitedBy: user.id, status: 'pending' as const, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 7 * 86400000).toISOString() }
  db.insert(organizationInvitations).values(row).run()
  return { id: row.id, organization_id: organizationId, username: row.username, role, status: 'pending', code, expires_at: row.expiresAt }
}

export function resolveInvitation(input: { code?: string; id?: string }, username: string) {
  const db = getDatabase()
  const row = db.select().from(organizationInvitations).where(input.code ? eq(organizationInvitations.tokenHash, hash(input.code)) : eq(organizationInvitations.id, input.id || '')).get()
  // Invitation IDs are usable only by the explicitly named recipient.
  if (!row || (!input.code && row.username !== username) || (row.username && row.username !== username)) throw new HttpError(404, '邀请不存在，或不属于当前账号。')
  if (row.status !== 'pending' || Date.parse(row.expiresAt) <= Date.now()) throw new HttpError(409, '邀请已处理或已过期，请联系邀请人。')
  const inviter = db.select().from(users).where(eq(users.id, row.invitedBy)).get()
  const authority = db.select().from(memberships).where(and(eq(memberships.organizationId, row.organizationId), eq(memberships.userId, row.invitedBy), eq(memberships.status, 'active'))).get()
  if (!inviter || inviter.status !== 'active' || !authority || !['owner', 'admin'].includes(authority.role) || row.role === 'admin' && authority.role !== 'owner') throw new HttpError(409, '邀请人的管理权限已失效。')
  const org = db.select().from(organizations).where(eq(organizations.id, row.organizationId)).get()
  if (!org) throw new HttpError(404, '组织不存在。')
  return { row, org, inviter: inviter.username }
}

export function acceptInvitation(user: AuthUserRow, input: { code?: string; id?: string }) {
  return getDatabase().transaction(tx => {
    const { row } = resolveInvitation(input, user.username)
    const existing = tx.select().from(memberships).where(and(eq(memberships.organizationId, row.organizationId), eq(memberships.userId, user.id))).get()
    // A stale invite may never downgrade or promote an already active member.
    if (!existing || existing.status !== 'active') {
      if (existing) tx.update(memberships).set({ role: row.role, status: 'active' }).where(eq(memberships.id, existing.id)).run()
      else tx.insert(memberships).values({ id: randomUUID(), organizationId: row.organizationId, userId: user.id, role: row.role, status: 'active', createdAt: new Date().toISOString() }).run()
    }
    tx.update(organizationInvitations).set({ status: 'accepted', acceptedBy: user.id }).where(eq(organizationInvitations.id, row.id)).run()
    return { organization_id: row.organizationId }
  })
}
