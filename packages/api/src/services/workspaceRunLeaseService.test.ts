import { closeDatabase, getDatabase, initDatabase, sandboxInstances, workspaceRunLeases } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WorkspaceRunLeaseService } from './workspaceRunLeaseService.js'

describe('WorkspaceRunLeaseService', () => {
  let now: Date
  let service: WorkspaceRunLeaseService

  beforeEach(() => {
    closeDatabase()
    initDatabase(':memory:')
    now = new Date('2026-01-01T00:00:00.000Z')
    service = new WorkspaceRunLeaseService(getDatabase(), () => now)
  })

  afterEach(() => closeDatabase())

  const acquire = (runId: string, leaseType: 'read' | 'write') => service.acquire({
    organizationId: 'org-1', workspaceId: 'workspace-1', runId, workerId: 'manager-1', leaseType,
    expiresAt: '2026-01-01T00:01:00.000Z',
  })

  it('allows multiple readers but excludes a writer', () => {
    acquire('run-read-1', 'read')
    acquire('run-read-2', 'read')
    expect(() => acquire('run-write', 'write')).toThrow('incompatible active Run lease')
  })

  it('allows only one writer and releases it durably', () => {
    const lease = acquire('run-write', 'write')
    expect(lease.token).not.toBe(getDatabase().select().from(workspaceRunLeases).get()!.leaseTokenHash)
    expect(() => acquire('run-read', 'read')).toThrow('incompatible active Run lease')
    service.releaseForRun('org-1', 'run-write')
    expect(() => acquire('run-read', 'read')).not.toThrow()
  })

  it('reclaims an expired lease atomically', () => {
    acquire('run-old', 'write')
    now = new Date('2026-01-01T00:02:00.000Z')
    expect(() => service.acquire({
      organizationId: 'org-1', workspaceId: 'workspace-1', runId: 'run-new', workerId: 'manager-2', leaseType: 'write',
      expiresAt: '2026-01-01T00:03:00.000Z',
    })).not.toThrow()
    expect(getDatabase().select().from(workspaceRunLeases).all().filter((row) => !row.releasedAt)).toHaveLength(1)
  })

  it.each(['running', 'orphaned'] as const)('retains an expired writer until its %s sandbox is confirmed destroyed', state => {
    acquire('run-old', 'write')
    getDatabase().insert(sandboxInstances).values({ id: 'instance', organizationId: 'org-1', workspaceId: 'workspace-1', runId: 'run-old',
      attempt: 1, workerId: 'manager-1', provider: 'docker-gvisor', imageDigest: 'fixture', policyDigest: 'fixture', state,
      createdAt: now.toISOString(), expiresAt: '2026-01-01T00:01:00.000Z' }).run()
    now = new Date('2026-01-01T00:02:00.000Z')
    const next = () => service.acquire({ organizationId: 'org-1', workspaceId: 'workspace-1', runId: 'run-new', workerId: 'manager-2',
      leaseType: 'write', expiresAt: '2026-01-01T00:03:00.000Z' })
    expect(next).toThrow('incompatible active Run lease')
    expect(getDatabase().select().from(workspaceRunLeases).get()!.releasedAt).toBeNull()
    getDatabase().update(sandboxInstances).set({ state: 'destroyed', destroyedAt: now.toISOString() }).where(eq(sandboxInstances.id, 'instance')).run()
    expect(next).not.toThrow()
  })
})
