import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { NativeRuntimeRunGrant, RuntimeSessionRef } from '@synbeat/types'
import { canonicalJson, nativeRuntimeGrantBoundary } from '@synbeat/security'

type SessionScope=Omit<NativeRuntimeRunGrant,'runId'|'requestDigest'|'issuedAt'|'expiresAt'|'nodeEpoch'>
export type NativeAttemptOutcome = 'completed' | 'cancelled' | 'failed' | 'unknown'
/** Backed by the device owner's private SQLite database. Native-mode read access follows
 * the connection's disclosed host permissions, rather than managed tool mount isolation. */
export class NativeCodexJournal {
  constructor(private readonly db: DatabaseSync) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS native_codex_attempts (run_id TEXT PRIMARY KEY, boundary TEXT NOT NULL, session_key TEXT NOT NULL, agent_key TEXT NOT NULL, workspace_key TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('running','completed','cancelled','failed','unknown')));" +
      "CREATE UNIQUE INDEX IF NOT EXISTS native_codex_agent_busy ON native_codex_attempts(agent_key) WHERE state IN ('running','unknown');" +
      "CREATE UNIQUE INDEX IF NOT EXISTS native_codex_workspace_busy ON native_codex_attempts(workspace_key) WHERE state IN ('running','unknown');" +
      "CREATE TABLE IF NOT EXISTS native_codex_sessions (session_key TEXT PRIMARY KEY, conversation_key TEXT NOT NULL UNIQUE, reference_json TEXT NOT NULL);"
    )
  }
  sessionKey(grant: NativeRuntimeRunGrant, workspace: string) {
    const { runId: _run, requestDigest: _request, issuedAt: _issued, expiresAt: _expires, nodeEpoch: _epoch, ...scope } = grant
    return this.scopeKey(scope,workspace)
  }
  private scopeKey(scope:SessionScope, workspace:string){return this.hash({scope,workspace})}
  // Resolve a single already-owned reference. Never list or claim a thread for handoff.
  handoff(scope:SessionScope,workspace:string){
    const key=this.scopeKey(scope,workspace)
    const row=this.db.prepare('SELECT reference_json FROM native_codex_sessions WHERE session_key=?').get(key)
    if(!row)return
    const ref=JSON.parse(String(row.reference_json)) as RuntimeSessionRef
    if(ref.type!==scope.harness||typeof ref.id!=='string')throw Error('Native reference changed.')
    return {key,ref}
  }
  private hash(value: unknown) { return createHash('sha256').update(canonicalJson(value)).digest('hex') }
  private conversationKey(grant: NativeRuntimeRunGrant, legacy=false) {
    const scope=[grant.organizationId, grant.ownerUserId, grant.agentId, grant.systemSessionId]
    // Keep CLI history isolated by selected folder. Returning to a folder resumes
    // only its own thread, with the full signed scope still checked below.
    return this.hash(legacy?scope:[...scope,grant.workspaceRef])
  }
  // Persist a definitive rejection before acquiring a workspace. Do not create
  // a session, acquire busy locks or overwrite an existing attempt on replay.
  rejectBeforeStart(grant:NativeRuntimeRunGrant,outcome:'failed'|'cancelled'){
    const agent=this.hash([grant.organizationId,grant.ownerUserId,grant.agentId])
    this.db.prepare("INSERT INTO native_codex_attempts (run_id,boundary,session_key,agent_key,workspace_key,state) VALUES (?,?,'',?,'',?)")
      .run(grant.runId,nativeRuntimeGrantBoundary(grant),agent,outcome)
  }
  claim(grant: NativeRuntimeRunGrant, workspace: string): { sessionKey: string; reference?: RuntimeSessionRef } {
    const sessionKey = this.sessionKey(grant, workspace)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.db.prepare('SELECT run_id FROM native_codex_attempts WHERE run_id=?').get(grant.runId)
      if (existing) throw new Error('Native task was already claimed; it cannot be replayed.')
      const agentKey = this.hash([grant.organizationId, grant.ownerUserId, grant.agentId])
      const workspaceKey = this.hash([grant.organizationId, grant.ownerUserId, workspace])
      if (this.db.prepare("SELECT 1 FROM native_codex_attempts WHERE (agent_key=? OR workspace_key=?) AND state IN ('running','unknown')").get(agentKey, workspaceKey)) throw new Error('Native work is active or requires outcome review.')
      // Older desktop builds stored a single reference per chat. Migrate only
      // the matching workspace inside this transaction, never guess its scope.
      this.db.prepare(`UPDATE native_codex_sessions SET conversation_key=?
        WHERE conversation_key=? AND EXISTS(SELECT 1 FROM native_codex_attempts a
          WHERE a.session_key=native_codex_sessions.session_key AND a.workspace_key=?)`)
        .run(this.conversationKey(grant),this.conversationKey(grant,true),workspaceKey)
      const row = this.db.prepare('SELECT session_key,reference_json FROM native_codex_sessions WHERE conversation_key=?').get(this.conversationKey(grant)) as { session_key: string; reference_json: string } | undefined
      if (row && row.session_key !== sessionKey) throw new Error('Native conversation scope changed; create a new authorized conversation.')
      const reference = row ? JSON.parse(row.reference_json) as RuntimeSessionRef : undefined
      this.db.prepare("INSERT INTO native_codex_attempts VALUES (?,?,?,?,?,'running')").run(grant.runId, nativeRuntimeGrantBoundary(grant), sessionKey, agentKey, workspaceKey)
      this.db.exec('COMMIT')
      return { sessionKey, ...(reference ? { reference } : {}) }
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  saveSession(grant: NativeRuntimeRunGrant, sessionKey: string, reference: RuntimeSessionRef) {
    const result = this.db.prepare("INSERT INTO native_codex_sessions SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM native_codex_attempts WHERE run_id=? AND session_key=? AND state='running') ON CONFLICT(session_key) DO UPDATE SET reference_json=excluded.reference_json")
      .run(sessionKey, this.conversationKey(grant), JSON.stringify(reference), grant.runId, sessionKey)
    if (Number(result.changes) !== 1) throw new Error('Native session journal ownership lost.')
  }
  finish(runId: string, outcome: NativeAttemptOutcome) {
    const result = this.db.prepare("UPDATE native_codex_attempts SET state=? WHERE run_id=? AND state='running'").run(outcome, runId)
    if (Number(result.changes) !== 1) throw new Error('Native attempt journal ownership lost.')
  }
  /** Must be invoked only after a supervisor confirms every previous process tree stopped.
   * Unknown attempts remain locked until an explicit, separately authorized review. */
  recoverStoppedProcesses() {
    this.db.prepare("UPDATE native_codex_attempts SET state='unknown' WHERE state='running'").run()
  }
  /** Personal native mode cannot certify detached descendants after a host crash.
   * Preserve unknown locks without claiming that those processes stopped. */
  recoverDisconnectedProcesses() {
    this.db.prepare("UPDATE native_codex_attempts SET state='unknown' WHERE state='running'").run()
  }
  releaseReviewed(runId: string) {
    if (this.state(runId) === 'running') throw new Error('Native process still running.')
    this.db.prepare("UPDATE native_codex_attempts SET state='cancelled' WHERE run_id=? AND state='unknown'").run(runId)
  }
  state(runId: string) { return (this.db.prepare('SELECT state FROM native_codex_attempts WHERE run_id=?').get(runId) as { state: string } | undefined)?.state }
}
