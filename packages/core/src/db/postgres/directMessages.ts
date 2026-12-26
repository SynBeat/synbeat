import {randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {PostgresDatabase,type TenantScope} from './client.js'
import {CollaborationStoreError} from './collaboration.js'
const invalid=()=>new CollaborationStoreError(422,'私聊参数无效。')
const missing=()=>new CollaborationStoreError(404,'同事或私聊消息不存在，或已无权访问。')
export type DirectAttachment = {name:string;size:number;type:string;ref:string;sha256:string}
const view=(row:Record<string,any>)=>({id:row.id,user:row.username,text:row.body,ts:row.created_at.toISOString(),sequence:row.sequence,sender_type:'human' as const,metadata:{attachments:(row.attachments||[]).map((a:DirectAttachment,i:number)=>({name:a.name,size:a.size,type:a.type,path:`${row.id}/${i}`,workspace_id:'direct-attachment'}))}})
export class PostgresDirectMessageStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  private async peer(c:PoolClient,publicId:string){
    if(typeof publicId!=='string'||!publicId||publicId.length>200)throw invalid()
    const p=(await c.query('SELECT id,public_id,username FROM public.users WHERE public_id=$1',[publicId])).rows[0]
    if(!p)throw missing();if(p.id===this.scope.userId)throw invalid()
    try {await c.query('SELECT public.synbeat_lock_collaboration_users($1::integer[])',[[p.id]])}
    catch(error){if((error as {code?:string}).code==='42501')throw missing();throw error}
    return p
  }
  private async thread(c:PoolClient,peer:number){
    return (await c.query('SELECT * FROM public.direct_threads WHERE organization_id=$1 AND low_user_id=$2 AND high_user_id=$3',
      [this.scope.organizationId,Math.min(peer,this.scope.userId),Math.max(peer,this.scope.userId)])).rows[0]
  }
  async authorize(peerId:string){return this.database.withScope(this.scope,async c=>{await this.peer(c,peerId)})}
  async attachment(messageId:string,index:number,peerId?:string){
    if(!Number.isInteger(index)||index<0||index>9)throw missing()
    return this.database.withScope(this.scope,async c=>{
      const thread=peerId===undefined?undefined:await this.thread(c,(await this.peer(c,peerId)).id)
      if(peerId!==undefined&&!thread)throw missing()
      const row=(await c.query('SELECT attachments FROM public.direct_messages WHERE id=$1 AND ($2::text IS NULL OR thread_id=$2)',[messageId,thread?.id??null])).rows[0]
      const attachment=row?.attachments[index] as DirectAttachment|undefined
      if(!attachment)throw missing()
      return attachment
    })
  }
  fileSpaces(){
    return this.database.withScope(this.scope,async c=>(await c.query<{public_id:string;username:string}>(`SELECT u.public_id,u.username
      FROM public.direct_threads t JOIN public.users u ON u.id=CASE WHEN t.low_user_id=$1 THEN t.high_user_id ELSE t.low_user_id END
      WHERE EXISTS(SELECT 1 FROM public.direct_messages m WHERE m.thread_id=t.id AND jsonb_array_length(m.attachments)>0)
      ORDER BY u.username,u.public_id LIMIT 5001`,[this.scope.userId])).rows)
  }
  files(peerId:string){
    return this.database.withScope(this.scope,async c=>{
      const thread=await this.thread(c,(await this.peer(c,peerId)).id)
      if(!thread)return []
      return (await c.query<{id:string;created_at:Date;index:number;name:string;size:number}>(`SELECT m.id,m.created_at,(a.ordinal-1)::integer AS index,
          a.file->>'name' AS name,(a.file->>'size')::integer AS size
        FROM public.direct_messages m CROSS JOIN LATERAL jsonb_array_elements(m.attachments) WITH ORDINALITY AS a(file,ordinal)
        WHERE m.thread_id=$1 ORDER BY m.sequence DESC,a.ordinal LIMIT 5001`,[thread.id])).rows
    })
  }
  async send(peerId:string,text:string,key?:string,attachments:DirectAttachment[]=[],senderUsername?:string){
    if(typeof text!=='string'||(!text.trim()&&!attachments.length)||text.trim().length>20000||text.includes('\0')||key!==undefined&&!/^[a-zA-Z0-9_-]{16,80}$/.test(key))throw invalid()
    if(attachments.length>10||attachments.some(a=>!a.name||a.name.length>255||/[\\/\x00-\x1f]/.test(a.name)||!Number.isInteger(a.size)||a.size<0||a.size>20*1024*1024||!/^direct\/[a-f0-9]{24}\.bin$/.test(a.ref)||!/^[a-f0-9]{64}$/.test(a.sha256)||!a.type||a.type.length>200||/[\r\n]/.test(a.type)))throw invalid()
    const body=text.trim(),request=key??randomUUID()
    return this.database.withScope(this.scope,async c=>{
      const p=await this.peer(c,peerId),lo=Math.min(p.id,this.scope.userId),hi=Math.max(p.id,this.scope.userId)
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337961))',[this.scope.organizationId+':'+lo+':'+hi])
      await c.query('INSERT INTO public.direct_threads(id,organization_id,low_user_id,high_user_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[randomUUID(),this.scope.organizationId,lo,hi])
      const t=await this.thread(c,p.id)
      const old=(await c.query('SELECT m.*,u.username FROM public.direct_messages m JOIN public.users u ON u.id=m.sender_user_id WHERE thread_id=$1 AND sender_user_id=$2 AND request_id=$3',[t.id,this.scope.userId,request])).rows[0]
      if(old){if(old.body!==body||JSON.stringify(old.attachments.map((a:DirectAttachment)=>[a.name,a.size,a.type,a.ref,a.sha256]))!==JSON.stringify(attachments.map(a=>[a.name,a.size,a.type,a.ref,a.sha256])))throw new CollaborationStoreError(409,'此请求标识已用于另一条消息。');return {message:view(old),created:false}}
      const sequence=(await c.query('UPDATE public.direct_threads SET last_sequence=last_sequence+1 WHERE id=$1 RETURNING last_sequence',[t.id])).rows[0].last_sequence
      const row=(await c.query('INSERT INTO public.direct_messages(id,organization_id,thread_id,sequence,sender_user_id,request_id,body,attachments) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING *',
        [randomUUID(),this.scope.organizationId,t.id,sequence,this.scope.userId,request,body,JSON.stringify(attachments)])).rows[0]
      // The authenticated request already carries the verified sender name.
      const username=senderUsername??(await c.query('SELECT username FROM public.users WHERE id=$1',[this.scope.userId])).rows[0].username
      return {message:view({...row,username}),created:true}
    })
  }
  async messages(peerId:string,limit=200,before?:number){
    if(!Number.isInteger(limit)||limit<1||limit>200||before!==undefined&&(!Number.isInteger(before)||before<1||before>2147483647))throw invalid()
    return this.database.withScope(this.scope,async c=>{
      const p=await this.peer(c,peerId),t=await this.thread(c,p.id)
      if(!t)return {workspace_id:'direct:'+peerId,items:[],has_more:false}
      const rows=(await c.query('SELECT m.*,u.username FROM public.direct_messages m JOIN public.users u ON u.id=m.sender_user_id WHERE thread_id=$1 AND ($2::integer IS NULL OR sequence<$2) ORDER BY sequence DESC LIMIT $3',[t.id,before??null,limit+1])).rows
      return {workspace_id:'direct:'+peerId,items:rows.slice(0,limit).reverse().map(view),has_more:rows.length>limit}
    })
  }
  async read(peerId:string,messageId:string){
    if(typeof messageId!=='string'||!messageId||messageId.length>200)throw invalid()
    return this.database.withScope(this.scope,async c=>{
      const p=await this.peer(c,peerId),t=await this.thread(c,p.id)
      if(!t)throw missing()
      const m=(await c.query('SELECT sequence FROM public.direct_messages WHERE thread_id=$1 AND id=$2',[t.id,messageId])).rows[0]
      if(!m)throw missing()
      await c.query(`INSERT INTO public.direct_read_cursors(organization_id,thread_id,user_id,last_sequence) VALUES($1,$2,$3,$4)
        ON CONFLICT(thread_id,user_id) DO UPDATE SET last_sequence=EXCLUDED.last_sequence WHERE direct_read_cursors.last_sequence<EXCLUDED.last_sequence`,
      [this.scope.organizationId,t.id,this.scope.userId,m.sequence])
      return {ok:true}
    })
  }
  async summaries(kind:'conversations'|'unreads',after?:string){
    if(after!==undefined&&!/^[a-f0-9-]{36}$/.test(after))throw invalid()
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query(`SELECT t.id AS thread_id,u.public_id,u.username,m.id,m.body,m.attachments,m.created_at,m.sequence,s.username AS sender_name,
        (SELECT count(*)::integer FROM public.direct_messages x WHERE x.thread_id=t.id AND x.sender_user_id<>$1 AND x.sequence>coalesce(r.last_sequence,0)) AS unread
        FROM public.direct_threads t JOIN public.users u ON u.id=CASE WHEN t.low_user_id=$1 THEN t.high_user_id ELSE t.low_user_id END
        JOIN public.direct_messages m ON m.thread_id=t.id AND m.sequence=t.last_sequence JOIN public.users s ON s.id=m.sender_user_id
        LEFT JOIN public.direct_read_cursors r ON r.thread_id=t.id AND r.user_id=$1
        WHERE ($2::text IS NULL OR t.id>$2) ORDER BY t.id LIMIT 201`,[this.scope.userId,after??null])).rows
      const page=rows.slice(0,200)
      // One directory read serves both the sidebar rows and their unread badges.
      return {items:kind==='unreads'?page.filter(r=>r.unread>0).map(r=>({sender_user_id:r.public_id,count:r.unread})):
        page.map(r=>({peer_user_id:r.public_id,username:r.username,unread:r.unread as number,latest_message:view({...r,username:r.sender_name})})),next_cursor:rows.length>200?page.at(-1)!.thread_id as string:null}
    })
  }
}
