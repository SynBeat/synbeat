import type { RoomJoinConsent } from '@synbeat/types'
import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { resolveRoomMentions, type RoomMentionEntity, type RoomMentionPick, isTeamRuntime } from '@synbeat/types'
import { PostgresDatabase, type TenantScope } from './client.js'
import {PostgresRoomAgentMemoryStore,roomMemoryEntries,validateRoomMemorySelection,auditRoomMemorySelection} from './roomAgentMemory.js'
import {roomMessageSelect,roomMessageView,readRoomMessage,roomPromptWithAttachments} from './roomMessages.js'
import {currentRoomSkills,roomSkillReference,roomSkillSelections,saveRoomSkills,validateRoomSkills} from './roomAgentSkills.js'
import {PostgresExecutionStore} from './executions.js'
import {PostgresRoomExecutionSettingsStore} from './roomExecutionSettings.js'
import type {PostgresModelService} from './models.js'
import {PostgresWorkspaceFileAccess,type WorkspaceFileContext} from './workspaceFiles.js'

export class CollaborationStoreError extends Error {
  constructor(readonly statusCode:403|404|409|422,message:string) {super(message);this.name='CollaborationStoreError'}
}
export type WorkspaceRole='owner'|'manager'|'member'|'viewer'
export interface CreateRoomInput {name:string;description?:string;workspaceId?:string;userIds?:number[];agentIds?:string[];conversationKind?:'collaboration'|'agent_team';stewardAgentId?:string;authorizeAgentExecution?:RoomJoinConsent}
type RoomAttachments={
  files:{name:string;size:number;type:string;sha256:string}[]
  publish:(context:WorkspaceFileContext,paths:string[])=>void
}
type RoomRecipient={agentRef:string;intent:'request'|'result'|'fyi'}
type Row=Record<string,any>
const missing=()=>new CollaborationStoreError(404,'空间、群聊或成员不存在，或无权访问。')
const conflict=()=>new CollaborationStoreError(409,'记录已变化、已归档或仍被引用，请刷新后重试。')
const forbidden=()=>new CollaborationStoreError(403,'当前成员没有此操作权限。')
const invalid=()=>new CollaborationStoreError(422,'共享空间或群聊参数无效。')
const iso=(v:Date)=>v.toISOString()
function text(v:unknown,max:number,empty=false):string {
  if (typeof v!=='string' || v.includes('\0') || Buffer.byteLength(v)>max || (!empty&&!v.trim())) throw invalid()
  return v
}
function version(v:number) {if (!Number.isInteger(v)||v<1||v>=2147483647) throw invalid()}
function userId(v:number) {if (!Number.isSafeInteger(v)||v<1) throw invalid();return v}
function page(limit:number,after=0) {if (!Number.isInteger(limit)||limit<1||limit>200||!Number.isInteger(after)||after<0||after>2147483647) throw invalid()}
function role(value:WorkspaceRole) {if (!['owner','manager','member','viewer'].includes(value)) throw invalid()}
const workspace=(w:Row)=>({id:w.id,organization_id:w.organization_id,name:w.name,kind:'project' as const,visibility:'members' as const,
  status:w.status as 'active'|'archived',version:w.version as number,my_role:w.my_role as WorkspaceRole,created_at:iso(w.created_at),updated_at:iso(w.updated_at)})
const member=(m:Row)=>({user_id:m.user_id as number,public_id:m.public_id,username:m.username,role:m.role as WorkspaceRole,status:m.status,
  version:m.version as number,created_at:iso(m.created_at),updated_at:iso(m.updated_at)})

/** Shared metadata and human chat only. No execution, credentials, file paths or private Agent prompts. */
export class PostgresCollaborationStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope,private readonly models?:PostgresModelService) {this.scope=Object.freeze({...scope})}
  private execute<T>(targets:number[],work:(c:PoolClient)=>Promise<T>):Promise<T> {
    targets.forEach(userId)
    return this.database.withScope(this.scope,async c=> {
      try {await c.query('SELECT public.synbeat_lock_collaboration_users($1::integer[])',[targets])}
      catch (error) {if ((error as {code?:string}).code==='42501') throw missing();throw error}
      return work(c)
    }).catch(error=> {if (['23503','23505'].includes((error as {code?:string}).code??'')) throw conflict();throw error})
  }
  private async claim(c:PoolClient,id:string,memberRole:WorkspaceRole) {
    await c.query("SELECT set_config('synbeat.workspace_id',$1,true),set_config('synbeat.workspace_role',$2,true)",[id,memberRole])
  }
  private async space(c:PoolClient,id:string,permission:'read'|'write'|'manage'='read',active=false,writeLock=false) {
    text(id,200)
    // All shared writes use the same lock order: identities, then workspace.
    // Advisory locks allow viewers to read without granting workspace UPDATE.
    const lock=permission==='read'&&!writeLock?'pg_advisory_xact_lock_shared':'pg_advisory_xact_lock'
    await c.query(`SELECT ${lock}(hashtextextended($1,1937337955))`,[this.scope.organizationId+':'+id])
    const result=await c.query(`SELECT w.*,m.role AS my_role FROM public.workspaces w JOIN public.workspace_members m
      ON m.organization_id=w.organization_id AND m.workspace_id=w.id AND m.user_id=$3 AND m.status='active'
      WHERE w.id=$1 AND w.organization_id=$2 AND w.visibility='members'`,[id,this.scope.organizationId,this.scope.userId])
    const row=result.rows[0];if (!row) throw missing()
    if (permission==='write'&&row.my_role==='viewer'||permission==='manage'&&!['owner','manager'].includes(row.my_role)) throw forbidden()
    if (active&&row.status!=='active') throw new CollaborationStoreError(409,'所在空间已归档，请先恢复后再操作。')
    await this.claim(c,id,row.my_role)
    return row
  }
  private async room(c:PoolClient,id:string,permission:'read'|'write'|'manage'='read',active=false) {
    text(id,200)
    const first=(await c.query('SELECT * FROM public.team_rooms WHERE id=$1 AND organization_id=$2',[id,this.scope.organizationId])).rows[0]
    if (!first) throw missing()
    const space=await this.space(c,first.workspace_id,permission,active)
    const row=(await c.query('SELECT r.*,u.username AS creator_username FROM public.team_rooms r JOIN public.users u ON u.id=r.created_by_user_id WHERE r.id=$1 AND r.organization_id=$2',[id,this.scope.organizationId])).rows[0]
    if (!row) throw missing()
    return {...row,status:space.status,my_role:space.my_role,workspace_version:space.version}
  }
  private roomView(r:Row) {return {id:r.id,organization_id:r.organization_id,workspace_id:r.workspace_id,workspace_name:r.workspace_name as string|undefined,space_mode:'dedicated',name:r.name,
    avatar_members:(r.avatar_members??[]) as {kind:'human'|'agent';id:string;name:string;avatar_data_url:string|null}[],
    asset_capabilities:{memory:true,portable_skills:true,memory_revision:true,skill_revision:true},execution_capabilities:{cloud_tasks:true,workflows:true,work_items:true,assistant_delegations:{private_text:true,team:true,files:true}},
    description:r.description,conversation_kind:r.conversation_kind,steward_agent_id:r.steward_agent_id,status:r.status,workspace_version:r.workspace_version as number,version:r.version as number,
    created_by:r.creator_username as string,unread_count:Math.max(0,r.last_sequence-(r.last_read_sequence??0)-Number(r.quiet_unread??0)),latest_message:r.latest_message?roomMessageView(r.latest_message):null,
    work_items:[],active_work_item:null,announcement:r.announcement??null,announced_by:r.announcer_username??null,announced_at:r.announced_at?iso(r.announced_at):null,
    last_sequence:r.last_sequence as number,my_role:r.my_role,created_by_user_id:r.created_by_user_id,created_at:iso(r.created_at),updated_at:iso(r.updated_at)}}
  private async insertSpace(c:PoolClient,name:string) {
    const id=randomUUID();await this.claim(c,id,'owner')
    await c.query("INSERT INTO public.workspaces(id,organization_id,user_id,slug,name,visibility) VALUES ($1,$2,$3,$4,$5,'members')",
      [id,this.scope.organizationId,this.scope.userId,'shared-'+id,name])
    await this.addGrant(c,id,this.scope.userId,'owner')
    return this.space(c,id)
  }
  private async addGrant(c:PoolClient,id:string,target:number,targetRole:WorkspaceRole) {
    return (await c.query(`INSERT INTO public.workspace_members(organization_id,workspace_id,user_id,role,membership_version)
      SELECT $1,$2,$3,$4,access_version FROM public.memberships WHERE organization_id=$1 AND user_id=$3 AND status='active'
      ON CONFLICT (organization_id,workspace_id,user_id) DO UPDATE SET role=excluded.role,status='active',membership_version=excluded.membership_version,
        version=workspace_members.version+1,updated_at=now() RETURNING *`,[this.scope.organizationId,id,target,targetRole])).rows[0]
  }
  private async requireSharedHumans(c:PoolClient,id:string) {
    if ((await c.query("SELECT 1 FROM public.team_rooms WHERE workspace_id=$1 AND organization_id=$2 AND conversation_kind='agent_team'",[id,this.scope.organizationId])).rowCount) {
      throw new CollaborationStoreError(409,'智能体团队仅允许创建者作为人员成员。')
    }
  }
  async createWorkspace(name:string) {
    name=text(name,120).trim();return this.execute([],async c=>workspace(await this.insertSpace(c,name)))
  }
  async workspaces(limit=100,offset=0) {
    page(limit,offset)
    return this.database.withScope(this.scope,async c=>(await c.query(`SELECT w.*,m.role AS my_role FROM public.workspaces w JOIN public.workspace_members m
      ON m.organization_id=w.organization_id AND m.workspace_id=w.id AND m.user_id=$2 AND m.status='active'
      WHERE w.organization_id=$1 AND w.visibility='members' ORDER BY w.created_at DESC,w.id LIMIT $3 OFFSET $4`,[this.scope.organizationId,this.scope.userId,limit,offset])).rows.map(workspace))
  }
  async getWorkspace(id:string) {return this.execute([],async c=>workspace(await this.space(c,id)))}
  async updateWorkspace(id:string,expected:number,patch:{name?:string;status?:'active'|'archived'}) {
    version(expected);if (patch.name!==undefined) text(patch.name,120)
    if (patch.status!==undefined&&!['active','archived'].includes(patch.status)) throw invalid()
    return this.execute([],async c=> {
      const current=await this.space(c,id,'manage');if (current.version!==expected) throw conflict()
      await c.query('UPDATE public.workspaces SET name=coalesce($2,name),status=coalesce($3,status),version=version+1,updated_at=now() WHERE id=$1',[id,patch.name?.trim()??null,patch.status??null])
      return workspace(await this.space(c,id))
    })
  }
  async members(id:string,limit=100,offset=0) {
    page(limit,offset)
    return this.execute([],async c=> {
      await this.space(c,id)
      return (await c.query(`SELECT w.*,u.public_id,u.username FROM public.workspace_members w JOIN public.users u ON u.id=w.user_id
        JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id
        WHERE w.workspace_id=$1 AND w.organization_id=$2 AND w.status='active' AND u.status='active' AND m.status='active' AND w.membership_version=m.access_version
        ORDER BY w.created_at,w.user_id LIMIT $3 OFFSET $4`,[id,this.scope.organizationId,limit,offset])).rows.map(member)
    })
  }
  async resolveUser(publicId:string) {
    text(publicId,200)
    return this.execute([],async c=>{
      const row=(await c.query(`SELECT u.id FROM public.users u JOIN public.memberships m ON m.user_id=u.id
        WHERE u.public_id=$1 AND u.status='active' AND m.organization_id=$2 AND m.status='active'`,[publicId,this.scope.organizationId])).rows[0]
      if(!row)throw missing();return row.id as number
    })
  }
  async roomMembers(id:string,limit=100,offset=0) {
    page(limit,offset)
    return this.execute([],async c=>{
      const r=await this.room(c,id)
      const people=(await c.query(`SELECT w.*,u.public_id,u.username FROM public.workspace_members w JOIN public.users u ON u.id=w.user_id
        JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id
        WHERE w.workspace_id=$1 AND w.organization_id=$2 AND w.status='active' AND u.status='active' AND m.status='active' AND w.membership_version=m.access_version
        ORDER BY w.created_at,w.user_id LIMIT $3 OFFSET $4`,[r.workspace_id,this.scope.organizationId,limit+1,offset])).rows
      const agents=offset?[]:await this.agentRows(c,r.id)
      const portraits=new Map<string,string|null>()
      const page=people.slice(0,limit)
      const images=await c.query('SELECT * FROM public.synbeat_room_member_portraits($1,$2,$3)',[r.id,page.map(m=>m.public_id),agents.length>0])
      for(const row of images.rows)portraits.set(row.kind+':'+row.subject_id,row.avatar_data_url)
      return {items:[...page.map(m=>({id:'user:'+m.public_id,room_id:id,subject_type:'user' as const,subject_id:m.public_id as string,
        role:m.role as WorkspaceRole,version:m.version as number,user:{user_id:m.public_id as string,avatar_data_url:portraits.get('user:'+m.public_id)??null,numeric_user_id:m.user_id as number,username:m.username as string,role:m.role as string,status:'active'}})),
        ...agents.map(a=>({id:'agent:'+a.agent_id,room_id:id,subject_type:'agent' as const,subject_id:a.agent_id as string,role:'member' as const,version:a.version as number,
          grant_id:a.grant_id as string,skillGrantsJson:JSON.stringify(a.portable_skill_ids),memoryGrantsJson:JSON.stringify(a.memory_entries),
          agent:{id:a.agent_id as string,avatarDataUrl:portraits.get('agent:'+a.agent_id)??null,name:a.display_name as string,summary:true,harnessKind:a.harness_kind as string,llmModel:'',capabilitiesJson:'[]',createdBy:a.owner_username as string}}))],
        next_offset:people.length>limit?offset+limit:null}
    })
  }
  getAgentMemory(room:string,agent:string){return new PostgresRoomAgentMemoryStore(this.database,this.scope).get(room,agent)}
  updateAgentMemory(room:string,agent:string,entries:string[],expected:number,grant:string,skills?:unknown){return new PostgresRoomAgentMemoryStore(this.database,this.scope).update(room,agent,entries,expected,grant,skills)}
  async addMember(id:string,target:number,targetRole:WorkspaceRole='member') {
    role(targetRole)
    return this.execute([target],async c=> {
      const w=await this.space(c,id,'manage',true);await this.requireSharedHumans(c,id)
      if (targetRole==='owner'&&w.my_role!=='owner') throw forbidden()
      const existing=(await c.query(`SELECT w.* FROM public.workspace_members w JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id
        WHERE w.workspace_id=$1 AND w.organization_id=$2 AND w.user_id=$3 AND w.status='active' AND w.membership_version=m.access_version`,[id,this.scope.organizationId,target])).rows[0]
      // Re-adding an active member cannot silently change their role.
      if (!existing) await c.query('DELETE FROM public.team_room_agents WHERE workspace_id=$1 AND organization_id=$2 AND owner_user_id=$3',[id,this.scope.organizationId,target])
      const row=existing??await this.addGrant(c,id,target,targetRole)
      return {user_id:target,role:row.role as WorkspaceRole,version:row.version as number,status:'active'}
    })
  }
  async changeMember(id:string,target:number,expected:number,patch:{role?:WorkspaceRole;remove?:boolean}) {
    userId(target);version(expected);if (patch.role!==undefined) role(patch.role)
    if (!patch.remove&&!patch.role) throw invalid()
    return this.execute([],async c=> {
      const w=await this.space(c,id,patch.remove&&target===this.scope.userId?'read':'manage',true,true);await this.requireSharedHumans(c,id)
      const current=(await c.query('SELECT * FROM public.workspace_members WHERE workspace_id=$1 AND organization_id=$2 AND user_id=$3 AND status=\'active\'',[id,this.scope.organizationId,target])).rows[0]
      if (!current) throw missing();if (current.version!==expected) throw conflict()
      if ((current.role==='owner'||patch.role==='owner')&&w.my_role!=='owner') throw forbidden()
      if (current.role==='owner'&&(patch.remove||patch.role!=='owner')) {
        const others=await c.query(`SELECT 1 FROM public.workspace_members w JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id JOIN public.users u ON u.id=w.user_id
          WHERE w.workspace_id=$1 AND w.organization_id=$2 AND w.user_id<>$3 AND w.role='owner' AND w.status='active'
            AND m.status='active' AND u.status='active' AND w.membership_version=m.access_version LIMIT 1`,[id,this.scope.organizationId,target])
        if (!others.rowCount) throw new CollaborationStoreError(409,'请先指定另一位有效空间所有者。')
      }
      // Self-leave uses the verified claim for this one mutation, not a lasting elevation.
      if (patch.remove&&target===this.scope.userId) await this.claim(c,id,'manager')
      if (patch.remove||patch.role==='viewer') await c.query('DELETE FROM public.team_room_agents WHERE workspace_id=$1 AND organization_id=$2 AND owner_user_id=$3',[id,this.scope.organizationId,target])
      await c.query('UPDATE public.workspace_members SET role=coalesce($4,role),status=$5,version=version+1,updated_at=now() WHERE workspace_id=$1 AND organization_id=$2 AND user_id=$3',
        [id,this.scope.organizationId,target,patch.role??null,patch.remove?'removed':'active'])
      return {user_id:target,status:patch.remove?'removed':'active',role:patch.role??current.role,version:expected+1}
    })
  }
  private async insertAgent(c:PoolClient,r:Row,id:string,entries:string[]=[],skillSelections:unknown=[],authorizeExecution:RoomJoinConsent=false) {
    text(id,200)
    const agent=(await c.query('SELECT id,name,harness_kind FROM public.agents WHERE id=$1 AND organization_id=$2 AND user_id=$3 FOR SHARE',[id,this.scope.organizationId,this.scope.userId])).rows[0]
    if (!agent) throw missing()
    if (r.conversation_kind==='agent_team'&&!isTeamRuntime(agent.harness_kind)) throw invalid()
    const existing=(await c.query(`SELECT a.*,coalesce(s.memory_entries,'[]'::jsonb) AS memory_entries FROM public.team_room_agents a
      LEFT JOIN public.room_agent_memories s ON s.organization_id=a.organization_id AND s.room_id=a.room_id AND s.agent_id=a.agent_id
      WHERE a.room_id=$1 AND a.agent_id=$2`,[r.id,id])).rows[0]
    if(existing) {
      const selected=roomSkillSelections(skillSelections),current=roomSkillSelections((await currentRoomSkills(c,r.id,id)).map(roomSkillReference))
      if(existing.owner_user_id!==this.scope.userId||JSON.stringify(entries)!==JSON.stringify(existing.memory_entries)||JSON.stringify(selected)!==JSON.stringify(current))throw conflict()
      // An invite retry may confirm its original grant, but cannot change a current member's consent.
      if (typeof authorizeExecution==='object') {
        const grant=(await c.query('SELECT enabled,member_grant_id,read_only,permission_mode,network_enabled FROM public.room_execution_settings WHERE room_id=$1 AND agent_id=$2',[r.id,id])).rows[0]
        if(!grant?.enabled || grant.member_grant_id!==existing.grant_id || grant.read_only!==authorizeExecution.read_only
          ||grant.permission_mode!==authorizeExecution.permission_mode || grant.network_enabled!==authorizeExecution.network_enabled)throw conflict()
      }
      return existing
    }
    await validateRoomMemorySelection(c,this.scope,id,entries)
    const skills=await validateRoomSkills(c,this.scope,id,skillSelections)
    const row={...(await c.query(`INSERT INTO public.team_room_agents(organization_id,room_id,workspace_id,agent_id,owner_user_id,display_name,harness_kind)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,[this.scope.organizationId,r.id,r.workspace_id,id,this.scope.userId,agent.name,agent.harness_kind])).rows[0],memory_entries:entries}
    await auditRoomMemorySelection(c,this.scope,r.id,id,row)
    await saveRoomSkills(c,this.scope,r.id,id,row,skills)
    if(authorizeExecution)await new PostgresRoomExecutionSettingsStore(this.database,this.scope,this.models).authorizeOnJoin(c,r.id,id,row.grant_id,authorizeExecution)
    return row
  }
  async createRoom(input:CreateRoomInput) {
    const name=text(input.name,120).trim(),description=text(input.description??'',4000,true),kind=input.conversationKind??'collaboration'
    const people=[...new Set(input.userIds??[])],agents=[...new Set(input.agentIds??[])]
    if (people.length>100||agents.length>64||!['collaboration','agent_team'].includes(kind)) throw invalid()
    if (kind==='agent_team'&&(people.length||input.workspaceId||agents.length<2||agents.length>8||!agents.includes(input.stewardAgentId??''))) throw invalid()
    if (kind==='collaboration'&&input.stewardAgentId) throw invalid()
    if (input.workspaceId&&people.length) throw new CollaborationStoreError(422,'使用已有项目时，请通过项目成员接口管理人员。')
    return this.execute(people,async c=> {
      const w=input.workspaceId?await this.space(c,input.workspaceId,'manage',true):await this.insertSpace(c,name)
      if (!input.workspaceId) for (const target of people) if (target!==this.scope.userId) await this.addGrant(c,w.id,target,'member')
      const id=randomUUID()
      await c.query(`INSERT INTO public.team_rooms(id,organization_id,workspace_id,name,description,conversation_kind,created_by_user_id,steward_agent_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,[id,this.scope.organizationId,w.id,name,description,kind,this.scope.userId,input.stewardAgentId??null])
      const r=await this.room(c,id)
      for (const agent of agents) await this.insertAgent(c,r,agent,[],[],input.authorizeAgentExecution)
      return this.roomView((await this.roomSummaryRows(c,1,0,id))[0])
    })
  }
  async rooms(limit=100,offset=0,status?:'active'|'archived') {
    page(limit,offset)
    return this.database.withScope(this.scope,async c=>(await this.roomSummaryRows(c,limit,offset,undefined,status)).map(r=>this.roomView(r)))
  }
  private async roomSummaryRows(c:PoolClient,limit=100,offset=0,id?:string,status?:'active'|'archived') {
    // One bounded query for the whole list, including latest messages and read
    // cursors; no per-room request or application-side unread scan.
    return (await c.query(`SELECT room.*,w.name AS workspace_name,w.status,w.version AS workspace_version,m.role AS my_role,u.username AS creator_username,announcer.username AS announcer_username,read_state.last_read_sequence,latest.message AS latest_message,
      public.synbeat_room_avatar_members(room.id) AS avatar_members,
      (SELECT count(*) FROM public.team_room_messages quiet WHERE quiet.room_id=room.id AND quiet.background_quiet AND quiet.sequence>coalesce(read_state.last_read_sequence,0)) AS quiet_unread
      FROM public.team_rooms room JOIN public.workspaces w ON w.id=room.workspace_id AND w.organization_id=room.organization_id
      JOIN public.workspace_members m ON m.workspace_id=w.id AND m.organization_id=w.organization_id AND m.user_id=$2
      JOIN public.users u ON u.id=room.created_by_user_id
      LEFT JOIN public.users announcer ON announcer.id=room.announced_by_user_id
      LEFT JOIN public.team_room_read_cursors read_state ON read_state.organization_id=room.organization_id AND read_state.room_id=room.id AND read_state.user_id=$2
      LEFT JOIN LATERAL(SELECT to_jsonb(item) AS message FROM (${roomMessageSelect} WHERE m.room_id=room.id AND NOT m.background_quiet ORDER BY m.sequence DESC LIMIT 1) item) latest ON true
      WHERE room.organization_id=$1 AND ($5::text IS NULL OR room.id=$5) AND ($6::text IS NULL OR w.status=$6) ORDER BY room.created_at DESC,room.id LIMIT $3 OFFSET $4`,
      [this.scope.organizationId,this.scope.userId,limit,offset,id??null,status??null])).rows
  }
  async getRoom(id:string) {return this.execute([],async c=>{await this.room(c,id);return this.roomView((await this.roomSummaryRows(c,1,0,id))[0])})}
  async updateAnnouncement(id:string,content:string,expected:number) {
    version(expected);text(content,8000,true);const announcement=content.trim()
    if(announcement.length>2000)throw invalid()
    return this.execute([],async c=>{
      const r=await this.room(c,id,'manage',true)
      if((r.announcement??'')===announcement)return this.roomView((await this.roomSummaryRows(c,1,0,id))[0])
      if(r.version!==expected)throw conflict()
      const firstPublish=!r.announcement
      const saved=(await c.query(`UPDATE public.team_rooms SET announcement=$2,announced_by_user_id=$3,announced_at=$4,
        version=version+1,updated_at=now(),last_sequence=last_sequence+$5 WHERE id=$1 RETURNING last_sequence`,
        [id,announcement||null,announcement?this.scope.userId:null,announcement?new Date():null,announcement?1:0])).rows[0]
      if(announcement){
        const author=(await c.query('SELECT username FROM public.users WHERE id=$1',[this.scope.userId])).rows[0].username
        await c.query(`INSERT INTO public.team_room_messages(id,organization_id,room_id,sequence,sender_user_id,request_id,payload_hash,body,announcement_text,announcement_notify)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[randomUUID(),this.scope.organizationId,id,saved.last_sequence,this.scope.userId,
          'announcement:'+randomUUID(),createHash('sha256').update(announcement).digest('hex'),author+' 更新了群公告',announcement,firstPublish])
      }
      return this.roomView((await this.roomSummaryRows(c,1,0,id))[0])
    })
  }
  async deleteArchivedRoom(id:string,expected:number){
    version(expected)
    return this.execute([],async c=>{
      const room=await this.room(c,id,'manage')
      if(room.status!=='archived'||room.workspace_version!==expected)throw conflict()
      const result=await c.query('SELECT public.synbeat_delete_archived_room($1,$2) AS deleted',[id,expected])
      if(!result.rows[0].deleted)throw conflict()
      return {deleted:true}
    })
  }
  async updateRoom(id:string,expected:number,patch:{name?:string;description?:string;archive?:boolean}) {
    version(expected);if (patch.name!==undefined) text(patch.name,120);if (patch.description!==undefined) text(patch.description,4000,true)
    return this.execute([],async c=> {
      const r=await this.room(c,id,'manage',true);if (r.version!==expected) throw conflict()
      await c.query('UPDATE public.team_rooms SET name=coalesce($2,name),description=coalesce($3,description),version=version+1,updated_at=now() WHERE id=$1',[id,patch.name?.trim()??null,patch.description??null])
      if (patch.archive) await c.query("UPDATE public.workspaces SET status='archived',version=version+1,updated_at=now() WHERE id=$1",[r.workspace_id])
      return this.roomView((await this.roomSummaryRows(c,1,0,id))[0])
    })
  }
  async updateAgentTeam(id:string,input:{version:number;name:string;description:string;agent_ids:string[];steward_agent_id:string;
    members:{agent_id:string;version:number;grant_id:string}[];authorize_agent_execution?:RoomJoinConsent}) {
    version(input.version);const name=text(input.name,120).trim(),description=text(input.description,4000,true)
    const ids=input.agent_ids
    if(!Array.isArray(ids)||ids.length<2||ids.length>8||new Set(ids).size!==ids.length||!ids.includes(input.steward_agent_id)
      ||!Array.isArray(input.members)||input.members.length>8||new Set(input.members.map(m=>m.agent_id)).size!==input.members.length)throw invalid()
    ids.forEach(id=>text(id,200))
    return this.execute([],async c=>{
      const r=await this.room(c,id,'manage',true)
      if(r.conversation_kind!=='agent_team')throw invalid()
      if(r.created_by_user_id!==this.scope.userId)throw forbidden()
      if(r.version!==input.version)throw conflict()
      const members=(await c.query('SELECT * FROM public.team_room_agents WHERE room_id=$1',[id])).rows
      // Grant receipts prevent stale editors from restoring removed/re-added
      // members, even if the room's own metadata version has not changed.
      if(members.length!==input.members.length||members.some(m=>!input.members.some(e=>e.agent_id===m.agent_id&&e.version===m.version&&e.grant_id.toLowerCase()===String(m.grant_id).toLowerCase())))throw conflict()
      for(const member of members){
        if(member.status!=='active'||member.owner_user_id!==this.scope.userId)throw conflict()
        if((await c.query('SELECT public.synbeat_team_member_blocker($1,$2,false) AS reason',[member.agent_id,id])).rows[0].reason)throw new CollaborationStoreError(409,'请先停止或完成团队工作，再修改团队配置。')
      }
      for(const agentId of ids)if(!members.some(m=>m.agent_id===agentId))await this.insertAgent(c,r,agentId,[],[],input.authorize_agent_execution)
      await c.query('UPDATE public.team_rooms SET name=$2,description=$3,steward_agent_id=$4,version=version+1,updated_at=clock_timestamp() WHERE id=$1',
        [id,name,description,input.steward_agent_id])
      await c.query('DELETE FROM public.team_room_agents WHERE room_id=$1 AND NOT(agent_id=ANY($2::text[]))',[id,ids])
      return this.roomView((await this.roomSummaryRows(c,1,0,id))[0])
    })
  }
  async agents(id:string) {
    return this.execute([],async c=> {
      const r=await this.room(c,id)
      return this.agentRows(c,r.id)
    })
  }
  private async agentRows(c:PoolClient,id:string) {
      return (await c.query(`SELECT a.agent_id,a.owner_user_id,u.public_id AS owner_public_id,u.username AS owner_username,a.display_name,a.harness_kind,a.version,a.grant_id,coalesce(s.memory_entries,'[]'::jsonb) AS memory_entries,a.created_at,a.updated_at,
        (SELECT coalesce(jsonb_agg(k.item_id ORDER BY k.item_id),'[]'::jsonb) FROM public.room_agent_skills k WHERE k.room_id=a.room_id AND k.agent_id=a.agent_id) AS portable_skill_ids FROM public.team_room_agents a
        LEFT JOIN public.room_agent_memories s ON s.organization_id=a.organization_id AND s.room_id=a.room_id AND s.agent_id=a.agent_id
        JOIN public.workspace_members w ON w.workspace_id=a.workspace_id AND w.organization_id=a.organization_id AND w.user_id=a.owner_user_id
        JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id JOIN public.users u ON u.id=m.user_id
        WHERE a.room_id=$1 AND a.organization_id=$2 AND a.status='active' AND w.status='active' AND w.role<>'viewer'
          AND m.status='active' AND u.status='active' AND w.membership_version=m.access_version ORDER BY a.created_at,a.agent_id`,[id,this.scope.organizationId])).rows
  }
  async addAgent(id:string,agentId:string,memoryEntries:unknown=[],skillSelections:unknown=[],authorizeExecution:RoomJoinConsent=false) {
    const entries=roomMemoryEntries(memoryEntries)
    return this.execute([],async c=> {
      const r=await this.room(c,id,'write',true)
      const count=(await c.query('SELECT count(*)::int AS n FROM public.team_room_agents WHERE room_id=$1 AND organization_id=$2',[id,this.scope.organizationId])).rows[0].n
      if (count>=(r.conversation_kind==='agent_team'?8:64)) throw conflict()
      const saved=await this.insertAgent(c,r,agentId,entries,skillSelections,authorizeExecution)
      return {room_id:id,agent_id:agentId,subject_id:agentId,status:'active',version:saved.version as number,grant_id:saved.grant_id as string,memory_entries:saved.memory_entries as string[]}
    })
  }
  async removeAgent(id:string,agentId:string,expected:number,expectedGrant?:string) {
    version(expected)
    if(expectedGrant!==undefined&&!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(expectedGrant))throw invalid()
    return this.execute([],async c=> {
      const r=await this.room(c,id,'write',true),row=(await c.query('SELECT * FROM public.team_room_agents WHERE room_id=$1 AND organization_id=$2 AND agent_id=$3',[id,this.scope.organizationId,agentId])).rows[0]
      if (!row) throw missing();if (row.version!==expected||expectedGrant!==undefined&&String(row.grant_id).toLowerCase()!==expectedGrant.toLowerCase()) throw conflict()
      if (row.owner_user_id!==this.scope.userId&&!['owner','manager'].includes(r.my_role)) throw forbidden()
      if (r.conversation_kind==='agent_team') {
        const count=(await c.query('SELECT count(*)::int AS n FROM public.team_room_agents WHERE room_id=$1 AND organization_id=$2',[id,this.scope.organizationId])).rows[0].n
        if (agentId===r.steward_agent_id||count<=2) throw new CollaborationStoreError(409,'团队需保留管家和至少两名智能体。')
      }
      await c.query('DELETE FROM public.team_room_agents WHERE room_id=$1 AND organization_id=$2 AND agent_id=$3',[id,this.scope.organizationId,agentId])
    })
  }
  private async chatTargets(c:PoolClient,id:string,message:string,room:Row,recipient?:RoomRecipient,mentions:RoomMentionPick[]=[],entities:RoomMentionEntity[]=[]) {
    // A plain human message without any mention reaches no Agent. Both the
    // pre-lock and the under-lock pass skip the roster read for it.
    if(!recipient&&!mentions.length&&!message.includes('@')&&room.conversation_kind!=='agent_team')return []
    const agents=(await c.query<{agent_id:string;owner_user_id:number;display_name:string}>(`SELECT agent_id,owner_user_id,display_name
      FROM public.team_room_agents WHERE room_id=$1 AND status='active' ORDER BY agent_id`,[id])).rows
    if(recipient){
      const exact=agents.find(agent=>agent.agent_id===recipient.agentRef)
      const selected=exact?[exact]:agents.filter(agent=>agent.display_name===recipient.agentRef)
      if(selected.length!==1)throw new CollaborationStoreError(422,'请选择本群唯一的活跃智能体。')
      return selected
    }
    const people=message.includes('@')?(await c.query<{username:string;public_id:string}>(`SELECT u.username,u.public_id FROM public.workspace_members w
      JOIN public.users u ON u.id=w.user_id JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id
      WHERE w.workspace_id=$1 AND w.organization_id=$2 AND w.status='active' AND u.status='active' AND m.status='active'
        AND w.membership_version=m.access_version`,[room.workspace_id,this.scope.organizationId])).rows:[]
    const result=resolveRoomMentions(message,[
      ...agents.map(a=>({name:a.display_name,kind:'agent' as const,id:a.agent_id})),
      ...people.map(p=>({name:p.username,kind:'user' as const,id:p.public_id})),
    ],mentions)
    if(result.error) throw new CollaborationStoreError(422,result.error==='ambiguous'?'群内有同名成员，请从 @ 列表选择。':'提及与当前群成员不一致，请重新选择。')
    entities.push(...result.entities)
    const ids=new Set(result.entities.flatMap(e=>e.kind==='agent'?[e.id]:[]))
    const mentioned=agents.filter(agent=>ids.has(agent.agent_id))
    if (mentioned.length||room.conversation_kind!=='agent_team') return mentioned
    return agents.filter(agent=>agent.agent_id===room.steward_agent_id)
  }
  async postMessage(id:string,input:{requestId:string;text:string;mentions?:RoomMentionPick[];replyToMessageId?:string;attachments?:RoomAttachments;workDelegationId?:string;recipient?:RoomRecipient;senderUsername?:string},executionAvailable?:()=>boolean) {
    if(input.recipient){
      text(input.recipient.agentRef,200)
      if(!executionAvailable||!input.replyToMessageId||!['request','result','fyi'].includes(input.recipient.intent))throw invalid()
    }
    const files=input.attachments?.files??[]
    text(input.requestId,200);text(input.text,65536,files.length>0&&input.text==='');if (input.replyToMessageId!==undefined) text(input.replyToMessageId,200)
    if(files.length>10)throw invalid()
    const hash=createHash('sha256').update(JSON.stringify([input.text,input.replyToMessageId??null,...(input.mentions?.length?[input.mentions]:[]),...(input.recipient?[input.recipient]:[]),...(input.workDelegationId?[input.workDelegationId]:[]),...(files.length?[files]:[])])).digest('hex')
    const post=async(c:PoolClient)=> {
      const lookup=async()=>(await c.query("SELECT id,payload_hash FROM public.team_room_messages WHERE room_id=$1 AND organization_id=$2 AND sender_user_id=$3 AND sender_type='human' AND request_id=$4",
        [id,this.scope.organizationId,this.scope.userId,input.requestId])).rows[0]
      const source=input.workDelegationId?(await c.query('SELECT source_user_id,workspace_id FROM public.work_assistant_delegations WHERE id=$1 AND target_team_id=$2',[input.workDelegationId,id])).rows[0]:null
      if(input.workDelegationId&&!source)throw missing()
      let targets:Awaited<ReturnType<PostgresCollaborationStore['chatTargets']>>=[]
      // The sender lock serializes retries, so one admission read also answers the
      // later idempotency check.
      let existing:{id:string;payload_hash:string}|undefined
      if (executionAvailable) {
        existing=await lookup()
        if (!existing) {
          const first=(await c.query('SELECT conversation_kind,steward_agent_id,workspace_id FROM public.team_rooms WHERE id=$1',[id])).rows[0]
          if (!first) throw missing()
          if (!input.recipient&&input.text.includes('@')) {
            // Scope the roster read for RLS without taking the workspace lock.
            // room() rechecks write access after the identity and agent locks.
            const member=(await c.query<{role:WorkspaceRole}>(`SELECT role FROM public.workspace_members
              WHERE organization_id=$1 AND workspace_id=$2 AND user_id=$3 AND status='active'`,
              [this.scope.organizationId,first.workspace_id,this.scope.userId])).rows[0]
            if (!member) throw missing()
            await this.claim(c,first.workspace_id,member.role)
          }
          targets=await this.chatTargets(c,id,input.text,first,input.recipient,input.mentions)
        }
        // Match task admission: identities and agent sources before the room.
        try {await c.query('SELECT public.synbeat_lock_collaboration_users($1::integer[])',[[...targets.map(agent=>agent.owner_user_id),...(source?[source.source_user_id]:[])]])}
        catch(error) {if ((error as {code?:string}).code==='42501') throw missing();throw error}
        for (const agent of targets) await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337964))',[this.scope.organizationId+':'+agent.agent_id])
      }
      if(source){
        await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337955))',[this.scope.organizationId+':'+source.workspace_id])
      }
      const room=await this.room(c,id,'write',true)
      const entities:RoomMentionEntity[]=[]
      existing??=await lookup()
      if (existing) {if (existing.payload_hash!==hash) throw conflict();return (await readRoomMessage(c,id,existing.id))!}
      if(input.workDelegationId&&(!(await c.query('SELECT public.synbeat_team_delegation_active($1,$2) AS active',[input.workDelegationId,id])).rows[0].active||!executionAvailable))throw conflict()
      if (executionAvailable) {
        if (room.conversation_kind==='agent_team'&&room.created_by_user_id!==this.scope.userId) throw forbidden()
        const current=await this.chatTargets(c,id,input.text,room,input.recipient,input.mentions,entities)
        if (JSON.stringify(current)!==JSON.stringify(targets)) throw conflict()
        if (room.conversation_kind==='agent_team'&&!targets.length) throw new CollaborationStoreError(409,'团队管家不可用，请先检查团队设置。')
        if (targets.length&&input.recipient?.intent!=='fyi'&&!executionAvailable()) throw new CollaborationStoreError(409,'群任务执行服务尚未就绪。')
      }
      if (input.replyToMessageId&&!((await c.query('SELECT 1 FROM public.team_room_messages WHERE id=$1 AND room_id=$2 AND organization_id=$3',[input.replyToMessageId,id,this.scope.organizationId])).rowCount)) throw missing()
      const seq=(await c.query('UPDATE public.team_rooms SET last_sequence=last_sequence+1 WHERE id=$1 AND organization_id=$2 RETURNING last_sequence',[id,this.scope.organizationId])).rows[0].last_sequence
      const messageId=randomUUID()
      const displayText=input.recipient?`@${targets[0].display_name}（${{request:'任务',result:'结果',fyi:'仅知会'}[input.recipient.intent]}）\n${input.text}`:input.text
      const attachments=files.map(({name,size,type},index)=>({name,size,type,path:`shared/attachments/${messageId}/${index+1}/${name}`}))
      await c.query(`INSERT INTO public.team_room_messages(id,organization_id,room_id,sequence,sender_user_id,request_id,payload_hash,body,reply_to_message_id,attachments,work_delegation_id,mention_entities)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12::jsonb)`,[messageId,this.scope.organizationId,id,seq,this.scope.userId,input.requestId,hash,displayText,input.replyToMessageId??null,JSON.stringify(attachments),input.workDelegationId??null,JSON.stringify(entities)])
      const executions=new PostgresExecutionStore(this.database,this.scope)
      const body=input.text||'请查看并处理附件。'
      const taskPrompt=roomPromptWithAttachments(body,attachments)
      // Preserve maximum-size messages. Runtime preparation can still attach their paths by message ID.
      const storedPrompt=Buffer.byteLength(taskPrompt)<=65536?taskPrompt:body
      for (const agent of input.recipient?.intent==='fyi'?[]:targets) {
        const settings=(await c.query('SELECT consent_id FROM public.room_execution_settings WHERE room_id=$1 AND agent_id=$2 AND enabled',[id,agent.agent_id])).rows[0]
        if (!settings) throw new CollaborationStoreError(409,`请先在本群为「${agent.display_name}」配置执行环境并授权。`)
        // Explicit handoffs (recipient) and work delegations are independent tasks and
        // always queue behind a busy Agent without superseding conversational @s. A
        // conversational @ from the running task's requester steers it mid-turn; from
        // anyone else (or if steering cannot accept it) it queues and supersedes earlier
        // queued mentions so only the latest fires with full room history.
        const handoff=Boolean(input.recipient||input.workDelegationId)
        let steered=false
        if(!handoff&&executionAvailable?.()) {
          const disposition=await executions.roomChatDisposition(c,{roomId:id,agentId:agent.agent_id,requesterUserId:this.scope.userId})
          if(disposition.kind==='steer') {
            // The authenticated request already carries the verified sender name.
            const sender=input.senderUsername??(await c.query('SELECT username FROM public.users WHERE id=$1',[this.scope.userId])).rows[0]?.username??'成员'
            steered=await executions.steerRoomChat(c,{jobId:disposition.jobId,requestId:`mention:${messageId}:${agent.agent_id}`,message:`[${sender}] ${storedPrompt}`})
          }
        }
        if(!steered) {
          await executions.enqueueRoomChat(c,{roomId:id,agentId:agent.agent_id,message:storedPrompt,messageId,consentId:settings.consent_id,delegationId:input.workDelegationId,handoff})
        }
      }
      const message=(await readRoomMessage(c,id,messageId))!
      // Room attachments land in shared/attachments/<messageId>/…: a fresh UUID
      // directory per message, so they cooperate with a running room Agent's
      // shared-write mount instead of claiming the canonical workspace exclusively.
      if(input.attachments&&attachments.length) {
        const batch=input.attachments
        await new PostgresWorkspaceFileAccess(this.database,this.scope).useInTransaction(c,'group-shared:'+room.workspace_id,'write',context=>
          batch.publish(context,attachments.map(file=>file.path.replace(/^shared\//,''))))
      }
      return message
    }
    if (!executionAvailable) return this.execute([],post)
    return this.database.withScope(this.scope,async c=> {
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337960))',[this.scope.organizationId+':'+this.scope.userId])
      return post(c)
    }).catch(error=>{if (['23503','23505'].includes((error as {code?:string}).code??'')) throw conflict();throw error})
  }
  async messages(id:string,limit=100,after=0) {
    page(limit,after)
    return this.execute([],async c=> {
      const r=await this.room(c,id)
      const rows=(await c.query(roomMessageSelect+' WHERE m.room_id=$1 AND m.organization_id=$2 AND m.sequence>$3 ORDER BY m.sequence LIMIT $4',[id,this.scope.organizationId,after,limit+1])).rows
      return {items:rows.slice(0,limit).map(roomMessageView),next_cursor:rows.length>limit?rows[limit-1].sequence as number:null,revision:r.last_sequence as number}
    })
  }
  async relayMessage(id:string,input:{requestId?:string;toAgent:string;intent:RoomRecipient['intent'];content:string;sourceMessageId:string},executionAvailable:()=>boolean) {
    text(input.content,2000);text(input.sourceMessageId,200)
    const requestId=input.requestId??'relay:'+createHash('sha256').update(JSON.stringify([input.toAgent,input.intent,input.content,input.sourceMessageId])).digest('hex')
    const message=await this.postMessage(id,{requestId,text:input.content,replyToMessageId:input.sourceMessageId,
      recipient:{agentRef:input.toAgent,intent:input.intent}},executionAvailable)
    const job=await this.database.withScope(this.scope,async c=>(await c.query(
      'SELECT job_id FROM public.execution_dispatch WHERE request_message_id=$1 AND organization_id=$2 AND user_id=$3',
      [message.id,this.scope.organizationId,this.scope.userId])).rows[0])
    return {ok:true as const,messageId:message.id,jobId:(job?.job_id??null) as string|null}
  }
  async chatMessages(id:string,limit=100,cursor:{before?:number;after?:number}={}) {
    page(limit);if(cursor.before!==undefined)page(1,cursor.before);if(cursor.after!==undefined)page(1,cursor.after)
    if(cursor.before!==undefined&&cursor.after!==undefined)throw invalid()
    return this.execute([],async c=>{
      const room=await this.room(c,id),forward=cursor.after!==undefined
      const predicate=forward?'m.sequence>$3':cursor.before!==undefined?'m.sequence<$3':'$3::integer IS NULL'
      const rows=(await c.query(roomMessageSelect+` WHERE m.room_id=$1 AND m.organization_id=$2 AND ${predicate} ORDER BY m.sequence ${forward?'ASC':'DESC'} LIMIT $4`,
        [id,this.scope.organizationId,cursor.after??cursor.before??null,limit+1])).rows
      const items=rows.slice(0,limit).map(roomMessageView);if(!forward)items.reverse()
      const pinned=(await c.query(roomMessageSelect+' WHERE m.room_id=$1 AND p.message_id IS NOT NULL ORDER BY p.pinned_at DESC,m.id LIMIT 5',[id])).rows.map(roomMessageView)
      return {items,pinned,has_more:rows.length>limit,next_cursor:rows.length>limit?(forward?items.at(-1)!.sequence:items[0].sequence):null,revision:room.last_sequence as number}
    })
  }
  async getMessage(id:string,messageId:string) {
    text(messageId,200)
    return this.execute([],async c=> {await this.room(c,id);const row=await readRoomMessage(c,id,messageId)
      if (!row) throw missing();return row})
  }
  async pinMessage(id:string,messageId:string,pinned:boolean) {
    text(messageId,200)
    return this.execute([],async c=>{
      await this.room(c,id,'manage',true)
      const message=await readRoomMessage(c,id,messageId);if(!message)throw missing()
      if(Boolean(message.pinned_at)===pinned)return message
      if(pinned){
        const count=(await c.query('SELECT count(*)::int AS n FROM public.team_room_pins WHERE room_id=$1',[id])).rows[0].n
        if(count>=5)throw new CollaborationStoreError(422,'置顶消息最多 5 条，请先取消一条。')
        await c.query('INSERT INTO public.team_room_pins(organization_id,room_id,message_id,pinned_by_user_id) VALUES($1,$2,$3,$4)',[this.scope.organizationId,id,messageId,this.scope.userId])
      }else await c.query('DELETE FROM public.team_room_pins WHERE room_id=$1 AND message_id=$2',[id,messageId])
      return (await readRoomMessage(c,id,messageId))!
    })
  }
  async markRead(id:string,sequence:number) {
    page(1,sequence)
    return this.execute([],async c=> {
      const r=await this.room(c,id);if (sequence>r.last_sequence) throw invalid()
      const row=(await c.query(`INSERT INTO public.team_room_read_cursors(organization_id,room_id,user_id,last_read_sequence) VALUES ($1,$2,$3,$4)
        ON CONFLICT (organization_id,room_id,user_id) DO UPDATE SET last_read_sequence=greatest(team_room_read_cursors.last_read_sequence,excluded.last_read_sequence),updated_at=now()
        RETURNING last_read_sequence`,[this.scope.organizationId,id,this.scope.userId,sequence])).rows[0]
      return {room_id:id,last_read_sequence:row.last_read_sequence as number}
    })
  }
}
export type SharedCollaborationStore=Pick<PostgresCollaborationStore,'deleteArchivedRoom'|'createWorkspace'|'workspaces'|'getWorkspace'|'updateWorkspace'|'members'|'addMember'|'changeMember'|
  'createRoom'|'rooms'|'getRoom'|'updateRoom'|'updateAgentTeam'|'updateAnnouncement'|'agents'|'addAgent'|'removeAgent'|'postMessage'|'relayMessage'|'messages'|'chatMessages'|'getMessage'|'pinMessage'|'markRead'|'resolveUser'|'roomMembers'|'getAgentMemory'|'updateAgentMemory'>
