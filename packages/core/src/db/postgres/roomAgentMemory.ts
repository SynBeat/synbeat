import {createHash,randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {AGENT_MEMORY_INSTRUCTIONS,formatMemoryEntry,memoryBlocks,memoryContext,memoryEntryText,memoryHasSecrets,memoryOperation,MemoryOperationError,recallMemoryResult,type AgentMemoryReceipt} from '@synbeat/types'
import {PostgresDatabase,type TenantScope} from './client.js'
import {PostgresExecutionStore,type ExecutionLease,type ExecutionAuthorizationContext} from './executions.js'
import {MemoryStoreError,memoryCall,memoryConflict,memoryText,saveMemoryCall,type MemoryGrantRef} from './memoryCalls.js'
import {currentRoomSkills,roomSkillReference,roomSkillSelections,roomSkillsView,saveRoomSkills,validateRoomSkills} from './roomAgentSkills.js'

type Selection={memory_entries:string[];version:number;grant_id:string;owner_user_id:number;workspace_id:string;updated_at:Date}
const hash=(value:string)=>createHash('sha256').update(value).digest('hex')
const invalid=()=>new MemoryStoreError(422,'请选择有效的智能体共享记忆条目和成员版本。')
const missing=()=>new MemoryStoreError(404,'群聊或智能体成员不存在，或无权访问。')
const content=(row:Selection)=>row.memory_entries.map(formatMemoryEntry).join('\n')
const view=(row:Selection)=>({content:content(row),version:hash(content(row)),member_version:row.version,grant_id:row.grant_id,memory_entries:row.memory_entries,updated_at:row.updated_at.toISOString()})

export function roomMemoryEntries(entries:unknown):string[] {
  if(!Array.isArray(entries)||entries.length>512||entries.some(entry=>!memoryText(entry,262144)||!entry.trim()||memoryHasSecrets(entry))
    ||Buffer.byteLength(JSON.stringify(entries))>262144)throw invalid()
  return [...new Set(entries)] as string[]
}

/** Internal transaction helpers; the caller holds identity and workspace locks. */
export async function validateRoomMemorySelection(c:PoolClient,scope:TenantScope,agent:string,entries:string[],existing:string[]=[]) {
  const owned=(await c.query('SELECT id FROM public.agents WHERE id=$1 AND user_id=$2 FOR SHARE',[agent,scope.userId])).rows[0]
  if(!owned)throw missing()
  if(!entries.length)return
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337962))',[scope.organizationId+':'+agent])
  const current=(await c.query('SELECT content FROM public.agent_memories WHERE agent_id=$1',[agent])).rows[0]?.content??''
  const allowed=new Set([...memoryBlocks(memoryContext(current)).filter(block=>block.kind==='entry').map(block=>memoryEntryText(block.text)),...existing])
  if(entries.some(entry=>!allowed.has(entry)))throw memoryConflict()
}
export async function auditRoomMemorySelection(c:PoolClient,scope:TenantScope,room:string,agent:string,row:Selection) {
  await c.query(`INSERT INTO public.room_agent_memories(organization_id,room_id,workspace_id,agent_id,owner_user_id,grant_id,member_version,memory_entries)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,[scope.organizationId,room,row.workspace_id,agent,scope.userId,row.grant_id,row.version,JSON.stringify(row.memory_entries)])
  await c.query(`INSERT INTO public.room_agent_memory_versions(organization_id,room_id,workspace_id,agent_id,owner_user_id,grant_id,member_version,memory_entries)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,[scope.organizationId,room,row.workspace_id,agent,scope.userId,row.grant_id,row.version,JSON.stringify(row.memory_entries)])
}

/** The model sees only selected snapshots,
 * never the owner's current private memory or the private sharing audit. */
export class PostgresRoomAgentMemoryStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  private async selection(c:PoolClient,room:string,agent:string):Promise<Selection> {
    const row=(await c.query(`SELECT coalesce(s.memory_entries,'[]'::jsonb) AS memory_entries,a.version,a.grant_id,a.owner_user_id,a.workspace_id,a.updated_at FROM public.team_room_agents a
      LEFT JOIN public.room_agent_memories s ON s.organization_id=a.organization_id AND s.room_id=a.room_id AND s.agent_id=a.agent_id
      JOIN public.workspace_members w ON w.workspace_id=a.workspace_id AND w.organization_id=a.organization_id AND w.user_id=a.owner_user_id
      JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id JOIN public.users u ON u.id=m.user_id
      WHERE a.room_id=$1 AND a.agent_id=$2 AND a.status='active' AND w.status='active' AND w.role<>'viewer'
        AND m.status='active' AND u.status='active' AND w.membership_version=m.access_version`,[room,agent])).rows[0]
    if(!row)throw missing();return row
  }
  private async human<T>(room:string,agent:string,write:boolean,work:(c:PoolClient,row:Selection)=>Promise<T>) {
    if(!memoryText(room,200)||!room||!memoryText(agent,200)||!agent)throw invalid()
    return this.database.withScope(this.scope,async c=>{
      const first=(await c.query(`SELECT r.workspace_id,a.owner_user_id FROM public.team_rooms r JOIN public.team_room_agents a ON a.room_id=r.id
        WHERE r.id=$1 AND a.agent_id=$2 AND a.status='active'`,[room,agent])).rows[0]
      if(!first)throw missing()
      try{await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId,first.owner_user_id]])}
      catch(error){if((error as {code?:string}).code==='42501')throw missing();throw error}
      const lock=write?'pg_advisory_xact_lock':'pg_advisory_xact_lock_shared'
      await c.query(`SELECT ${lock}(hashtextextended($1,1937337955))`,[this.scope.organizationId+':'+first.workspace_id])
      const current=(await c.query(`SELECT w.status,public.synbeat_workspace_access(w.id,'write') AS writable
        FROM public.team_rooms r JOIN public.workspaces w ON w.id=r.workspace_id WHERE r.id=$1`,[room])).rows[0]
      if(!current)throw missing()
      // The verified room read permits the roster projection; without this claim
      // RLS hides the Agent owner's workspace membership from other readers.
      await c.query("SELECT set_config('synbeat.workspace_id',$1,true)",[first.workspace_id])
      const row=await this.selection(c,room,agent)
      if(write&&(row.owner_user_id!==this.scope.userId||!current.writable))throw new MemoryStoreError(403,'只有智能体所有者可以修改其共享记忆。')
      if(write&&current.status!=='active')throw memoryConflict()
      return work(c,row)
    })
  }
  get(room:string,agent:string){return this.human(room,agent,false,async(c,row)=>({...view(row),...roomSkillsView(await currentRoomSkills(c,room,agent))}))}
  update(room:string,agent:string,entries:unknown,expected:number,expectedGrant:string,skillSelections?:unknown) {
    if(!Number.isInteger(expected)||expected<1||expected>=2147483646
      ||typeof expectedGrant!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(expectedGrant))throw invalid()
    const selected=roomMemoryEntries(entries)
    return this.human(room,agent,true,async(c,row)=>{
      if(row.version!==expected||String(row.grant_id).toLowerCase()!==expectedGrant.toLowerCase())throw memoryConflict()
      await validateRoomMemorySelection(c,this.scope,agent,selected,row.memory_entries)
      const previousSkills=await currentRoomSkills(c,room,agent),skills=await validateRoomSkills(c,this.scope,agent,skillSelections??previousSkills.map(roomSkillReference))
      if(JSON.stringify(selected)===JSON.stringify(row.memory_entries)&&JSON.stringify(roomSkillSelections(previousSkills.map(roomSkillReference)))===JSON.stringify(skills.map(roomSkillReference)))return {...view(row),...roomSkillsView(skills)}
      const grant=randomUUID()
      await c.query('DELETE FROM public.room_agent_skills WHERE room_id=$1 AND agent_id=$2',[room,agent])
      await c.query('DELETE FROM public.room_agent_memories WHERE room_id=$1 AND agent_id=$2',[room,agent])
      await c.query('UPDATE public.team_room_agents SET grant_id=$3,version=version+1,updated_at=clock_timestamp() WHERE room_id=$1 AND agent_id=$2',
        [room,agent,grant])
      // Audit and grant rotation are atomic. A failure cannot leave a new grant
      // without history, and old execution snapshots cannot regain authority.
      const saved={...await this.selection(c,room,agent),memory_entries:selected}
      await auditRoomMemorySelection(c,this.scope,room,agent,saved)
      await saveRoomSkills(c,this.scope,room,agent,saved,skills)
      // A new asset selection invalidates previous attempts. Preserve the
      // owner's execution choices for the new grant and issue a fresh receipt.
      const settings=await c.query(`UPDATE public.room_execution_settings SET member_grant_id=$4,consent_id=$5,
        version=version+1,updated_at=clock_timestamp()
        WHERE room_id=$1 AND agent_id=$2 AND member_grant_id=$3 AND enabled`,[room,agent,row.grant_id,grant,randomUUID()])
      if(settings.rowCount)await c.query('SELECT public.synbeat_revoke_room_executions($1,$2)',[room,agent])
      return {...view(saved),...roomSkillsView(skills)}
    })
  }
  async snapshot(lease:ExecutionLease) {
    return new PostgresExecutionStore(this.database,this.scope).withAuthorizedAttempt(lease,(c,context)=>this.snapshotForAttempt(c,context))
  }
  /** Internal ports: call only inside withAuthorizedAttempt, without nesting a transaction. */
  async snapshotForAttempt(c:PoolClient,context:ExecutionAuthorizationContext) {
      if(!context.roomId)throw invalid()
      const row=await this.selection(c,context.roomId,context.agent.id),selected=content(row)
      return {revision:hash(selected),prompt:AGENT_MEMORY_INSTRUCTIONS+`\nAgent memories explicitly shared with this room (version ${hash(selected)}, replaces older snapshots):\n<agent_memory>\n${recallMemoryResult(selected).content.replace(/<\/agent_memory>/gi,'&lt;/agent_memory&gt;')}\n</agent_memory>\nOnly these shared entries are available. New group knowledge belongs to space memory.\n`}
  }
  async recallForAttempt(c:PoolClient,context:ExecutionAuthorizationContext,reference:MemoryGrantRef,callId:string,operation:ReturnType<typeof memoryOperation>,signal?:AbortSignal):Promise<AgentMemoryReceipt> {
    signal?.throwIfAborted()
    if(!context.roomId)throw invalid()
    if(operation.scope!=='agent'||operation.action!=='recall')throw new MemoryStoreError(403,'群会话只能读取选定的智能体记忆；新知识请使用空间记忆。')
    const digest=hash(JSON.stringify(operation)),row=await this.selection(c,context.roomId,context.agent.id),call=await memoryCall(c,reference,callId,digest)
    if(call.previous)return call.previous
    const selected=content(row),receipt:AgentMemoryReceipt={status:'recalled',scope:'agent',version:hash(selected),...recallMemoryResult(selected,operation.query),message:'已读取本群获授权的智能体记忆条目。'}
    signal?.throwIfAborted();await saveMemoryCall(c,this.scope,reference,callId,digest,receipt);return receipt
  }
  async invoke(reference:MemoryGrantRef,callId:string,value:unknown,signal?:AbortSignal):Promise<AgentMemoryReceipt> {
    if(!memoryText(callId,256)||!callId.trim())throw invalid()
    try {
      const operation=memoryOperation(value)
      return await new PostgresExecutionStore(this.database,this.scope).withAuthorizedAttempt(reference,(c,context)=>this.recallForAttempt(c,context,reference,callId,operation,signal))
    }catch(error){if(error instanceof MemoryOperationError)throw new MemoryStoreError(error.status as 403|409|422,error.message);throw error}
  }
}
