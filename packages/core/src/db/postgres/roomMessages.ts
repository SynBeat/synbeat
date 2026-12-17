import type {PoolClient} from 'pg'

/** Public room projection: no joins to private Agent configuration or credentials. */
export const roomMessageSelect=`SELECT m.*,p.pinned_at,p.pinned_by_user_id,r.workspace_id,u.username,u.public_id,a.display_name AS agent_name,t.display_name AS relay_target_name
  FROM public.team_room_messages m JOIN public.team_rooms r ON r.organization_id=m.organization_id AND r.id=m.room_id
  LEFT JOIN public.users u ON u.id=m.sender_user_id LEFT JOIN public.team_room_agents a
    ON a.organization_id=m.organization_id AND a.room_id=m.room_id AND a.agent_id=m.sender_agent_id
  LEFT JOIN public.team_room_agents t ON t.organization_id=m.organization_id AND t.room_id=m.room_id AND t.agent_id=m.relay_target_agent_id
  LEFT JOIN public.team_room_pins p ON p.organization_id=m.organization_id AND p.room_id=m.room_id AND p.message_id=m.id`

export function roomMessageView(m:Record<string,any>) {
  if(m.legacy_source){
    const source=m.legacy_source
    const attachments=source.displayAttachments??source.metadata.attachments??[]
    return {id:m.id as string,room_id:m.room_id as string,sequence:m.sequence as number,
      user:source.senderName as string,sender_type:source.senderType as 'human'|'agent'|'system',
      sender_id:source.senderType==='human'?m.public_id as string:source.senderId as string,
      sender_user_id:m.sender_user_id as number|null,text:m.body as string,thread_key:source.threadKey as string,
      reply_to_message_id:m.reply_to_message_id as string|null,ts:new Date(m.created_at).toISOString(),
      pinned_at:m.pinned_at?new Date(m.pinned_at).toISOString():null,pinned_by_user_id:(m.pinned_by_user_id??null) as number|null,
      metadata:{...source.metadata,...(source.displayAttachments||source.displayDeliverables?.length?{attachments:[...attachments,...(source.displayDeliverables??[])]}:{}),workspace_id:m.workspace_id as string,legacy_history:true}}
  }
  const agent=m.sender_type==='agent',name=agent?(m.agent_name||'智能体'):m.username
  const mentions=m.mention_entities as import('@synbeat/types').RoomMentionEntity[]|null
  return {...(mentions?{mentions,unrecognized_mentions:[...new Set(mentions.filter(m=>!m.known).map(m=>m.name))]}:{}),id:m.id as string,room_id:m.room_id as string,sequence:m.sequence as number,user:String(name||'成员'),
    pinned_at:m.pinned_at?new Date(m.pinned_at).toISOString():null,pinned_by_user_id:(m.pinned_by_user_id??null) as number|null,
    sender_type:(m.announcement_text||m.workflow_node_id?'system':m.sender_type) as 'human'|'agent'|'system',sender_id:agent?m.sender_agent_id as string:m.public_id as string,
    sender_user_id:m.sender_user_id as number,text:m.body as string,thread_key:'general',reply_to_message_id:m.reply_to_message_id as string|null,
    ts:new Date(m.created_at).toISOString(),metadata:{workspace_id:m.workspace_id as string,...(m.workflow_node_id?{event:'workflow_dispatch',workflow_node_id:m.workflow_node_id}:{}),execution_backend:'postgres',...(m.work_delegation_id?{work_delegation_id:m.work_delegation_id}:{}),...(m.attachments?.length?{attachments:m.attachments}:{}),...(m.background_quiet?{background_quiet:true}:{}),...(agent?{agent_name:String(name)}:{}),
      ...(m.announcement_text?{event:'announcement_updated',announcement:m.announcement_text.slice(0,500)}:{}),
      ...(m.team_action?{event:'team.steward_action',action:m.team_action}:{}),
      ...(agent&&m.execution_job_id&&!m.relay_intent&&!m.team_action?{runtime_run_id:m.execution_job_id}:{}),
      ...(m.relay_intent?{event:'agent_relay',from_agent_id:m.sender_agent_id,from_agent_name:String(name),source_job_id:m.execution_job_id,source_run_id:m.execution_job_id,
        source_message_id:m.reply_to_message_id,to_agent_name:m.relay_target_name||'智能体',
        to_agent_id:m.relay_target_agent_id,intent:m.relay_intent,content:m.body,hop:m.relay_hop}:{} )},
    ...(agent?{execution_job_id:m.execution_job_id,execution_attempt:m.execution_attempt,execution_state:m.execution_state}:{})}
}
export async function readRoomMessage(c:PoolClient,room:string,messageId:string) {
  const row=(await c.query(roomMessageSelect+' WHERE m.room_id=$1 AND m.id=$2',[room,messageId])).rows[0]
  return row?roomMessageView(row):null
}

/** Keep the user's message separate from the canonical paths supplied by the Hub. */
export function roomPromptWithAttachments(text:string,files:readonly {path:string}[]) {
  if(!files.length)return text
  const paths=files.map(file=>'- '+JSON.stringify('/team/'+file.path.replace(/^shared\//,''))).join('\n')
  return text+'\n\n本条消息的附件位于群共享空间，请按路径读取：\n'+paths
}
