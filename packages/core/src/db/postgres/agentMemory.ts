import type {DeviceCredential} from './devices.js'
import {createHash} from 'node:crypto'
import type {PoolClient} from 'pg'
import {AGENT_MEMORY_INSTRUCTIONS,editMemory,memoryContext,memoryHasSecrets,memoryOperation,MemoryOperationError,recallMemoryResult,type AgentMemoryReceipt} from '@synbeat/types'
import {PostgresDatabase,type TenantScope} from './client.js'
import {PostgresExecutionStore,type ExecutionLease,type ExecutionAuthorizationContext} from './executions.js'
import {PostgresSpaceMemoryStore} from './spaceMemory.js'
import {PostgresRoomAgentMemoryStore} from './roomAgentMemory.js'
import {MemoryStoreError,memoryCall,saveMemoryCall} from './memoryCalls.js'

export class AgentMemoryStoreError extends Error {
  constructor(readonly statusCode:403|404|409|422,message:string){super(message);this.name='AgentMemoryStoreError'}
}
const invalid=()=>new AgentMemoryStoreError(422,'记忆内容、版本或调用标识无效；不能保存密钥和密码。')
const conflict=()=>new AgentMemoryStoreError(409,'记忆或执行授权已变化，请重新读取后重试。')
const hash=(value:string)=>createHash('sha256').update(value).digest('hex')
const text=(value:unknown,max:number):value is string=>typeof value==='string'&&!value.includes('\0')&&Buffer.byteLength(value)<=max
type MemoryRow={content:string;version:number;updated_at:Date|null}
type MemoryGrantRef={jobId:string;attempt:number;grantDigest:string}
export interface AgentMemoryView {agentId:string;organizationId:string;content:string;version:number;updatedAt:string|null;historySupported:true}

/** Private Agent memory is scoped to its owner. Group runs use explicit shared
 * entries through a separate port and can never call this private store. */
export class PostgresAgentMemoryStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope,private readonly deviceCredential?:DeviceCredential){this.scope=Object.freeze({...scope});this.deviceCredential=deviceCredential?Object.freeze({...deviceCredential}):undefined}
  private view(agentId:string,row:MemoryRow):AgentMemoryView {
    return {agentId,organizationId:this.scope.organizationId,content:memoryContext(row.content),version:row.version,updatedAt:row.updated_at?.toISOString()??null,historySupported:true}
  }
  private async lock(c:PoolClient,agentId:string) {
    if(!text(agentId,200)||!agentId)throw invalid()
    const agent=await c.query('SELECT id FROM public.agents WHERE id=$1 AND organization_id=$2 AND user_id=$3 FOR SHARE',
      [agentId,this.scope.organizationId,this.scope.userId])
    if(!agent.rowCount)throw new AgentMemoryStoreError(404,'智能体不存在或无权访问。')
    // Covers both an absent first version and later writes. The Agent SHARE
    // lock is also held by execution authorization, so there is no lock upgrade.
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337962))',[this.scope.organizationId+':'+agentId])
  }
  private async current(c:PoolClient,agent:string):Promise<MemoryRow> {
    return (await c.query('SELECT content,version,updated_at FROM public.agent_memories WHERE agent_id=$1',[agent])).rows[0]??{content:'',version:0,updated_at:null}
  }
  private async save(c:PoolClient,agent:string,current:MemoryRow,content:string,source:string):Promise<MemoryRow> {
    if(!text(content,262144)||content.length>64000||memoryHasSecrets(content)||current.version>=2147483646)throw invalid()
    if(content===current.content)return current
    const row=(await c.query(`INSERT INTO public.agent_memories(organization_id,user_id,agent_id,content,version) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT(agent_id) DO UPDATE SET content=excluded.content,version=excluded.version,updated_at=clock_timestamp()
      RETURNING content,version,updated_at`,[this.scope.organizationId,this.scope.userId,agent,content,current.version+1])).rows[0]
    await c.query('INSERT INTO public.agent_memory_versions(organization_id,user_id,agent_id,version,content,source) VALUES ($1,$2,$3,$4,$5,$6)',
      [this.scope.organizationId,this.scope.userId,agent,row.version,content,source])
    return row
  }
  private human<T>(agent:string,work:(c:PoolClient)=>Promise<T>) {
    return this.database.withScope(this.scope,async c=>{
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
      await this.lock(c,agent)
      return work(c)
    })
  }
  get(agent:string){return this.human(agent,async c=>this.view(agent,await this.current(c,agent)))}
  history(agent:string,limit=20,before?:number) {
    if(!Number.isInteger(limit)||limit<1||limit>20||before!==undefined&&(!Number.isInteger(before)||before<1||before>2147483646))throw invalid()
    return this.human(agent,async c=>{
      const rows=(await c.query(`SELECT version,content,source,created_at,legacy_source FROM public.agent_memory_versions
        WHERE agent_id=$1 AND ($2::integer IS NULL OR version<$2) ORDER BY version DESC LIMIT $3`,[agent,before??null,limit+1])).rows
      const items=rows.slice(0,limit).map(row=>({version:row.version as number,content:memoryContext(row.content),change_summary:(row.legacy_source?.change_summary??row.source) as string,created_at:row.created_at.toISOString() as string,...(row.legacy_source?{legacy_source:row.legacy_source}:{})}))
      return {items,next_before:rows.length>limit?items.at(-1)!.version:null}
    })
  }
  restore(agent:string,sourceVersion:number,expectedVersion:number) {
    if(!Number.isInteger(sourceVersion)||sourceVersion<1||sourceVersion>2147483646||!Number.isInteger(expectedVersion)||expectedVersion<0||expectedVersion>=2147483646)throw invalid()
    return this.human(agent,async c=>{
      const current=await this.current(c,agent)
      if(current.version!==expectedVersion)throw conflict()
      const source=(await c.query('SELECT content FROM public.agent_memory_versions WHERE agent_id=$1 AND version=$2',[agent,sourceVersion])).rows[0]
      if(!source)throw new AgentMemoryStoreError(404,'记忆历史版本不存在。')
      return this.view(agent,await this.save(c,agent,current,source.content,`restore version ${sourceVersion}`))
    })
  }
  update(agent:string,content:string,expectedVersion:number) {
    if(!text(content,262144)||content.length>64000||memoryHasSecrets(content)||!Number.isInteger(expectedVersion)||expectedVersion<0||expectedVersion>=2147483646)throw invalid()
    return this.human(agent,async c=>{
      const current=await this.current(c,agent)
      if(current.version!==expectedVersion)throw conflict()
      return this.view(agent,await this.save(c,agent,current,content,'owner edit'))
    })
  }
  async snapshot(lease:ExecutionLease) {
    return new PostgresExecutionStore(this.database,this.scope,this.deviceCredential).withAuthorizedAttempt(lease,(c,context)=>this.snapshotForAttempt(c,context))
  }
  /** Read both prompt snapshots under one authorization and one commit. */
  async runtimeSnapshot(lease:ExecutionLease,includeSpace:boolean) {
    if(includeSpace&&this.deviceCredential)throw new AgentMemoryStoreError(403,'设备空间记忆必须由本机目录授权工具处理。')
    return new PostgresExecutionStore(this.database,this.scope,this.deviceCredential).withAuthorizedAttempt(lease,async(c,context)=>{
      const agentMemory=await this.snapshotForAttempt(c,context)
      const spaceMemory=includeSpace?await new PostgresSpaceMemoryStore(this.database,this.scope).snapshotForAttempt(c,context):undefined
      return {agentMemory,spaceMemory}
    })
  }
  private async snapshotForAttempt(c:PoolClient,context:ExecutionAuthorizationContext) {
    if(context.roomId)return new PostgresRoomAgentMemoryStore(this.database,this.scope).snapshotForAttempt(c,context)
    if(context.agentOwnerUserId!==this.scope.userId)throw new AgentMemoryStoreError(403,'无权读取智能体私人记忆。')
    await this.lock(c,context.agent.id)
    const current=await this.current(c,context.agent.id)
    return {revision:hash(JSON.stringify([current.version,current.content])),prompt:AGENT_MEMORY_INSTRUCTIONS+
      `\nCurrent Agent memory (version ${current.version}, replaces older snapshots):\n<agent_memory>\n${recallMemoryResult(current.content).content.replace(/<\/agent_memory>/gi,'&lt;/agent_memory&gt;')}\n</agent_memory>\n`}
  }
  async invoke(reference:MemoryGrantRef,callId:string,value:unknown,signal?:AbortSignal):Promise<AgentMemoryReceipt> {
    if(!text(callId,256)||!callId.trim())throw invalid()
    try {
      const operation=memoryOperation(value),digest=hash(JSON.stringify(operation))
      if(operation.scope==='space'){
        if(this.deviceCredential)throw new AgentMemoryStoreError(403,'设备空间记忆必须由本机目录授权工具处理。')
        return await new PostgresSpaceMemoryStore(this.database,this.scope).invoke(reference,callId,operation,signal)
      }
      return await new PostgresExecutionStore(this.database,this.scope,this.deviceCredential).withAuthorizedAttempt(reference,async(c,context)=>{
        signal?.throwIfAborted()
        if(context.roomId)return new PostgresRoomAgentMemoryStore(this.database,this.scope).recallForAttempt(c,context,reference,callId,operation,signal)
        if(context.agentOwnerUserId!==this.scope.userId)throw new AgentMemoryStoreError(403,'无权使用智能体私人记忆。')
        await this.lock(c,context.agent.id)
        // Recheck after a competing memory edit may have held the lock.
        const grant=await memoryCall(c,reference,callId,digest)
        if(grant.previous)return grant.previous
        const current=await this.current(c,context.agent.id)
        let receipt:AgentMemoryReceipt
        if(operation.action==='recall')receipt={status:'recalled',scope:'agent',version:current.version,...recallMemoryResult(current.content,operation.query),message:'已读取智能体记忆。'}
        else {
          if(context.environment?.readOnly||!(this.deviceCredential&&context.device?.mode==='device_loop'&&grant.payload.deviceModel)&&(grant.payload.workspace?.access!=='write'||grant.payload.permissionMode==='read-only'))throw new AgentMemoryStoreError(403,'只读任务不能修改智能体记忆。')
          if(operation.expected_version!==undefined&&operation.expected_version!==current.version)throw conflict()
          const content=editMemory(current.content,operation,'run:'+context.jobId),saved=await this.save(c,context.agent.id,current,content,'run:'+context.jobId)
          receipt={status:saved.version===current.version?'unchanged':'saved',scope:'agent',version:saved.version,
            message:operation.action==='forget'?'已删除指定智能体记忆。':'已保存到智能体记忆。'}
        }
        signal?.throwIfAborted()
        await saveMemoryCall(c,this.scope,reference,callId,digest,receipt)
        return receipt
      })
    }catch(error){if(error instanceof MemoryOperationError)throw new AgentMemoryStoreError(error.status as 403|409|422,error.message);if(error instanceof MemoryStoreError)throw new AgentMemoryStoreError(error.statusCode,error.message);throw error}
  }
}
