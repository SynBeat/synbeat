import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { closeDatabase, getDatabase, initDatabase, memberships, organizations, roomInvitations, teamContacts, teamRooms, users, workspaceMembers, workspaces, type AuthUserRow } from '@synbeat/core'
import { acceptRoomInvitation, createRoomInvitation, previewRoomInvitation, revokeRoomInvitation } from './roomInvitationService.js'

function actor(id: number, organization = 'invite-org') {
  return { ...getDatabase().select().from(users).where(eq(users.id, id)).get()!, __jwtPayload: { org_id: organization } } as AuthUserRow
}
beforeEach(() => {
  initDatabase(':memory:')
  const db = getDatabase(), now = new Date().toISOString()
  db.insert(organizations).values({ id: 'invite-org', slug: 'invite-org', name: '邀请测试' }).run()
  db.insert(users).values([1, 2, 3].map(id => ({ id, publicId: `invite-${id}`, username: `invite-${id}`, passwordHash: 'x', status: 'active' as const }))).run()
  db.insert(memberships).values([1, 2].map(id => ({ id: `member-${id}`, organizationId: 'invite-org', userId: id, role: id === 1 ? 'owner' as const : 'member' as const, status: 'active' as const }))).run()
  db.insert(workspaces).values({ id: 'invite-space', organizationId: 'invite-org', slug: 'invite-space', name: '群空间', kind: 'project', visibility: 'members', createdBy: 'invite-1', createdAt: now, updatedAt: now }).run()
  db.insert(workspaceMembers).values({ id: 'invite-owner', organizationId: 'invite-org', workspaceId: 'invite-space', userId: 1, role: 'owner', status: 'active', createdBy: 'invite-1', createdAt: now, updatedAt: now }).run()
  db.insert(teamRooms).values({ id: 'invite-room', organizationId: 'invite-org', workspaceId: 'invite-space', spaceMode: 'dedicated', conversationKind: 'collaboration', name: '测试群', createdByUserId: 1, createdBy: 'invite-1', createdAt: now, updatedAt: now }).run()
})
afterEach(() => closeDatabase())

describe('room invitations', () => {
  it('joins without a saved contact, reveals no transcript in preview, and consumes the token once', () => {
    const invite = createRoomInvitation(actor(1), 'invite-room')
    const preview = previewRoomInvitation(actor(2, 'other-context'), invite.code)
    expect(preview).toMatchObject({ room_name: '测试群', needs_organization_membership: false })
    expect(preview).not.toHaveProperty('messages')
    expect(getDatabase().select().from(workspaceMembers).all()).toHaveLength(1)
    expect(acceptRoomInvitation(actor(2), invite.code)).toMatchObject({ room_id: 'invite-room' })
    expect(getDatabase().select().from(teamContacts).all()).toHaveLength(0)
    expect(() => acceptRoomInvitation(actor(3), invite.code)).toThrow('已使用')
  })
  it('requires organization authority for combined invitations and adds both memberships atomically', () => {
    const invite = createRoomInvitation(actor(1), 'invite-room', true)
    expect(previewRoomInvitation(actor(3, 'personal-3'), invite.code).needs_organization_membership).toBe(true)
    acceptRoomInvitation(actor(3, 'personal-3'), invite.code)
    expect(getDatabase().select().from(memberships).where(eq(memberships.userId, 3)).get()).toMatchObject({ role: 'member', status: 'active' })
    expect(() => createRoomInvitation(actor(3), 'invite-room', true)).toThrow('管理员')
    expect(createRoomInvitation(actor(3), 'invite-room').code).toHaveLength(32)
  })
  it('rejects outsiders, expired and revoked tokens', () => {
    const invite = createRoomInvitation(actor(1), 'invite-room')
    expect(() => previewRoomInvitation(actor(3), invite.code)).toThrow('仅供本组织')
    revokeRoomInvitation(actor(1), 'invite-room', invite.id)
    expect(() => acceptRoomInvitation(actor(2), invite.code)).toThrow('撤销')
    const expired = createRoomInvitation(actor(1), 'invite-room')
    getDatabase().update(roomInvitations).set({ expiresAt: '2020-01-01' }).where(eq(roomInvitations.id, expired.id)).run()
    expect(() => acceptRoomInvitation(actor(2), expired.code)).toThrow('过期')
  })
  it('rechecks inviter membership and organization authority without partially admitting the recipient', () => {
    const invite = createRoomInvitation(actor(1), 'invite-room', true)
    getDatabase().update(memberships).set({ role: 'member' }).where(eq(memberships.userId, 1)).run()
    expect(() => acceptRoomInvitation(actor(3), invite.code)).toThrow('管理员')
    expect(getDatabase().select().from(memberships).where(eq(memberships.userId, 3)).get()).toBeUndefined()
    expect(getDatabase().select().from(roomInvitations).get()?.status).toBe('pending')
    getDatabase().update(memberships).set({ status: 'removed' }).where(eq(memberships.userId, 1)).run()
    expect(() => acceptRoomInvitation(actor(2), invite.code)).toThrow('资格')
  })
  it('preserves active roles and invalidates invitations when the room is archived', () => {
    const invite = createRoomInvitation(actor(1), 'invite-room')
    acceptRoomInvitation(actor(1), invite.code)
    expect(getDatabase().select().from(workspaceMembers).where(eq(workspaceMembers.userId, 1)).get()?.role).toBe('owner')
    const next = createRoomInvitation(actor(1), 'invite-room', true)
    getDatabase().update(teamRooms).set({ status: 'archived' }).where(eq(teamRooms.id, 'invite-room')).run()
    expect(() => acceptRoomInvitation(actor(3), next.code)).toThrow('活跃协作群')
    expect(getDatabase().select().from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, 'invite-space'), eq(workspaceMembers.userId, 3))).get()).toBeUndefined()
  })
})
