import {PostgresDatabase,type TenantScope} from './client.js'
import {ConversationStoreError} from './conversations.js'

/** No write or execution methods: old context IDs cannot become live tasks. */
export class PostgresLegacyContextHistoryStore {
  constructor(private readonly database:PostgresDatabase,private readonly scope:TenantScope){}
  async states(limit=50,offset=0){
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ConversationStoreError(422,'历史分页参数无效。')
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query(`SELECT source_table,source_id,source->>'title' AS title,source->>'status' AS status
        FROM public.legacy_state_history ORDER BY source_table,source_id LIMIT $1 OFFSET $2`,[limit+1,offset])).rows
      return {items:rows.slice(0,limit),hasMore:rows.length>limit}
    })
  }
  async state(table:string,id:string){
    return this.database.withScope(this.scope,async c=>{
      const row=(await c.query("SELECT source_table,source_id,source-'consent_id' AS source FROM public.legacy_state_history WHERE source_table=$1 AND source_id=$2",[table,id])).rows[0]
      if(!row)throw new ConversationStoreError(404,'历史记录不存在，或无权访问。')
      return {record:row,readOnly:true}
    })
  }
  async artifacts(limit=50,offset=0){
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ConversationStoreError(422,'历史分页参数无效。')
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query('SELECT id,name,kind,size::integer,parent_table,parent_id FROM public.legacy_artifacts ORDER BY id LIMIT $1 OFFSET $2',[limit+1,offset])).rows
      return {items:rows.slice(0,limit),hasMore:rows.length>limit}
    })
  }
  async artifact(id:string){
    return this.database.withScope(this.scope,async c=>{
      const row=(await c.query('SELECT id,name,blob_ref,sha256,size::integer FROM public.legacy_artifacts WHERE id=$1',[id])).rows[0]
      if(!row)throw new ConversationStoreError(404,'历史文件不存在，或无权访问。')
      return row
    })
  }
  async workRuns(limit=50,offset=0){
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ConversationStoreError(422,'历史分页参数无效。')
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query(`SELECT source_id AS id,source->>'name' AS name,source->>'status' AS status,source->>'created_at' AS created_at
        FROM public.legacy_work_records WHERE source_table='pipeline_runs' ORDER BY source->>'created_at' DESC,source_id LIMIT $1 OFFSET $2`,[limit+1,offset])).rows
      return {items:rows.slice(0,limit),hasMore:rows.length>limit,readOnly:true}
    })
  }
  async workRecords(run:string,limit=50,offset=0){
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ConversationStoreError(422,'历史分页参数无效。')
    return this.database.withScope(this.scope,async c=>{
      if(!(await c.query("SELECT 1 FROM public.legacy_work_records WHERE source_table='pipeline_runs' AND source_id=$1",[run])).rowCount)throw new ConversationStoreError(404,'工作历史不存在，或无权访问。')
      const rows=(await c.query('SELECT source_table,source_id,source FROM public.legacy_work_records WHERE run_id=$1 ORDER BY source_table,source_id LIMIT $2 OFFSET $3',[run,limit+1,offset])).rows
      return {items:rows.slice(0,limit),hasMore:rows.length>limit,readOnly:true}
    })
  }
  async memories(limit=50,offset=0){
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ConversationStoreError(422,'历史分页参数无效。')
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query('SELECT agent_id,version,updated_at FROM public.legacy_agent_memories ORDER BY updated_at DESC,agent_id LIMIT $1 OFFSET $2',[limit+1,offset])).rows
      return {items:rows.slice(0,limit),hasMore:rows.length>limit}
    })
  }
  async memoryVersions(agent:string,limit=20,before=2147483647){
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(before)||before<1||before>2147483647)throw new ConversationStoreError(422,'历史分页参数无效。')
    return this.database.withScope(this.scope,async c=>{
      const current=(await c.query('SELECT agent_id,version,content,source_updated_by,updated_at FROM public.legacy_agent_memories WHERE agent_id=$1',[agent])).rows[0]
      if(!current)throw new ConversationStoreError(404,'记忆不存在，或无权访问。')
      const rows=(await c.query(`SELECT id,version,content,created_at,legacy_source->>'created_by' AS created_by,
        legacy_source->>'change_summary' AS change_summary FROM public.legacy_agent_memory_versions
        WHERE agent_id=$1 AND version<=$2 ORDER BY version DESC LIMIT $3`,[agent,before,limit+1])).rows
      const items=rows.slice(0,limit)
      return {current,items,next:rows.length>limit?Number(items.at(-1)!.version)-1:null,readOnly:true}
    })
  }
  async archiveIndex(kind:string,space:string,search:string,offset:number){
    if(!Number.isSafeInteger(offset)||offset<0||offset>2147483647||search.length>200||space.length>200||kind.length>20)
      throw new ConversationStoreError(422,'归档筛选参数无效。')
    return this.database.withScope(this.scope,async c=>(await c.query(`WITH entries AS MATERIALIZED (SELECT s.id,
      CASE WHEN s.source_scope='private' THEN 'private' ELSE 'history' END AS kind,
      coalesce(nullif(s.title,''),s.agent_name) AS title,w.id AS workspace_id,w.name AS workspace,
      s.created_at AS ts,NULL::integer AS version,false AS can_restore,0::integer AS history_count
      FROM public.legacy_context_sessions s LEFT JOIN public.team_rooms r ON r.id=s.room_id AND r.organization_id=s.organization_id
      LEFT JOIN public.workspaces w ON w.id=r.workspace_id AND w.organization_id=s.organization_id
      WHERE s.organization_id=$1 AND s.deleted_at IS NULL
      UNION ALL SELECT r.id,CASE WHEN r.conversation_kind='agent_team' THEN 'team' ELSE 'room' END,r.name,w.id,w.name,
      r.updated_at,w.version,m.role IN ('owner','manager'),
      (SELECT count(*)::integer FROM public.legacy_context_sessions s
        WHERE s.organization_id=r.organization_id AND s.source_scope='group' AND s.room_id=r.id AND s.deleted_at IS NULL)
      FROM public.team_rooms r
      JOIN public.workspaces w ON w.id=r.workspace_id AND w.organization_id=r.organization_id
      JOIN public.workspace_members m ON m.workspace_id=w.id AND m.organization_id=w.organization_id AND m.user_id=$2
      WHERE r.organization_id=$1 AND w.status='archived' AND m.status='active')
      SELECT (SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY ts DESC,id,kind),'[]') FROM
        (SELECT * FROM entries WHERE ($3='' OR kind=$3) AND ($4='' OR coalesce(workspace_id,'unknown')=$4)
          AND position(lower($5) in lower(title))>0 ORDER BY ts DESC,id,kind LIMIT 51 OFFSET $6) s) AS items,
        (SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY name,id),'[]') FROM
          (SELECT DISTINCT workspace_id AS id,workspace AS name FROM entries WHERE workspace_id IS NOT NULL) s) AS spaces`,
        [this.scope.organizationId,this.scope.userId,kind,space,search,offset])).rows[0])
  }
  async deletePrivateSession(id:string){
    return this.database.withScope(this.scope,async c=>{
      const result=await c.query("UPDATE public.legacy_context_sessions SET deleted_at=now() WHERE id=$1 AND organization_id=$2 AND user_id=$3 AND source_scope='private' AND deleted_at IS NULL",[id,this.scope.organizationId,this.scope.userId])
      if(!result.rowCount)throw new ConversationStoreError(404,'会话不存在，或无权删除。')
      return {deleted:true}
    })
  }
  async sessions(limit=50,offset=0,roomId?:string){
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw new ConversationStoreError(422,'历史分页参数无效。')
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query(`SELECT id,room_id,agent_id,agent_name,title,source_scope,created_at,closed_at,
        source->>'work_item_id' AS work_item_id,source->>'task_id' AS task_id
        FROM public.legacy_context_sessions WHERE deleted_at IS NULL AND ($1::text IS NULL OR room_id=$1)
        ORDER BY created_at DESC,id LIMIT $2 OFFSET $3`,[roomId??null,limit+1,offset])).rows
      return {items:rows.slice(0,limit),hasMore:rows.length>limit}
    })
  }
  async messages(session:string,limit=100,after?:{turn:number;message:number}){
    if(!Number.isInteger(limit)||limit<1||limit>200||after&&(!Number.isInteger(after.turn)||after.turn<0||after.turn>2147483647||!Number.isInteger(after.message)||after.message<0||after.message>2147483647))throw new ConversationStoreError(422,'历史分页参数无效。')
    return this.database.withScope(this.scope,async c=>{
      const source=(await c.query('SELECT id,agent_name,title,source_scope,room_id FROM public.legacy_context_sessions WHERE deleted_at IS NULL AND id=$1',[session])).rows[0]
      if(!source)throw new ConversationStoreError(404,'会话不存在，或无权访问。')
      const rows=(await c.query(`SELECT m.id::text,m.run_id,m.role,m.content,m.tool_name,m.tool_call_id,m.is_error,m.created_at,
        r.state AS run_state,r.sequence AS turn_sequence,m.sequence AS message_sequence
        FROM public.legacy_context_runs r JOIN public.legacy_context_messages m ON m.run_id=r.id
        WHERE r.session_id=$1 AND (r.sequence,m.sequence)>($2,$3)
        ORDER BY r.sequence,m.sequence LIMIT $4`,[session,after?.turn??0,after?.message??0,limit+1])).rows
      const items=rows.slice(0,limit),last=items.at(-1)
      return {session:source,items,next:rows.length>limit&&last?{turn:last.turn_sequence as number,message:last.message_sequence as number}:null,readOnly:true}
    })
  }
}
