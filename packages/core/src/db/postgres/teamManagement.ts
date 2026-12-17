import {createHash,randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {isTeamRuntime,type RelayDispatchResult,type TeamManagementAction} from '@synbeat/types'
import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError,PostgresExecutionStore,type ExecutionAuthorizationRef,type ExecutionAuthorizationContext} from './executions.js'
import {auditRoomMemorySelection} from './roomAgentMemory.js'
import {saveRoomSkills} from './roomAgentSkills.js'
import {isRoutineExecution} from './routineLineage.js'

const conflict=(message:string)=>new ExecutionStoreError(409,message)
const invalid=()=>new ExecutionStoreError(422,'团队管理参数无效。')
function operation(input:TeamManagementAction):TeamManagementAction {
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['action','name','instructions','description'].includes(k))
    ||!['list','create','invite','remove','update_team','update_member'].includes(input.action))throw invalid()
  const value:TeamManagementAction={action:input.action}
  for(const [key,max] of [['name',80],['instructions',12000],['description',4000]] as const){
    const text=input[key];if(text===undefined)continue
    if(typeof text!=='string'||text.includes('\0')||text.length>max)throw invalid()
    value[key]=text.trim()
  }
  if(value.action!=='list'&&!value.name)throw invalid()
  if(value.action==='update_member'&&!value.instructions)throw invalid()
  return value
}
const hash=(value:string)=>createHash('sha256').update(value).digest('hex')

/** Only a live owner-accountable steward attempt can manage its own team.
 * Database-only operations commit together with the chat event and receipt. */
export class PostgresTeamManagementStore {
  private readonly scope:TenantScope
  private readonly jobs:PostgresExecutionStore
  constructor(database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope});this.jobs=new PostgresExecutionStore(database,this.scope)}
  async invoke(ref:ExecutionAuthorizationRef,callId:string,input:TeamManagementAction):Promise<RelayDispatchResult> {
    const op=operation(input)
    if(typeof callId!=='string'||!callId||callId.includes('\0')||Buffer.byteLength(callId)>256)throw invalid()
    const payloadHash=hash(JSON.stringify(op)),org=this.scope.organizationId,user=this.scope.userId
    // This port takes actor admission, identities and the exclusive room lock
    // before the job lock; membership writes must never upgrade a shared lock.
    return this.jobs.withScheduleAttempt<RelayDispatchResult>(ref,async(c,context)=>{
      await this.live(c,ref,context)
      const room=(await c.query('SELECT * FROM public.team_rooms WHERE id=$1',[context.roomId])).rows[0]
      if(!room||room.conversation_kind!=='agent_team'||room.created_by_user_id!==user||room.steward_agent_id!==context.agent.id
        ||context.agentOwnerUserId!==user||!context.environment)throw conflict('只有主人委托的本团队管家可以管理团队。')
      const dispatch=(await c.query("SELECT request_message_id FROM public.execution_dispatch WHERE job_id=$1 AND kind='room-cloud'",[context.jobId])).rows[0]
      if(!dispatch)throw conflict('当前任务没有团队管理上下文。')
      if(op.action==='list'){
        const rows=(await c.query(`SELECT a.id,a.name,a.harness_kind,m.agent_id IS NOT NULL AS member FROM public.agents a
          LEFT JOIN public.team_room_agents m ON m.agent_id=a.id AND m.room_id=$1 AND m.status='active'
          WHERE a.organization_id=$2 AND a.user_id=$3 ORDER BY (m.agent_id IS NOT NULL) DESC,a.name,a.id LIMIT 201`,[room.id,org,user])).rows
        return {ok:true,messageId:'',jobQueued:false,summary:JSON.stringify({members:rows.slice(0,200).map(a=>({id:a.id,name:a.name,
          in_team:a.member,can_invite:!a.member&&isTeamRuntime(a.harness_kind)})),truncated:rows.length>200})}
      }
      const previous=(await c.query('SELECT * FROM public.team_management_calls WHERE job_id=$1 AND attempt=$2 AND call_id=$3',[context.jobId,context.attempt,callId])).rows[0]
      if(previous){if(previous.payload_hash!==payloadHash)throw conflict('同一次工具调用不能更改参数。');return previous.result as RelayDispatchResult}
      if(context.environment.readOnly)throw conflict('只读执行不能修改团队。')
      const background=(await c.query(`SELECT 1 FROM public.execution_schedule_runs WHERE job_id=$1
        OR job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1)`,[context.jobId])).rowCount
      if(background||await isRoutineExecution(c,context.jobId))throw conflict('后台检查及其协作链不能自行修改团队。')
      if((await c.query('SELECT count(*)::integer AS n FROM public.team_management_calls WHERE job_id=$1 AND attempt=$2',[context.jobId,context.attempt])).rows[0].n>=32)
        throw conflict('本轮团队管理操作已达上限，请向主人汇报。')
      let target:(Record<string,any>)|undefined,summary:string
      if(op.action==='update_team'){
        await c.query('UPDATE public.team_rooms SET name=$2,description=coalesce($3,description),version=version+1,updated_at=clock_timestamp() WHERE id=$1',
          [room.id,op.name,op.description??null])
        summary=`团队已更新为「${op.name}」。`
      } else {
        target=(await c.query('SELECT * FROM public.agents WHERE organization_id=$1 AND user_id=$2 AND name=$3 FOR UPDATE',[org,user,op.name])).rows[0]
        if(!target&&op.action!=='create')throw conflict('未找到主人拥有的同名智能体，请先 list。')
        const members=(await c.query("SELECT * FROM public.team_room_agents WHERE room_id=$1 AND status='active'",[room.id])).rows
        const member=members.find(a=>a.agent_id===target?.id)
        if(op.action==='create'||op.action==='invite'){
          if(!member&&members.length>=8)throw conflict('团队最多容纳 8 位智能体。')
          if(target&&!isTeamRuntime(target.harness_kind))throw conflict('该智能体的运行时不支持团队协作。')
          let created=false
          if(!target){
            if(!op.instructions)throw conflict('新成员需要明确的职责说明。')
            const id=randomUUID(),workspace=randomUUID()
            const config={kind:context.agent.harnessKind,permissionMode:'request',systemPrompt:op.instructions,createdByTeamId:room.id,createdByAgentId:context.agent.id}
            await c.query('INSERT INTO public.workspaces(id,organization_id,user_id,slug,name) VALUES($1,$2,$3,$4,$5)',[workspace,org,user,'project-'+workspace,op.name])
            target=(await c.query(`INSERT INTO public.agents(id,organization_id,user_id,workspace_id,name,harness_kind,harness_config,llm_model)
              VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) RETURNING *`,[id,org,user,workspace,op.name,context.agent.harnessKind,JSON.stringify(config),context.binding?.model??null])).rows[0]!
            if(context.binding)await c.query(`INSERT INTO public.agent_model_bindings(organization_id,user_id,agent_id,provider_id,provider_organization_id,model)
              VALUES($1,$2,$3,$4,$5,$6)`,[org,user,id,context.binding.providerId,context.binding.providerOrganizationId,context.binding.model])
            created=true
          }
          if(!target)throw conflict('成员创建未完成。')
          if(!member){
            const row=(await c.query(`INSERT INTO public.team_room_agents(organization_id,room_id,workspace_id,agent_id,owner_user_id,display_name,harness_kind)
              VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,[org,room.id,room.workspace_id,target.id,user,target.name,target.harness_kind])).rows[0]
            await auditRoomMemorySelection(c,this.scope,room.id,target.id,{...row,memory_entries:[]})
            await saveRoomSkills(c,this.scope,room.id,target.id,row,[])
          }
          summary=member?`「${target.name}」已在本团队中。`:`${created?'已创建并加入':'已邀请'}「${target.name}」。请主人为该成员启用本群执行授权后再派活。`
        } else {
          if(!member)throw conflict('该智能体不是当前团队成员。')
          if(op.action==='remove'&&(target!.id===context.agent.id||members.length<=2))throw conflict('不能移除管家，且团队至少保留 2 位智能体。')
          const blocker=(await c.query('SELECT public.synbeat_team_member_blocker($1,$2,$3) AS reason',[target!.id,room.id,op.action==='update_member'])).rows[0].reason
          if(blocker==='busy')throw conflict('该成员仍有未结束的工作，请结束后再操作。')
          if(blocker==='other_room')throw conflict('该成员还参与其他群，不能在本团队修改其全局职责。')
          if(op.action==='remove'){
            await c.query('DELETE FROM public.team_room_agents WHERE room_id=$1 AND agent_id=$2',[room.id,target!.id])
            summary=`已将「${target!.name}」移出本团队，智能体本身仍保留。`
          } else {
            await c.query(`UPDATE public.agents SET harness_config=jsonb_set(harness_config,'{systemPrompt}',$2::jsonb),version=version+1,updated_at=clock_timestamp() WHERE id=$1`,[target!.id,JSON.stringify(op.instructions)])
            summary=`已更新「${target!.name}」的职责。`
          }
        }
      }
      await this.live(c,ref,context)
      const message=randomUUID(),sequence=(await c.query(`UPDATE public.team_rooms SET last_sequence=last_sequence+1,
        version=version+CASE WHEN $2 THEN 0 ELSE 1 END,updated_at=clock_timestamp() WHERE id=$1 RETURNING last_sequence`,[room.id,op.action==='update_team'])).rows[0].last_sequence
      await c.query(`INSERT INTO public.team_room_messages(id,organization_id,room_id,sequence,sender_user_id,request_id,payload_hash,body,reply_to_message_id,
        sender_type,sender_agent_id,execution_job_id,execution_attempt,team_action) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'agent',$10,$11,$12,$13)`,
      [message,org,room.id,sequence,user,'team:'+context.jobId+':'+context.attempt+':'+hash(callId),payloadHash,summary,dispatch.request_message_id,context.agent.id,context.jobId,context.attempt,op.action])
      const result:RelayDispatchResult={ok:true,messageId:message,jobQueued:false,summary}
      await c.query(`INSERT INTO public.team_management_calls(organization_id,user_id,room_id,job_id,attempt,call_id,payload_hash,action,target_agent_id,message_id,result)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,[org,user,room.id,context.jobId,context.attempt,callId,payloadHash,op.action,target?.id??null,message,JSON.stringify(result)])
      await this.live(c,ref,context)
      return result
    }).catch(error=>{if(['23505','23503'].includes(error?.code))throw conflict('团队或成员已变化，请先 list 后重试。');throw error})
  }
  private async live(c:PoolClient,ref:ExecutionAuthorizationRef,context:ExecutionAuthorizationContext){
    if(!(await c.query('SELECT 1 FROM public.execution_jobs WHERE id=$1 AND attempt=$2 AND state=\'running\' AND lease_expires_at>clock_timestamp()',[ref.jobId,ref.attempt])).rowCount)throw conflict('当前运行已结束或过期。')
    const table='grantDigest' in ref?'execution_grants':'toolGrantDigest' in ref?'execution_tool_grants':null
    const digest='grantDigest' in ref?ref.grantDigest:'toolGrantDigest' in ref?ref.toolGrantDigest:null
    if(table){
      const grant=(await c.query(`SELECT * FROM public.${table} WHERE job_id=$1 AND attempt=$2 AND status='issued'
        AND ((payload_digest=$3 AND expires_at>clock_timestamp()) OR (previous_payload_digest=$3 AND previous_expires_at>clock_timestamp()))`,[ref.jobId,ref.attempt,digest])).rows[0]
      if(!grant||grant.agent_owner_user_id!==context.agentOwnerUserId||grant.agent_version!==context.agent.version
        ||table==='execution_grants'&&(!context.binding||grant.binding_id!==context.binding.id||grant.binding_version!==context.binding.version
          ||grant.provider_id!==context.binding.providerId||grant.provider_organization_id!==context.binding.providerOrganizationId||grant.model!==context.binding.model))
        throw conflict('当前运行授权已过期或配置已变化。')
    }
  }
}
