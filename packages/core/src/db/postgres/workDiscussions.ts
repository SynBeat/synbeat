import {createHash,randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError} from './executions.js'

const invalid=()=>new ExecutionStoreError(422,'工作讨论参数无效。')
const missing=()=>new ExecutionStoreError(404,'工作不存在或无权访问。')
const text=(value:unknown,max:number)=>{if(typeof value!=='string'||!value.trim()||value.includes('\0')||value.length>max)throw invalid();return value.trim()}
const position=(value:number)=>{if(!Number.isInteger(value)||value<0||value>2147483647)throw invalid();return value}
const select=`SELECT m.*,u.username FROM public.work_discussion_messages m JOIN public.users u ON u.id=m.sender_user_id`
const view=(r:Record<string,any>)=>({id:r.id as string,sequence:r.sequence as number,user:r.username as string,
  sender_type:'human' as const,sender_id:r.username as string,ts:r.created_at.toISOString() as string,text:r.body as string,
  thread_key:r.thread_key as string,reply_to_message_id:r.reply_to_message_id as string|null,metadata:{}})

/** Discussion content is shared by the work's current room members, never by organization alone. */
export class PostgresWorkDiscussionStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  private async run(c:PoolClient,id:string,write=false){
    const read=()=>c.query(`SELECT w.id,w.workspace_id,w.room_id,s.status,public.synbeat_workspace_access(w.workspace_id,'write') AS writable
      FROM public.workflow_runs w JOIN public.workspaces s ON s.id=w.workspace_id JOIN public.team_rooms r ON r.id=w.room_id WHERE w.id=$1`,[id])
    let row=(await read()).rows[0];if(!row)throw missing()
    await c.query(`SELECT ${write?'pg_advisory_xact_lock':'pg_advisory_xact_lock_shared'}(hashtextextended($1,1937337955))`,[this.scope.organizationId+':'+row.workspace_id])
    row=(await read()).rows[0];if(!row)throw missing()
    if(write&&!row.writable)throw new ExecutionStoreError(409,'只读成员不能发送工作留言。')
    if(write&&row.status!=='active')throw new ExecutionStoreError(409,'群空间已归档。')
    return row
  }
  private transaction<T>(id:string,write:boolean,work:(c:PoolClient,run:Record<string,any>)=>Promise<T>){
    text(id,200)
    return this.database.withScope(this.scope,async c=>{
      await c.query('SELECT public.synbeat_lock_collaboration_users($1::integer[])',[[this.scope.userId]])
      return work(c,await this.run(c,id,write))
    })
  }
  async list(id:string,input:{limit?:number;before?:number;after?:number;thread_key?:string}={}){
    const limit=input.limit??50
    if(!Number.isInteger(limit)||limit<1||limit>100||input.before!==undefined&&input.after!==undefined)throw invalid()
    const before=input.before===undefined?null:position(input.before),after=input.after===undefined?null:position(input.after)
    const thread=input.thread_key===undefined?null:text(input.thread_key,100)
    return this.transaction(id,false,async(c,run)=>{
      const rows=(await c.query(select+` WHERE m.workflow_id=$1 AND ($2::integer IS NULL OR m.sequence<$2)
        AND ($3::integer IS NULL OR m.sequence>$3) AND ($4::text IS NULL OR m.thread_key=$4)
        ORDER BY m.sequence ${after===null?'DESC':'ASC'} LIMIT $5`,[id,before,after,thread,limit+1])).rows
      const items=rows.slice(0,limit);if(after===null)items.reverse()
      const unread=(await c.query(`SELECT count(*)::integer AS count FROM public.work_discussion_messages m
        WHERE workflow_id=$1 AND sender_user_id<>$2 AND sequence>coalesce((SELECT last_read_sequence FROM public.work_discussion_read_cursors WHERE workflow_id=$1 AND user_id=$2),0)`,[id,this.scope.userId])).rows[0].count as number
      return {run_id:id,items:items.map(view),unread_count:unread,has_more:rows.length>limit,
        next_before:after===null&&rows.length>limit?items[0].sequence as number:null,
        next_after:after!==null&&rows.length>limit?items.at(-1)!.sequence as number:null,
        can_post:run.writable&&run.status==='active',storage_backend:'postgres' as const}
    })
  }
  async post(id:string,input:{message:string;request_id:string;thread_key?:string;reply_to_message_id?:string}){
    const message=text(input.message,2000),request=text(input.request_id,100),thread=text(input.thread_key??'general',100),reply=input.reply_to_message_id===undefined?null:text(input.reply_to_message_id,200)
    if(!/^[a-zA-Z0-9_-]{16,100}$/.test(request))throw invalid()
    const hash=createHash('sha256').update(JSON.stringify([message,thread,reply])).digest('hex')
    return this.transaction(id,true,async(c,run)=>{
      const prior=(await c.query(select+' WHERE m.workflow_id=$1 AND m.sender_user_id=$2 AND m.request_id=$3',[id,this.scope.userId,request])).rows[0]
      if(prior){if(prior.payload_hash!==hash)throw new ExecutionStoreError(409,'同一次发送请求不能更换留言内容。');return view(prior)}
      if(reply&&!(await c.query('SELECT 1 FROM public.work_discussion_messages WHERE workflow_id=$1 AND id=$2',[id,reply])).rowCount)
        throw new ExecutionStoreError(422,'引用的留言不属于当前工作。')
      const messageId=randomUUID()
      await c.query(`INSERT INTO public.work_discussion_messages(id,organization_id,workspace_id,workflow_id,sender_user_id,request_id,payload_hash,body,thread_key,reply_to_message_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[messageId,this.scope.organizationId,run.workspace_id,id,this.scope.userId,request,hash,message,thread,reply])
      return view((await c.query(select+' WHERE m.id=$1',[messageId])).rows[0])
    })
  }
  async markRead(id:string,sequence:number){
    position(sequence)
    return this.transaction(id,false,async(c,run)=>{
      const latest=(await c.query('SELECT coalesce(max(sequence),0) AS sequence FROM public.work_discussion_messages WHERE workflow_id=$1',[id])).rows[0].sequence as number
      if(sequence>latest)throw invalid()
      const row=(await c.query(`INSERT INTO public.work_discussion_read_cursors(organization_id,workspace_id,workflow_id,user_id,last_read_sequence)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(workflow_id,user_id) DO UPDATE SET
        last_read_sequence=greatest(work_discussion_read_cursors.last_read_sequence,excluded.last_read_sequence),updated_at=clock_timestamp()
        RETURNING last_read_sequence,updated_at`,[this.scope.organizationId,run.workspace_id,id,this.scope.userId,sequence])).rows[0]
      return {run_id:id,last_read_sequence:row.last_read_sequence as number,last_read_at:row.updated_at.toISOString() as string}
    })
  }
}
