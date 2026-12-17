import { describe, expect, it } from 'vitest'
import { approvalActionDigest, InMemoryApprovalService } from './approval-service.js'

function request(service: InMemoryApprovalService, sessionId = 'session-1') {
  return service.createRequest({
    sessionId,
    toolName: 'bash',
    toolInput: { command: 'test' },
    severity: 'high',
    summary: 'Run command',
    timeoutMs: 100,
  })
}

describe('InMemoryApprovalService', () => {
  it('preserves request details while waiting and accepts an early decision', async () => {
    const service = new InMemoryApprovalService()
    const created = await request(service)
    expect(created.actionDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(created.actionDigest).toBe(approvalActionDigest(created.id, created))
    expect(await service.getPendingRequests('session-1')).toEqual([created])
    await service.approve(created.id)
    await expect(service.waitForDecision(created.id)).resolves.toBe('approved')
    expect(await service.getPendingRequests('session-1')).toEqual([])
  })

  it('resolves a waiting request and cancels all requests for only one session', async () => {
    const service = new InMemoryApprovalService()
    const first = await request(service, 'first')
    const second = await request(service, 'second')
    const waiting = service.waitForDecision(first.id)
    await service.cancelAllPending('first')
    await expect(waiting).resolves.toBe('rejected')
    expect(await service.getPendingRequests('second')).toEqual([second])
  })

  it('cannot approve a cancelled operation before its waiter starts, and retains unrelated requests', async () => {
    const service = new InMemoryApprovalService()
    const cancelled = await request(service), sibling = await request(service)
    await service.cancelRequest(cancelled.id)
    await service.approve(cancelled.id)
    expect(await service.getPendingRequests('session-1')).toEqual([sibling])
    await expect(service.waitForDecision(cancelled.id)).resolves.toBe('rejected')
  })
})
