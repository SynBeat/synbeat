import { createHash, randomUUID } from 'node:crypto'
import { canonicalJson } from '@synbeat/security'
import type { ApprovalRequest, ApprovalService, ApprovalDecision } from '@synbeat/types'
import type { NativeToolApproval } from './nativeToolAuthority.js'

/** Device-owner decisions, never resolved through a room member's Hub approval. */
export class LocalToolApprovals {
  private readonly pending=new Map<string,{request:ApprovalRequest;finish(allowed:boolean):void}>()
  list(){return [...this.pending.values()].map(item=>item.request)}
  decide(id:string,decision:unknown){
    if(decision!=='approved'&&decision!=='rejected')throw new Error('Invalid decision.')
    const item=this.pending.get(id)
    if(!item)throw new Error('Approval has ended.')
    item.finish(decision==='approved');return true
  }
  request(sessionId:string,input:NativeToolApproval,signal:AbortSignal):Promise<boolean>{
    return this.create(sessionId,input,signal).decision
  }
  create(sessionId:string,input:Pick<ApprovalRequest,'toolName'|'toolInput'|'severity'|'summary'>,signal:AbortSignal,timeoutMs=300000){
    signal.throwIfAborted()
    if(this.pending.size>=16)throw new Error('Too many pending approvals.')
    const id=randomUUID(),request:ApprovalRequest={...input,id,sessionId,createdAt:Date.now(),timeoutMs,actionDigest:createHash('sha256').update(`${id}\0${sessionId}\0${input.toolName}\0${canonicalJson(input.toolInput)}`).digest('hex')}
    const decision=new Promise<boolean>(resolve=>{
      const finish=(allowed:boolean)=>{if(!this.pending.delete(id))return;clearTimeout(timer);signal.removeEventListener('abort',abort);resolve(allowed)}
      const abort=()=>finish(false),timer=setTimeout(abort,request.timeoutMs);timer.unref()
      this.pending.set(id,{request,finish});signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort()
    })
    return {request,decision}
  }
  clear(){for(const item of [...this.pending.values()])item.finish(false)}
}

/** Adapts the existing owner-only approvals to an in-process runtime, scoped to one task. */
export class LocalRuntimeApprovals implements ApprovalService {
  private readonly local = new LocalToolApprovals()
  private readonly lifetime = new AbortController()
  private readonly decisions = new Map<string, Promise<ApprovalDecision>>()
  constructor(private readonly sessionId: string,private readonly mode:()=> 'request'|'full'=()=> 'request',private readonly changed?:()=>void) {}
  async createRequest(input: Omit<ApprovalRequest, 'id' | 'createdAt' | 'actionDigest'>) {
    if (input.sessionId !== this.sessionId || this.decisions.size >= 32 || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1) throw new Error('Invalid native approval scope.')
    const created = this.local.create(this.sessionId, structuredClone(input), this.lifetime.signal, Math.min(input.timeoutMs, 300_000))
    this.decisions.set(created.request.id, created.decision.then(allowed => allowed ? 'approved' : 'rejected'))
    // "Allow within scope" approves what the sandbox of the turn already permits. Network
    // access and paths beyond the folder are the owner's own decision each time, so that
    // the promise of that mode holds: folder and sandbox limits still apply.
    const beyondSandbox=created.request.toolName==='codex.network'||created.request.toolName==='codex.permissions'
    if(this.mode()==='full'&&!beyondSandbox)this.local.decide(created.request.id,'approved')
    else this.changed?.()
    void created.decision.then(()=>this.changed?.())
    return structuredClone(created.request)
  }
  async waitForDecision(id: string, timeoutMs = 300_000): Promise<ApprovalDecision> {
    const decision = this.decisions.get(id)
    if (!decision) throw new Error('Approval has ended.')
    const timer = setTimeout(() => { void this.cancelRequest(id) }, Math.max(1, Math.min(timeoutMs, 300_000)))
    timer.unref?.()
    try { return await decision } finally { clearTimeout(timer); this.decisions.delete(id) }
  }
  decide(id: string, digest: string, decision: 'approved' | 'rejected') {
    if (this.lifetime.signal.aborted || !this.local.list().some(item => item.id === id && item.actionDigest === digest)) return false
    return this.local.decide(id, decision)
  }
  async approve(id: string) { const request = this.local.list().find(item => item.id === id); if (request) this.decide(id, request.actionDigest, 'approved') }
  async reject(id: string) { if (this.local.list().some(item => item.id === id)) this.local.decide(id, 'rejected') }
  async cancelRequest(id: string) { await this.reject(id) }
  async getPendingRequests(sessionId: string) { return sessionId === this.sessionId ? structuredClone(this.local.list()) : [] }
  async cancelAllPending(sessionId: string) { if (sessionId === this.sessionId) { this.local.clear(); this.decisions.clear() } }
  revoke() { this.lifetime.abort(); this.local.clear(); this.decisions.clear() }
}
