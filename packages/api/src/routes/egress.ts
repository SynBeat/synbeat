import { getDatabase, runGrants, runs } from '@synbeat/core'
import { getApprovalService } from '@synbeat/harness'
import { decodeRunGrantCapability, verifySignedRunGrant } from '@synbeat/security'
import type { ApprovalService, PrivateLoopPermissionMode, SignedRunGrant } from '@synbeat/types'
import { and, eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { readHubServerConfig, readRuntimeSecurityConfig } from '../config.js'
import { assertRoomHubAuthorization } from '../services/roomHubAuthorization.js'

/** No bytes are fetched here. Only the independent gateway may open sockets. */
export function createEgressRoutes(approvals: () => ApprovalService = getApprovalService) {
  const router = new Hono()
  const pending = new Map<string, number>()
  function active(grant: SignedRunGrant): boolean {
    const security = readRuntimeSecurityConfig()
    if (security.executionMode !== 'sandbox' || !security.publicNetworkEnabled || !verifySignedRunGrant(grant)) return false
    const g = grant.payload
    if (g.executionTarget || !g.network.egress || !g.approvalPolicy) return false
    const expected = new URL(readRuntimeSecurityConfig().modelGatewayUrl).origin
    if (g.network.egress.proxyOrigin !== expected) return false
    const db = getDatabase()
    const stored = db.select().from(runGrants).where(and(eq(runGrants.organizationId, g.organizationId), eq(runGrants.runId, g.runId))).get()
    const run = db.select().from(runs).where(and(eq(runs.organizationId, g.organizationId), eq(runs.id, g.runId))).get()
    if (!(stored?.status === 'issued' && stored.payloadDigest === grant.payloadDigest && stored.signature === grant.signature
      && run?.state === 'running' && run.sessionId === g.systemSessionId && run.workspaceId === g.workspaceId && run.attempt === g.attempt)) return false
    if (!g.toolExecution) return true
    const now = Date.now()
    if (!db.get(sql`SELECT 1 FROM remote_tool_runs
        WHERE run_id=${g.runId} AND organization_id=${g.organizationId} AND session_id=${g.systemSessionId}
          AND consent_id=${g.toolExecution.scope.consentId} AND state='active' AND owner_lease>${now} AND deadline_at>${now}`)) return false
    const room = g.toolExecution.room
    if (room) {
      try {
        assertRoomHubAuthorization({ ...room, organizationId:g.organizationId, workspaceId:g.workspaceId, agentId:g.agentId, sessionId:g.systemSessionId, runId:g.runId })
        return true
      } catch { return false }
    }
    return Boolean(db.get(sql`SELECT 1 FROM cloud_tool_tasks WHERE id=${g.runId} AND state='running'`))
  }
  router.post('/:action', async c => {
    const action = c.req.param('action')
    if (!['authorize', 'check'].includes(action)) return c.json({ error: 'Unknown operation' }, 404)
    let grant: SignedRunGrant
    try { grant = decodeRunGrantCapability((c.req.header('authorization') || '').replace(/^Bearer /, '')) }
    catch { return c.json({ error: 'Run capability required' }, 401) }
    try { if (!active(grant)) return c.json({ error: 'Network authority is no longer active' }, 403) }
    catch { return c.json({ error: 'Network authority unavailable' }, 403) }
    const g = grant.payload
    const info = () => ({ runId: g.runId, expiresAt: g.expiresAt, protectedHosts: [
      new URL(readRuntimeSecurityConfig().modelGatewayUrl).hostname,
      ...(readHubServerConfig().publicUrl ? [new URL(readHubServerConfig().publicUrl!).hostname] : []),
    ] })
    if (action === 'check') return c.json(info())
    const chunks: Uint8Array[] = []
    let bytes = 0
    const reader = c.req.raw.body?.getReader()
    if (reader) try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        bytes += chunk.value.byteLength
        if (bytes > 8192) { await reader.cancel(); return c.json({ error: 'Network operation is too large' }, 413) }
        chunks.push(chunk.value)
      }
    } finally { reader.releaseLock() }
    const raw = Buffer.concat(chunks).toString('utf8')
    let operation: { kind: 'http' | 'connect'; target: string; method: string }
    try {
      const body = JSON.parse(raw)
      if (!['http', 'connect'].includes(body.kind) || typeof body.target !== 'string' || body.target.length > 4096) throw new Error()
      const url = new URL(body.kind === 'connect' ? `https://${body.target}` : body.target)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error()
      if (body.kind === 'connect' && (url.pathname !== '/' || url.search)) throw new Error()
      const method = body.kind === 'connect' ? 'CONNECT' : String(body.method || '').toUpperCase()
      if (!/^[A-Z]{1,20}$/.test(method) || ['CONNECT', 'TRACE'].includes(method) && body.kind !== 'connect') throw new Error()
      operation = { kind: body.kind, target: body.kind === 'connect' ? `${url.hostname}:${url.port || 443}` : url.href, method }
    } catch { return c.json({ error: 'Invalid network operation' }, 400) }
    // Private tools-only Runs use the owner's current conversation preference.
    // The signed grant still defines the immutable resource/network boundary.
    const saved = g.toolExecution && !g.toolExecution.room ? getDatabase().get<{mode:PrivateLoopPermissionMode}>(sql`
      SELECT p.mode FROM private_session_permissions p JOIN cloud_tool_tasks t ON t.session_id=p.session_id AND t.consent_id=p.consent_id
      WHERE t.id=${g.runId} AND t.organization_id=${g.organizationId} AND t.session_id=${g.systemSessionId} AND t.consent_id=${g.toolExecution.scope.consentId}
    `) : undefined
    if ((g.toolExecution && !g.toolExecution.room ? saved?.mode || 'request' : g.approvalPolicy!.mode) === 'full') return active(grant) ? c.json(info()) : c.json({ error: 'Network authority is no longer active' }, 403)
    // TLS tunnels hide application operations. auto treats these and other
    // network operations as unknown risk; no method-only safety assumption.
    const service = approvals()
    const cancelRequest = service.cancelRequest?.bind(service)
    if (!cancelRequest) return c.json({ error: 'Network approval cancellation is unavailable' }, 503)
    const count = pending.get(g.runId) || 0
    if (count >= 8) return c.json({ error: 'Too many pending network approvals' }, 429)
    pending.set(g.runId, count + 1)
    let requestId: string | undefined
    let monitor: ReturnType<typeof setInterval> | undefined
    const cancel = () => { if (requestId) void cancelRequest(requestId, 'Network request cancelled or revoked').catch(() => undefined) }
    try {
      const request = await service.createRequest({ sessionId: g.systemSessionId, toolName: 'network_connection', toolInput: operation,
        severity: 'high', summary: operation.kind === 'connect' ? `允许连接 ${operation.target}，在本次连接中收发数据` : `允许访问 ${operation.target}`,
        timeoutMs: Math.max(1, Math.min(300_000, Date.parse(g.expiresAt) - Date.now())) }, g.runId)
      requestId = request.id
      monitor = setInterval(() => { try { if (!active(grant)) cancel() } catch { cancel() } }, 100)
      monitor.unref?.()
      c.req.raw.signal.addEventListener('abort', cancel, { once: true })
      if (c.req.raw.signal.aborted) cancel()
      const decision = await service.waitForDecision(request.id, request.timeoutMs)
      if (decision !== 'approved' || c.req.raw.signal.aborted || !active(grant)) return c.json({ error: 'Network operation was not approved' }, 403)
      return c.json(info())
    } finally {
      if (requestId) await cancelRequest(requestId, 'Network approval finished').catch(() => undefined)
      if (monitor) clearInterval(monitor)
      c.req.raw.signal.removeEventListener('abort', cancel)
      const next = (pending.get(g.runId) || 1) - 1
      if (next) pending.set(g.runId, next); else pending.delete(g.runId)
    }
  })
  return router
}

export default createEgressRoutes()
