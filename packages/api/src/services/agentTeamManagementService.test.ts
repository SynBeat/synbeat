import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agents, closeDatabase, getDatabase, initDatabase, memberships, runs, sessions, teamRoomAgentJobs, teamRoomMembers, teamRoomMessages, teamRooms, users, workspaceMembers, workspaces } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { manageAgentTeam } from './agentTeamManagementService.js'

const at = new Date().toISOString()
const context = { organizationId: 'org', roomId: 'team', fromAgentId: 'chief', requesterUserId: 1, messageId: 'request', chainId: 'request', hop: 0 }
const create = { action: 'create' as const, name: 'Writer', instructions: 'Write concise drafts.' }
beforeEach(async () => {
  await initDatabase(':memory:')
  const db = getDatabase()
  db.insert(users).values({ id: 1, publicId: 'owner', username: 'owner', passwordHash: 'x', status: 'active', createdAt: at }).run()
  db.insert(memberships).values({ id: 'm', organizationId: 'org', userId: 1, role: 'member', status: 'active', createdAt: at }).run()
  db.insert(workspaces).values({ id: 'space', organizationId: 'org', slug: 'space', name: 'Space', createdBy: 'owner', createdAt: at, updatedAt: at }).run()
  db.insert(workspaceMembers).values({ id: 'owner-space', organizationId: 'org', workspaceId: 'space', userId: 1, role: 'owner', status: 'active', createdBy: 'owner', createdAt: at, updatedAt: at }).run()
  db.insert(teamRooms).values({ id: 'team', organizationId: 'org', workspaceId: 'space', name: 'Team', conversationKind: 'agent_team', stewardAgentId: 'chief', createdByUserId: 1, createdBy: 'owner', createdAt: at, updatedAt: at }).run()
  for (const id of ['chief', 'expert']) {
    db.insert(agents).values({ id, organizationId: 'org', name: id, harnessKind: 'pi', harnessConfigJson: '{}', llmModel: 'deepseek-chat', createdBy: 'owner', createdAt: at, updatedAt: at }).run()
    db.insert(teamRoomMembers).values({ id, organizationId: 'org', roomId: 'team', subjectType: 'agent', subjectId: id, role: 'member', addedByUserId: 1, addedBy: 'owner', joinedAt: at, updatedAt: at }).run()
  }
  db.insert(teamRoomAgentJobs).values({ id: 'job', organizationId: 'org', roomId: 'team', agentId: 'chief', messageId: 'request', chainId: 'request', hop: 0, status: 'running', requestedByUserId: 1, createdAt: at }).run()
})
afterEach(() => closeDatabase())

describe('team steward management', () => {
  it('creates an owner-owned persistent Agent, joins it atomically and records provenance without executing a job', async () => {
    expect(await manageAgentTeam(context, create)).toMatchObject({ ok: true, summary: expect.stringContaining('创建了') })
    const db = getDatabase()
    const writer = db.select().from(agents).where(eq(agents.name, 'Writer')).get()!
    expect(writer).toMatchObject({ createdBy: 'owner', harnessKind: 'pi', llmModel: 'deepseek-chat' })
    expect(JSON.parse(writer.harnessConfigJson || '{}')).toEqual({ systemPrompt: create.instructions, createdByTeamId: 'team', createdByAgentId: 'chief' })
    expect(db.select().from(teamRoomMembers).where(eq(teamRoomMembers.subjectId, writer.id)).get()).toMatchObject({ status: 'active' })
    const message = db.select().from(teamRoomMessages).get()!
    expect(JSON.parse(message.metadataJson)).toMatchObject({ event: 'member_joined', agent_id: writer.id, agent_created: true })
    expect(db.select().from(teamRoomAgentJobs).all()).toHaveLength(1)
    expect(await manageAgentTeam(context, create)).toMatchObject({ ok: true, summary: expect.stringContaining('未重复') })
    expect(db.select().from(teamRoomMessages).all()).toHaveLength(1)
    expect(db.select().from(agents).all()).toHaveLength(3)
  })

  it('refuses collaboration rooms, specialists, foreign owners, stale jobs and forged chains', async () => {
    for (const forged of [{ fromAgentId: 'expert' }, { requesterUserId: 2 }, { messageId: 'unknown' }, { chainId: 'forged' }, { hop: 1 }, { organizationId: 'other' }]) expect(await manageAgentTeam({ ...context, ...forged }, create)).toMatchObject({ ok: false })
    const db = getDatabase()
    db.update(teamRooms).set({ conversationKind: 'collaboration' }).run()
    expect(await manageAgentTeam(context, create)).toMatchObject({ ok: false })
    expect(db.select().from(agents).all()).toHaveLength(2)
    db.update(teamRooms).set({ conversationKind: 'agent_team' }).run()
    db.update(teamRoomAgentJobs).set({ status: 'completed' }).run()
    expect(await manageAgentTeam(context, create)).toMatchObject({ ok: false })
  })

  it('reuses existing Agents, allows reinviting and removes only group membership', async () => {
    await manageAgentTeam(context, create)
    const db = getDatabase()
    expect(await manageAgentTeam(context, { action: 'remove', name: 'Writer' })).toMatchObject({ ok: true })
    const writer = db.select().from(agents).where(eq(agents.name, 'Writer')).get()!
    expect(db.select().from(teamRoomMembers).where(eq(teamRoomMembers.subjectId, writer.id)).get()?.status).toBe('removed')
    expect(await manageAgentTeam(context, { action: 'invite', name: 'Writer' })).toMatchObject({ ok: true })
    expect(db.select().from(agents).all()).toHaveLength(3)
    expect(db.select().from(teamRoomMessages).all()).toHaveLength(3)
    expect(await manageAgentTeam(context, { action: 'remove', name: 'chief' })).toMatchObject({ ok: false })
  })

  it('does not change shared or busy members, but updates idle exclusive member instructions', async () => {
    await manageAgentTeam(context, create)
    const db = getDatabase()
    const writer = db.select().from(agents).where(eq(agents.name, 'Writer')).get()!
    const update = { action: 'update_member' as const, name: 'Writer', instructions: 'Write articles.' }
    expect(await manageAgentTeam(context, update)).toMatchObject({ ok: true })
    db.insert(sessions).values({ id: 'private-writer', organizationId: 'org', agentId: writer.id, workspaceId: 'space', scope: 'private', createdAt: at }).run()
    db.insert(runs).values({ id: 'private-run', organizationId: 'org', sessionId: 'private-writer', workspaceId: 'space', state: 'running', startedAt: at }).run()
    expect(await manageAgentTeam(context, update)).toMatchObject({ ok: false, error: expect.stringContaining('会话') })
    db.update(runs).set({ state: 'completed' }).run()
    db.insert(teamRoomMembers).values({ id: 'other-room', organizationId: 'org', roomId: 'other', subjectType: 'agent', subjectId: writer.id, role: 'member', addedByUserId: 1, addedBy: 'owner', joinedAt: at, updatedAt: at }).run()
    expect(await manageAgentTeam(context, update)).toMatchObject({ ok: false, error: expect.stringContaining('其他群') })
    expect(await manageAgentTeam(context, { action: 'update_member', name: 'chief', instructions: 'new' })).toMatchObject({ ok: false, error: expect.stringContaining('执行') })
  })

  it('enforces team size, validates arguments and does not accept credentials or permission fields', async () => {
    expect(await manageAgentTeam(context, { ...create, instructions: '' })).toMatchObject({ ok: false })
    expect(await manageAgentTeam(context, { action: 'update_team', name: 'New', description: {} } as any)).toMatchObject({ ok: false })
    expect(await manageAgentTeam(context, { ...create, apiKey: 'must-not-store', harness_kind: 'custom', capabilities: ['admin'] } as any)).toMatchObject({ ok: true })
    const writer = getDatabase().select().from(agents).where(eq(agents.name, 'Writer')).get()!
    expect(writer.harnessKind).toBe('pi')
    expect(writer.harnessConfigJson).not.toContain('must-not-store')
    expect(writer.capabilitiesJson).toBe('[]')
    expect(await manageAgentTeam(context, { action: 'update_team', name: 'Content', description: 'Write together' })).toMatchObject({ ok: true })
    expect(getDatabase().select().from(teamRooms).get()).toMatchObject({ name: 'Content', description: 'Write together' })
  })

  it('enforces eight members and rechecks revoked workspace access', async () => {
    for (let index = 0; index < 6; index++) expect(await manageAgentTeam(context, { ...create, name: `Writer${index}` })).toMatchObject({ ok: true })
    expect(await manageAgentTeam(context, create)).toMatchObject({ ok: false, error: expect.stringContaining('8') })
    getDatabase().update(workspaceMembers).set({ status: 'removed' }).run()
    expect(await manageAgentTeam(context, { action: 'list' })).toMatchObject({ ok: false })
  })

})
