import { approvalRequests, closeDatabase, getDatabase, initDatabase, runs, sessions } from '@synbeat/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { PersistentApprovalService } from './persistentApprovalService.js'

describe('PersistentApprovalService', () => {
  beforeEach(() => {
    closeDatabase()
    const db = initDatabase(':memory:')
    db.insert(sessions).values({
      id: 'session-1', organizationId: 'org-1', agentId: 'agent-1', workspaceId: 'workspace-1', scope: 'private',
    }).run()
    db.insert(runs).values({ id: 'run-1', organizationId: 'org-1', sessionId: 'session-1', workspaceId: 'workspace-1' }).run()
  })

  afterEach(() => closeDatabase())

  it('survives service reconstruction and binds the exact action', async () => {
    const first = new PersistentApprovalService()
    const created = await first.createRequest({
      sessionId: 'session-1', toolName: 'bash', toolInput: { command: 'echo safe' },
      severity: 'high', summary: 'Run command', timeoutMs: 5_000,
    })
    const row = getDatabase().select().from(approvalRequests).where(eq(approvalRequests.id, created.id)).get()
    expect(row).toMatchObject({ organizationId: 'org-1', workspaceId: 'workspace-1', runId: 'run-1', actionDigest: created.actionDigest })

    const reconstructed = new PersistentApprovalService()
    expect(await reconstructed.getPendingRequests('session-1')).toEqual([created])
    await reconstructed.approve(created.id)
    await expect(first.waitForDecision(created.id)).resolves.toBe('approved')
  })

  it('durably cancels pending requests', async () => {
    const service = new PersistentApprovalService()
    const created = await service.createRequest({
      sessionId: 'session-1', toolName: 'write', toolInput: { path: 'a.txt' },
      severity: 'medium', summary: 'Write file', timeoutMs: 5_000,
    })
    await service.cancelAllPending('session-1')
    await expect(new PersistentApprovalService().waitForDecision(created.id)).resolves.toBe('rejected')
    expect(await service.getPendingRequests('session-1')).toEqual([])
  })

  const create = (service: PersistentApprovalService) => service.createRequest({
    sessionId: 'session-1', toolName: 'network_connection', toolInput: { target: 'public.example:443' },
    severity: 'high', summary: 'Connect', timeoutMs: 5_000,
  })
  const row = (id: string) => getDatabase().select().from(approvalRequests).where(eq(approvalRequests.id, id)).get()!

  it.each(['approved', 'rejected'] as const)('persists the human actor atomically with a %s decision and preserves it on cleanup', async decision => {
    const service = new PersistentApprovalService(), request = await create(service)
    if (decision === 'approved') await service.approve(request.id, '42')
    else await service.reject(request.id, 'User declined', '42')
    await service.cancelRequest(request.id, 'Network approval finished')
    await service.cancelAllPending('session-1')
    expect(row(request.id)).toMatchObject({ status: decision, decidedBy: '42', decidedAt: expect.any(Number), decisionReason: decision === 'rejected' ? 'User declined' : null })
    await expect(service.approve(request.id, '99')).rejects.toMatchObject({ statusCode: 409 })
    expect(row(request.id).decidedBy).toBe('42')
  })

  it('cancels just the disconnected operation without an actor, and rejects a late approval without changing its sibling', async () => {
    const service = new PersistentApprovalService(), cancelled = await create(service), sibling = await create(service)
    await service.cancelRequest(cancelled.id, 'Network request cancelled or revoked')
    await service.cancelRequest(cancelled.id, 'Cleanup must not replace the cancellation reason')
    expect(row(cancelled.id)).toMatchObject({ status: 'cancelled', decidedBy: null, decisionReason: 'Network request cancelled or revoked' })
    await expect(service.waitForDecision(cancelled.id)).resolves.toBe('rejected')
    await expect(service.approve(cancelled.id, '42')).rejects.toMatchObject({ statusCode: 409 })
    expect(await service.getPendingRequests('session-1')).toEqual([sibling])
    expect(row(sibling.id)).toMatchObject({ status: 'pending', decidedBy: null })
    await service.approve(sibling.id, '42')
    expect(row(sibling.id)).toMatchObject({ status: 'approved', decidedBy: '42' })
  })

  it('does not convert a timed-out request into a human decision', async () => {
    const service = new PersistentApprovalService(), request = await create(service)
    getDatabase().update(approvalRequests).set({ expiresAt: Date.now() - 1 }).where(eq(approvalRequests.id, request.id)).run()
    await expect(service.approve(request.id, '42')).rejects.toMatchObject({ statusCode: 409 })
    expect(row(request.id)).toMatchObject({ status: 'timed_out', decidedBy: null })
    await expect(service.reject(request.id, 'Too late', '99')).rejects.toMatchObject({ statusCode: 409 })
  })
})
