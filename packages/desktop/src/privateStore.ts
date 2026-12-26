import type { SharedConversationUpload, SharedConversationRun, PrivateTask, PrivateTaskSnapshot } from '@synbeat/types'
import { conversationTitle } from '@synbeat/types'
import { parseRemoteToolCall, remoteToolCallJson, parseRemoteToolResult, type RemoteToolResult, type RemoteToolCall } from '@synbeat/types'
import { DatabaseSync } from 'node:sqlite'
import { NativeAccounts } from './nativeAccounts.js'
import { NativeProjects } from './nativeProjects.js'
import { NativeTaskReceipts } from './nativeTaskReceipts.js'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join, parse, resolve, sep } from 'node:path'
import { assertPrivateStorage, ensurePrivateDirectory } from '@synbeat/local-workspace'
import { memoryContext } from '@synbeat/types'
import type { Message } from '@synbeat/types'

export class LocalDataError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
export function privateDirectory(path: string) {
  let ancestor = parse(resolve(path)).root
  for (const part of resolve(path).slice(ancestor.length).split(sep)) {
    ancestor = join(ancestor, part)
    try { if (lstatSync(ancestor).isSymbolicLink()) throw new Error('Unsafe linked profile directory.') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  ensurePrivateDirectory(path)
  const stat = lstatSync(path)
  if (!stat.isDirectory()) throw new Error('Unsafe local profile directory.')
}
export interface PrivateAgent { id: string; name: string }
export interface PrivateAgentProfile extends PrivateAgent {
  nativeRuntimeConnectionId?: string | null
  nativeRuntimeRevision?: number
  nativeHarness?: 'codex' | 'claude-code' | null
  hubRevision?: number
  harnessKind: string; harnessConfigJson: string; llmProvider: string; llmModel: string
  capabilitiesJson: string; avatarDataUrl: string | null; createdBy: string; createdAt: string; updatedAt: string
  revision: number
}
export interface PrivateSkill {
  id: string; agentId: string; itemId: string; version: string; sha256: string; name: string; description: string; boundAt: string
}
export interface PrivateSession {
  id: string; agent_id: string; title: string | null; workspace_id: string
  room_id: null; work_item_id: null; task_id: null; scope: 'private'; created_at: string; closed_at: null
  execution_preference?: 'cloud_loop'|'device_loop'
  execution_setup_required?:boolean
  execution_kind?:'hub-loop'|'hub-device'
  storage?:'hub'
  shared?:boolean
}
export const privateWorkspaceId = (id: string) => `local-agent:${id}`

/** One database per verified Hub / organization / user profile. Never mounted in a tool workspace. */
export class PrivateStore {
  readonly nativeAccounts:NativeAccounts
  readonly nativeProjects:NativeProjects
  readonly nativeTasks: NativeTaskReceipts
  private readonly db: DatabaseSync
  private closed = false
  constructor(root: string) {
    privateDirectory(root)
    const path = join(root, 'private.sqlite')
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe local database.')
      assertPrivateStorage(path)
    } finally { closeSync(fd) }
    for (const suffix of ['-wal', '-shm']) {
      try { assertPrivateStorage(path + suffix) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    this.db = new DatabaseSync(path)
    try {
      const version = this.db.prepare('PRAGMA user_version').get()!.user_version
      if ((version !== 0 && version !== 15) || (version === 0 && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get())) throw new Error('Unsupported local database version.')
      this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), title TEXT, created_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS sessions_agent ON sessions(agent_id, created_at);
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, started_at TEXT NOT NULL, failure_message TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, content TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS private_agents (agent_id TEXT PRIMARY KEY REFERENCES agents(id), profile_json TEXT NOT NULL, deleted_at TEXT);
        CREATE TABLE IF NOT EXISTS private_skills (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), item_id TEXT NOT NULL, version TEXT NOT NULL, sha256 TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, bound_at TEXT NOT NULL, UNIQUE(agent_id,item_id));
        CREATE TABLE IF NOT EXISTS execution_runs (run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,state TEXT NOT NULL,ended_at TEXT);
        CREATE TABLE IF NOT EXISTS runtime_messages (id INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,role TEXT NOT NULL,content TEXT NOT NULL,tool_name TEXT,tool_call_id TEXT,is_error INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS session_read_cursors (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,message_id INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS run_timings (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,phase TEXT NOT NULL,elapsed_ms INTEGER NOT NULL,PRIMARY KEY(run_id,phase));
        CREATE TABLE IF NOT EXISTS local_workspaces (id TEXT PRIMARY KEY,name TEXT NOT NULL,path TEXT,device TEXT,inode TEXT,created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pending_folder_grants (workspace_id TEXT PRIMARY KEY REFERENCES local_workspaces(id) ON DELETE CASCADE,read_only INTEGER NOT NULL,project_memory INTEGER NOT NULL,file_access INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS agent_workspace_defaults (agent_id TEXT PRIMARY KEY REFERENCES agents(id),workspace_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS session_workspaces (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,workspace_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS run_workspaces (run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,workspace_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS shared_agent_ids (agent_id TEXT PRIMARY KEY REFERENCES agents(id));
        CREATE TABLE IF NOT EXISTS shared_session_links (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, registered INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '', synced_at TEXT);
        CREATE TABLE IF NOT EXISTS shared_run_receipts (run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,history_order INTEGER);
        CREATE TABLE IF NOT EXISTS hub_conversation_sessions (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, workspace_id TEXT NOT NULL, kind TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS private_task_consents (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,node_id TEXT NOT NULL,workspace_id TEXT NOT NULL,consent_id TEXT NOT NULL,enabled INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS private_task_receipts (id TEXT PRIMARY KEY,task_json TEXT NOT NULL,snapshot_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,ack_revision INTEGER NOT NULL DEFAULT 0,cursor INTEGER NOT NULL DEFAULT 0,finished INTEGER NOT NULL DEFAULT 0,terminal_acked INTEGER NOT NULL DEFAULT 0,failure TEXT NOT NULL DEFAULT '');
        CREATE TABLE IF NOT EXISTS remote_tool_receipts (id TEXT PRIMARY KEY,digest TEXT NOT NULL,run_key TEXT NOT NULL,mutating INTEGER NOT NULL,result_json TEXT,created_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS remote_tool_run ON remote_tool_receipts(run_key,mutating);
        CREATE TABLE IF NOT EXISTS remote_tool_deliveries (id TEXT PRIMARY KEY,call_json TEXT NOT NULL,result_json TEXT,acked INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS cloud_tool_consents (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,node_id TEXT NOT NULL,workspace_id TEXT NOT NULL,consent_id TEXT NOT NULL,enabled INTEGER NOT NULL,read_only INTEGER NOT NULL,workspace_identity TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS agent_workspace_grants (id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES agents(id),node_id TEXT NOT NULL,workspace_id TEXT NOT NULL,workspace_identity TEXT NOT NULL,read_only INTEGER NOT NULL,project_memory INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS agent_workspace_file_access (grant_id TEXT PRIMARY KEY REFERENCES agent_workspace_grants(id) ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS project_memory_consents (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,consent_id TEXT NOT NULL,enabled INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS native_remote_disabled(connection_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS native_permission_preferences (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,mode TEXT NOT NULL CHECK(mode IN ('request','full')));
        CREATE TABLE IF NOT EXISTS execution_preferences (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,mode TEXT NOT NULL,ready INTEGER NOT NULL);
        PRAGMA user_version=15;
        COMMIT;`)
      this.db.exec("UPDATE private_task_receipts SET finished=1,revision=revision+1,failure='应用重新启动，未自动重放上次任务。' WHERE finished=0");
      this.db.exec(`UPDATE runs SET failure_message='应用已重新启动，运行已中断。' WHERE id IN (SELECT run_id FROM execution_runs WHERE state IN ('running','cancelling'));
        UPDATE execution_runs SET state='failed',ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE state IN ('running','cancelling');`)
      for (const suffix of ['', '-wal', '-shm']) { try { chmodSync(path + suffix, 0o600) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
      this.nativeAccounts = new NativeAccounts(this.db)
      this.nativeProjects = new NativeProjects(this.db,()=>this.assertOpen())
      this.nativeTasks = new NativeTaskReceipts(this.db, () => this.assertOpen())
    } catch (error) { this.db.close(); throw error }
  }
  assertOpen() { if (this.closed) throw new LocalDataError(401, '本机资料已锁定，请重新登录。') }
  /** Persist delivery metadata before it can reach the execution journal. */
  rememberToolDelivery(value: RemoteToolCall) {
    this.assertOpen()
    const call = parseRemoteToolCall(value), json = remoteToolCallJson(call)
    const old = this.db.prepare('SELECT call_json FROM remote_tool_deliveries WHERE id=?').get(call.id)
    if (old && old.call_json !== json) throw new LocalDataError(409, 'Tool delivery cannot change.')
    this.db.prepare('INSERT OR IGNORE INTO remote_tool_deliveries(id,call_json) VALUES (?,?)').run(call.id, json)
  }
  saveToolDeliveryResult(value: RemoteToolResult) {
    this.assertOpen()
    const result = parseRemoteToolResult(value)
    const row = this.db.prepare('SELECT call_json,result_json FROM remote_tool_deliveries WHERE id=?').get(result.id)
    if (!row) throw new LocalDataError(409, 'Tool delivery is missing.')
    if (createHash('sha256').update(String(row.call_json)).digest('hex') !== result.digest) throw new LocalDataError(409, 'Tool delivery digest mismatch.')
    const receipt = this.db.prepare('SELECT digest,result_json FROM remote_tool_receipts WHERE id=?').get(result.id)
    if (receipt && (receipt.digest !== result.digest || receipt.result_json && receipt.result_json !== JSON.stringify(result))) throw new LocalDataError(409, 'Tool result differs from durable receipt.')
    if (row.result_json && row.result_json !== JSON.stringify(result)) throw new LocalDataError(409, 'Tool delivery result cannot change.')
    this.db.prepare('UPDATE remote_tool_deliveries SET result_json=? WHERE id=? AND result_json IS NULL').run(JSON.stringify(result), result.id)
  }
  toolDeliveries() {
    this.assertOpen()
    return this.db.prepare('SELECT d.*,r.result_json AS receipt_result FROM remote_tool_deliveries d LEFT JOIN remote_tool_receipts r ON r.id=d.id WHERE d.acked=0 ORDER BY d.rowid').all().map(row => ({ call: parseRemoteToolCall(JSON.parse(String(row.call_json))), result: row.result_json || row.receipt_result ? parseRemoteToolResult(JSON.parse(String(row.result_json || row.receipt_result))) : null }))
  }
  ackToolDelivery(id: string) { this.assertOpen(); this.db.prepare('UPDATE remote_tool_deliveries SET acked=1 WHERE id=?').run(id) }
  /** Startup recovery is deliberately conservative, including a crash before the claim. */
  recoverToolDeliveries() {
    for (const pending of this.toolDeliveries()) {
      if (pending.result) { this.saveToolDeliveryResult(pending.result); continue }
      const call = pending.call, s = call.scope, digest = createHash('sha256').update(remoteToolCallJson(call)).digest('hex')
      const key = createHash('sha256').update(JSON.stringify([s.organizationId,s.userId,s.agentId,s.sessionId,s.runId])).digest('hex')
      this.db.prepare("INSERT OR IGNORE INTO remote_tool_receipts VALUES (?,?,?,?,NULL,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run(call.id,digest,key,Number(call.operation.operation!=='read'))
      const result = this.finishToolCall(call.id,digest,{version:1,id:call.id,digest,status:'uncertain',error:'Device restarted during delivery. This operation was not replayed.'})
      this.saveToolDeliveryResult(result)
    }
  }

  /** Claim is synchronous and durable before invoking any remote tool. */
  claimToolCall(id: string, digest: string, runKey: string, mutating: boolean): { fresh: boolean; result: RemoteToolResult | null } {
    this.assertOpen()
    if (!id || id.length > 128 || !/^[a-f0-9]{64}$/.test(digest) || !/^[a-f0-9]{64}$/.test(runKey) || typeof mutating !== 'boolean') throw new LocalDataError(400, 'Invalid tool receipt.')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db.prepare('SELECT * FROM remote_tool_receipts WHERE id=?').get(id)
      if (row && (row.digest !== digest || row.run_key !== runKey || Boolean(row.mutating) !== mutating)) throw new LocalDataError(409, 'Tool call ID has different arguments.')
      if (!row) {
        if (mutating && this.db.prepare("SELECT 1 FROM remote_tool_receipts WHERE run_key=? AND mutating=1 AND (result_json IS NULL OR json_extract(result_json,'$.status')='uncertain') LIMIT 1").get(runKey)) throw new LocalDataError(409, 'This Run requires review after an unresolved mutation; no new mutation was started.')
        this.db.prepare("INSERT INTO remote_tool_receipts VALUES (?,?,?,?,NULL,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run(id, digest, runKey, mutating ? 1 : 0)
      }
      const receipt = { fresh: !row, result: row?.result_json ? parseRemoteToolResult(JSON.parse(String(row.result_json))) : null }
      this.db.exec('COMMIT')
      return receipt
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  finishToolCall(id: string, digest: string, value: RemoteToolResult): RemoteToolResult {
    this.assertOpen()
    const result = parseRemoteToolResult(value)
    if (result.id !== id || result.digest !== digest) throw new LocalDataError(409, 'Tool receipt scope mismatch.')
    const row = this.db.prepare('SELECT digest,result_json FROM remote_tool_receipts WHERE id=?').get(id)
    if (!row || row.digest !== digest) throw new LocalDataError(409, 'Tool call has no matching claim.')
    if (row.result_json) return parseRemoteToolResult(JSON.parse(String(row.result_json)))
    this.db.prepare('UPDATE remote_tool_receipts SET result_json=? WHERE id=? AND digest=? AND result_json IS NULL').run(JSON.stringify(result), id, digest)
    return parseRemoteToolResult(JSON.parse(String(this.db.prepare('SELECT result_json FROM remote_tool_receipts WHERE id=?').get(id)!.result_json)))
  }
  activityUnread(bySession=false) {
    this.assertOpen()
    return this.db.prepare(`SELECT s.agent_id,${bySession?'s.id AS session_id,':''}COUNT(DISTINCT m.run_id) AS unread_count FROM sessions s
      JOIN private_agents a ON a.agent_id=s.agent_id AND a.deleted_at IS NULL
      JOIN runs r ON r.session_id=s.id JOIN runtime_messages m ON m.run_id=r.id
      LEFT JOIN session_read_cursors c ON c.session_id=s.id
      LEFT JOIN private_task_receipts p ON p.id=r.id
      WHERE (COALESCE(json_extract(p.task_json,'$.automation'),'') NOT IN ('followup','schedule') OR json_extract(p.task_json,'$.followup_visible')=1) AND m.role='assistant' AND m.id>COALESCE(c.message_id,0) GROUP BY s.agent_id${bySession?',s.id':''}`).all() as Array<{agent_id:string;session_id?:string;unread_count:number}>
  }
  markSessionRead(agentId:string,sessionId:string,through:number) {
    this.session(agentId,sessionId)
    if(!Number.isSafeInteger(through)||through<0)throw new LocalDataError(422,'已读位置无效。')
    // UI runtime message ids have a fixed offset; use the displayed watermark,
    // never MAX(id) here, since newer output may have arrived since the fetch.
    const watermark=Math.max(0,through-1000000000)
    this.db.prepare(`INSERT INTO session_read_cursors VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET message_id=MAX(message_id,excluded.message_id)`).run(sessionId,watermark)
  }
  close() { if (!this.closed) { this.closed = true; this.db.close() } }
  rememberAgent(agent: PrivateAgent) {
    this.assertOpen()
    if (!agent.id || agent.id.length > 256 || !agent.name || agent.name.length > 512) throw new LocalDataError(422, '智能体信息无效。')
    this.db.prepare('INSERT INTO agents VALUES (?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name WHERE NOT EXISTS (SELECT 1 FROM private_agents WHERE agent_id=excluded.id)').run(agent.id, agent.name)
  }
  agent(id: string): PrivateAgent | undefined { this.assertOpen(); return this.db.prepare('SELECT id,name FROM agents WHERE id=?').get(id) as unknown as PrivateAgent | undefined }
  agents(): PrivateAgent[] { this.assertOpen(); return this.db.prepare('SELECT id,name FROM agents ORDER BY name,id').all() as unknown as PrivateAgent[] }
  hasProfile(id: string) { this.assertOpen(); return Boolean(this.db.prepare('SELECT 1 FROM private_agents WHERE agent_id=?').get(id)) }
  profile(id: string): PrivateAgentProfile {
    this.assertOpen()
    const row = this.db.prepare('SELECT profile_json FROM private_agents WHERE agent_id=? AND deleted_at IS NULL').get(id)
    if (!row) throw new LocalDataError(404, '智能体不存在。')
    return JSON.parse(String(row.profile_json)) as PrivateAgentProfile
  }
  profiles(): PrivateAgentProfile[] {
    this.assertOpen()
    return this.db.prepare('SELECT profile_json FROM private_agents WHERE deleted_at IS NULL ORDER BY rowid').all().map(row => JSON.parse(String(row.profile_json)) as PrivateAgentProfile)
  }
  saveProfile(profile: PrivateAgentProfile, expectedRevision?: number) {
    this.assertOpen()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const exists = this.hasProfile(profile.id)
      const current = exists ? this.profile(profile.id) : null
      if (expectedRevision !== undefined && current?.revision !== expectedRevision) throw new LocalDataError(409, '智能体已修改，请刷新后重试。')
      if (this.profiles().some(other => other.id !== profile.id && other.name === profile.name)) throw new LocalDataError(422, '已存在同名智能体。')
      this.rememberAgent(profile)
      this.db.prepare('INSERT INTO private_agents VALUES (?,?,NULL) ON CONFLICT(agent_id) DO UPDATE SET profile_json=excluded.profile_json').run(profile.id, JSON.stringify(profile))
      this.db.prepare('UPDATE agents SET name=? WHERE id=?').run(profile.name, profile.id)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    return this.profile(profile.id)
  }
  deleteProfile(id: string) {
    this.profile(id)
    this.db.prepare('UPDATE private_agents SET deleted_at=? WHERE agent_id=?').run(new Date().toISOString(), id)
  }
  skills(agentId: string): PrivateSkill[] {
    this.profile(agentId)
    return this.db.prepare('SELECT id,agent_id AS agentId,item_id AS itemId,version,sha256,name,description,bound_at AS boundAt FROM private_skills WHERE agent_id=? ORDER BY name,item_id').all(agentId) as unknown as PrivateSkill[]
  }
  attachSkill(skill: PrivateSkill) {
    this.profile(skill.agentId)
    this.db.prepare('INSERT INTO private_skills VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(agent_id,item_id) DO UPDATE SET version=excluded.version,sha256=excluded.sha256,name=excluded.name,description=excluded.description,bound_at=excluded.bound_at').run(skill.id, skill.agentId, skill.itemId, skill.version, skill.sha256, skill.name, skill.description, skill.boundAt)
    return this.skills(skill.agentId).find(row => row.itemId === skill.itemId)!
  }
  detachSkill(agentId: string, bindingId: string) {
    this.profile(agentId)
    if (!this.db.prepare('DELETE FROM private_skills WHERE agent_id=? AND id=?').run(agentId, bindingId).changes) throw new LocalDataError(404, '技能不存在。')
  }
  sessionHasWorkspace(sessionId: string, workspaceId: string) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(sessionId)
    if (!row) throw new LocalDataError(404, '本机会话不存在。')
    return this.sessionView(row).workspace_id === workspaceId
  }
  sessionAgent(sessionId: string) {
    this.assertOpen()
    const row = this.db.prepare('SELECT agent_id FROM sessions WHERE id=?').get(sessionId)
    return row ? String(row.agent_id) : undefined
  }
  currentWorkspace(agentId: string) {
    this.profile(agentId)
    return String(this.db.prepare('SELECT workspace_id FROM agent_workspace_defaults WHERE agent_id=?').get(agentId)?.workspace_id || privateWorkspaceId(agentId))
  }
  workspace(id: string) {
    this.assertOpen()
    return this.db.prepare('SELECT * FROM local_workspaces WHERE id=?').get(id) as { id: string; name: string; path: string | null; device: string | null; inode: string | null; created_at: string } | undefined
  }
  workspaces() { this.assertOpen(); return this.db.prepare('SELECT id,name FROM local_workspaces ORDER BY created_at,id').all().map(row => ({ id: String(row.id), name: String(row.name) })) }
  workspaceChoices(agentId: string, sessionId?: string) {
    const agent = this.profile(agentId)
    return { current_id: sessionId ? this.session(agentId, sessionId).workspace_id : this.currentWorkspace(agentId), can_manage: true,
      items: [{ id: privateWorkspaceId(agentId), name: `本机 · ${agent.name} 默认目录`, storage: 'local' }, ...this.db.prepare('SELECT id,name,path FROM local_workspaces ORDER BY created_at,id').all().map(row => ({ id: String(row.id), name: String(row.name), storage: 'local', ...(row.path ? { location: String(row.path) } : {}) }))] }
  }
  addWorkspace(input: { name: string; path?: string; device?: string; inode?: string }) {
    this.assertOpen()
    if (!input.name.trim() || input.name.length > 120) throw new LocalDataError(422, '空间名称应为 1–120 个字。')
    const id = `local-space:${randomUUID()}`
    this.db.prepare('INSERT INTO local_workspaces VALUES (?,?,?,?,?,?)').run(id, input.name.trim(), input.path || null, input.device || null, input.inode || null, new Date().toISOString())
    return id
  }
  folderPolicies(){
    this.assertOpen()
    return this.db.prepare('SELECT w.id,w.name,w.path,p.read_only,p.project_memory,p.file_access FROM local_workspaces w LEFT JOIN pending_folder_grants p ON p.workspace_id=w.id WHERE w.path IS NOT NULL').all().map(row=>({
      workspace_id:String(row.id),workspace_name:String(row.name),location:String(row.path),pending:row.read_only!=null,
      read_only:Boolean(row.read_only),project_memory:Boolean(row.project_memory),file_access:Boolean(row.file_access)
    }))
  }
  setPendingFolder(id:string,policy?:{read_only:boolean;project_memory:boolean;file_access:boolean}){
    this.assertOpen()
    if(!policy)this.db.prepare('DELETE FROM pending_folder_grants WHERE workspace_id=?').run(id)
    else this.db.prepare('INSERT OR REPLACE INTO pending_folder_grants VALUES (?,?,?,?)').run(id,+policy.read_only,+policy.project_memory,+policy.file_access)
  }
  workspaceIdForPath(path: string) {
    this.assertOpen()
    const row = this.db.prepare('SELECT id FROM local_workspaces WHERE path=?').get(path)
    return row ? String(row.id) : undefined
  }
  selectWorkspace(agentId: string, workspaceId: string, sessionId?: string) {
    if (!this.workspaceChoices(agentId).items.some(row => row.id === workspaceId)) throw new LocalDataError(403, '空间不可用。')
    const session = sessionId ? this.session(agentId, sessionId) : null
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (session) {
        this.setSessionWorkspace(session, workspaceId)
      }
      this.db.prepare('INSERT INTO agent_workspace_defaults VALUES (?,?) ON CONFLICT(agent_id) DO UPDATE SET workspace_id=excluded.workspace_id').run(agentId, workspaceId)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    return this.workspaceChoices(agentId, sessionId)
  }
  selectSessionWorkspace(agentId: string, sessionId: string, workspaceId: string) {
    const session = this.session(agentId, sessionId)
    if (session.workspace_id === workspaceId) return
    if (!this.workspaceChoices(agentId).items.some(row => row.id === workspaceId)) throw new LocalDataError(403, '空间不可用。')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.setSessionWorkspace(session, workspaceId)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  private setSessionWorkspace(session: PrivateSession, workspaceId: string) {
    this.db.prepare('INSERT OR IGNORE INTO run_workspaces SELECT id,? FROM runs WHERE session_id=?').run(session.workspace_id, session.id)
    this.db.prepare('INSERT INTO session_workspaces VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET workspace_id=excluded.workspace_id').run(session.id, workspaceId)
  }
  sessions(agentId: string): PrivateSession[] {
    this.assertOpen()
    return this.db.prepare('SELECT * FROM sessions WHERE agent_id=? ORDER BY created_at DESC,id DESC').all(agentId).map(row => this.sessionView(row))
  }
  private sessionView(row: Record<string, unknown>): PrivateSession {
    const hub = this.hubConversation(String(row.id))
    return { id: String(row.id), agent_id: String(row.agent_id), title: (row.title as string | null) || conversationTitle(String(this.db.prepare('SELECT m.content FROM messages m JOIN runs r ON r.id=m.run_id WHERE r.session_id=? ORDER BY m.id LIMIT 1').get(String(row.id))?.content || '')),
      workspace_id: String(this.db.prepare('SELECT workspace_id FROM session_workspaces WHERE session_id=?').get(String(row.id))?.workspace_id || privateWorkspaceId(String(row.agent_id))),
      room_id: null, work_item_id: null, task_id: null, scope: 'private', created_at: String(row.created_at), closed_at: null,
      ...(hub?{execution_kind:hub.kind,storage:'hub' as const,shared:true}:{}),
      ...(this.executionPreference(String(row.id))?{execution_preference:this.executionPreference(String(row.id))!,execution_setup_required:!this.executionReady(String(row.id))}:{}),
 }
  }
  session(agentId: string, id: string): PrivateSession {
    this.assertOpen()
    const row = this.db.prepare('SELECT * FROM sessions WHERE agent_id=? AND id=?').get(agentId, id)
    if (!row) throw new LocalDataError(404, '本机会话不存在。')
    return this.sessionView(row)
  }
  renameSession(agentId: string, id: string, title: string) {
    this.session(agentId, id)
    if (!title.trim() || title.length > 200) throw new LocalDataError(422, '会话标题需为 1–200 个字符。')
    this.db.prepare('UPDATE sessions SET title=? WHERE id=?').run(title.trim(), id)
  }
  deleteSession(agentId: string, id: string) {
    this.session(agentId, id)
    this.db.prepare('DELETE FROM sessions WHERE id=?').run(id)
  }
  messages(agentId: string, id: string) {
    this.session(agentId, id)
    return this.db.prepare(`SELECT m.id,m.run_id,m.role,m.content,m.tool_name,m.tool_call_id,m.is_error,m.created_at,COALESCE(e.state,'failed') AS run_state,r.failure_message,r.started_at AS run_started_at,e.ended_at AS run_ended_at FROM (SELECT m.id AS id,m.run_id,'user' AS role,m.content,NULL AS tool_name,NULL AS tool_call_id,0 AS is_error,m.created_at,COALESCE((SELECT history_order FROM shared_run_receipts WHERE run_id=r.id),1000000000000+r.rowid) AS run_order
      FROM messages m JOIN runs r ON r.id=m.run_id WHERE r.session_id=?
      UNION ALL SELECT m.id+1000000000,m.run_id,m.role,m.content,m.tool_name,m.tool_call_id,m.is_error,m.created_at,COALESCE((SELECT history_order FROM shared_run_receipts WHERE run_id=r.id),1000000000000+r.rowid) AS run_order FROM runtime_messages m JOIN runs r ON r.id=m.run_id WHERE r.session_id=?) m JOIN runs r ON r.id=m.run_id LEFT JOIN execution_runs e ON e.run_id=m.run_id ORDER BY m.run_order,CASE WHEN m.role='segmentBoundary' AND json_valid(m.content) THEN CASE WHEN json_extract(m.content,'$.continued_from') IS NOT NULL THEN 0 ELSE 1 END ELSE 1 END,m.created_at,m.id`).all(id,id)
  }
  recordTiming(runId: string, phase: string, elapsedMs: number) {
    this.assertOpen()
    if (!['factory_ready','executor_ready','native_ready','model_request','model_activity','first_text','result','cleanup_done'].includes(phase) || !Number.isFinite(elapsedMs) || elapsedMs < 0) return
    this.db.prepare('INSERT OR IGNORE INTO run_timings VALUES (?,?,?)').run(runId,phase,Math.round(elapsedMs))
  }
  runs(agentId: string, id: string) {
    this.session(agentId, id)
    return this.db.prepare("SELECT r.id AS run_id,COALESCE(e.state,'failed') AS state,r.started_at,COALESCE(e.ended_at,r.started_at) AS ended_at,r.failure_message FROM runs r LEFT JOIN execution_runs e ON e.run_id=r.id WHERE r.session_id=? ORDER BY COALESCE((SELECT history_order FROM shared_run_receipts WHERE run_id=r.id),1000000000000+r.rowid)").all(id).map((row):Record<string,unknown>=>({...row,timings:Object.fromEntries(this.db.prepare('SELECT phase,elapsed_ms FROM run_timings WHERE run_id=?').all(String(row.run_id)).map(t=>[String(t.phase),Number(t.elapsed_ms)]))}))
  }
  beginRun(agentId: string, sessionId: string, query: string, remoteRunId?: string): string {
    const session=this.session(agentId, sessionId),hub=this.hubConversation(sessionId)
    let continuation:PrivateTask['continuation']
    if(hub?.kind!=='hub-device')throw new LocalDataError(409,'会话必须由 Hub 管理。')
    {
      const receipt=hub.kind==='hub-device'&&remoteRunId?this.remoteReceipt(remoteRunId):undefined
      const task=receipt&&!receipt.finished?JSON.parse(receipt.task_json) as PrivateTask:undefined
      if(!task||task.agent_id!==agentId||task.session_id!==sessionId||task.workspace_ref!==session.workspace_id||task.message!==query)throw new LocalDataError(409,'Hub 会话只能通过统一任务入口运行。')
      continuation=task.continuation
    }
    if (!query.trim() || query.length > 256_000) throw new LocalDataError(422, '消息为空或过长。')
    const id = remoteRunId!, now = new Date().toISOString()
    if (!/^local-[a-f0-9-]{36}$/.test(id) || this.db.prepare('SELECT 1 FROM runs WHERE id=?').get(id)) throw new LocalDataError(409,'任务标识无效或已经执行。')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (this.db.prepare("SELECT 1 FROM execution_runs e JOIN runs r ON r.id=e.run_id WHERE r.session_id=? AND e.state IN ('running','cancelling')").get(sessionId)) throw new LocalDataError(409, '这个会话正在执行，请稍后重试。')
      this.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run(id,sessionId,now,'')
      this.db.prepare('INSERT INTO run_workspaces VALUES (?,?)').run(id, this.session(agentId, sessionId).workspace_id)
      this.db.prepare("INSERT INTO execution_runs VALUES (?,'running',NULL)").run(id)
      if(continuation)this.db.prepare("INSERT INTO runtime_messages(run_id,role,content,created_at) VALUES (?,'segmentBoundary',?,?)").run(id,JSON.stringify({at:now,request_id:continuation.request_id,continued_from:continuation.source_run_id}),now)
      this.db.prepare('INSERT INTO messages(run_id,content,created_at) VALUES (?,?,?)').run(id,query,now)
      this.db.prepare("UPDATE sessions SET title=? WHERE id=? AND trim(COALESCE(title,''))=''").run(conversationTitle(query),sessionId)
      this.db.exec('COMMIT')
    } catch(error) { this.db.exec('ROLLBACK'); throw error }
    return id
  }
  history(agentId: string, sessionId: string): Message[] {
    const workspaceId = this.session(agentId,sessionId).workspace_id
    const hubDevice = this.hubConversation(sessionId)?.kind === 'hub-device'
    const synced = hubDevice ? new Set(this.db.prepare('SELECT a.run_id FROM shared_run_receipts a JOIN runs r ON r.id=a.run_id WHERE r.session_id=?').all(sessionId).map(row=>row.run_id)) : undefined
    const rows = this.messages(agentId,sessionId).filter(row => !synced || synced.has(row.run_id)).filter(row => !['finalAnswer','segmentBoundary','userQueued','runtime.compaction'].includes(String(row.role))).filter(row => (this.db.prepare('SELECT workspace_id FROM run_workspaces WHERE run_id=?').get(String(row.run_id))?.workspace_id || privateWorkspaceId(agentId)) === workspaceId || ['user','assistant'].includes(String(row.role)))
    const repaired: typeof rows = []
    const pending = new Map<string,typeof rows[number]>()
    const finish = () => {
      for (const row of pending.values()) repaired.push({...row,role:'toolResult',content:'工具执行已中断，操作结果未确认。',is_error:1})
      pending.clear()
    }
    let previousRun: unknown
    for (const row of rows) {
      if (previousRun !== row.run_id) finish()
      previousRun = row.run_id
      if (row.role === 'toolCall') pending.set(String(row.tool_call_id),row)
      if (row.role === 'toolResult') pending.delete(String(row.tool_call_id))
      repaired.push(row)
    }
    finish()
    return repaired.map(row => {
      const text=row.tool_name==='memory'?memoryContext(String(row.content)):String(row.content)
      // Reuse the durable tool-row format accepted by the shared harness history adapter.
      if(row.role==='reasoning')return {role:'assistant',content:[{type:'reasoning',text}]} as Message
      if(row.role==='toolCall'||row.role==='toolResult')return {role:row.role,content:text,toolCallId:String(row.tool_call_id),toolName:String(row.tool_name),isError:Boolean(row.is_error)} as unknown as Message
      return {role:row.role==='assistant'?'assistant':'user',content:[{type:'text',text}]} as Message
    })
  }
  appendRuntimeMessage(runId: string, role: string, content: string, toolName?: string, toolCallId?: string, isError = false) {
    this.assertOpen()
    const result=this.db.prepare('INSERT INTO runtime_messages(run_id,role,content,tool_name,tool_call_id,is_error,created_at) VALUES (?,?,?,?,?,?,?)').run(runId,role,content,toolName || null,toolCallId || null,Number(isError),new Date().toISOString())
    return Number(result.lastInsertRowid)+1000000000
  }
  finishRun(runId: string, state: 'completed'|'failed'|'cancelled', message = '') {
    this.assertOpen()
    this.db.exec('BEGIN IMMEDIATE')
    try { this.db.prepare('UPDATE runs SET failure_message=? WHERE id=?').run(message,runId); this.db.prepare('UPDATE execution_runs SET state=?,ended_at=? WHERE run_id=?').run(state,new Date().toISOString(),runId); this.db.exec('COMMIT') }
    catch(error) { this.db.exec('ROLLBACK'); throw error }
  }
  markSharedAgent(agentId: string) { this.profile(agentId); this.db.prepare('INSERT OR IGNORE INTO shared_agent_ids VALUES (?)').run(agentId) }
  isSharedAgent(agentId: string) { this.assertOpen(); return Boolean(this.db.prepare('SELECT 1 FROM shared_agent_ids WHERE agent_id=?').get(agentId)) }
  hasSession(agentId: string, id: string) { this.assertOpen(); return Boolean(this.db.prepare('SELECT 1 FROM sessions WHERE agent_id=? AND id=?').get(agentId,id)) }
  sharedSessions(agentId: string) {
    return this.sessions(agentId).filter(s=>Boolean(this.db.prepare('SELECT 1 FROM shared_session_links WHERE session_id=? AND deleted=0').get(s.id)))
  }
  conversationLink(id: string) { this.assertOpen();return this.db.prepare('SELECT * FROM shared_session_links WHERE session_id=?').get(id) as {registered:number;deleted:number;last_error:string;synced_at:string|null}|undefined }
  conversationSynced(id: string, runId?: string,historyOrder?:number) {
    this.assertOpen()
    if(runId)this.db.prepare('INSERT INTO shared_run_receipts VALUES (?,?) ON CONFLICT(run_id) DO UPDATE SET history_order=COALESCE(excluded.history_order,history_order)').run(runId,historyOrder||null)
    this.db.prepare("UPDATE shared_session_links SET registered=1,last_error='',synced_at=? WHERE session_id=?").run(new Date().toISOString(),id)
  }
  conversationSyncFailed(id:string,message:string,deleted=false) { this.assertOpen();this.db.prepare('UPDATE shared_session_links SET last_error=?,deleted=? WHERE session_id=?').run(message.slice(0,500),Number(deleted),id) }
  conversationUpload(agentId: string,id: string,deviceId: string,runId?: string): SharedConversationUpload {
    const hub=this.hubConversation(id)
    if(!(hub?.kind==='hub-device'&&runId&&this.remoteReceipt(runId)))throw new LocalDataError(409,'Hub 会话只接受已派发任务的回执。')
    const session=this.session(agentId,id)
    const run=runId?this.runs(agentId,id).find(r=>r.run_id===runId):undefined
    if(runId&&(!run||!['completed','failed','cancelled'].includes(String(run.state))))throw new LocalDataError(409,'回合尚未结束。')
    return {version:1,device_id:deviceId,session:{id:session.id,title:session.title,created_at:session.created_at},...(run?{run:{id:String(run.run_id),state:run.state as SharedConversationRun['state'],started_at:String(run.started_at),ended_at:String(run.ended_at),failure_message:String(run.failure_message||''),messages:this.messages(agentId,id).filter(m=>m.run_id===runId).map(m=>({role:String(m.role),content:String(m.content),tool_name:m.tool_name as string|null,tool_call_id:m.tool_call_id as string|null,is_error:Boolean(m.is_error),created_at:String(m.created_at)}))}}:{})}
  }
  importSharedConversation(agentId: string,session:{id:string;title:string|null;created_at:string},runs:SharedConversationRun[],hub?:{workspace:string;kind:'hub-loop'|'hub-device';mode:'cloud_loop'|'device_loop'}) {
    this.profile(agentId)
    this.db.exec('BEGIN IMMEDIATE')
    try{
      const exists=this.db.prepare('SELECT agent_id FROM sessions WHERE id=?').get(session.id)
      if(exists&&exists.agent_id!==agentId)throw new LocalDataError(409,'会话身份冲突。')
      if(!exists){this.db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(session.id,agentId,session.title,session.created_at);this.db.prepare('INSERT INTO session_workspaces VALUES (?,?)').run(session.id,this.currentWorkspace(agentId))}
      else if(session.title)this.db.prepare('UPDATE sessions SET title=? WHERE id=?').run(session.title,session.id)
      this.db.prepare("INSERT INTO shared_session_links(session_id,registered,synced_at) VALUES (?,1,?) ON CONFLICT(session_id) DO UPDATE SET registered=1,last_error='',synced_at=excluded.synced_at").run(session.id,new Date().toISOString())
      if(hub){
        const prior=this.hubConversation(session.id)
        if(prior&&prior.kind!==hub.kind)throw new LocalDataError(409,'Hub 会话类型已变化。')
        this.db.prepare('INSERT INTO hub_conversation_sessions(session_id,workspace_id,kind) VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET workspace_id=excluded.workspace_id').run(session.id,hub.workspace,hub.kind)
        // Hub bindings decide whether an imported conversation is runnable.
        // A pending local preference tracks a switch initiated by this App.
        this.db.prepare('INSERT OR IGNORE INTO execution_preferences VALUES (?,?,1)').run(session.id,hub.mode)
        this.markSharedAgent(agentId)
      }
      for(const run of runs){
        const old=this.db.prepare('SELECT session_id FROM runs WHERE id=?').get(run.id)
        if(old&&old.session_id!==session.id)throw new LocalDataError(409,'会话回合身份冲突。')
        if(!old){
          this.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run(run.id,session.id,run.started_at,run.failure_message)
          this.db.prepare('INSERT INTO execution_runs VALUES (?,?,?)').run(run.id,run.state,run.ended_at)
          this.db.prepare('INSERT INTO run_workspaces VALUES (?,?)').run(run.id,this.session(agentId,session.id).workspace_id)
          for(const m of run.messages){
            if(m.role==='user')this.db.prepare('INSERT INTO messages(run_id,content,created_at) VALUES (?,?,?)').run(run.id,m.content,m.created_at)
            else this.db.prepare('INSERT INTO runtime_messages(run_id,role,content,tool_name,tool_call_id,is_error,created_at) VALUES (?,?,?,?,?,?,?)').run(run.id,m.role,m.content,m.tool_name||null,m.tool_call_id||null,Number(Boolean(m.is_error)),m.created_at)
          }
        }
        this.db.prepare('INSERT INTO shared_run_receipts VALUES (?,?) ON CONFLICT(run_id) DO UPDATE SET history_order=COALESCE(excluded.history_order,history_order)').run(run.id,run.history_order||null)
      }
      this.db.exec('COMMIT')
    }catch(e){this.db.exec('ROLLBACK');throw e}
    return this.session(agentId,session.id)
  }
  hubConversation(sid:string) {
    this.assertOpen()
    const row=this.db.prepare('SELECT workspace_id,kind FROM hub_conversation_sessions WHERE session_id=?').get(sid)
    return row?{workspace_id:String(row.workspace_id),kind:row.kind==='hub-device'?'hub-device' as const:'hub-loop' as const}:undefined
  }
  importHubConversation(agent:string,session:{id:string;title:string|null;created_at:string;workspace_id:string|null;execution_kind?:string;execution_preference?:'cloud_loop'|'device_loop'}) {
    if(!session.workspace_id)throw new LocalDataError(502,'Hub 会话缺少身份工作空间。')
    const kind=session.execution_kind==='hub-device'?'hub-device':'hub-loop'
    return this.importSharedConversation(agent,session,[],{workspace:session.workspace_id,kind,mode:kind==='hub-loop'?'cloud_loop':session.execution_preference||'device_loop'})
  }
  remoteConsent(sessionId:string) { this.assertOpen();return this.db.prepare('SELECT * FROM private_task_consents WHERE session_id=?').get(sessionId) as {session_id:string;node_id:string;workspace_id:string;consent_id:string;enabled:number}|undefined }
  executionPreference(sid:string):'cloud_loop'|'device_loop'|null {
    this.assertOpen();const row=this.db.prepare('SELECT mode FROM execution_preferences WHERE session_id=?').get(sid)
    return row?.mode as 'cloud_loop'|'device_loop'|undefined|| (this.cloudToolConsent(sid)?'cloud_loop':null)
  }
  nativePermissionMode(agent:string,sid:string):'request'|'full' {
    this.assertOpen();if(!this.hasSession(agent,sid))throw new LocalDataError(404,'本机私聊不存在。')
    return this.db.prepare('SELECT mode FROM native_permission_preferences WHERE session_id=?').get(sid)?.mode==='full'?'full':'request'
  }
  setNativePermissionMode(agent:string,sid:string,mode:unknown) {
    this.nativePermissionMode(agent,sid)
    if(mode!=='request'&&mode!=='full')throw new LocalDataError(422,'权限模式无效。')
    this.db.prepare('INSERT INTO native_permission_preferences VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET mode=excluded.mode').run(sid,mode)
    return mode
  }
  executionReady(sid:string) { this.assertOpen();const row=this.db.prepare('SELECT ready FROM execution_preferences WHERE session_id=?').get(sid);return !row||Boolean(row.ready) }
  setExecutionPreference(agent:string,sid:string,mode:'cloud_loop'|'device_loop',ready=false) {
    this.session(agent,sid)
    this.db.prepare('INSERT INTO execution_preferences VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET mode=excluded.mode,ready=excluded.ready').run(sid,mode,Number(ready))
  }
  cloudToolConsent(sid:string) { this.assertOpen();return this.db.prepare('SELECT * FROM cloud_tool_consents WHERE session_id=?').get(sid) as {session_id:string;node_id:string;workspace_id:string;consent_id:string;enabled:number;read_only:number;workspace_identity:string}|undefined }
  workspaceGrantsForDevice(node:string) {
    this.assertOpen()
    return this.db.prepare(`SELECT g.*, EXISTS(SELECT 1 FROM agent_workspace_file_access WHERE grant_id=g.id) AS file_access
      FROM agent_workspace_grants g JOIN shared_agent_ids USING(agent_id)
      WHERE g.node_id=? AND g.workspace_id GLOB 'local-space:*'`).all(node) as Array<NonNullable<ReturnType<PrivateStore['workspaceGrant']>> & {agent_id:string}>
  }
  workspaceGrant(agent: string, id: string) {
    this.assertOpen()
    return this.db.prepare('SELECT *, EXISTS(SELECT 1 FROM agent_workspace_file_access WHERE grant_id=g.id) AS file_access FROM agent_workspace_grants g WHERE agent_id=? AND id=?').get(agent, id) as {
      id: string; node_id: string; workspace_id: string; workspace_identity: string; read_only: number; project_memory: number; file_access: number
    } | undefined
  }
  remoteNativeAccess(connection:string,enabled?:boolean){
    this.assertOpen()
    if(enabled===false)this.db.prepare('INSERT OR IGNORE INTO native_remote_disabled VALUES (?)').run(connection)
    if(enabled===true)this.db.prepare('DELETE FROM native_remote_disabled WHERE connection_id=?').run(connection)
    return !this.db.prepare('SELECT 1 FROM native_remote_disabled WHERE connection_id=?').get(connection)
  }
  nativeConsents(){
    this.assertOpen()
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_runtime_consents'").get())return []
    return this.db.prepare('SELECT connection_id,policy FROM native_runtime_consents').all() as {connection_id:string;policy:string}[]
  }
  hasNativePolicy(policy:string) {
    this.assertOpen()
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_runtime_consents'").get()) return false
    return Boolean(this.db.prepare('SELECT 1 FROM native_runtime_consents WHERE policy=? LIMIT 1').get(policy))
  }
  nativeConsent(connection: string, policy: string, accept = false) {
    this.assertOpen()
    this.db.exec('CREATE TABLE IF NOT EXISTS native_runtime_consents(connection_id TEXT PRIMARY KEY, policy TEXT NOT NULL, accepted_at TEXT NOT NULL)')
    if (accept) this.db.prepare('INSERT INTO native_runtime_consents VALUES (?,?,?) ON CONFLICT(connection_id) DO UPDATE SET policy=excluded.policy,accepted_at=excluded.accepted_at').run(connection, policy, new Date().toISOString())
    return Boolean(this.db.prepare('SELECT 1 FROM native_runtime_consents WHERE connection_id=? AND policy=?').get(connection, policy))
  }
  saveWorkspaceGrant(agent: string, id: string, node: string, workspace: string, identity: string, readOnly: boolean, projectMemory: boolean, fileAccess = false) {
    this.assertOpen()
    this.db.prepare('INSERT INTO agent_workspace_grants VALUES (?,?,?,?,?,?,?)').run(id, agent, node, workspace, identity, Number(readOnly), Number(projectMemory))
    if (fileAccess) this.db.prepare('INSERT INTO agent_workspace_file_access VALUES (?)').run(id)
  }
  retireWorkspaceGrants(agent: string, workspace: string, node: string, current: string) {
    this.assertOpen()
    this.db.prepare('DELETE FROM agent_workspace_grants WHERE agent_id=? AND workspace_id=? AND node_id=? AND id<>?').run(agent, workspace, node, current)
  }
  replaceWorkspaceGrant(agent:string,id:string,node:string,workspace:string,identity:string,readOnly:boolean,projectMemory:boolean,fileAccess:boolean){
    this.assertOpen()
    this.db.exec('BEGIN IMMEDIATE')
    try{
      const old=this.db.prepare('SELECT agent_id,node_id,workspace_id FROM agent_workspace_grants WHERE id=?').get(id) as {agent_id:string;node_id:string;workspace_id:string}|undefined
      if(old&&(old.agent_id!==agent||old.node_id!==node||old.workspace_id!==workspace))throw new LocalDataError(409,'空间授权标识已被使用。')
      this.db.prepare('DELETE FROM agent_workspace_file_access WHERE grant_id=?').run(id)
      this.db.prepare('DELETE FROM agent_workspace_grants WHERE id=?').run(id)
      this.saveWorkspaceGrant(agent,id,node,workspace,identity,readOnly,projectMemory,fileAccess)
      this.db.exec('COMMIT')
    }catch(error){this.db.exec('ROLLBACK');throw error}
  }
  projectMemoryConsent(sid:string,consent:string) { this.assertOpen();return Boolean(this.db.prepare('SELECT 1 FROM project_memory_consents WHERE session_id=? AND consent_id=? AND enabled=1').get(sid,consent)) }
  setProjectMemoryConsent(sid:string,consent:string,enabled:boolean) { this.assertOpen();this.db.prepare('INSERT INTO project_memory_consents VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET consent_id=excluded.consent_id,enabled=excluded.enabled').run(sid,consent,Number(enabled)) }
  setCloudToolConsent(agent:string,sid:string,node:string,enabled:boolean,consent:string,readOnly:boolean,identity:string) {
    const session=this.session(agent,sid)
    if(!this.conversationLink(sid)?.registered||!this.isSharedAgent(agent))throw new LocalDataError(409,'请先同步普通私人会话。')
    if(enabled&&this.remoteConsent(sid)?.enabled)throw new LocalDataError(409,'请先关闭本机智能体跨端执行授权。')
    this.db.prepare('INSERT INTO cloud_tool_consents VALUES (?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET node_id=excluded.node_id,workspace_id=excluded.workspace_id,consent_id=excluded.consent_id,enabled=excluded.enabled,read_only=excluded.read_only,workspace_identity=excluded.workspace_identity').run(sid,node,session.workspace_id,consent,Number(enabled),Number(readOnly),identity)
  }
  setRemoteConsent(agentId:string,sessionId:string,nodeId:string,enabled:boolean,consentId:string) {
    const session=this.session(agentId,sessionId)
    if(enabled&&this.cloudToolConsent(sessionId)?.enabled)throw new LocalDataError(409,'请先关闭云端智能体的本机工具授权。')
    this.db.prepare('INSERT INTO private_task_consents VALUES (?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET node_id=excluded.node_id,workspace_id=excluded.workspace_id,consent_id=excluded.consent_id,enabled=excluded.enabled').run(sessionId,nodeId,session.workspace_id,consentId,Number(enabled))
    return this.remoteConsent(sessionId)!
  }
  remoteReceipt(id:string) { this.assertOpen();return this.db.prepare('SELECT * FROM private_task_receipts WHERE id=?').get(id) as {id:string;task_json:string;snapshot_json:string;revision:number;ack_revision:number;cursor:number;finished:number;terminal_acked:number;failure:string}|undefined }
  claimRemoteTask(task:PrivateTask) {
    this.session(task.agent_id,task.session_id)
    if(this.remoteReceipt(task.id))return false
    if(this.db.prepare('SELECT 1 FROM runs WHERE id=?').get(task.id))throw new LocalDataError(409,'任务已存在，不能重复执行。')
    this.db.prepare('INSERT INTO private_task_receipts(id,task_json,snapshot_json) VALUES (?,?,?)').run(task.id,JSON.stringify(task),JSON.stringify({phase:'preparing',output:'',approvals:[]}))
    return true
  }
  saveRemoteSnapshot(id:string,snapshot:PrivateTaskSnapshot) {
    this.assertOpen();const json=JSON.stringify(snapshot)
    this.db.prepare('UPDATE private_task_receipts SET snapshot_json=?,revision=revision+1 WHERE id=? AND snapshot_json<>?').run(json,id,json)
  }
  finishRemoteTask(id:string,failure='') {this.assertOpen();this.db.prepare('UPDATE private_task_receipts SET finished=1,revision=revision+1,failure=? WHERE id=? AND finished=0').run(failure,id)}
  remoteCursor(id:string,cursor:number){this.assertOpen();this.db.prepare('UPDATE private_task_receipts SET cursor=MAX(cursor,?) WHERE id=?').run(cursor,id)}
  remotePendingReports() { this.assertOpen();return this.db.prepare('SELECT id FROM private_task_receipts WHERE revision>ack_revision OR (finished=1 AND terminal_acked=0)').all().map(r=>this.remoteReceipt(String(r.id))!) }
  ackRemoteReport(id:string,revision:number,terminal:boolean,followupVisible?:boolean) {this.assertOpen();if(typeof followupVisible==='boolean')this.db.prepare("UPDATE private_task_receipts SET task_json=json_set(task_json,'$.followup_visible',?) WHERE id=?").run(Number(followupVisible),id);this.db.prepare('UPDATE private_task_receipts SET ack_revision=MAX(ack_revision,?),terminal_acked=MAX(terminal_acked,?) WHERE id=?').run(revision,Number(terminal),id)}
}
