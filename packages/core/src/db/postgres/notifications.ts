import {PostgresDatabase,type TenantScope} from './client.js'
import {CollaborationStoreError} from './collaboration.js'
const missing=()=>new CollaborationStoreError(404,'通知不存在，或已无权访问。')
const validId=(id:string)=>/^[1-9][0-9]{0,18}$/.test(id)&&BigInt(id)<=9223372036854775807n
const changeSetTitles:Record<string,string>={change_set_pending:'成果变更等待审核',change_set_merged:'成果变更已合入',change_set_rejected:'成果变更已退回',change_set_rolled_back:'成果变更已回滚'}
const selection=`SELECT n.id::text AS notice_id,n.thread_id,n.room_id,n.user_id,n.task_node_id,n.task_kind,n.discussion_message_id,n.change_set_id,n.change_set_kind,
  coalesce(tw.id,dw.id,cw.id) AS workflow_id,coalesce(tw.work_item_id,dw.work_item_id,cw.work_item_id) AS work_item_id,
  coalesce(d.id,m.id,dm.id) AS message_id,coalesce(d.sequence,m.sequence,dm.sequence) AS sequence,
  coalesce(n.change_set_body,n.task_body,d.body,m.body,dm.body) AS body,coalesce(d.created_at,m.created_at,dm.created_at,n.created_at) AS created_at,
  d.attachments,u.public_id,u.username,r.workspace_id,r.name AS room_name,m.announcement_text,
  CASE WHEN n.task_node_id IS NOT NULL OR n.change_set_id IS NOT NULL THEN n.read_at WHEN coalesce(d.sequence,m.sequence,dm.sequence)<=coalesce(dr.last_sequence,CASE WHEN n.room_message_id IS NOT NULL THEN rr.last_read_sequence END,dc.last_read_sequence,0)
    THEN coalesce(d.created_at,m.created_at,dm.created_at) ELSE NULL END AS read_at
  FROM public.notification_inbox n
  LEFT JOIN public.direct_messages d ON d.id=n.message_id
  LEFT JOIN public.team_room_messages m ON m.id=n.room_message_id
  LEFT JOIN public.team_rooms r ON r.id=n.room_id
  LEFT JOIN public.workflow_nodes tn ON tn.id=n.task_node_id
  LEFT JOIN public.workflow_runs tw ON tw.id=tn.workflow_id
  LEFT JOIN public.work_discussion_messages dm ON dm.id=n.discussion_message_id
  LEFT JOIN public.workflow_runs dw ON dw.id=dm.workflow_id
  LEFT JOIN public.work_discussion_read_cursors dc ON dc.workflow_id=dm.workflow_id AND dc.user_id=n.user_id
  LEFT JOIN public.work_change_sets cs ON cs.id=n.change_set_id
  LEFT JOIN public.workflow_runs cw ON cw.id=cs.workflow_id
  JOIN public.users u ON u.id=coalesce(d.sender_user_id,m.sender_user_id,tw.user_id,dm.sender_user_id,cs.user_id)
  LEFT JOIN public.direct_read_cursors dr ON dr.thread_id=n.thread_id AND dr.user_id=n.user_id
  LEFT JOIN public.team_room_read_cursors rr ON rr.room_id=n.room_id AND rr.user_id=n.user_id`
const notice=(r:Record<string,any>)=>({id:r.notice_id,kind:r.change_set_kind??(r.discussion_message_id?'work_item_message':r.task_kind??(r.announcement_text?'room_announce':r.room_id?'room_mention':'direct_message')),
  title:r.change_set_id?changeSetTitles[r.change_set_kind]:r.discussion_message_id?`${r.username} 在工作讨论中发来消息`:r.task_node_id?(r.task_kind==='task_review'?'任务等待你验收':r.task_kind==='task_rework'?'任务需要再次处理':'有新任务分派给你'):r.announcement_text?`「${r.room_name}」发布了群公告`:r.room_id?`${r.username} 在群聊中提及你`:`${r.username} 发来消息`,
  body:(r.announcement_text||r.body||`发送了 ${r.attachments?.length??0} 个附件`).slice(0,200),
  source_type:r.change_set_id?'change_set':r.discussion_message_id?'work_item':r.task_node_id?'task':r.room_id?'room':'direct',source_id:r.change_set_id??(r.discussion_message_id?r.work_item_id:null)??r.task_node_id??r.room_id??r.public_id,
  metadata:r.change_set_id?{room_id:r.room_id,run_id:r.workflow_id,work_item_id:r.work_item_id,change_set_id:r.change_set_id,view:'results'}:r.discussion_message_id?{room_id:r.room_id,run_id:r.workflow_id,work_item_id:r.work_item_id,message_id:r.message_id,view:'discussion'}:r.task_node_id?{room_id:r.room_id,run_id:r.workflow_id,work_item_id:r.work_item_id}:r.room_id?{room_id:r.room_id,message_id:r.message_id}:{sender_user_id:r.public_id,message_id:r.message_id},
  created_at:r.created_at.toISOString(),read_at:r.read_at?.toISOString()??null})

/** One durable inbox; conversation notices reuse source read cursors, tasks keep independent acknowledgement. */
export class PostgresNotificationStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  async inbox(before?:string){
    if(before!==undefined&&!validId(before))throw new CollaborationStoreError(422,'通知游标无效。')
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query(selection+` WHERE n.dismissed_at IS NULL AND ($1::bigint IS NULL OR n.id<$1)
        ORDER BY n.id DESC LIMIT 201`,[before??null])).rows
      return {items:rows.slice(0,200).map(notice),next_cursor:rows.length>200?rows[199].notice_id:null}
    })
  }
  async readNotice(id:string){
    if(!validId(id))throw missing()
    return this.database.withScope(this.scope,async c=>{
      let row=(await c.query(selection+' WHERE n.id=$1 AND n.dismissed_at IS NULL',[id])).rows[0]
      if(!row)throw missing()
      const peers=row.thread_id?(await c.query('SELECT sender_user_id FROM public.direct_messages WHERE id=$1',[row.message_id])).rows.map(r=>r.sender_user_id):[]
      try{await c.query('SELECT public.synbeat_lock_collaboration_users($1::integer[])',[peers])}
      catch(error){if((error as {code?:string}).code==='42501')throw missing();throw error}
      if(row.room_id)await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337955))',[this.scope.organizationId+':'+row.workspace_id])
      // Recheck visibility after waiting for membership/space locks.
      row=(await c.query(selection+' WHERE n.id=$1 AND n.dismissed_at IS NULL',[id])).rows[0]
      if(!row)throw missing()
      if(row.task_node_id||row.change_set_id){
        const saved=(await c.query('UPDATE public.notification_inbox SET read_at=coalesce(read_at,clock_timestamp()) WHERE id=$1 RETURNING read_at',[id])).rows[0]
        return notice({...row,read_at:saved.read_at})
      }
      if(row.discussion_message_id)await c.query(`INSERT INTO public.work_discussion_read_cursors(organization_id,workspace_id,workflow_id,user_id,last_read_sequence)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(workflow_id,user_id) DO UPDATE SET
        last_read_sequence=greatest(work_discussion_read_cursors.last_read_sequence,excluded.last_read_sequence),updated_at=clock_timestamp()`,
        [this.scope.organizationId,row.workspace_id,row.workflow_id,this.scope.userId,row.sequence])
      else if(row.room_id)await c.query(`INSERT INTO public.team_room_read_cursors(organization_id,room_id,user_id,last_read_sequence)
        VALUES($1,$2,$3,$4) ON CONFLICT(organization_id,room_id,user_id) DO UPDATE
        SET last_read_sequence=EXCLUDED.last_read_sequence,updated_at=now()
        WHERE team_room_read_cursors.last_read_sequence<EXCLUDED.last_read_sequence`,[this.scope.organizationId,row.room_id,this.scope.userId,row.sequence])
      else await c.query(`INSERT INTO public.direct_read_cursors(organization_id,thread_id,user_id,last_sequence) VALUES($1,$2,$3,$4)
        ON CONFLICT(thread_id,user_id) DO UPDATE SET last_sequence=EXCLUDED.last_sequence
        WHERE direct_read_cursors.last_sequence<EXCLUDED.last_sequence`,[this.scope.organizationId,row.thread_id,this.scope.userId,row.sequence])
      return notice({...row,read_at:row.created_at})
    })
  }
  async clearNotices(scope:'read'|'all',id?:string){
    if(id!==undefined&&!validId(id))throw missing()
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query(`UPDATE public.notification_inbox n SET dismissed_at=clock_timestamp() WHERE dismissed_at IS NULL
        AND ($1::bigint IS NULL OR n.id=$1) AND ($2::boolean OR n.read_at IS NOT NULL OR EXISTS(SELECT 1 FROM public.direct_messages m
          JOIN public.direct_read_cursors r ON r.thread_id=m.thread_id AND r.user_id=n.user_id WHERE m.id=n.message_id AND m.sequence<=r.last_sequence)
          OR EXISTS(SELECT 1 FROM public.team_room_messages m JOIN public.team_room_read_cursors r ON r.room_id=m.room_id AND r.user_id=n.user_id
            WHERE m.id=n.room_message_id AND m.sequence<=r.last_read_sequence)
          OR EXISTS(SELECT 1 FROM public.work_discussion_messages m JOIN public.work_discussion_read_cursors r ON r.workflow_id=m.workflow_id AND r.user_id=n.user_id
            WHERE m.id=n.discussion_message_id AND m.sequence<=r.last_read_sequence)) RETURNING n.id::text`,[id??null,scope==='all'])).rows
      return {cleared_ids:rows.map(r=>r.id as string)}
    })
  }
}
