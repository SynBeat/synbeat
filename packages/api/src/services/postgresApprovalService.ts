import {randomUUID} from 'node:crypto'
import {approvalActionDigest} from '@synbeat/harness'
import {ApprovalStoreError,type PostgresApprovalStore,type ExecutionApprovalView,type ExecutionApprovalRef} from '@synbeat/core/postgres'
import type {ApprovalDecision,ApprovalRequest,ApprovalService} from '@synbeat/types'
import {setTimeout as delay} from 'node:timers/promises'

const requestView=(r:ExecutionApprovalView):ApprovalRequest=>({id:r.id,sessionId:r.session_id,actionDigest:r.action_digest,toolName:r.tool_name,
  toolInput:r.tool_input,severity:r.severity,summary:r.summary,createdAt:r.created_at,timeoutMs:r.timeout_ms})
function jsonInput(input:Record<string,unknown>):Record<string,unknown> {
  let count=0
  const visit=(value:unknown,depth=0):void=> {
    if(++count>10000||depth>50) throw new Error('bound')
    if(value===null||typeof value==='boolean') return
    if(typeof value==='string'&&!value.includes('\0')) return
    if(typeof value==='number'&&Number.isFinite(value)) return
    if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype&&!Array.isArray(value)) throw new Error('json')
    for(const [key,entry] of Object.entries(value)) {if(key.includes('\0')) throw new Error('json');visit(entry,depth+1)}
  }
  try {
    if(!input||Array.isArray(input)||typeof input!=='object') throw new Error('object')
    visit(input);const serialized=JSON.stringify(input)
    if(Buffer.byteLength(serialized)>65536) throw new Error('size')
    return JSON.parse(serialized)
  } catch {throw new ApprovalStoreError(422,'审批工具参数必须是有效且大小受限的 JSON。')}
}
/** One instance per execution attempt. Human decisions use authenticated routes;
 * the runtime receives only this attempt's requests and can never approve itself. */
export class PostgresApprovalService implements ApprovalService {
  private readonly lease:ExecutionApprovalRef
  constructor(private readonly store:PostgresApprovalStore,lease:ExecutionApprovalRef,private readonly sessionId:string,private readonly signal?:AbortSignal) {
    this.lease=Object.freeze({...lease})
  }
  async createRequest(input:Omit<ApprovalRequest,'id'|'createdAt'|'actionDigest'>,runId?:string,reuseNetworkOrigin?:string):Promise<ApprovalRequest> {
    if(input.sessionId!==this.sessionId||runId!==undefined&&runId!==this.lease.jobId||this.signal?.aborted) throw new ApprovalStoreError(409,'审批对应的执行已失效。')
    const value={...input,toolInput:jsonInput(input.toolInput),timeoutMs:input.timeoutMs??300000},id=randomUUID()
    const saved=await this.store.create(this.lease,{...value,id,actionDigest:approvalActionDigest(id,value)},reuseNetworkOrigin)
    return requestView(saved)
  }
  async waitForDecision(id:string,timeoutMs=300000,shared=false):Promise<ApprovalDecision> {
    if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>1800000) throw new ApprovalStoreError(422,'审批等待时间无效。')
    const deadline=performance.now()+timeoutMs
    for(;;) {
      if(this.signal?.aborted) {if(!shared)await this.cancelRequest(id,'execution_aborted');return 'rejected'}
      const state=await this.store.observe(this.lease,id,performance.now()>=deadline)
      if(state==='approved') return 'approved'
      if(state==='rejected'||state==='cancelled') return 'rejected'
      if(state==='timed_out') return 'timeout'
      try {await delay(Math.max(1,Math.min(250,deadline-performance.now())),undefined,{signal:this.signal})}
      catch(error) {if(!this.signal?.aborted) throw error}
    }
  }
  async approve(_id:string,_decidedBy?:string):Promise<void> {throw new ApprovalStoreError(403,'审批必须由已登录的用户决定。')}
  async reject(_id:string,_reason?:string,_decidedBy?:string):Promise<void> {throw new ApprovalStoreError(403,'审批必须由已登录的用户决定。')}
  async cancelRequest(id:string,reason?:string):Promise<void> {await this.store.cancel(this.lease,id,reason)}
  async getPendingRequests(sessionId:string):Promise<ApprovalRequest[]> {
    if(sessionId!==this.sessionId) return []
    return (await this.store.pendingForAttempt(this.lease)).map(requestView)
  }
  async cancelAllPending(sessionId:string):Promise<void> {
    if(sessionId!==this.sessionId) throw new ApprovalStoreError(403,'不能取消其他会话的审批。')
    await this.store.cancel(this.lease,undefined,'execution_closed')
  }
}
