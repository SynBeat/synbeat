import { createHash, randomUUID } from 'node:crypto'
import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { AGENT_MEMORY_INSTRUCTIONS, editMemory, memoryContext, memoryHasSecrets, memoryOperation, MemoryOperationError, recallMemoryResult, type AgentMemoryReceipt } from '@synbeat/types'
import { organizationIdForUser } from '../middleware/auth.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')

export class AgentMemoryService {
  private get db() { return getRawDatabase() }
  view(user: AuthUserRow, agent: string) {
    const owner = this.db.prepare('SELECT created_by FROM agents WHERE organization_id=? AND id=?').get(organizationIdForUser(user), agent) as {created_by:string}|undefined
    if (!owner || owner.created_by !== user.username) throw new HttpError(404, '智能体不存在。')
    const row = this.db.prepare('SELECT content,version,updated_at FROM agent_memories WHERE organization_id=? AND agent_id=?').get(organizationIdForUser(user), agent) as { content: string; version: number; updated_at: string } | undefined
    return { agentId: agent, organizationId: organizationIdForUser(user), content: memoryContext(row?.content || ''), version: row?.version || 0, updatedAt: row?.updated_at || null }
  }
  private save(user: AuthUserRow, agent: string, content: string, version: number, source: string) {
    const now = new Date().toISOString(), org = organizationIdForUser(user)
    this.db.prepare(`INSERT INTO agent_memories(agent_id,organization_id,content,version,updated_by,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET content=excluded.content,version=excluded.version,updated_by=excluded.updated_by,updated_at=excluded.updated_at`).run(agent,org,content,version+1,user.username,now)
    this.db.prepare('INSERT INTO agent_memory_versions(id,organization_id,agent_id,version,content,change_summary,created_by,created_at) VALUES (?,?,?,?,?,?,?,?)').run(randomUUID(),org,agent,version+1,content,source,user.username,now)
    return this.view(user,agent)
  }
  update(user: AuthUserRow, agent: string, value: {content?:unknown;expected_version?:unknown}) {
    if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.content!=='string'||value.content.length>64000||memoryHasSecrets(value.content)||!Number.isSafeInteger(value.expected_version))throw new HttpError(422,'请提供有效的记忆内容和版本；不能保存密钥或密码。')
    return this.db.transaction(()=>{
      const current=this.view(user,agent)
      if(current.version!==value.expected_version)throw new HttpError(409,'记忆已变化，请刷新后重试。')
      return current.content===value.content?current:this.save(user,agent,value.content as string,current.version,'owner edit')
    }).immediate()
  }
  snapshot(user: AuthUserRow, agent: string, sid: string) {
    new PrivateExecutionControlService().session(user,agent,sid)
    const current=this.view(user,agent)
    return {revision:hash(JSON.stringify([current.version,current.content])),prompt:AGENT_MEMORY_INSTRUCTIONS+
      `\nCurrent Agent memory (version ${current.version}):\n<agent_memory>\n${recallMemoryResult(current.content).content.replace(/<\/agent_memory>/gi,'&lt;/agent_memory&gt;')}\n</agent_memory>\n`}
  }
  invoke(user:AuthUserRow,agent:string,sid:string,run:string,callId:string,value:unknown,options:{signal:AbortSignal;deviceLoop?:boolean;validate():{readOnly:boolean}}):AgentMemoryReceipt {
    if(typeof callId!=='string'||!callId.trim()||callId.length>256)throw new HttpError(422,'记忆调用标识无效。')
    try {
      const operation=memoryOperation(value)
      if(operation.scope!=='agent')throw new HttpError(422,'空间记忆必须由当前执行环境处理。')
      const digest=hash(JSON.stringify(operation))
      return this.db.transaction(()=>{
        options.signal.throwIfAborted()
        new PrivateExecutionControlService().session(user,agent,sid)
        const auth=options.validate(),table=options.deviceLoop?'private_execution_tasks':'cloud_tool_tasks'
        if(!this.db.prepare(`SELECT 1 FROM ${table} WHERE id=? AND session_id=? AND organization_id=? AND user_id=? AND agent_id=? AND state='running'`).get(run,sid,organizationIdForUser(user),user.id,agent))throw new HttpError(409,'记忆工具所属任务已结束。')
        const previous=this.db.prepare('SELECT digest,receipt_json FROM agent_memory_calls WHERE run_id=? AND call_id=?').get(run,callId) as {digest:string;receipt_json:string}|undefined
        if(previous){if(previous.digest!==digest)throw new HttpError(409,'记忆调用标识不能改写。');return JSON.parse(previous.receipt_json)}
        const current=this.view(user,agent)
        let receipt:AgentMemoryReceipt
        if(operation.action==='recall')receipt={status:'recalled',scope:'agent',version:current.version,...recallMemoryResult(current.content,operation.query),message:'已读取智能体记忆。'}
        else {
          if(auth.readOnly)throw new HttpError(403,'只读任务不能修改记忆。')
          if(operation.expected_version!==undefined&&operation.expected_version!==current.version)throw new HttpError(409,'记忆已变化，请重新 recall。')
          const next=editMemory(current.content,operation,`run:${run}`)
          if(next.length>64000)throw new HttpError(422,'智能体记忆已满，请先精简。')
          const saved=next===current.content?current:this.save(user,agent,next,current.version,`run:${run}`)
          receipt={status:next===current.content?'unchanged':'saved',scope:'agent',version:saved.version,message:operation.action==='forget'?'已删除指定智能体记忆。':'已保存到智能体记忆。'}
        }
        options.signal.throwIfAborted()
        this.db.prepare('INSERT INTO agent_memory_calls VALUES (?,?,?,?)').run(run,callId,digest,JSON.stringify(receipt))
        return receipt
      }).immediate()
    }catch(error){if(error instanceof MemoryOperationError)throw new HttpError(error.status,error.message);throw error}
  }
}
