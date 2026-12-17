import { approvalRequests, getDatabase, HttpError, runs, sessions } from '@synbeat/core'
import { approvalActionDigest } from '@synbeat/harness'
import type { ApprovalDecision, ApprovalRequest, ApprovalService } from '@synbeat/types'
import { and, desc, eq, gt, lte } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

const POLL_INTERVAL_MS = 100

function parseToolInput(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function publicRequest(row: typeof approvalRequests.$inferSelect): ApprovalRequest {
  return {
    id: row.id,
    sessionId: row.sessionId,
    actionDigest: row.actionDigest,
    toolName: row.toolName,
    toolInput: parseToolInput(row.toolInputJson),
    severity: row.severity,
    summary: row.summary,
    createdAt: row.createdAt,
    timeoutMs: row.timeoutMs,
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/** Durable Hub-owned approvals, safe across HTTP workers and process restarts. */
export class PersistentApprovalService implements ApprovalService {
  async createRequest(
    request: Omit<ApprovalRequest, 'id' | 'createdAt' | 'actionDigest'>,
    runId?: string,
  ): Promise<ApprovalRequest> {
    const db = getDatabase()
    const id = randomUUID()
    const createdAt = Date.now()
    const timeoutMs = Math.max(1, Math.floor(request.timeoutMs || 300_000))
    const session = db.select().from(sessions).where(eq(sessions.id, request.sessionId)).get()
    if (!session) throw new Error(`Session not found for approval request: ${request.sessionId}`)
    const run = db.select().from(runs).where(and(
      eq(runs.organizationId, session.organizationId),
      eq(runs.sessionId, request.sessionId),
      runId ? eq(runs.id, runId) : undefined,
    )).orderBy(desc(runs.startedAt)).get()
    if (runId && run?.state !== 'running') throw new HttpError(409, '审批对应的任务已结束。')
    const actionDigest = approvalActionDigest(id, request)
    db.insert(approvalRequests).values({
      id,
      organizationId: session.organizationId,
      workspaceId: (runId ? run?.workspaceId : undefined) ?? session.workspaceId,
      sessionId: request.sessionId,
      runId: run?.id ?? null,
      agentId: session.agentId,
      actionDigest,
      toolName: request.toolName,
      toolInputJson: JSON.stringify(request.toolInput),
      severity: request.severity,
      summary: request.summary,
      status: 'pending',
      timeoutMs,
      requestedBy: session.agentId,
      createdAt,
      expiresAt: createdAt + timeoutMs,
    }).run()
    return { ...request, id, actionDigest, createdAt, timeoutMs }
  }

  async waitForDecision(requestId: string, timeoutMs = 300_000): Promise<ApprovalDecision> {
    const db = getDatabase()
    const startedAt = Date.now()
    while (true) {
      const row = db.select().from(approvalRequests).where(eq(approvalRequests.id, requestId)).get()
      if (!row) throw new Error(`Approval request not found: ${requestId}`)
      if (row.status === 'approved') return 'approved'
      if (row.status === 'rejected' || row.status === 'cancelled') return 'rejected'
      if (row.status === 'timed_out') return 'timeout'

      const now = Date.now()
      if (now >= row.expiresAt || now - startedAt >= timeoutMs) {
        db.update(approvalRequests).set({ status: 'timed_out', decidedAt: now }).where(and(
          eq(approvalRequests.id, requestId),
          eq(approvalRequests.status, 'pending'),
        )).run()
        return 'timeout'
      }
      await sleep(Math.min(POLL_INTERVAL_MS, row.expiresAt - now, timeoutMs - (now - startedAt)))
    }
  }

  async approve(requestId: string, decidedBy?: string): Promise<void> {
    this.decide(requestId, 'approved', decidedBy)
  }

  async reject(requestId: string, reason?: string, decidedBy?: string): Promise<void> {
    this.decide(requestId, 'rejected', decidedBy, reason)
  }

  private decide(requestId: string, status: 'approved' | 'rejected', decidedBy?: string, reason?: string): void {
    const now = Date.now()
    const db = getDatabase()
    this.expirePending(now)
    // The actor and decision must be persisted by the same pending -> decided
    // update. A stale UI snapshot is never evidence that this update succeeded.
    const result = db.update(approvalRequests).set({ status, decidedAt: now, decidedBy: decidedBy || null, decisionReason: reason || null }).where(and(
      eq(approvalRequests.id, requestId),
      eq(approvalRequests.status, 'pending'),
      gt(approvalRequests.expiresAt, now),
    )).run()
    if (result.changes !== 1) throw new HttpError(409, '审批请求已结束或失效，本次点击未生效。')
  }

  async cancelRequest(requestId: string, reason?: string): Promise<void> {
    getDatabase().update(approvalRequests).set({ status: 'cancelled', decidedAt: Date.now(), decisionReason: reason || null }).where(and(
      eq(approvalRequests.id, requestId),
      eq(approvalRequests.status, 'pending'),
    )).run()
  }

  async getPendingRequests(sessionId: string): Promise<ApprovalRequest[]> {
    this.expirePending(Date.now())
    return getDatabase().select().from(approvalRequests).where(and(
      eq(approvalRequests.sessionId, sessionId),
      eq(approvalRequests.status, 'pending'),
    )).orderBy(approvalRequests.createdAt).all().map(publicRequest)
  }

  async cancelAllPending(sessionId: string): Promise<void> {
    const now = Date.now()
    getDatabase().update(approvalRequests).set({ status: 'cancelled', decidedAt: now }).where(and(
      eq(approvalRequests.sessionId, sessionId),
      eq(approvalRequests.status, 'pending'),
    )).run()
  }

  private expirePending(now: number): void {
    getDatabase().update(approvalRequests).set({ status: 'timed_out', decidedAt: now }).where(and(
      eq(approvalRequests.status, 'pending'),
      lte(approvalRequests.expiresAt, now),
    )).run()
  }
}
