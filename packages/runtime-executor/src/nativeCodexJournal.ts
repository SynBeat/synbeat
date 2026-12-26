import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { NativeRuntimeRunGrant, RuntimeSessionRef } from '@synbeat/types'
import { canonicalJson, nativeRuntimeGrantBoundary } from '@synbeat/security'

export class NativeConversationMismatch extends Error {}
type SessionScope=Omit<NativeRuntimeRunGrant,'runId'|'requestDigest'|'issuedAt'|'expiresAt'|'nodeEpoch'>
export type NativeAttemptOutcome = 'completed' | 'cancelled' | 'failed' | 'unknown'
/** Backed by the device owner's private SQLite database. Native-mode read access follows
 * the connection's disclosed host permissions, rather than managed tool mount isolation. */
/** What a result awaiting review holds. While the process tree was not confirmed
 * stopped, the work may still be running: the agent and the folder stay held. Once it
 * was, only the chat whose turn may have changed files waits for its owner. */
export class NativeCodexJournal {
  constructor(private readonly db: DatabaseSync) {
    const columns = db.prepare('PRAGMA table_info(native_codex_attempts)').all().map(row => (row as { name: string }).name)
    if (!columns.length) db.exec(
      "CREATE TABLE IF NOT EXISTS native_codex_attempts (run_id TEXT PRIMARY KEY, boundary TEXT NOT NULL, session_key TEXT NOT NULL, agent_key TEXT NOT NULL, workspace_key TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('running','completed','cancelled','failed','unknown')), quarantine INTEGER NOT NULL DEFAULT 0);")
    else if (!columns.includes('quarantine')) {
      // Rows written before the distinction existed cannot be classified. They keep holding as they did.
      db.exec("ALTER TABLE native_codex_attempts ADD COLUMN quarantine INTEGER NOT NULL DEFAULT 0; UPDATE native_codex_attempts SET quarantine=1 WHERE state='unknown'")
    }
    db.exec(
      "DROP INDEX IF EXISTS native_codex_agent_busy; DROP INDEX IF EXISTS native_codex_workspace_busy;" +
      "CREATE UNIQUE INDEX IF NOT EXISTS native_codex_agent_busy ON native_codex_attempts(agent_key) WHERE state='running' OR quarantine=1;" +
      "CREATE UNIQUE INDEX IF NOT EXISTS native_codex_workspace_busy ON native_codex_attempts(workspace_key) WHERE state='running' OR quarantine=1;" +
      "CREATE TABLE IF NOT EXISTS native_codex_sessions (session_key TEXT PRIMARY KEY, conversation_key TEXT NOT NULL UNIQUE, reference_json TEXT NOT NULL);"
    )
  }
  sessionKey(grant: NativeRuntimeRunGrant, workspace: string) {
    const { runId: _run, requestDigest: _request, issuedAt: _issued, expiresAt: _expires, nodeEpoch: _epoch, ...scope } = grant
    return this.scopeKey(scope,workspace)
  }
  // An authenticated conversation survives upgrades and model or prompt edits.
  // Keep ownership, device, connection, account, folder and permission boundaries.
  // Launch settings are still verified against the signed grant on every turn.
  private scopeKey(scope:SessionScope, workspace:string){
    const {version,kind,organizationId,ownerUserId,nodeId,connectionId,bindingRevision,credentialGeneration,
      agentId,systemSessionId,workspaceRef,permissionMode,harness,permissionProfileId}=scope
    return this.hash({version,kind,organizationId,ownerUserId,nodeId,connectionId,bindingRevision,
      credentialGeneration,agentId,systemSessionId,workspaceRef,workspace,permissionMode,harness,permissionProfileId})
  }
  private saved(scope:SessionScope,workspace:string){
    const key=this.scopeKey(scope,workspace), conversation=this.conversationKey(scope)
    const row=this.db.prepare('SELECT session_key,reference_json FROM native_codex_sessions WHERE conversation_key=?')
      .get(conversation) as {session_key:string;reference_json:string}|undefined
    if(!row||row.session_key===key)return row
    // A legacy digest has no recoverable identity fields. Only promote it on an
    // exact match. Existing attempt receipts keep their original signed boundaries.
    if(row.session_key===this.hash({scope,workspace})){
      this.db.prepare('UPDATE native_codex_sessions SET session_key=? WHERE conversation_key=? AND session_key=?')
        .run(key,conversation,row.session_key)
      row.session_key=key
    }
    return row
  }
  // Reject a stale chat before creating a remote task. claim() repeats this
  // check transactionally, including the migration for older conversation keys.
  matchesConversation(scope:SessionScope,workspace:string){
    const row=this.saved(scope,workspace)
    return !row||row.session_key===this.scopeKey(scope,workspace)
  }
  // Pre-account-identity releases only stored a digest. Never infer ownership
  // from a title, path or a renderer-supplied thread ID. A local confirmation
  // can rebind this exact reference, but cannot rewrite any attempt receipt.
  reconnectCandidate(scope:SessionScope,workspace:string,knownGenerations:readonly number[]){
    if(scope.harness!=='codex'||!knownGenerations.includes(scope.credentialGeneration))return
    const row=this.saved(scope,workspace), next=this.scopeKey(scope,workspace)
    if(!row||row.session_key===next)return
    if(knownGenerations.some(credentialGeneration=>row.session_key===this.scopeKey({...scope,credentialGeneration},workspace)))return
    const reference=JSON.parse(row.reference_json) as RuntimeSessionRef
    if(reference.type!=='codex'||typeof reference.id!=='string')return
    const agentKey=this.hash([scope.organizationId,scope.ownerUserId,scope.agentId])
    const workspaceKey=this.hash([scope.organizationId,scope.ownerUserId,workspace])
    const conversation=this.conversationKey(scope)
    const previous=row.session_key
    const owned=this.db.prepare('SELECT 1 FROM native_codex_attempts WHERE session_key=? AND agent_key=? AND workspace_key=?')
    if(!owned.get(previous,agentKey,workspaceKey))return
    return {id:reference.id,previous,commit:()=>this.db.prepare(`UPDATE native_codex_sessions SET session_key=?
      WHERE conversation_key=? AND session_key=? AND reference_json=? AND NOT EXISTS (
        SELECT 1 FROM native_codex_attempts WHERE (agent_key=? OR workspace_key=?) AND state IN ('running','unknown')
      )`).run(next,conversation,previous,row.reference_json,agentKey,workspaceKey).changes===1}
  }
  // Resolve a single already-owned reference. Never list or claim a thread for handoff.
  handoff(scope:SessionScope,workspace:string){
    const key=this.scopeKey(scope,workspace)
    const row=this.saved(scope,workspace)
    if(row?.session_key!==key)return
    const ref=JSON.parse(String(row.reference_json)) as RuntimeSessionRef
    if(ref.type!==scope.harness||typeof ref.id!=='string')throw Error('Native reference changed.')
    return {key,ref}
  }
  private hash(value: unknown) { return createHash('sha256').update(canonicalJson(value)).digest('hex') }
  private conversationKey(grant: SessionScope, legacy=false) {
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
      // A running attempt, or one whose stop is unconfirmed, holds its agent and its
      // folder. Any other attempt awaiting review holds only this conversation.
      if (this.db.prepare("SELECT 1 FROM native_codex_attempts WHERE ((agent_key=? OR workspace_key=?) AND (state='running' OR quarantine=1)) OR (session_key=? AND state='unknown')").get(agentKey, workspaceKey, sessionKey)) throw new Error('Native work is active or requires outcome review.')
      // Older desktop builds stored a single reference per chat. Migrate only
      // the matching workspace inside this transaction, never guess its scope.
      this.db.prepare(`UPDATE native_codex_sessions SET conversation_key=?
        WHERE conversation_key=? AND EXISTS(SELECT 1 FROM native_codex_attempts a
          WHERE a.session_key=native_codex_sessions.session_key AND a.workspace_key=?)`)
        .run(this.conversationKey(grant),this.conversationKey(grant,true),workspaceKey)
      const {runId:_run,requestDigest:_request,issuedAt:_issued,expiresAt:_expires,nodeEpoch:_epoch,...scope}=grant
      const row = this.saved(scope,workspace)
      if (row && row.session_key !== sessionKey) throw new NativeConversationMismatch('Native conversation scope changed; create a new authorized conversation.')
      const reference = row ? JSON.parse(row.reference_json) as RuntimeSessionRef : undefined
      this.db.prepare("INSERT INTO native_codex_attempts (run_id,boundary,session_key,agent_key,workspace_key,state) VALUES (?,?,?,?,?,'running')").run(grant.runId, nativeRuntimeGrantBoundary(grant), sessionKey, agentKey, workspaceKey)
      this.db.exec('COMMIT')
      return { sessionKey, ...(reference ? { reference } : {}) }
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  saveSession(grant: NativeRuntimeRunGrant, sessionKey: string, reference: RuntimeSessionRef) {
    const result = this.db.prepare("INSERT INTO native_codex_sessions SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM native_codex_attempts WHERE run_id=? AND session_key=? AND state='running') ON CONFLICT(session_key) DO UPDATE SET reference_json=excluded.reference_json")
      .run(sessionKey, this.conversationKey(grant), JSON.stringify(reference), grant.runId, sessionKey)
    if (Number(result.changes) !== 1) throw new Error('Native session journal ownership lost.')
  }
  /** `unconfirmedStop` records that the process tree was never confirmed stopped. The
   * attempt then keeps its agent and folder held, because the work may still be running. */
  finish(runId: string, outcome: NativeAttemptOutcome, unconfirmedStop = false) {
    const result = this.db.prepare("UPDATE native_codex_attempts SET state=?,quarantine=? WHERE run_id=? AND state='running'").run(outcome, Number(outcome === 'unknown' && unconfirmedStop), runId)
    if (Number(result.changes) !== 1) throw new Error('Native attempt journal ownership lost.')
  }
  /** Attempts still marked running after a recovery. Whether their processes stopped is
   * not known here, so they hold their agent and folder until an explicit, separately
   * authorized review. */
  recoverStoppedProcesses() {
    this.db.prepare("UPDATE native_codex_attempts SET state='unknown',quarantine=1 WHERE state='running'").run()
  }
  /** Personal native mode cannot certify detached descendants after a host crash. */
  recoverDisconnectedProcesses() {
    this.recoverStoppedProcesses()
  }
  releaseReviewed(runId: string) {
    if (this.state(runId) === 'running') throw new Error('Native process still running.')
    this.db.prepare("UPDATE native_codex_attempts SET state='cancelled',quarantine=0 WHERE run_id=? AND state='unknown'").run(runId)
  }
  state(runId: string) { return (this.db.prepare('SELECT state FROM native_codex_attempts WHERE run_id=?').get(runId) as { state: string } | undefined)?.state }
  unconfirmedStop(runId: string) { return Boolean((this.db.prepare('SELECT quarantine FROM native_codex_attempts WHERE run_id=?').get(runId) as { quarantine: number } | undefined)?.quarantine) }
}
