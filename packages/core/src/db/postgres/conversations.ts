import { TURN_JSON_BYTES, TURN_MAX_MESSAGES, TURN_MESSAGE_BYTES } from '@synbeat/types'
import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient, QueryResultRow } from 'pg'
import { PostgresDatabase, type TenantScope } from './client.js'

export class ConversationStoreError extends Error {
  constructor(readonly statusCode: 404 | 409 | 422, message: string) { super(message); this.name = 'ConversationStoreError' }
}
const missing = () => new ConversationStoreError(404,'资源不存在或无权访问。')
const conflict = () => new ConversationStoreError(409,'记录已变化或仍被会话引用，请刷新后重试。')
const invalid = () => new ConversationStoreError(422,'智能体、空间或会话参数无效。')
export interface PrivateAgentInput {
  name: string; harnessKind: string; harnessConfig?: Record<string,unknown>; capabilities?: string[]
  llmModel?: string | null; avatarDataUrl?: string | null
}
export interface PrivateAgentRecord {
  id: string; organizationId: string; userId: number; workspaceId: string; name: string; harnessKind: string
  harnessConfigJson: string; capabilitiesJson: string; llmModel: string | null; avatarDataUrl: string | null
  version: number; createdAt: string; updatedAt: string
}
export interface PrivateWorkspaceRecord {
  id: string; organizationId: string; userId: number; slug: string; name: string; kind: 'project'; visibility: 'personal'
  status: 'active' | 'archived'; version: number; createdAt: string; updatedAt: string
}
export interface PrivateSessionRecord {
  id: string; organizationId: string; userId: number; agentId: string; workspaceId: string; title: string | null
  scope: 'private'; version: number; lastSequence: number; createdAt: string; closedAt: string | null
}
export interface CompletedTurnInput {
  requestId: string; state: 'completed' | 'failed' | 'cancelled'
  failureCode?: string | null; failureMessage?: string | null
  messages: { role: 'user' | 'assistant' | 'toolCall' | 'toolResult' | 'reasoning'; content: string
    toolName?: string | null; toolCallId?: string | null; isError?: boolean }[]
}
export interface TurnReceipt { id: string; sequence: number; state: CompletedTurnInput['state'] }
export interface HistoryCursor { turn: number; message: number }
export interface PrivateHistoryRecord {
  id: number; run_id: string; role: string; content: string; tool_name: string | null; tool_call_id: string | null
  run_state: CompletedTurnInput['state']
  failure_code?: string | null; failure_message?: string | null
  is_error: boolean; created_at: string; run_started_at: string; run_ended_at: string; workspace_id: string
  turn_sequence: number; message_sequence: number
  legacy_run?: {state:string;attempt:number;parent_run_id:string|null;failure_code:string|null;failure_message:string|null;timeout_at:string|null;workspace_id:string|null}
}
export interface PrivateHistoryPage { items: PrivateHistoryRecord[]; next: HistoryCursor | null; revision: string }

/** Async port used by HTTP. No runtime launch, credentials, filesystem or SQLite dependency. */
export interface PrivateConversationStore {
  createAgent(input: PrivateAgentInput): Promise<PrivateAgentRecord>
  listAgents(limit?: number, offset?: number): Promise<PrivateAgentRecord[]>
  agent(id: string): Promise<PrivateAgentRecord>
  updateAgent(id: string, version: number, patch: Partial<PrivateAgentInput>): Promise<PrivateAgentRecord>
  removeAgent(id: string): Promise<void>
  createWorkspace(name: string): Promise<PrivateWorkspaceRecord>
  workspaces(limit?: number, offset?: number): Promise<PrivateWorkspaceRecord[]>
  updateWorkspace(id: string, version: number, patch: { name?: string; status?: 'active' | 'archived' }): Promise<PrivateWorkspaceRecord>
  createSession(agentId: string, input?: { workspaceId?: string; title?: string; requestId?: string }): Promise<PrivateSessionRecord>
  sessions(agentId: string, limit?: number, offset?: number): Promise<PrivateSessionRecord[]>
  session(agentId: string, id: string): Promise<PrivateSessionRecord>
  renameSession(agentId: string, id: string, version: number, title: string): Promise<PrivateSessionRecord>
  closeSession(agentId: string, id: string, version: number): Promise<PrivateSessionRecord>
  removeSession(agentId: string, id: string, version: number): Promise<void>
  /** `latest` serves the newest rows of a session, completed to the turn they
   * start in and oldest first. `after` then names the first turn already shown. */
  history(agentId: string, sessionId: string, limit?: number, after?: HistoryCursor, latest?: boolean): Promise<PrivateHistoryPage>
}

const iso = (value: Date) => value.toISOString()
const historyRows = `SELECT m.id,coalesce(r.execution_job_id,r.id) AS run_id,r.state AS run_state,r.failure_code,r.failure_message,m.role,m.content,m.tool_name,m.tool_call_id,m.is_error,m.created_at,
  r.started_at AS run_started_at,r.ended_at AS run_ended_at,r.sequence AS turn_sequence,m.sequence AS message_sequence,r.legacy_source AS legacy_run
  FROM public.runs r JOIN public.messages m ON m.run_id=r.id AND m.organization_id=r.organization_id AND m.user_id=r.user_id`
type HistoryRow = QueryResultRow & { id: number | string; legacy_run?: unknown; failure_code?: string | null; failure_message?: string | null
  created_at: Date; run_started_at: Date; run_ended_at: Date; turn_sequence: number; message_sequence: number }
// The public run identity must match the live task. The transcript row ID
// remains internal; imported turns without an execution retain their ID.
const historyRecord = ({ legacy_run, failure_code, failure_message, ...row }: HistoryRow, workspaceId: string): PrivateHistoryRecord =>
  ({ ...row, ...(legacy_run ? { legacy_run } : {}), ...(failure_code ? { failure_code } : {}), ...(failure_message ? { failure_message } : {}),
    id: Number(row.id), created_at: iso(row.created_at), run_started_at: iso(row.run_started_at), run_ended_at: iso(row.run_ended_at), workspace_id: workspaceId }) as PrivateHistoryRecord
type AgentRow = QueryResultRow & { id:string; organization_id:string; user_id:number; workspace_id:string; name:string; harness_kind:string;
  harness_config:Record<string,unknown>; capabilities:string[]; llm_model:string|null; avatar_data_url:string|null; version:number; created_at:Date; updated_at:Date }
type WorkspaceRow = QueryResultRow & { id:string; organization_id:string; user_id:number; slug:string; name:string; kind:'project'; visibility:'personal'; status:'active'|'archived'; version:number; created_at:Date; updated_at:Date }
type SessionRow = { id:string; organization_id:string; user_id:number; agent_id:string; workspace_id:string; title:string|null; scope:'private'; version:number; last_sequence:number; created_at:Date; closed_at:Date|null; deleted_at:Date|null }
const agentRecord = (r:AgentRow): PrivateAgentRecord => ({ id:r.id,organizationId:r.organization_id,userId:r.user_id,workspaceId:r.workspace_id,name:r.name,harnessKind:r.harness_kind,
  harnessConfigJson:JSON.stringify(r.harness_config),capabilitiesJson:JSON.stringify(r.capabilities),llmModel:r.llm_model,avatarDataUrl:r.avatar_data_url,version:r.version,createdAt:iso(r.created_at),updatedAt:iso(r.updated_at) })
const workspaceRecord = (r:WorkspaceRow): PrivateWorkspaceRecord => ({ id:r.id,organizationId:r.organization_id,userId:r.user_id,slug:r.slug,name:r.name,kind:r.kind,visibility:r.visibility,status:r.status,version:r.version,createdAt:iso(r.created_at),updatedAt:iso(r.updated_at) })
const sessionRecord = (r:SessionRow): PrivateSessionRecord => ({ id:r.id,organizationId:r.organization_id,userId:r.user_id,agentId:r.agent_id,workspaceId:r.workspace_id,title:r.title,scope:r.scope,version:r.version,lastSequence:r.last_sequence,createdAt:iso(r.created_at),closedAt:r.closed_at ? iso(r.closed_at) : null })
function string(value: unknown, max: number, empty = false): string {
  if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > max || value.includes('\0')) throw invalid()
  return value
}
function page(limit: number, offset = 0) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) throw invalid()
}
function version(value:number) { if (!Number.isInteger(value) || value < 1) throw invalid() }
function json(value: unknown, max = 64 * 1024): string {
  try {
    const encoded = JSON.stringify(value)
    if (!encoded || Buffer.byteLength(encoded) > max) throw invalid()
    const pending: unknown[] = [JSON.parse(encoded)]
    while (pending.length) {
      const item = pending.pop()
      if (typeof item === 'string' && item.includes('\0')) throw invalid()
      if (item && typeof item === 'object') for (const [key,child] of Object.entries(item)) { if (key.includes('\0')) throw invalid(); pending.push(child) }
    }
    return encoded
  }
  catch { throw invalid() }
}
function agentPatch(input:Partial<PrivateAgentInput>): Record<string,unknown> {
  const patch: Record<string,unknown> = {}
  if (input.name !== undefined) patch.name = string(input.name,80).trim()
  if (input.harnessKind !== undefined) patch.harness_kind = string(input.harnessKind,80)
  if (input.harnessConfig !== undefined) {
    if (!input.harnessConfig || typeof input.harnessConfig !== 'object' || Array.isArray(input.harnessConfig)) throw invalid()
    patch.harness_config = json(input.harnessConfig)
  }
  if (input.capabilities !== undefined) {
    if (!Array.isArray(input.capabilities) || input.capabilities.length > 100) throw invalid()
    patch.capabilities = json(input.capabilities.map(value => string(value,100)))
  }
  if (input.llmModel !== undefined) patch.llm_model = input.llmModel === null ? null : string(input.llmModel,200,true)
  if (input.avatarDataUrl !== undefined) patch.avatar_data_url = input.avatarDataUrl === null ? null : string(input.avatarDataUrl,512 * 1024)
  return patch
}

/** Shared bounded normalization for imported terminal turns and live execution publication. */
export function prepareCompletedTurn(input:CompletedTurnInput) {
  string(input.requestId,200)
  if (!['completed','failed','cancelled'].includes(input.state)||!Array.isArray(input.messages)||!input.messages.length||input.messages.length>TURN_MAX_MESSAGES) throw invalid()
  const messages=input.messages.map(m=> {
    if (!['user','assistant','toolCall','toolResult','reasoning'].includes(m.role)||m.isError!==undefined&&typeof m.isError!=='boolean') throw invalid()
    const content=string(m.content,TURN_MESSAGE_BYTES,true)
    if(m.role!=='user' && Buffer.byteLength(content)>TURN_MESSAGE_BYTES)throw invalid()
    return {role:m.role,content,tool_name:m.toolName==null?null:string(m.toolName,200),
      tool_call_id:m.toolCallId==null?null:string(m.toolCallId,200),is_error:m.isError??false}
  })
  return {messages,payloadHash:createHash('sha256').update(json({state:input.state,messages},TURN_JSON_BYTES)).digest('hex')}
}

/** Caller owns authorization and the session UPDATE lock in this transaction. */
export async function persistCompletedTurn(c:PoolClient,scope:TenantScope,sessionId:string,input:CompletedTurnInput,prepared:ReturnType<typeof prepareCompletedTurn>,
  execution?:{jobId:string;attempt:number;startedAt:Date;failureCode?:string|null;failureMessage?:string|null}):Promise<TurnReceipt> {
  const sequence=(await c.query('UPDATE public.sessions SET last_sequence=last_sequence+1,version=version+1 WHERE id=$1 RETURNING last_sequence',[sessionId])).rows[0]?.last_sequence
  if (!sequence) throw missing()
  const id=randomUUID()
  const failureCode=execution?.failureCode??input.failureCode??null,failureMessage=execution?.failureMessage??input.failureMessage??null
  await c.query(`INSERT INTO public.runs(id,organization_id,user_id,session_id,request_id,sequence,payload_hash,state,execution_job_id,execution_attempt,started_at,ended_at,failure_code,failure_message)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,coalesce($11::timestamptz,clock_timestamp()),clock_timestamp(),$12,$13)`,
  [id,scope.organizationId,scope.userId,sessionId,input.requestId,sequence,prepared.payloadHash,input.state,execution?.jobId??null,execution?.attempt??null,execution?.startedAt??null,failureCode,failureMessage])
  await c.query(`INSERT INTO public.messages(organization_id,user_id,run_id,sequence,role,content,tool_name,tool_call_id,is_error)
    SELECT $1,$2,$3,m.sequence,m.role,m.content,m.tool_name,m.tool_call_id,m.is_error
    FROM jsonb_to_recordset($4::jsonb) AS m(sequence INTEGER,role TEXT,content TEXT,tool_name TEXT,tool_call_id TEXT,is_error BOOLEAN)
    ORDER BY m.sequence`,[scope.organizationId,scope.userId,id,JSON.stringify(prepared.messages.map((m,i)=>({...m,sequence:i+1})))])
  return {id,sequence,state:input.state}
}

export class PostgresConversationStore implements PrivateConversationStore {
  private readonly scope: TenantScope
  constructor(private readonly database:PostgresDatabase, scope:TenantScope) { this.scope = Object.freeze({...scope}) }
  private execute<T>(work:(client:PoolClient)=>Promise<T>):Promise<T> {
    return this.database.withScope(this.scope,work).catch(error => {
      if (['23505','23503'].includes((error as {code?:string})?.code || '')) throw conflict()
      throw error
    })
  }
  private async requireAgent(c:PoolClient,id:string,lock:'SHARE'|'UPDATE'='SHARE') {
    const result = await c.query<AgentRow>(`SELECT * FROM public.agents WHERE id=$1 AND organization_id=$2 AND user_id=$3 FOR ${lock}`,[id,this.scope.organizationId,this.scope.userId])
    if (!result.rows[0]) throw missing(); return result.rows[0]
  }
  private async requireWorkspace(c:PoolClient,id:string,lock:'SHARE'|'UPDATE'='SHARE') {
    const result = await c.query<WorkspaceRow>(`SELECT * FROM public.workspaces WHERE id=$1 AND organization_id=$2 AND user_id=$3 AND visibility='personal' FOR ${lock}`,[id,this.scope.organizationId,this.scope.userId])
    if (!result.rows[0]) throw missing(); return result.rows[0]
  }
  private async requireSession(c:PoolClient,agentId:string,id:string,lock:'SHARE'|'UPDATE'='SHARE') {
    const result = await c.query<SessionRow>(`SELECT * FROM public.sessions WHERE id=$1 AND agent_id=$2 AND organization_id=$3 AND user_id=$4 AND deleted_at IS NULL FOR ${lock}`,[id,agentId,this.scope.organizationId,this.scope.userId])
    if (!result.rows[0]) throw missing(); return result.rows[0]
  }
  private async insertWorkspace(c:PoolClient,name:string) {
    const id = randomUUID()
    return (await c.query<WorkspaceRow>('INSERT INTO public.workspaces(id,organization_id,user_id,slug,name) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [id,this.scope.organizationId,this.scope.userId,'project-'+id,name])).rows[0]
  }
  async createAgent(input:PrivateAgentInput) {
    const patch = agentPatch(input)
    if (!patch.name || !patch.harness_kind) throw invalid()
    return this.execute(async c => {
      const workspace = await this.insertWorkspace(c,patch.name as string)
      const result = await c.query<AgentRow>(`INSERT INTO public.agents(id,organization_id,user_id,workspace_id,name,harness_kind,harness_config,capabilities,llm_model,avatar_data_url)
        VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10) RETURNING *`,[randomUUID(),this.scope.organizationId,this.scope.userId,workspace.id,patch.name,patch.harness_kind,patch.harness_config || '{}',patch.capabilities || '[]',patch.llm_model ?? null,patch.avatar_data_url ?? null])
      return agentRecord(result.rows[0])
    })
  }
  async listAgents(limit=100,offset=0) {
    page(limit,offset)
    return this.execute(async c => (await c.query<AgentRow>('SELECT * FROM public.agents WHERE organization_id=$1 AND user_id=$2 ORDER BY created_at DESC,id LIMIT $3 OFFSET $4',[this.scope.organizationId,this.scope.userId,limit,offset])).rows.map(agentRecord))
  }
  async agent(id:string) { return this.execute(async c => agentRecord(await this.requireAgent(c,id))) }
  async updateAgent(id:string,expectedVersion:number,input:Partial<PrivateAgentInput>) {
    version(expectedVersion); const patch = agentPatch(input), fields = Object.keys(patch)
    if (!fields.length) throw invalid()
    return this.execute(async c => {
      if ((await this.requireAgent(c,id,'UPDATE')).version !== expectedVersion) throw conflict()
      const row = (await c.query<AgentRow>(`UPDATE public.agents SET ${fields.map((field,i) => `${field}=$${i+2}`).join(',')},version=version+1,updated_at=now() WHERE id=$1 RETURNING *`,[id,...fields.map(field => patch[field])])).rows[0]
      if (!row) throw missing(); return agentRecord(row)
    })
  }
  async removeAgent(id:string) {
    return this.execute(async c => {
      await this.requireAgent(c,id,'UPDATE')
      if ((await c.query("SELECT 1 FROM public.team_room_agents WHERE agent_id=$1 AND status='active' LIMIT 1",[id])).rowCount)
        throw new ConversationStoreError(409,'请先从群聊中移除这个智能体，再删除。')
      const sessions=await c.query<SessionRow>('SELECT * FROM public.sessions WHERE agent_id=$1 AND deleted_at IS NULL FOR UPDATE',[id])
      for(const session of sessions.rows) {
        if(session.last_sequence>0) throw new ConversationStoreError(409,'这个智能体仍有聊天记录，请先删除对应的历史会话。')
        await this.deleteSessionRecords(c,session.id,session,session.version)
      }
      // Group membership, catalog grants and audit records can reference an agent
      // even without private sessions. Retire every identity through the same RLS
      // tombstone so those records remain intact and the agent cannot be reused.
      await c.query('UPDATE public.agents SET deleted_at=clock_timestamp(),version=version+1 WHERE id=$1',[id])
      await c.query('INSERT INTO public.retired_agents(agent_id,organization_id,user_id) VALUES ($1,$2,$3)',[id,this.scope.organizationId,this.scope.userId])
      // A project may contain user files or other sessions. Never implicitly delete it.
    })
  }
  async createWorkspace(name:string) {
    name = string(name,120).trim()
    return this.execute(async c => workspaceRecord(await this.insertWorkspace(c,name)))
  }
  async workspaces(limit=100,offset=0) {
    page(limit,offset)
    return this.execute(async c => (await c.query<WorkspaceRow>("SELECT * FROM public.workspaces WHERE organization_id=$1 AND user_id=$2 AND visibility='personal' ORDER BY created_at DESC,id LIMIT $3 OFFSET $4",[this.scope.organizationId,this.scope.userId,limit,offset])).rows.map(workspaceRecord))
  }
  async updateWorkspace(id:string,expectedVersion:number,input:{name?:string;status?:'active'|'archived'}) {
    version(expectedVersion)
    const name = input.name === undefined ? null : string(input.name,120).trim()
    if (input.status !== undefined && !['active','archived'].includes(input.status) || name === null && input.status === undefined) throw invalid()
    return this.execute(async c => {
      if ((await this.requireWorkspace(c,id,'UPDATE')).version !== expectedVersion) throw conflict()
      const row = (await c.query<WorkspaceRow>('UPDATE public.workspaces SET name=coalesce($2,name),status=coalesce($3,status),version=version+1,updated_at=now() WHERE id=$1 RETURNING *',[id,name,input.status ?? null])).rows[0]
      if (!row) throw missing(); return workspaceRecord(row)
    })
  }
  async createSession(agentId:string,input:{workspaceId?:string;title?:string;requestId?:string}={}) {
    if (input.title !== undefined) string(input.title,80)
    if(input.requestId!==undefined) {string(input.requestId,200);if(Buffer.byteLength(input.requestId)>200||input.title!==undefined||input.workspaceId!==undefined)throw invalid()}
    return this.execute(async c => {
      const agent = await this.requireAgent(c,agentId)
      if(input.requestId!==undefined) {
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337961))',[this.scope.organizationId+':'+this.scope.userId+':'+input.requestId])
        const previous=(await c.query<SessionRow>('SELECT * FROM public.sessions WHERE organization_id=$1 AND user_id=$2 AND request_id=$3',
          [this.scope.organizationId,this.scope.userId,input.requestId])).rows[0]
        if(previous) {if(previous.deleted_at)throw conflict();if(previous.agent_id!==agentId)throw conflict();return sessionRecord(previous)}
      }
      const workspace = await this.requireWorkspace(c,input.workspaceId || agent.workspace_id)
      if (workspace.status !== 'active') throw conflict()
      const result = await c.query<SessionRow>('INSERT INTO public.sessions(id,organization_id,user_id,agent_id,workspace_id,title,request_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
        [randomUUID(),this.scope.organizationId,this.scope.userId,agentId,workspace.id,input.title?.trim() ?? null,input.requestId??null])
      return sessionRecord(result.rows[0])
    })
  }
  async sessions(agentId:string,limit=100,offset=0) {
    page(limit,offset)
    return this.execute(async c => { await this.requireAgent(c,agentId); return (await c.query<SessionRow>('SELECT * FROM public.sessions WHERE agent_id=$1 AND organization_id=$2 AND user_id=$3 AND deleted_at IS NULL ORDER BY created_at DESC,id LIMIT $4 OFFSET $5',[agentId,this.scope.organizationId,this.scope.userId,limit,offset])).rows.map(sessionRecord) })
  }
  async session(agentId:string,id:string) {
    return this.execute(async c => { await this.requireAgent(c,agentId); return sessionRecord(await this.requireSession(c,agentId,id)) })
  }
  async renameSession(agentId:string,id:string,expectedVersion:number,title:string) {
    version(expectedVersion); title = string(title,80).trim()
    return this.execute(async c => {
      await this.requireAgent(c,agentId)
      if ((await this.requireSession(c,agentId,id,'UPDATE')).version !== expectedVersion) throw conflict()
      const row = (await c.query<SessionRow>('UPDATE public.sessions SET title=$2,version=version+1 WHERE id=$1 RETURNING *',[id,title])).rows[0]
      if (!row) throw missing(); return sessionRecord(row)
    })
  }
  async closeSession(agentId:string,id:string,expectedVersion:number) {
    version(expectedVersion)
    return this.execute(async c => {
      await this.requireAgent(c,agentId)
      const session = await this.requireSession(c,agentId,id,'UPDATE')
      if (session.version !== expectedVersion) throw conflict()
      if (session.closed_at) return sessionRecord(session)
      const row = (await c.query<SessionRow>('UPDATE public.sessions SET closed_at=now(),version=version+1 WHERE id=$1 RETURNING *',[id])).rows[0]
      if (!row) throw missing(); return sessionRecord(row)
    })
  }
  async removeSession(agentId:string,id:string,expectedVersion:number) {
    version(expectedVersion)
    return this.execute(async c => {
      await this.requireAgent(c,agentId)
      const row=(await c.query<SessionRow>('SELECT * FROM public.sessions WHERE id=$1 AND agent_id=$2 FOR UPDATE',[id,agentId])).rows[0]
      if (!row || row.deleted_at) return
      await this.deleteSessionRecords(c,id,row,expectedVersion)
    })
  }
  private async deleteSessionRecords(c:PoolClient,id:string,row:SessionRow,expectedVersion:number) {
      if ((await c.query("SELECT 1 FROM public.native_runtime_tasks WHERE session_id=$1 AND state IN ('queued','running','cancelling','unknown') LIMIT 1",[id])).rowCount) throw new ConversationStoreError(409,'请先停止设备任务并检查结果，再删除会话。')
      if (row.version !== expectedVersion) throw conflict()
      if ((await c.query(`SELECT 1 FROM public.execution_jobs j WHERE session_id=$1 AND
        (state IN ('queued','leased','running','retry_wait','cancel_requested') OR
        EXISTS(SELECT 1 FROM public.execution_attempts a WHERE a.job_id=j.id AND
          ((j.state='interrupted' AND j.authorization_snapshot ? 'deviceNodeId' AND a.started_at IS NOT NULL) OR EXISTS(SELECT 1 FROM public.execution_tool_calls t WHERE t.job_id=j.id AND t.attempt=a.attempt AND t.modifies AND t.result->>'status'='uncertain'))
          AND NOT EXISTS(SELECT 1 FROM public.execution_review_acknowledgements r WHERE r.job_id=j.id AND r.attempt=a.attempt))) LIMIT 1`,[id])).rowCount
        || (await c.query("SELECT 1 FROM public.execution_environments WHERE session_id=$1 AND state NOT IN ('destroyed','idle') LIMIT 1",[id])).rowCount)
        throw new ConversationStoreError(409,'请先停止任务并完成执行结果检查，再删除会话。')
      // Execution receipts are immutable and reference the session. Retain only
      // a closed tombstone when receipts exist, removing the user transcript.
      if ((await c.query(`SELECT 1 FROM public.execution_jobs WHERE session_id=$1 UNION ALL SELECT 1 FROM public.native_runtime_tasks WHERE session_id=$1 UNION ALL SELECT 1 FROM public.execution_schedules WHERE session_id=$1 UNION ALL SELECT 1 FROM public.work_assistant_delegations WHERE session_id=$1 LIMIT 1`,[id])).rowCount) {
        await c.query('UPDATE public.sessions SET deleted_at=clock_timestamp(),closed_at=coalesce(closed_at,clock_timestamp()),title=NULL,version=version+1 WHERE id=$1',[id])
        await c.query('UPDATE public.session_execution_settings SET enabled=false,version=version+1 WHERE session_id=$1',[id])
        await c.query('DELETE FROM public.messages WHERE run_id IN (SELECT id FROM public.runs WHERE session_id=$1)',[id])
        await c.query('UPDATE public.execution_schedules SET enabled=false,cancelled_at=coalesce(cancelled_at,clock_timestamp()),next_run_at=NULL,version=version+1 WHERE session_id=$1',[id])
      } else await c.query('DELETE FROM public.sessions WHERE id=$1',[id])
  }

  /** Trusted persistence seam only. This records a terminal transcript; it never executes a task. */
  async appendCompletedTurn(agentId:string,sessionId:string,input:CompletedTurnInput):Promise<TurnReceipt> {
    const prepared=prepareCompletedTurn(input)
    return this.execute(async c => {
      // Lock order is agent -> session. Workspace is read after the session lock;
      // workspace mutations never lock sessions, so there is no inverse lock edge.
      await this.requireAgent(c,agentId)
      const session = await this.requireSession(c,agentId,sessionId,'UPDATE')
      const existing = (await c.query('SELECT id,sequence,state,payload_hash FROM public.runs WHERE session_id=$1 AND request_id=$2',[sessionId,input.requestId])).rows[0]
      if (existing) {
        if (existing.payload_hash !== prepared.payloadHash) throw conflict()
        return {id:existing.id,sequence:existing.sequence,state:existing.state} as TurnReceipt
      }
      const workspace = await this.requireWorkspace(c,session.workspace_id)
      if (session.closed_at || workspace.status !== 'active') throw conflict()
      return persistCompletedTurn(c,this.scope,sessionId,input,prepared)
    })
  }
  async unreads(bySession=false):Promise<Array<{agent_id:string;session_id?:string;unread_count:number}>> {
    return this.execute(async c=>(await c.query<{agent_id:string;session_id?:string;unread_count:number}>(`
      SELECT s.agent_id,${bySession?'s.id AS session_id,':''}count(DISTINCT r.id)::int AS unread_count FROM public.sessions s
      JOIN public.runs r ON r.session_id=s.id JOIN public.messages m ON m.run_id=r.id
      WHERE s.organization_id=$1 AND s.user_id=$2 AND s.deleted_at IS NULL
        AND m.role='assistant' AND m.id>s.last_read_message_id
      GROUP BY s.agent_id${bySession?',s.id':''}`,[this.scope.organizationId,this.scope.userId])).rows)
  }
  /** The client subtracts the visible count from the Agent total. Both must use the same
   * statement snapshot, including when another device marks a reply read concurrently. */
  async unreadActivity(shown?:{agentId:string;sessionId:string}):Promise<{unreads:Array<{agent_id:string;unread_count:number}>,visible:{agent_id:string;session_id:string;unread_count:number}|null}> {
    if(!shown)return {unreads:await this.unreads(),visible:null}
    return this.execute(async c=>{
      const {rows}=await c.query<{agent_id:string;unread_count:number;visible_count:number}>(`
        SELECT s.agent_id,count(DISTINCT r.id)::int AS unread_count,
          (count(DISTINCT r.id) FILTER (WHERE s.agent_id=$3 AND s.id=$4))::int AS visible_count
        FROM public.sessions s
        JOIN public.runs r ON r.session_id=s.id JOIN public.messages m ON m.run_id=r.id
        WHERE s.organization_id=$1 AND s.user_id=$2 AND s.deleted_at IS NULL
          AND m.role='assistant' AND m.id>s.last_read_message_id GROUP BY s.agent_id`,
        [this.scope.organizationId,this.scope.userId,shown.agentId,shown.sessionId])
      const count=rows.find(row=>row.agent_id===shown.agentId)?.visible_count
      return {
        unreads:rows.map(({agent_id,unread_count})=>({agent_id,unread_count})),
        visible:count?{agent_id:shown.agentId,session_id:shown.sessionId,unread_count:count}:null,
      }
    })
  }
  async markRead(agentId:string,sessionId:string,throughId:number):Promise<void> {
    if(!Number.isSafeInteger(throughId)||throughId<0)throw invalid()
    return this.execute(async c=>{
      await this.requireSession(c,agentId,sessionId,'UPDATE')
      // Bound the cursor to messages actually present in this session. Never
      // acknowledge replies that arrive after the client's displayed snapshot.
      await c.query(`UPDATE public.sessions SET last_read_message_id=GREATEST(last_read_message_id,
        COALESCE((SELECT max(m.id) FROM public.messages m JOIN public.runs r ON r.id=m.run_id
          WHERE r.session_id=$1 AND m.id<=$2),0)) WHERE id=$1`,[sessionId,throughId])
    })
  }

  async history(agentId:string,sessionId:string,limit=100,after:HistoryCursor={turn:0,message:0},latest=false):Promise<PrivateHistoryPage> {
    page(limit)
    if (![after.turn,after.message].every(n => Number.isInteger(n) && n >= 0 && n <= 2147483647)) throw invalid()
    return this.execute(async c => {
      await this.requireAgent(c,agentId)
      const session = await this.requireSession(c,agentId,sessionId)
      if (latest) return this.newest(c,sessionId,limit,after.turn,session.workspace_id,String(session.last_sequence))
      const result = await c.query(`${historyRows}
        WHERE r.session_id=$1 AND r.organization_id=$2 AND r.user_id=$3 AND (r.sequence,m.sequence)>($4,$5)
        ORDER BY r.sequence,m.sequence LIMIT $6`,[sessionId,this.scope.organizationId,this.scope.userId,after.turn,after.message,limit+1])
      const items = result.rows.slice(0,limit).map(row => historyRecord(row,session.workspace_id))
      const last = items.at(-1)
      return {items,revision:String(session.last_sequence),next:result.rows.length > limit && last ? {turn:last.turn_sequence,message:last.message_sequence} : null}
    })
  }
  /** Newest rows of one session, never split from the turn they start in. The
   * cursor of the page names that turn, so the next page ends before it. */
  private async newest(c:PoolClient,sessionId:string,limit:number,beforeTurn:number,workspaceId:string,revision:string):Promise<PrivateHistoryPage> {
    const scope=[sessionId,this.scope.organizationId,this.scope.userId]
    // One row more than asked names the turn the window starts in.
    const recent=(await c.query(`${historyRows} WHERE r.session_id=$1 AND r.organization_id=$2 AND r.user_id=$3 AND ($4::integer=0 OR r.sequence<$4)
      ORDER BY r.sequence DESC,m.sequence DESC LIMIT $5`,[...scope,beforeTurn,limit+1])).rows
    if (!recent.length)return {items:[],revision,next:null}
    if (recent.length<=limit)return {items:[...recent].reverse().map(row => historyRecord(row,workspaceId)),revision,next:null}
    const first=recent[recent.length-1].turn_sequence as number
    const whole=(await c.query(`${historyRows} WHERE r.session_id=$1 AND r.organization_id=$2 AND r.user_id=$3 AND r.sequence=$4 ORDER BY m.sequence`,[...scope,first])).rows
    const earlier=(await c.query('SELECT 1 FROM public.runs WHERE session_id=$1 AND organization_id=$2 AND user_id=$3 AND sequence<$4 LIMIT 1',[...scope,first])).rowCount
    return {items:[...whole,...recent.slice(0,-1).filter(row => row.turn_sequence!==first).reverse()].map(row => historyRecord(row,workspaceId)),revision,
      next:earlier?{turn:first,message:0}:null}
  }
}
