import {createHash,randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {AGENT_MEMORY_INSTRUCTIONS,editMemory,memoryHasSecrets,memoryOperation,MemoryOperationError,recallMemoryResult,type AgentMemoryReceipt} from '@synbeat/types'
import {PostgresDatabase,type TenantScope} from './client.js'
import {PostgresExecutionStore,type ExecutionLease,type ExecutionAuthorizationContext} from './executions.js'
import {MemoryStoreError,memoryCall,memoryConflict,memoryText,saveMemoryCall,type MemoryGrantRef} from './memoryCalls.js'

type Row=Record<string,any>
type Memory={content:string;version:number;updated_at:Date|null}
type ProposalInput={request_id:string;proposed_content?:string;expected_content?:string;expected_workspace_id?:string;source_from_sequence?:number}
export interface SpaceMemoryProposal {
  id:string;organization_id:string;room_id:string;workspace_id:string;version:number;
  status:'draft'|'applied'|'rejected'|'superseded';generation_mode:'manual'|'extractive'|'model_summarized'|'rollback'|'agent';generator_label:string|null;
  source_proposal_id:string|null;source_from_sequence:number;source_to_sequence:number;source_message_ids:string[];source_messages:unknown[];
  base_content:string;base_sha256:string;proposed_content:string;created_by:string;reviewed_by:string|null;
  created_at:string;updated_at:string;reviewed_at:string|null;applied_at:string|null;notice?:string;
}
const hash=(content:string)=>createHash('sha256').update(content).digest('hex')
const invalid=()=>new MemoryStoreError(422,'空间记忆内容、版本或请求参数无效；不能保存密钥和密码。')
const missing=()=>new MemoryStoreError(404,'空间或记忆提案不存在，或无权访问。')
const forbidden=()=>new MemoryStoreError(403,'当前成员或执行没有此记忆操作权限。')
const validateContent=(content:unknown)=>{if(!memoryText(content,131072)||memoryHasSecrets(content))throw invalid()}
const validateVersion=(version:number)=>{if(!Number.isInteger(version)||version<1||version>=2147483646)throw invalid()}
const proposalView=(r:Row):SpaceMemoryProposal=>({id:r.id,organization_id:r.organization_id,room_id:r.room_id,workspace_id:r.workspace_id,version:r.version,
  status:r.status,generation_mode:r.generation_mode,generator_label:r.generator_label,source_proposal_id:r.source_proposal_id,
  source_from_sequence:r.source_from_sequence,source_to_sequence:r.source_to_sequence,source_message_ids:r.source_message_ids,source_messages:r.source_messages??[],
  base_content:r.base_content,base_sha256:r.base_sha256,proposed_content:r.proposed_content,created_by:r.created_by,reviewed_by:r.reviewed_by,
  created_at:r.created_at.toISOString(),updated_at:r.updated_at.toISOString(),reviewed_at:r.reviewed_at?.toISOString()??null,applied_at:r.applied_at?.toISOString()??null})

/** Space contents and review decisions commit together. No filesystem fallback. */
export class PostgresSpaceMemoryStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  private async lock(c:PoolClient,workspace:string) {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337963))',[this.scope.organizationId+':'+workspace])
  }
  private async current(c:PoolClient,workspace:string):Promise<Memory> {
    return (await c.query('SELECT content,version,updated_at FROM public.workspace_memories WHERE workspace_id=$1',[workspace])).rows[0]??{content:'',version:0,updated_at:null}
  }
  private view(workspace:string,current:Memory) {
    return {workspace_id:workspace,content:current.content,version:hash(current.content),revision:current.version,updated_at:current.updated_at?.toISOString()??null}
  }
  private async human<T>(id:string,room:boolean,manage:boolean,work:(c:PoolClient,w:Row)=>Promise<T>) {
    if(!memoryText(id,200)||!id.trim())throw invalid()
    return this.database.withScope(this.scope,async c=>{
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
      const roomRow=room?(await c.query('SELECT workspace_id FROM public.team_rooms WHERE id=$1',[id])).rows[0]:undefined
      if(room&&!roomRow)throw missing()
      const workspace=roomRow?.workspace_id??id
      // Shared parent lock matches execution authorization. Memory writes use a
      // separate exclusive lock, never an upgrade of the shared parent lock.
      await c.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,1937337955))',[this.scope.organizationId+':'+workspace])
      const w=(await c.query(`SELECT w.*,CASE WHEN w.visibility='personal' THEN 'owner' ELSE m.role END AS my_role
        FROM public.workspaces w LEFT JOIN public.workspace_members m ON m.workspace_id=w.id AND m.organization_id=w.organization_id AND m.user_id=$2
        WHERE w.id=$1`,[workspace,this.scope.userId])).rows[0]
      if(!w||room&&!(await c.query('SELECT 1 FROM public.team_rooms WHERE id=$1 AND workspace_id=$2',[id,workspace])).rowCount)throw missing()
      // Shared readers rely on the workspace advisory lock: a row SHARE lock
      // would also apply UPDATE RLS and incorrectly hide spaces from members.
      if(w.visibility==='personal') {
        const locked=(await c.query('SELECT status FROM public.workspaces WHERE id=$1 FOR SHARE',[workspace])).rows[0]
        if(!locked)throw missing();w.status=locked.status
      }
      if(manage&&!['owner','manager'].includes(w.my_role))throw forbidden()
      if(manage&&w.status!=='active')throw memoryConflict()
      await this.lock(c,workspace)
      return work(c,w)
    })
  }
  get(workspace:string){return this.human(workspace,false,false,async(c,w)=>this.view(w.id,await this.current(c,w.id)))}
  getRoom(room:string){return this.human(room,true,false,async(c,w)=>this.view(w.id,await this.current(c,w.id)))}
  private async save(c:PoolClient,workspace:string,current:Memory,content:string,source:string) {
    validateContent(content);if(current.version>=2147483646)throw invalid()
    if(current.content===content)return current
    const saved=(await c.query(`INSERT INTO public.workspace_memories(organization_id,workspace_id,content,version) VALUES($1,$2,$3,$4)
      ON CONFLICT(workspace_id) DO UPDATE SET content=excluded.content,version=excluded.version,updated_at=clock_timestamp() RETURNING content,version,updated_at`,
      [this.scope.organizationId,workspace,content,current.version+1])).rows[0]
    await c.query('INSERT INTO public.workspace_memory_versions(organization_id,workspace_id,version,content,source,created_by_user_id) VALUES($1,$2,$3,$4,$5,$6)',
      [this.scope.organizationId,workspace,saved.version,content,source,this.scope.userId])
    return saved as Memory
  }
  update(workspace:string,content:string,expected:string) {
    validateContent(content);if(!/^[a-f0-9]{64}$/.test(expected))throw invalid()
    return this.human(workspace,false,true,async(c,w)=>{
      if((await c.query('SELECT 1 FROM public.team_rooms WHERE workspace_id=$1',[w.id])).rowCount)throw new MemoryStoreError(409,'群空间记忆请通过提案审核保存。')
      const current=await this.current(c,w.id);if(hash(current.content)!==expected)throw memoryConflict()
      return this.view(w.id,await this.save(c,w.id,current,content,'owner edit'))
    })
  }
  proposals(room:string,limit=20,offset=0) {
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0||offset>2147483647)throw invalid()
    return this.human(room,true,false,async c=>(await c.query(`SELECT p.*,coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id',m.id,'room_id',m.room_id,'text',m.body,'sequence',m.sequence,'sender_type',m.sender_type,
      'sender_id',coalesce(m.sender_agent_id,m.sender_user_id::text),'ts',m.created_at) ORDER BY m.sequence)
      FROM public.team_room_messages m WHERE m.room_id=p.room_id AND m.id IN(SELECT jsonb_array_elements_text(p.source_message_ids))),'[]'::jsonb) AS source_messages
      FROM public.team_room_memory_proposals p WHERE p.room_id=$1 ORDER BY p.created_at DESC,p.id LIMIT $2 OFFSET $3`,[room,limit,offset])).rows.map(proposalView))
  }
  private async proposal(c:PoolClient,room:string,id:string) {
    const row=(await c.query('SELECT * FROM public.team_room_memory_proposals WHERE room_id=$1 AND id=$2',[room,id])).rows[0]
    if(!row)throw missing();return row
  }
  private async insertProposal(c:PoolClient,room:string,workspace:string,current:Memory,content:string,input:{requestId:string;digest:string;mode:string;sourceProposal?:string;jobId?:string;attempt?:number;from?:number;to?:number;sourceIds?:string[]}) {
    validateContent(content)
    const username=(await c.query('SELECT username FROM public.users WHERE id=$1',[this.scope.userId])).rows[0]?.username
    if(!username)throw forbidden()
    return (await c.query(`INSERT INTO public.team_room_memory_proposals(id,organization_id,room_id,workspace_id,request_id,request_digest,base_content,base_sha256,
      proposed_content,generation_mode,source_proposal_id,source_job_id,source_attempt,created_by_user_id,created_by,source_from_sequence,source_to_sequence,source_message_ids)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb) RETURNING *`,
      [randomUUID(),this.scope.organizationId,room,workspace,input.requestId,input.digest,current.content,hash(current.content),content,input.mode,input.sourceProposal??null,
        input.jobId??null,input.attempt??null,this.scope.userId,username,input.from??0,input.to??0,JSON.stringify(input.sourceIds??[])])).rows[0]
  }
  createProposal(room:string,input:ProposalInput) {
    if(!memoryText(input.request_id,200)||!input.request_id.trim())throw invalid()
    if(input.proposed_content!==undefined)validateContent(input.proposed_content)
    if(input.proposed_content!==undefined&&typeof input.expected_content!=='string')throw invalid()
    if(input.source_from_sequence!==undefined&&(!Number.isInteger(input.source_from_sequence)||input.source_from_sequence<1||input.source_from_sequence>2147483647))throw invalid()
    const digest=hash(JSON.stringify([input.proposed_content??null,input.expected_content??null,input.expected_workspace_id??null,input.source_from_sequence??null]))
    return this.human(room,true,true,async(c,w)=>{
      if(input.expected_workspace_id!==undefined&&input.expected_workspace_id!==w.id)throw memoryConflict()
      const previous=(await c.query('SELECT * FROM public.team_room_memory_proposals WHERE room_id=$1 AND created_by_user_id=$2 AND request_id=$3',[room,this.scope.userId,input.request_id])).rows[0]
      if(previous){if(previous.request_digest!==digest)throw memoryConflict();return proposalView(previous)}
      const current=await this.current(c,w.id)
      if(input.expected_content!==undefined&&input.expected_content!==current.content)throw memoryConflict()
      let content=input.proposed_content,sourceIds:string[]=[],from=0,to=0
      if(content===undefined) {
        const latest=(await c.query('SELECT last_sequence FROM public.team_rooms WHERE id=$1',[room])).rows[0].last_sequence
        const applied=(await c.query("SELECT coalesce(max(source_to_sequence),0)::integer AS n FROM public.team_room_memory_proposals WHERE room_id=$1 AND status='applied'",[room])).rows[0].n
        from=input.source_from_sequence??Math.max(applied+1,latest-79,1);to=latest
        const messages=(await c.query(`SELECT m.id,m.sequence,m.body,coalesce(a.display_name,u.username,'成员') AS sender FROM public.team_room_messages m
          LEFT JOIN public.users u ON u.id=m.sender_user_id LEFT JOIN public.team_room_agents a ON a.room_id=m.room_id AND a.agent_id=m.sender_agent_id
          WHERE m.room_id=$1 AND m.sequence>=$2 AND m.sequence<=$3 ORDER BY m.sequence LIMIT 80`,[room,from,to])).rows
        const candidates=messages.map(m=>({...m,text:m.body.replace(/\s+/g,' ').trim()})).filter(m=>m.text.length>=6&&m.text.length<=600)
        const durable=candidates.filter(m=>/(决定|约定|以后|默认|目标|规则|截止|负责人|偏好|必须|不要|禁止|统一|采用|确认|结论|长期|记住|规范|原则|优先)/u.test(m.text))
        const picked=(durable.length?durable:candidates.slice(-8)).slice(-12).filter((m,i,all)=>all.findIndex(n=>n.text.toLowerCase()===m.text.toLowerCase())===i)
        if(!picked.length)throw new MemoryStoreError(422,'当前空间还没有可整理的新群消息。')
        content=current.content.trimEnd()+'\n\n## 群聊沉淀\n\n'+picked.map(m=>'- '+m.sender+'：'+m.text).join('\n')+'\n';sourceIds=picked.map(m=>m.id)
      }
      const proposal=proposalView(await this.insertProposal(c,room,w.id,current,content,{requestId:input.request_id,digest,mode:input.proposed_content===undefined?'extractive':'manual',from,to,sourceIds}))
      return input.proposed_content===undefined?{...proposal,notice:'已按关键词抽取生成候选，请核对原消息后确认。'}:proposal
    })
  }
  editProposal(room:string,id:string,content:string,expected:number) {
    validateContent(content);validateVersion(expected)
    return this.human(room,true,true,async c=>{
      const current=await this.proposal(c,room,id);if(current.status!=='draft'||current.version!==expected)throw memoryConflict()
      return proposalView((await c.query("UPDATE public.team_room_memory_proposals SET proposed_content=$2,generation_mode='manual',version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *",[id,content])).rows[0])
    })
  }
  review(room:string,id:string,action:'apply'|'reject',expected:number) {
    validateVersion(expected);if(!['apply','reject'].includes(action))throw invalid()
    return this.human(room,true,true,async(c,w)=>{
      const proposal=await this.proposal(c,room,id)
      if(proposal.version!==expected||proposal.status!=='draft')throw memoryConflict()
      if(action==='apply') {
        const current=await this.current(c,w.id);if(hash(current.content)!==proposal.base_sha256)throw memoryConflict()
        await this.save(c,w.id,current,proposal.proposed_content,'proposal:'+id)
      }
      const username=(await c.query('SELECT username FROM public.users WHERE id=$1',[this.scope.userId])).rows[0].username
      const saved=(await c.query(`UPDATE public.team_room_memory_proposals SET status=$2,version=version+1,reviewed_by_user_id=$3,reviewed_by=$4,
        reviewed_at=clock_timestamp(),applied_at=CASE WHEN $2='applied' THEN clock_timestamp() ELSE NULL END,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
        [id,action==='apply'?'applied':'rejected',this.scope.userId,username])).rows[0]
      if(action==='apply')await c.query("UPDATE public.team_room_memory_proposals SET status='superseded',version=version+1,updated_at=clock_timestamp() WHERE workspace_id=$1 AND status='draft'",[w.id])
      return proposalView(saved)
    })
  }
  rollback(room:string,id:string,requestId:string) {
    if(!memoryText(requestId,200)||!requestId.trim())throw invalid()
    return this.human(room,true,true,async(c,w)=>{
      const digest=hash(JSON.stringify(['rollback',id])),previous=(await c.query('SELECT * FROM public.team_room_memory_proposals WHERE room_id=$1 AND created_by_user_id=$2 AND request_id=$3',[room,this.scope.userId,requestId])).rows[0]
      if(previous){if(previous.request_digest!==digest)throw memoryConflict();return proposalView(previous)}
      const target=await this.proposal(c,room,id);if(target.status!=='applied')throw memoryConflict()
      const current=await this.current(c,w.id);if(current.content===target.proposed_content)throw new MemoryStoreError(422,'该历史版本与当前空间记忆一致。')
      return proposalView(await this.insertProposal(c,room,w.id,current,target.proposed_content,{requestId,digest,mode:'rollback',sourceProposal:id}))
    })
  }
  async snapshot(lease:ExecutionLease) {
    return new PostgresExecutionStore(this.database,this.scope).withAuthorizedAttempt(lease,(c,context)=>this.snapshotForAttempt(c,context))
  }
  /** Internal port: call only inside withAuthorizedAttempt on the same scope. */
  async snapshotForAttempt(c:PoolClient,context:ExecutionAuthorizationContext) {
      if(!context.roomId&&!context.environment?.projectMemory)return undefined
      await this.lock(c,context.workspaceId)
      const current=await this.current(c,context.workspaceId),version=hash(current.content)
      return {revision:version,prompt:AGENT_MEMORY_INSTRUCTIONS+`\nCurrent space memory (version ${version}, replaces older snapshots):\n<space_memory>\n${recallMemoryResult(current.content).content.replace(/<\/space_memory>/gi,'&lt;/space_memory&gt;')}\n</space_memory>\n`+
        (context.roomId?'Space edits create a proposal for human review. Pending proposals are not active memory.\n':'')}
  }
  async invoke(reference:MemoryGrantRef,callId:string,value:unknown,signal?:AbortSignal):Promise<AgentMemoryReceipt> {
    if(!memoryText(callId,256)||!callId.trim())throw invalid()
    try {
      const operation=memoryOperation(value);if(operation.scope!=='space')throw invalid()
      const digest=hash(JSON.stringify(operation))
      return await new PostgresExecutionStore(this.database,this.scope).withAuthorizedAttempt(reference,async(c,context)=>{
        signal?.throwIfAborted()
        if(!context.roomId&&!context.environment?.projectMemory)throw forbidden()
        await this.lock(c,context.workspaceId)
        const call=await memoryCall(c,reference,callId,digest);if(call.previous)return call.previous
        const current=await this.current(c,context.workspaceId),version=hash(current.content)
        let receipt:AgentMemoryReceipt
        if(operation.action==='recall')receipt={status:'recalled',scope:'space',version,...recallMemoryResult(current.content,operation.query),message:'已读取当前空间记忆。'}
        else {
          if(context.environment?.readOnly||call.payload.workspace?.access!=='write'||call.payload.permissionMode==='read-only')throw forbidden()
          if(operation.expected_version!==undefined&&operation.expected_version!==version)throw memoryConflict()
          const content=editMemory(current.content,operation,'run:'+context.jobId);validateContent(content)
          if(content===current.content)receipt={status:'unchanged',scope:'space',version,message:'空间记忆无需修改。'}
          else if(context.roomId) {
            const proposal=await this.insertProposal(c,context.roomId,context.workspaceId,current,content,{requestId:'tool:'+hash(JSON.stringify([reference.jobId,reference.attempt,callId])),digest,mode:'agent',jobId:reference.jobId,attempt:reference.attempt})
            receipt={status:'pending_review',scope:'space',version,proposal_id:proposal.id,message:'已提出空间记忆修改，等待群管理员审核；尚未生效。'}
          } else {
            await this.save(c,context.workspaceId,current,content,'run:'+context.jobId)
            receipt={status:'saved',scope:'space',version:hash(content),message:'已保存到当前空间记忆。'}
          }
        }
        signal?.throwIfAborted();await saveMemoryCall(c,this.scope,reference,callId,digest,receipt);return receipt
      })
    }catch(error){if(error instanceof MemoryOperationError)throw new MemoryStoreError(error.status as 403|409|422,error.message);throw error}
  }
}
