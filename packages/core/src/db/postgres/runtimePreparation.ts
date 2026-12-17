import {roomPromptWithAttachments} from './roomMessages.js'
import type {Message,SignedRunGrant} from '@synbeat/types'
import {DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS,officialModelOutputTokens} from '@synbeat/types'
import type {PoolClient} from 'pg'
import type {DeviceCredential} from './devices.js'
import {PostgresDatabase,type TenantScope} from './client.js'
import {PostgresExecutionStore,ExecutionStoreError,type ExecutionLease} from './executions.js'
import {assertExecutionCatalogSkills} from './executionCatalog.js'
import {normalizedWorkInputs} from './workflowFiles.js'
import {workflowJobInputs} from './workflowInputs.js'

const denied=()=>new ExecutionStoreError(409,'执行配置或授权已变化。')
const signed=(row:Record<string,any>):SignedRunGrant=>({payload:row.payload,payloadDigest:row.payload_digest,signature:row.signature})

async function scheduleContext(c:PoolClient,jobId:string) {
  return (await c.query(`SELECT r.schedule_id,r.notification,s.kind,s.ends_at AS expires_at,r.job_id=$1 AS root,
        (SELECT k.summary FROM public.execution_schedule_runs previous JOIN public.execution_jobs j ON j.id=previous.job_id
          JOIN public.execution_schedule_checks k ON k.job_id=j.id AND k.attempt=j.attempt WHERE previous.schedule_id=r.schedule_id
          AND previous.scheduled_at<r.scheduled_at AND j.state='completed' ORDER BY previous.scheduled_at DESC LIMIT 1) AS previous_summary
        FROM public.execution_schedule_runs r JOIN public.execution_schedules s ON s.id=r.schedule_id
        WHERE r.job_id=$1 OR r.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1)`,[jobId])).rows[0] as {schedule_id:string;kind:'recurring'|'followup';expires_at:Date|null;notification:'always'|'changes';root:boolean;previous_summary:string|null}|undefined
}

async function privateHistory(c:PoolClient,sessionId:string,compacting=false,onContinuity?:(latest:string|undefined,epoch:string)=>void):Promise<Message[]> {
  const history:Message[]=[]
  const checkpoint=(await c.query<{summary:string;through_run:number}>(
    'SELECT summary,through_run FROM public.session_context_checkpoints WHERE session_id=$1',[sessionId])).rows[0]
  if(checkpoint)history.push({role:'user',content:[{type:'text',text:'Earlier conversation summary follows.'}]},
    {role:'assistant',content:[{type:'text',text:checkpoint.summary}]})
  // Keep whole terminal turns: a cut through a tool-call/result pair is
  // invalid input for several SDKs. Oversized newest turns fail explicitly.
  const runs=(await c.query(`SELECT r.id,COALESCE(sum(octet_length(m.content)),0)::integer AS bytes,count(m.id)::integer AS count
    FROM (SELECT id,sequence FROM public.runs WHERE session_id=$1 AND sequence>$2 ORDER BY sequence DESC LIMIT $3) r
    JOIN public.messages m ON m.run_id=r.id GROUP BY r.id,r.sequence ORDER BY r.sequence DESC`,[sessionId,checkpoint?.through_run??0,compacting?201:20])).rows
  if(compacting&&runs.length>200)throw new ExecutionStoreError(422,'超过单次上下文压缩范围，原历史仍可查阅。')
  onContinuity?.(runs[0]?.id,JSON.stringify(checkpoint??null))
  let bytes=checkpoint?Buffer.byteLength(checkpoint.summary):0,count=0;const ids:string[]=[]
  for(const run of runs) {
    if(bytes+run.bytes>512*1024||count+run.count>1000) {if(compacting||!ids.length) throw new ExecutionStoreError(422,'会话超过当前运行的上下文读取范围。');break}
    ids.push(run.id);bytes+=run.bytes;count+=run.count
  }
  if(ids.length) {
    const rows=(await c.query(`SELECT m.* FROM public.messages m JOIN public.runs r ON r.id=m.run_id
      WHERE r.id=ANY($1::text[]) ORDER BY r.sequence,m.sequence`,[ids])).rows
    for(const row of rows) {
      const block:Message['content'][number]=row.role==='toolCall'?{type:'tool_call',id:row.tool_call_id,name:row.tool_name,arguments:row.content}
        :row.role==='toolResult'?{type:'tool_result',toolCallId:row.tool_call_id,toolName:row.tool_name,content:row.content,isError:row.is_error}
        :row.role==='reasoning'?{type:'reasoning',text:row.content}:{type:'text',text:row.content}
      const role=row.role==='user'||row.role==='toolResult'?'user':'assistant'
      const last=history.at(-1)
      if(last?.role===role) last.content.push(block)
      else history.push({role,content:[block]})
    }
  }
  return history
}

/** Internal worker projection. Parent authorization and the worker lease are
 * locked before reading private Agent configuration, grants or conversation data.
 * load() stays internal; loadDevice() exposes only an authenticated device projection. */
export class PostgresRuntimePreparationStore {
  private readonly jobs:PostgresExecutionStore
  constructor(database:PostgresDatabase,scope:TenantScope,private readonly deviceCredential?:DeviceCredential) {this.jobs=new PostgresExecutionStore(database,scope,deviceCredential)}
  /** Device-only projection; no cloud tool grants or provider credentials. */
  async loadDevice(lease:ExecutionLease,compactSupported=false) {
    if(!this.deviceCredential) throw denied()
    return this.jobs.withAuthorizedAttempt({...lease},async(c,context)=>{
      if(context.environment?.kind!=='device'||!context.device||context.roomId||!context.binding)throw denied()
      const job=(await c.query('SELECT prompt,purpose FROM public.execution_jobs WHERE id=$1',[context.jobId])).rows[0]
      const compact=job.purpose==='compact'
      if(compact&&!compactSupported)throw new ExecutionStoreError(409,'请更新 Desktop 后使用设备上下文压缩。')
      const history=await privateHistory(c,context.systemSessionId,compact)
      return {version:1 as const,jobId:context.jobId,attempt:context.attempt,organizationId:context.organizationId,
        sessionId:context.systemSessionId,workspaceId:context.workspaceId,agent:context.agent,
        environment:context.environment,device:context.device,model:{providerId:context.binding.providerId,model:context.binding.model},
        history,...(compact?{compact:true}:{}),prompt:job.prompt as string,schedule:await scheduleContext(c,context.jobId)}
    })
  }
  async load(lease:ExecutionLease) {
    return this.jobs.withAuthorizedAttempt({...lease},async(c,context)=> {
      const binding=context.binding
      if(!binding) throw denied()
      const model=(await c.query(`SELECT * FROM public.execution_grants WHERE job_id=$1 AND attempt=$2
        AND status='issued' AND expires_at>clock_timestamp() AND agent_owner_user_id=$3 AND agent_version=$4
        AND binding_id=$5 AND binding_version=$6 AND provider_id=$7 AND provider_organization_id=$8 AND model=$9`,
      [context.jobId,context.attempt,context.agentOwnerUserId,context.agent.version,binding.id,binding.version,binding.providerId,binding.providerOrganizationId,binding.model])).rows[0]
      const tools=(await c.query(`SELECT * FROM public.execution_tool_grants WHERE job_id=$1 AND attempt=$2
        AND status='issued' AND expires_at>clock_timestamp() AND agent_owner_user_id=$3 AND agent_version=$4`,
      [context.jobId,context.attempt,context.agentOwnerUserId,context.agent.version])).rows[0]
      if(!model||!tools) throw denied()
      if(JSON.stringify(model.payload.skills)!==JSON.stringify(tools.payload.skills)||JSON.stringify(model.payload.mcps??[])!==JSON.stringify(tools.payload.mcps??[]))throw denied()
      const skills=await assertExecutionCatalogSkills(c,context,model.payload.skills,model.payload.mcps)
      const job=(await c.query('SELECT prompt,purpose,work_delegation_id FROM public.execution_jobs WHERE id=$1',[context.jobId])).rows[0]
      const workInputs=context.workInputNodeId?(await workflowJobInputs(c,context.jobId)).files:context.workInputDigest?normalizedWorkInputs((await c.query('SELECT input_snapshot FROM public.work_assistant_delegations WHERE session_id=$1 OR id=$2',[context.systemSessionId,job.work_delegation_id])).rows[0]?.input_snapshot.files):[]
      for(const payload of [model.payload,tools.payload])if(context.workInputDigest?payload.workInputs?.sha256!==context.workInputDigest||payload.workInputs.mountPath!=='/inputs'||payload.workInputs.workflowNodeId!==context.workInputNodeId||payload.workInputs.delegationId!==context.workInputDelegationId:Boolean(payload.workInputs))throw denied()
      const history:Message[]=[]
      let residentPredecessor:string|undefined,historyEpoch=''
      if(context.roomId) {
        const rows=(await c.query(`SELECT m.id,m.body,m.attachments,m.sender_type,m.sender_agent_id,m.sender_user_id,coalesce(a.display_name,u.username,'成员') AS sender_name
          FROM public.team_room_messages m LEFT JOIN public.team_room_agents a ON a.room_id=m.room_id AND a.agent_id=m.sender_agent_id
          LEFT JOIN public.users u ON u.id=m.sender_user_id WHERE m.organization_id=$1 AND m.room_id=$2
          AND (EXISTS(SELECT 1 FROM public.execution_schedule_runs sr JOIN public.execution_jobs sj ON sj.id=sr.job_id WHERE sr.job_id=$3 AND m.created_at<=sj.created_at)
            OR m.sequence<coalesce((SELECT source.sequence FROM public.execution_dispatch d JOIN public.team_room_messages source ON source.id=d.request_message_id WHERE d.job_id=$3),2147483647)
            -- A mention queued behind a running turn is dispatched after that turn's
            -- reply is published. The Agent must see what it just said.
            OR (m.sender_type='agent' AND m.sender_agent_id=$4 AND m.sequence>=coalesce((SELECT source.sequence FROM public.execution_dispatch d JOIN public.team_room_messages source ON source.id=d.request_message_id WHERE d.job_id=$3),2147483647)))
          ORDER BY m.sequence DESC LIMIT 100`,[context.organizationId,context.roomId,context.jobId,context.agent.id])).rows
        residentPredecessor=rows[0]?.id
        let bytes=0
        for(const row of rows) {
          const own=row.sender_type==='agent'&&row.sender_agent_id===context.agent.id
          const body=roomPromptWithAttachments(row.body,row.attachments??[])
          const content=own?body:`[${row.sender_name}] ${body}`
          if((bytes+=Buffer.byteLength(content))>512*1024) break
          history.unshift({id:row.id,role:own?'assistant':'user',content:[{type:'text',text:content}]})
        }
      } else {
        history.push(...await privateHistory(c,context.systemSessionId,job.purpose==='compact',(latest,epoch)=>{residentPredecessor=latest;historyEpoch=epoch}))
      }
      let prompt=job.prompt as string
      if(job.work_delegation_id){
        const work=(await c.query('SELECT input_snapshot FROM public.work_assistant_delegations WHERE id=$1',[job.work_delegation_id])).rows[0]
        if(!work)throw denied()
        if(prompt!==work.input_snapshot.prompt)prompt=work.input_snapshot.prompt+'\n\n当前指令：\n'+prompt
      }
      let relay: {context:import('@synbeat/types').RelayTurnContext;roster:{id:string;name:string}[];source?:{name:string;intent:string}}|undefined
      if(context.roomId){
        const dispatch=(await c.query(`SELECT d.request_message_id,h.root_job_id,h.hop,m.relay_intent,m.body,m.attachments,s.display_name AS sender_name,
          r.conversation_kind='agent_team' AND r.created_by_user_id=$2 AND r.steward_agent_id=$3 AS team_steward FROM public.execution_dispatch d
          JOIN public.team_rooms r ON r.id=$4
          JOIN public.team_room_messages m ON m.id=d.request_message_id
          LEFT JOIN public.team_room_agents s ON s.room_id=m.room_id AND s.agent_id=m.sender_agent_id
          LEFT JOIN public.room_relay_calls h ON h.child_job_id=d.job_id WHERE d.job_id=$1 AND d.kind='room-cloud'`,[context.jobId,context.userId,context.agent.id,context.roomId])).rows[0]
        if(dispatch?.attachments?.length){
          const enriched=roomPromptWithAttachments(dispatch.body||'请查看并处理附件。',dispatch.attachments)
          if(prompt!==enriched)prompt=roomPromptWithAttachments(prompt,dispatch.attachments)
        }
        if(dispatch)relay={context:{organizationId:context.organizationId,roomId:context.roomId,fromAgentId:context.agent.id,messageId:dispatch.request_message_id,
          chainId:dispatch.root_job_id??context.jobId,hop:dispatch.hop??0,requesterUserId:context.userId,readOnly:context.environment?.readOnly,
          teamSteward:Boolean(dispatch.team_steward&&context.agentOwnerUserId===context.userId)},
          roster:(await c.query("SELECT agent_id AS id,display_name AS name FROM public.team_room_agents WHERE room_id=$1 AND status='active' ORDER BY agent_id",[context.roomId])).rows,
          ...(dispatch.relay_intent?{source:{name:String(dispatch.sender_name??'智能体'),intent:String(dispatch.relay_intent)}}:{})}
      }
      // The beta pool's per-request output budget follows the binding, so every
      // harness asks for exactly what the gateway enforces and can name it when
      // output stops short. Null for personal providers.
      const pool=(await c.query(`SELECT s.max_output_tokens FROM public.official_model_settings s WHERE s.organization_id=$1
        AND EXISTS(SELECT 1 FROM public.official_model_models m WHERE m.organization_id=s.organization_id AND m.provider_id=$2 AND m.model=$3)`,
        [model.provider_organization_id,model.provider_id,model.model])).rows[0] as {max_output_tokens:number}|undefined
      const schedule=await scheduleContext(c,context.jobId)
      const workflowNode=(await c.query(`SELECT n.id FROM public.workflow_nodes n WHERE n.job_id=$1
        OR n.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1)`,[context.jobId])).rows[0] as {id:string}|undefined
      return {context,modelGrant:signed(model),toolGrant:signed(tools),providerVersion:model.provider_version as number,history,prompt,requestPrompt:job.prompt as string,
        compact:job.purpose==='compact',skills,relay,schedule,workInputs,workflowNode,residentPredecessor,historyEpoch,
        officialOutputTokens:pool?officialModelOutputTokens(pool.max_output_tokens)??DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS:null}
    })
  }
}
export type PostgresRuntimePreparationSnapshot=Awaited<ReturnType<PostgresRuntimePreparationStore['load']>>
