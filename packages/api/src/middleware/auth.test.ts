import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase, initDatabase, memberships, organizations, pipelineRuns, runs, sessions, users, workspaceMembers, workspaces, type AuthUserRow } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { authorizeWorkspace, requireRunPermission, requireRuntimeRunPermission, requireSessionPermission } from './auth.js'

const now = '2026-08-30T00:00:00.000Z'

describe('Runtime Workspace authorization', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
  })
  afterEach(() => closeDatabase())

  it('revokes Session and Runtime Run access when the creator leaves the Workspace', () => {
    const db = getDatabase()
    db.insert(organizations).values({ id: 'org-a', slug: 'org-a', name: 'Org A', createdAt: now }).run()
    db.insert(users).values({ publicId: 'alice', username: 'alice', email: 'alice@example.test', role: 'user', status: 'active', passwordHash: 'x', createdAt: now }).run()
    const user = db.select().from(users).where(eq(users.publicId, 'alice')).get()! as AuthUserRow
    Object.assign(user, { __jwtPayload: { org_id: 'org-a' } })
    db.insert(memberships).values({ id: 'membership-alice', organizationId: 'org-a', userId: user.id, role: 'member', status: 'active', createdAt: now }).run()
    db.insert(workspaces).values({ id: 'ws-a', organizationId: 'org-a', slug: 'ws-a', name: 'A', status: 'active', createdBy: 'owner', createdAt: now, updatedAt: now }).run()
    db.insert(workspaceMembers).values({ id: 'workspace-alice', organizationId: 'org-a', workspaceId: 'ws-a', userId: user.id, role: 'member', status: 'removed', createdBy: 'owner', createdAt: now, updatedAt: now }).run()
    db.insert(sessions).values({ id: 'session-a', organizationId: 'org-a', agentId: 'agent-a', userId: user.id, workspaceId: 'ws-a', createdAt: now }).run()
    db.insert(runs).values({ id: 'runtime-a', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'ws-a', state: 'running', startedAt: now }).run()

    expect(() => requireSessionPermission(user, { userId: user.id, workspaceId: 'ws-a' })).toThrowError(expect.objectContaining({ statusCode: 403 }))
    expect(() => requireRuntimeRunPermission(user, 'runtime-a')).toThrowError(expect.objectContaining({ statusCode: 403 }))

    db.update(workspaceMembers).set({ status: 'active' }).where(eq(workspaceMembers.id, 'workspace-alice')).run()
    expect(requireSessionPermission(user, { userId: user.id, workspaceId: 'ws-a' })).toMatchObject({ workspaceId: 'ws-a' })
    expect(requireRuntimeRunPermission(user, 'runtime-a')).toMatchObject({ id: 'runtime-a' })
  })

  it('lets a planned future station participant see the run before their task is activated', () => {
    const db = getDatabase()
    db.insert(organizations).values({ id: 'org-a', slug: 'org-a', name: 'Org A', createdAt: now }).run()
    db.insert(users).values({ publicId: 'test', username: 'test', email: 'test@example.test', role: 'user', status: 'active', passwordHash: 'x', createdAt: now }).run()
    const user = db.select().from(users).where(eq(users.publicId, 'test')).get()! as AuthUserRow
    Object.assign(user, { __jwtPayload: { org_id: 'org-a' } })
    db.insert(memberships).values({ id: 'membership-test', organizationId: 'org-a', userId: user.id, role: 'member', status: 'active', createdAt: now }).run()
    db.insert(workspaces).values({ id: 'ws-a', organizationId: 'org-a', slug: 'ws-a', name: 'A', status: 'active', createdBy: 'demo', createdAt: now, updatedAt: now }).run()
    db.insert(workspaceMembers).values({ id: 'workspace-test', organizationId: 'org-a', workspaceId: 'ws-a', userId: user.id, role: 'member', status: 'active', createdBy: 'demo', createdAt: now, updatedAt: now }).run()
    db.insert(pipelineRuns).values({ id: 'run-a', organizationId: 'org-a', workspaceId: 'ws-a', defId: 'def-a', defVersion: 1, name: 'Demo to test', creator: 'demo', status: 'running', snapshotJson: JSON.stringify({ stations: [{ id: 'future', type: 'human_task', actor_user: 'test' }], edges: [] }), runVersion: 1, variablesJson: '{}', createdAt: now, updatedAt: now }).run()

    expect(requireRunPermission(user, 'run-a')).toMatchObject({ id: 'run-a' })
  })

  it('does not grant organization administrators implicit access to another personal workspace', () => {
    const db = getDatabase()
    db.insert(organizations).values({ id: 'org-a', slug: 'org-a', name: 'Org A', createdAt: now }).run()
    db.insert(users).values([
      { publicId: 'alice', username: 'alice', email: 'alice@example.test', role: 'user', status: 'active', passwordHash: 'x', createdAt: now },
      { publicId: 'admin', username: 'admin', email: 'admin@example.test', role: 'admin', status: 'active', passwordHash: 'x', createdAt: now },
    ]).run()
    const alice = db.select().from(users).where(eq(users.publicId, 'alice')).get()!
    const administrator = db.select().from(users).where(eq(users.publicId, 'admin')).get()! as AuthUserRow
    Object.assign(administrator, { __jwtPayload: { org_id: 'org-a' } })
    db.insert(memberships).values([
      { id: 'membership-alice', organizationId: 'org-a', userId: alice.id, role: 'member', status: 'active', createdAt: now },
      { id: 'membership-admin', organizationId: 'org-a', userId: administrator.id, role: 'admin', status: 'active', createdAt: now },
    ]).run()
    db.insert(workspaces).values({ id: 'personal-alice', organizationId: 'org-a', slug: 'personal-alice', name: 'Alice', kind: 'personal', visibility: 'personal', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(workspaceMembers).values({ id: 'workspace-alice', organizationId: 'org-a', workspaceId: 'personal-alice', userId: alice.id, role: 'owner', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()

    expect(authorizeWorkspace(administrator, 'personal-alice')).toBeNull()
  })
  it('denies managed-workspace access to another owner’s device-private conversation', () => {
    const admin = { id: 2, username: 'admin' } as AuthUserRow
    const runtimeSessionJson = JSON.stringify({ metadata: { execution_location: 'hub-device' } })
    expect(() => requireSessionPermission(admin, { userId: 1, runtimeSessionJson })).toThrow('仅本人可用')
  })

})
