import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  closeDatabase,
  eventOutbox,
  getDatabase,
  initDatabase,
  memberships,
  organizations,
  teamDirectMessages,
  users,
  workspaceInvitations,
  workspaceMembers,
  workspacePolicies,
  workspaces,
  type AuthUserRow,
} from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { userFilesRoot, workspaceDir } from '../workspacePaths.js'
import {
  WorkspaceGovernanceError,
  WorkspaceGovernanceService,
  type WorkspaceGovernanceActor,
} from './workspaceGovernanceService.js'

const now = '2026-08-30T00:00:00.000Z'

function seedUser(publicId: string, username: string, organizationId: string, role: 'owner' | 'admin' | 'member'): AuthUserRow {
  const db = getDatabase()
  db.insert(users).values({ publicId, username, email: `${username}@example.test`, role: 'user', status: 'active', passwordHash: 'x', createdAt: now }).run()
  const user = db.select().from(users).where(eq(users.publicId, publicId)).get()!
  db.insert(memberships).values({ id: `membership-${publicId}`, organizationId, userId: user.id, role, status: 'active', createdAt: now }).run()
  return user as AuthUserRow
}

function actor(user: AuthUserRow, organizationId: string, organizationRole: string): WorkspaceGovernanceActor {
  return { user, organizationId, organizationRole }
}

describe('WorkspaceGovernanceService', () => {
  let fileRoot = ''
  beforeEach(async () => {
    await initDatabase(':memory:')
    getDatabase().insert(organizations).values([
      { id: 'org-a', slug: 'org-a', name: 'Org A', createdAt: now },
      { id: 'org-b', slug: 'org-b', name: 'Org B', createdAt: now },
    ]).run()
  })

  afterEach(() => {
    closeDatabase()
    if (fileRoot) rmSync(fileRoot, { recursive: true, force: true })
    fileRoot = ''
    delete process.env.SYNBEAT_WORKSPACE_DIR
  })

  it('stores new projects under their creator and personal files in the user root', () => {
    fileRoot = mkdtempSync(join(tmpdir(), 'synbeat-owned-project-'))
    process.env.SYNBEAT_WORKSPACE_DIR = fileRoot
    const owner = seedUser('owner-a', 'owner-a', 'org-a', 'owner')
    const service = new WorkspaceGovernanceService()
    const project = service.createWorkspace(actor(owner, 'org-a', 'owner'), { slug: 'research', name: 'Research' }) as { id: string }
    const organizationRoot = userFilesRoot('org-a', owner.publicId)
    expect(organizationRoot).not.toBe(userFilesRoot('org-b', owner.publicId))
    expect(workspaceDir(project.id)).toBe(join(organizationRoot, `项目-Research-${project.id.slice(0, 8)}`))

    const personal = service.ensurePersonalWorkspace(actor(owner, 'org-a', 'owner'))
    expect(workspaceDir(personal.id)).toBe(organizationRoot)
    writeFileSync(join(workspaceDir(personal.id), 'research.md'), 'saved research')
    expect(readFileSync(join(workspaceDir(personal.id), 'research.md'), 'utf8')).toBe('saved research')
    expect(existsSync(join(userFilesRoot('org-b', owner.publicId), 'research.md'))).toBe(false)
  })

  it('creates Workspace ownership and audit/outbox atomically and keeps personal Workspace idempotent', () => {
    const owner = seedUser('owner-a', 'owner-a', 'org-a', 'owner')
    const ownerActor = actor(owner, 'org-a', 'owner')
    const service = new WorkspaceGovernanceService()

    const created = service.createWorkspace(ownerActor, { slug: 'Finance Team', name: 'Finance Team' }) as { id: string; slug: string }
    expect(created.slug).toBe('finance-team')
    expect(getDatabase().select().from(workspaceMembers).where(and(
      eq(workspaceMembers.organizationId, 'org-a'),
      eq(workspaceMembers.workspaceId, created.id),
      eq(workspaceMembers.userId, owner.id),
    )).get()?.role).toBe('owner')
    expect(getDatabase().select().from(eventOutbox).where(and(
      eq(eventOutbox.organizationId, 'org-a'),
      eq(eventOutbox.action, 'workspace.created'),
    )).get()).toBeTruthy()
    expect(() => service.createWorkspace(ownerActor, { slug: 'finance-team', name: 'Duplicate' }))
      .toThrowError(expect.objectContaining({ status: 409 }))

    const first = service.ensurePersonalWorkspace(ownerActor)
    const second = service.ensurePersonalWorkspace(ownerActor)
    expect(second.id).toBe(first.id)
    expect(getDatabase().select().from(workspaces).where(and(
      eq(workspaces.organizationId, 'org-a'),
      eq(workspaces.slug, 'personal-owner-a'),
    )).all()).toHaveLength(1)
  })

  it('enforces tenant and role boundaries for policy and membership lifecycle', () => {
    const ownerA = seedUser('owner-a', 'owner-a', 'org-a', 'owner')
    const memberA = seedUser('member-a', 'member-a', 'org-a', 'member')
    const ownerB = seedUser('owner-b', 'owner-b', 'org-b', 'owner')
    const service = new WorkspaceGovernanceService()
    const ownerActor = actor(ownerA, 'org-a', 'owner')
    const memberActor = actor(memberA, 'org-a', 'member')
    const foreignActor = actor(ownerB, 'org-b', 'owner')
    const workspace = service.createWorkspace(ownerActor, { slug: 'alpha', name: 'Alpha' }) as { id: string }

    expect(() => service.getPolicy(foreignActor, workspace.id))
      .toThrowError(expect.objectContaining({ status: 404 }))
    expect(() => service.addMember(ownerActor, workspace.id, { user_id: ownerB.publicId, role: 'manager' }))
      .toThrowError(expect.objectContaining({ status: 404 }))

    service.addMember(ownerActor, workspace.id, { user_id: memberA.publicId, role: 'viewer' })
    expect(service.getPolicy(memberActor, workspace.id)).toMatchObject({ workspace_id: workspace.id })
    expect(() => service.updatePolicy(memberActor, workspace.id, { max_run_seconds: 3600 }))
      .toThrowError(WorkspaceGovernanceError)

    service.updateMemberRole(ownerActor, workspace.id, memberA.publicId, { role: 'manager' })
    expect(service.updatePolicy(memberActor, workspace.id, {
      allowed_capabilities: [' Files ', 'FILES', 'Network'],
      max_run_seconds: 999999,
    })).toMatchObject({ allowed_capabilities: ['files', 'files', 'network'], max_run_seconds: 86400 })
    expect(getDatabase().select().from(workspacePolicies).where(and(
      eq(workspacePolicies.organizationId, 'org-a'),
      eq(workspacePolicies.workspaceId, workspace.id),
    )).get()?.updatedBy).toBe('member-a')

    service.removeMember(ownerActor, workspace.id, memberA.publicId)
    expect(() => service.getPolicy(memberActor, workspace.id))
      .toThrowError(expect.objectContaining({ status: 403 }))
    expect(() => service.removeMember(ownerActor, workspace.id, ownerA.publicId))
      .toThrowError(expect.objectContaining({ status: 409 }))
  })

  it('isolates listing and membership operations per organization', () => {
    const ownerA = seedUser('owner-a', 'owner-a', 'org-a', 'owner')
    const memberA = seedUser('member-a', 'member-a', 'org-a', 'member')
    const ownerB = seedUser('owner-b', 'owner-b', 'org-b', 'owner')
    const service = new WorkspaceGovernanceService()
    const ownerActor = actor(ownerA, 'org-a', 'owner')
    const memberActor = actor(memberA, 'org-a', 'member')
    const foreignActor = actor(ownerB, 'org-b', 'owner')

    const alpha = service.createWorkspace(ownerActor, { slug: 'alpha', name: 'Alpha' }) as { id: string }
    service.createWorkspace(ownerActor, { slug: 'beta', name: 'Beta' })
    service.createWorkspace(foreignActor, { slug: 'omega', name: 'Omega' })

    // Listing is scoped to the caller's organization.
    const ownerSlugs = service.listWorkspaces(ownerActor).map((row) => String(row.slug))
    expect(ownerSlugs).toContain('alpha')
    expect(ownerSlugs).toContain('beta')
    expect(ownerSlugs).not.toContain('omega')
    const foreignSlugs = service.listWorkspaces(foreignActor).map((row) => String(row.slug))
    expect(foreignSlugs).toContain('omega')
    expect(foreignSlugs).not.toContain('alpha')

    // Organization members only see workspaces they belong to (plus personal).
    expect(service.listWorkspaces(memberActor).map((row) => String(row.slug)).some((slug) => slug === 'alpha' || slug === 'beta')).toBe(false)
    service.addMember(ownerActor, alpha.id, { user_id: memberA.publicId, role: 'viewer' })
    const memberSlugs = service.listWorkspaces(memberActor).map((row) => String(row.slug))
    expect(memberSlugs).toContain('alpha')
    expect(memberSlugs).not.toContain('beta')

    // Cross-organization membership operations are rejected before any write.
    expect(() => service.listMembers(foreignActor, alpha.id))
      .toThrowError(expect.objectContaining({ status: 404 }))
    expect(() => service.updateMemberRole(foreignActor, alpha.id, memberA.publicId, { role: 'manager' }))
      .toThrowError(expect.objectContaining({ status: 404 }))
    expect(() => service.removeMember(foreignActor, alpha.id, memberA.publicId))
      .toThrowError(expect.objectContaining({ status: 404 }))

    // Membership writes still publish audited outbox rows within the tenant.
    expect(getDatabase().select().from(eventOutbox).where(and(
      eq(eventOutbox.organizationId, 'org-a'),
      eq(eventOutbox.action, 'workspace.member_added'),
      eq(eventOutbox.objectId, alpha.id),
    )).get()).toBeTruthy()

    // A user active in two organizations gets one personal Workspace per organization.
    getDatabase().insert(memberships).values({ id: 'membership-owner-a-org-b', organizationId: 'org-b', userId: ownerA.id, role: 'admin', status: 'active', createdAt: now }).run()
    const personalA = service.ensurePersonalWorkspace(ownerActor) as { id: string; slug: string }
    const personalB = service.ensurePersonalWorkspace({ user: ownerA, organizationId: 'org-b', organizationRole: 'admin' }) as { id: string; slug: string }
    expect(personalA.slug).toBe('personal-owner-a')
    expect(personalB.slug).toBe('personal-owner-a')
    expect(personalA.id).not.toBe(personalB.id)
  })

  it('invites a company member and exposes the project only after acceptance', () => {
    const owner = seedUser('owner-a', 'owner-a', 'org-a', 'owner')
    const invited = seedUser('member-a', 'member-a', 'org-a', 'member')
    const service = new WorkspaceGovernanceService()
    const ownerActor = actor(owner, 'org-a', 'owner')
    const invitedActor = actor(invited, 'org-a', 'member')
    const workspace = service.createWorkspace(ownerActor, { slug: 'secret-project', name: 'Secret Project' }) as { id: string }

    const invitation = service.inviteMember(ownerActor, workspace.id, { user_id: invited.publicId, role: 'member' }) as { id: string; status: string }
    expect(invitation.status).toBe('pending')
    expect(service.listMyInvitations(invitedActor)).toHaveLength(1)
    expect(service.listWorkspaces(invitedActor).some((item) => item.id === workspace.id)).toBe(false)

    service.respondToInvitation(invitedActor, invitation.id, true)
    expect(getDatabase().select().from(workspaceInvitations).where(eq(workspaceInvitations.id, invitation.id)).get()?.status).toBe('accepted')
    expect(getDatabase().select().from(workspaceMembers).where(and(
      eq(workspaceMembers.workspaceId, workspace.id),
      eq(workspaceMembers.userId, invited.id),
    )).get()).toMatchObject({ status: 'active', role: 'member' })
    expect(service.listWorkspaces(invitedActor).find((item) => item.id === workspace.id)).toMatchObject({ relationship: 'shared', my_role: 'member' })
  })

  it('keeps personal workspaces private from other organization administrators', () => {
    const owner = seedUser('owner-a', 'owner-a', 'org-a', 'owner')
    const administrator = seedUser('admin-a', 'admin-a', 'org-a', 'admin')
    const service = new WorkspaceGovernanceService()
    const ownerActor = actor(owner, 'org-a', 'owner')
    const administratorActor = actor(administrator, 'org-a', 'admin')
    const personal = service.ensurePersonalWorkspace(ownerActor) as { id: string; slug: string }

    expect(service.listWorkspaces(administratorActor).some((item) => item.id === personal.id)).toBe(false)
    expect(() => service.getPolicy(administratorActor, personal.id))
      .toThrowError(expect.objectContaining({ status: 403 }))
    expect(() => service.addMember(ownerActor, personal.id, { user_id: administrator.publicId, role: 'member' }))
      .toThrowError(expect.objectContaining({ status: 409 }))
  })
})
