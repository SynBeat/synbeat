import { createHash } from 'node:crypto'
import { getRawDatabase, HttpError } from '@synbeat/core'
import type { Message, RuntimeContextCheckpoint } from '@synbeat/types'

export interface CloudContextScope {
  organizationId: string; userId: number; agentId: string; sessionId: string
  nodeId: string; workspaceRef: string
  providerId: string; providerKind: string; baseUrl: string; model: string
  memoryRevision?: string
  projectMemoryRevision?: string
}
export interface CloudContextInput {
  history: Message[]
  checkpoint?: RuntimeContextCheckpoint
  scopeHash: string
  sourceDigest: string
  runCount: number
}
const MAX_CONTEXT_BYTES = 16 * 1024 * 1024
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const scopeKey = (s: CloudContextScope) => digest([s.organizationId, s.userId, s.agentId, s.sessionId, s.nodeId, s.workspaceRef, s.providerId, s.providerKind, s.baseUrl, s.model,...(s.memoryRevision?[s.memoryRevision]:[]),...(s.projectMemoryRevision?['project-memory',s.projectMemoryRevision]:[])])
// Context is private Hub state, never a client-supplied restore file or execution receipt.
function checkpoint(value: unknown): RuntimeContextCheckpoint | undefined {
  if (!value || typeof value !== 'object') return undefined
  const c = value as RuntimeContextCheckpoint, messages = (c.data as any)?.messages
  if (c.harness !== 'pi' || c.version !== 1 || !Number.isFinite(c.createdAt) || !Array.isArray(messages) || !messages.length) return undefined
  if (!messages.every(m => m && Number.isFinite(m.timestamp) && ['user', 'assistant', 'toolResult', 'compactionSummary'].includes(m.role)
    && (m.role === 'compactionSummary' ? typeof m.summary === 'string' : typeof m.content === 'string' || Array.isArray(m.content)))) return undefined
  return { harness: 'pi', version: 1, createdAt: c.createdAt, ...(typeof c.summary === 'string' ? { summary: c.summary } : {}), data: c.data }
}

/** A completed native context plus an exact, ordered prefix of the canonical history.
 * A cursor based on message IDs alone is insufficient: device turns can arrive later.
 * Nothing here opens a tool channel or resumes a previously running task. */
export class CloudLoopContextService {
  private get db() { return getRawDatabase() }
  private authorize(scope: CloudContextScope) {
    if (!this.db.prepare("SELECT 1 FROM sessions WHERE id=? AND organization_id=? AND user_id=? AND agent_id=? AND scope='private' AND room_id IS NULL AND work_item_id IS NULL AND task_id IS NULL")
      .get(scope.sessionId, scope.organizationId, scope.userId, scope.agentId)) throw new HttpError(404, '会话不存在。')
  }

  private scan(scope: CloudContextScope, excludeRun: string, skipRuns: number) {
    const history: Message[] = [], sources: string[] = []
    let runId = '', hash = createHash('sha256'), bytes = 0
    const rows = this.db.prepare(`SELECT r.id AS run_id,r.state,t.ordinal,m.id,m.role,m.content,m.tool_name,m.tool_call_id,m.is_error,m.created_at
      FROM runs r LEFT JOIN shared_conversation_turns t ON t.run_id=r.id
      LEFT JOIN messages m ON m.run_id=r.id AND m.organization_id=r.organization_id
      WHERE r.session_id=? AND r.organization_id=? AND r.id<>?
      ORDER BY COALESCE(t.ordinal,0),r.rowid,m.id`).iterate(scope.sessionId, scope.organizationId, excludeRun)
    for (const value of rows) {
      const m = value as Record<string, any>
      if (runId !== m.run_id) {
        if (runId) sources.push(hash.digest('hex'))
        runId = m.run_id; hash = createHash('sha256')
        hash.update(JSON.stringify([runId, m.state, m.ordinal]))
      }
      hash.update(JSON.stringify([m.id, m.role, m.content, m.tool_name, m.tool_call_id, m.is_error, m.created_at]))
      // A historical receipt is not active memory, especially after forgetting
      // or moving to another environment. Keep its audit record out of restore.
      if(m.tool_name==='memory'||m.tool_name==='project_memory')continue
      if (sources.length < skipRuns || !['user', 'assistant', 'toolCall', 'toolResult'].includes(m.role)) continue
      bytes += Buffer.byteLength(m.content) + 256
      if (bytes > MAX_CONTEXT_BYTES) throw new HttpError(409, '待恢复的会话上下文过大，请新建会话继续；完整历史仍保留，未自动截断。')
      history.push({ role: m.role, content: m.content, timestamp: m.created_at, toolName: m.tool_name, toolCallId: m.tool_call_id, isError: Boolean(m.is_error) } as Message)
    }
    if (runId) sources.push(hash.digest('hex'))
    return { history: repairToolHistory(history), sources }
  }

  load(scope: CloudContextScope, excludeRun: string): CloudContextInput {
    return this.db.transaction(() => {
      this.authorize(scope)
      const scopeHash = scopeKey(scope)
      const row = this.db.prepare('SELECT * FROM cloud_tool_contexts WHERE session_id=? AND organization_id=? AND user_id=? AND agent_id=?')
        .get(scope.sessionId, scope.organizationId, scope.userId, scope.agentId) as Record<string, any> | undefined
      let restored: RuntimeContextCheckpoint | undefined
      if (row?.scope_hash === scopeHash && row.checkpoint_json.length <= MAX_CONTEXT_BYTES) {
        try { restored = checkpoint(JSON.parse(row.checkpoint_json)) } catch { /* Rebuild from canonical history. */ }
      }
      const covered = restored && Number.isSafeInteger(row?.covered_runs) && row!.covered_runs > 0 ? row!.covered_runs : 0
      let scan = this.scan(scope, excludeRun, covered)
      if (!covered || covered > scan.sources.length || digest(scan.sources.slice(0, covered)) !== row?.source_digest) {
        restored = undefined
        if (covered) scan = this.scan(scope, excludeRun, 0)
      }
      return { history: scan.history, checkpoint: restored, scopeHash, sourceDigest: digest(scan.sources), runCount: scan.sources.length }
    })()
  }

  /** Called inside the transaction that finishes the canonical Run. */
  save(scope: CloudContextScope, runId: string, input: CloudContextInput, value: RuntimeContextCheckpoint | undefined): boolean {
    this.authorize(scope)
    const c = checkpoint(value)
    if (!c || input.scopeHash !== scopeKey(scope)) return false
    const serialized = JSON.stringify(c)
    if (Buffer.byteLength(serialized) > MAX_CONTEXT_BYTES) return false
    const prior = this.scan(scope, runId, Infinity).sources
    if (prior.length !== input.runCount || digest(prior) !== input.sourceDigest) return false
    const run = this.db.prepare("SELECT 1 FROM runs WHERE id=? AND session_id=? AND organization_id=? AND state='completed'").get(runId, scope.sessionId, scope.organizationId)
    const current = this.scan(scope, '', Infinity).sources
    if (!run || current.length !== prior.length + 1) return false
    this.db.prepare(`INSERT INTO cloud_tool_contexts(session_id,organization_id,user_id,agent_id,scope_hash,covered_runs,source_digest,checkpoint_json,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET organization_id=excluded.organization_id,user_id=excluded.user_id,agent_id=excluded.agent_id,
      scope_hash=excluded.scope_hash,covered_runs=excluded.covered_runs,source_digest=excluded.source_digest,checkpoint_json=excluded.checkpoint_json,updated_at=excluded.updated_at`)
      .run(scope.sessionId, scope.organizationId, scope.userId, scope.agentId, input.scopeHash, current.length, digest(current), serialized, new Date().toISOString())
    return true
  }
}

/** Interrupted transcripts may have a call without a result. Repair only the
 * model's historical view; never dispatch or rewrite the original tool record. */
function repairToolHistory(history: Message[]): Message[] {
  const result: Message[] = [], pending = new Map<string, any>()
  const flush = () => {
    for (const [toolCallId, call] of pending) result.push({ role: 'toolResult', content: '该历史工具调用没有完整结果，执行影响未知。不要重放；如需继续，先检查当前文件状态。', toolCallId, toolName: call.toolName, isError: true } as unknown as Message)
    pending.clear()
  }
  for (const message of history as any[]) {
    if (message.role === 'toolCall') {
      if (!message.toolCallId || !message.toolName) continue
      // Sequential calls with a missing result must close before another call.
      if (pending.has(message.toolCallId)) flush()
      pending.set(message.toolCallId, message); result.push(message)
    } else if (message.role === 'toolResult') {
      if (!pending.has(message.toolCallId)) continue
      pending.delete(message.toolCallId); result.push(message)
    } else { flush(); result.push(message) }
  }
  flush(); return result
}
