import {createHash} from 'node:crypto'
import type {PoolClient} from 'pg'
import {PostgresDatabase,type TenantScope} from './client.js'

export class WorkspaceFileAccessError extends Error {
  constructor(readonly statusCode:403|404|409|422,message:string) {super(message);this.name='WorkspaceFileAccessError'}
}
export interface WorkspaceFileContext {
  organizationId:string;workspaceId:string;ownerUserId:number;visibility:'personal'|'members';name:string;archived:boolean
  readOnly?:boolean;roomWorkingSessionId?:string;roomSharedOnly?:boolean
}
const missing=()=>new WorkspaceFileAccessError(404,'工作区不存在或无权访问。')
const id=(v:unknown)=>{if(typeof v!=='string'||!v.trim()||v.includes('\0')||v.length>200) throw new WorkspaceFileAccessError(422,'工作区或会话参数无效。')}

/** Human file access uses the same identity, workspace and resource lock order
 * as execution. Callbacks are bounded synchronous filesystem operations, never
 * network IO or provider launch. Filesystem writes are not SQL transactions and
 * are never replayed when COMMIT acknowledgement is lost. */
export class PostgresWorkspaceFileAccess {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope) {this.scope=Object.freeze({...scope})}
  private rootId() {return 'user-files-'+createHash('sha256').update(JSON.stringify([this.scope.organizationId,this.scope.userId])).digest('hex')}
  /** Only explicit ownership or active membership contributes a virtual entry. */
  listUserWorkspaces() {
    return this.database.withScope(this.scope,async c=>(await c.query(`SELECT w.id,w.name,w.updated_at,
        CASE WHEN r.conversation_kind='agent_team' THEN 'agent_team'
          WHEN r.id IS NOT NULL THEN 'group'
          WHEN w.visibility='personal' AND (EXISTS(SELECT 1 FROM public.agents a WHERE a.workspace_id=w.id)
            OR EXISTS(SELECT 1 FROM public.sessions s WHERE s.workspace_id=w.id)) THEN 'agent'
          ELSE 'project' END AS space_kind
      FROM public.workspaces w LEFT JOIN public.team_rooms r ON r.organization_id=w.organization_id AND r.workspace_id=w.id
      WHERE w.organization_id=$1 AND w.id<>$3 AND (w.visibility='personal' AND w.user_id=$2
        OR w.visibility='members' AND EXISTS(SELECT 1 FROM public.workspace_members m
          WHERE m.organization_id=w.organization_id AND m.workspace_id=w.id AND m.user_id=$2 AND m.status='active'))
      ORDER BY w.name,w.id LIMIT 5001`,[this.scope.organizationId,this.scope.userId,this.rootId()])).rows)
  }
  private async authorize(c:PoolClient,workspaceId:string,write:boolean,sessionId?:string):Promise<WorkspaceFileContext> {
    id(workspaceId);if(sessionId!==undefined) id(sessionId)
    await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
    if(workspaceId==='user-root') {
      if(sessionId!==undefined) throw missing()
      workspaceId=this.rootId()
      // Concurrent creation may conflict on either the workspace ID or its slug.
      await c.query(`INSERT INTO public.workspaces(id,organization_id,user_id,slug,name)
        VALUES($1,$2,$3,$1,'我的空间') ON CONFLICT DO NOTHING`,[workspaceId,this.scope.organizationId,this.scope.userId])
    }
    // A private session is optional context, never a way to borrow another
    // owner's workspace. Match execution's session-before-workspace lock order.
    if(sessionId!==undefined) {
      const first=(await c.query('SELECT agent_id FROM public.sessions WHERE id=$1',[sessionId])).rows[0]
      if(!first) throw missing()
      await c.query('SELECT id FROM public.agents WHERE id=$1 FOR SHARE',[first.agent_id])
      const session=(await c.query('SELECT workspace_id,closed_at FROM public.sessions WHERE id=$1 FOR SHARE',[sessionId])).rows[0]
      if(!session||session.workspace_id!==workspaceId) throw missing()
      if(write&&session.closed_at) throw new WorkspaceFileAccessError(409,'已关闭的会话不能修改文件。')
      const settings=(await c.query('SELECT enabled,read_only FROM public.session_execution_settings WHERE session_id=$1',[sessionId])).rows[0]
      if(write&&settings?.enabled&&settings.read_only) throw new WorkspaceFileAccessError(403,'此会话的工作区为只读。')
    }
    const first=(await c.query('SELECT visibility FROM public.workspaces WHERE id=$1',[workspaceId])).rows[0]
    if(!first) throw missing()
    let row:Record<string,any>|undefined
    if(first.visibility==='personal') {
      row=(await c.query("SELECT * FROM public.workspaces WHERE id=$1 AND user_id=$2 AND visibility='personal' FOR SHARE",[workspaceId,this.scope.userId])).rows[0]
    } else {
      if(sessionId!==undefined) throw missing()
      await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337955))',[this.scope.organizationId+':'+workspaceId])
      row=(await c.query(`SELECT w.*,m.role FROM public.workspaces w JOIN public.workspace_members m
        ON m.organization_id=w.organization_id AND m.workspace_id=w.id AND m.user_id=$2 AND m.status='active'
        WHERE w.id=$1 AND w.visibility='members'`,[workspaceId,this.scope.userId])).rows[0]
      if(row) {
        if(write&&row.role==='viewer') throw new WorkspaceFileAccessError(403,'此工作区为只读。')
        await c.query("SELECT set_config('synbeat.workspace_id',$1,true),set_config('synbeat.workspace_role',$2,true)",[workspaceId,row.role])
      }
    }
    if(!row) throw missing()
    if(write&&row.status!=='active') throw new WorkspaceFileAccessError(409,'已归档的工作区不能修改文件。')
    return {organizationId:this.scope.organizationId,workspaceId,ownerUserId:row.user_id,visibility:row.visibility,name:row.name,archived:row.status!=='active',readOnly:row.role==='viewer'}
  }
  private async roomScope(c:PoolClient,roomId:string,requestedWorkspace:string|undefined,write:boolean) {
    id(roomId)
    const room=(await c.query('SELECT workspace_id FROM public.team_rooms WHERE id=$1',[roomId])).rows[0]
    if(!room||requestedWorkspace!==undefined&&room.workspace_id!==requestedWorkspace)throw missing()
    return this.authorize(c,room.workspace_id,write)
  }
  private async roomWorking(c:PoolClient,shared:WorkspaceFileContext,roomId:string,agentId:string) {
    id(agentId)
    const agent=(await c.query(`SELECT agent_id FROM public.team_room_agents WHERE room_id=$1 AND workspace_id=$2 AND agent_id=$3 AND owner_user_id=$4 AND status='active'`,
      [roomId,shared.workspaceId,agentId,this.scope.userId])).rows[0]
    if(!agent)throw missing()
    return {...shared,roomWorkingSessionId:`room:${roomId}:${agent.agent_id}`}
  }
  private async fileScope(c:PoolClient,workspaceId:string,write:boolean,sessionId?:string) {
    if(!workspaceId.startsWith('group-shared:')&&!workspaceId.startsWith('group-agent:'))return this.authorize(c,workspaceId,write,sessionId)
    if(sessionId!==undefined)throw missing()
    const working=workspaceId.startsWith('group-agent:')
    const suffix=workspaceId.slice(working?'group-agent:'.length:'group-shared:'.length)
    const separator=suffix.indexOf(':')
    let workspace=suffix,agent=''
    if(working){
      if(separator<1)throw missing()
      try{workspace=decodeURIComponent(suffix.slice(0,separator));agent=decodeURIComponent(suffix.slice(separator+1))}catch{throw missing()}
    }
    const shared=await this.authorize(c,workspace,write)
    if(shared.visibility!=='members')throw missing()
    const room=(await c.query('SELECT id FROM public.team_rooms WHERE workspace_id=$1',[workspace])).rows[0]
    if(!room)throw missing()
    return working?this.roomWorking(c,shared,room.id,agent):{...shared,roomSharedOnly:true}
  }
  private resource(context:WorkspaceFileContext) {
    return context.roomWorkingSessionId?'working:'+context.workspaceId+':'+context.roomWorkingSessionId:'workspace:'+context.workspaceId
  }
  private async fence(c:PoolClient,context:WorkspaceFileContext,mode:'read'|'write') {
    const resource=this.resource(context)
    await c.query(`SELECT ${mode==='read'?'pg_advisory_xact_lock_shared':'pg_advisory_xact_lock'}(hashtextextended($1,1937337959))`,[this.scope.organizationId+':'+resource])
    const access=context.roomSharedOnly?'shared-'+mode:mode
    if((await c.query('SELECT public.synbeat_workspace_fence_busy($1,$2) AS busy',[resource,access])).rows[0].busy)
      throw new WorkspaceFileAccessError(409,'工作区仍被执行环境占用，请停止任务或等待环境关闭后重试。')
  }
  roomFileSpaces(roomId:string,workspaceId?:string) {
    return this.database.withScope(this.scope,async c=>{
      const shared=await this.roomScope(c,roomId,workspaceId,false),readOnly=shared.archived||Boolean(shared.readOnly)
      const agents=(await c.query<{agent_id:string;display_name:string}>(`SELECT agent_id,display_name FROM public.team_room_agents
        WHERE room_id=$1 AND workspace_id=$2 AND owner_user_id=$3 AND status='active' ORDER BY display_name,agent_id`,[roomId,shared.workspaceId,this.scope.userId])).rows
      return [{id:'group-shared:'+shared.workspaceId,name:'群文件',storage:'hub',read_only:readOnly},...agents.map(agent=>({
        id:'group-agent:'+encodeURIComponent(shared.workspaceId)+':'+encodeURIComponent(agent.agent_id),name:agent.display_name+' · 云端',storage:'hub',agent_id:agent.agent_id,read_only:readOnly}))]
    })
  }
  async authorizeRoomFileShare(roomId:string,workspaceId:string,agentId:string) {
    return this.database.withScope(this.scope,async c=>this.roomWorking(c,await this.roomScope(c,roomId,workspaceId,true),roomId,agentId))
  }
  async shareRoomFile<T>(roomId:string,workspaceId:string,agentId:string,copy:(source:WorkspaceFileContext,destination:WorkspaceFileContext)=>T) {
    return this.database.withScope(this.scope,async c=>{
      const shared=await this.roomScope(c,roomId,workspaceId,true),working=await this.roomWorking(c,shared,roomId,agentId)
      await this.fence(c,working,'read')
      await this.fence(c,shared,'write')
      await c.query('SELECT public.synbeat_notify_workspace_files($1)',[shared.workspaceId])
      return copy(working,shared)
    })
  }
  /** Authorize before requesting idle-environment cleanup; does not grant IO. */
  inspect(workspaceId:string,write=false,sessionId?:string) {
    return this.database.withScope(this.scope,c=>this.fileScope(c,workspaceId,write,sessionId))
  }
  /** Interactive Linux reads use descriptor-relative traversal while the mount is live.
   * Transactional inputs, file sharing and mutations still require their execution fences. */
  browse<T>(workspaceId:string,read:(context:WorkspaceFileContext)=>T,sessionId?:string) {
    if(process.platform!=='linux')return this.use(workspaceId,'read',read,sessionId)
    return this.database.withScope(this.scope,async c=>read(await this.fileScope(c,workspaceId,false,sessionId)))
  }
  async use<T>(workspaceId:string,mode:'read'|'write',work:(context:WorkspaceFileContext)=>T,sessionId?:string):Promise<T> {
    if(!['read','write'].includes(mode)) throw new WorkspaceFileAccessError(422,'文件访问模式无效。')
    return this.database.withScope(this.scope,c=>this.useInTransaction(c,workspaceId,mode,work,sessionId))
  }
  /** Compose file work with an already scoped business transaction. */
  async useInTransaction<T>(c:PoolClient,workspaceId:string,mode:'read'|'write',work:(context:WorkspaceFileContext)=>T,sessionId?:string):Promise<T> {
    const context=await this.fileScope(c,workspaceId,mode==='write',sessionId)
    await this.fence(c,context,mode)
    // Publish only an invalidation, which rolls back when the file operation fails.
    if(mode==='write')await c.query('SELECT public.synbeat_notify_workspace_files($1)',[context.workspaceId])
    const result=work(context)
    if(result&&typeof (result as any).then==='function') throw new Error('Workspace filesystem callbacks must be synchronous and bounded.')
    return result
  }
}
