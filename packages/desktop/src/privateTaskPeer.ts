import { randomUUID } from 'node:crypto'
import type { ExecutionNodeRegistration, PrivateTask, PrivateTaskDelivery, PrivateTaskPoll, PrivateTaskSnapshot } from '@synbeat/types'
import { deviceWorkspaceGrantId, PRIVATE_TASK_TERMINAL, recordPrivateTaskEvent } from '@synbeat/types'
import { LocalDataError, PrivateStore } from './privateStore.js'

const terminal=(state:string)=>(PRIVATE_TASK_TERMINAL as readonly string[]).includes(state)
type Active={task:PrivateTask;leaseUntil:number;done:Promise<void>;snapshot:PrivateTaskSnapshot;commands:Promise<void>;stopping:boolean}
export interface PrivateTaskPeer {
  connected(registration:ExecutionNodeRegistration,send:(suffix:string,body:unknown)=>Promise<any>):void
  pollInput():PrivateTaskPoll
  accept(deliveries:PrivateTaskDelivery[]):void
  close():Promise<void>
}
/** Device consent and receipts are kept outside every tool workspace. */
export class DesktopPrivateTaskPeer implements PrivateTaskPeer {
  private registration?:ExecutionNodeRegistration
  private send?:(suffix:string,body:unknown)=>Promise<any>
  private readonly active=new Map<string,Active>()
  private readonly preparing = new Map<string, PrivateTaskDelivery>()
  private timer?:ReturnType<typeof setInterval>
  private reporting?:Promise<void>
  private readonly retry=new Map<string,{at:number;failures:number}>()
  private closing=false
  private closed?:Promise<void>
  constructor(private readonly store:PrivateStore,private readonly deviceId:string,private readonly input:{
    execute(task:PrivateTask,validate:()=>Promise<void>):Promise<Response>
    prepareGrant?(task:PrivateTask):Promise<void>
    selectGrantWorkspace?(task:PrivateTask):void
    validateGrant?(task:PrivateTask):void
    cancel(task:PrivateTask):Promise<void>
    steer?(task:PrivateTask,message:string,requestId?:string):Promise<void>
    approvals(task:PrivateTask):Array<Record<string,unknown>>
    decide(task:PrivateTask,id:string,decision:'approved'|'rejected',actionDigest:string):void
    busyAgents():string[]
  }){}
  connected(registration:ExecutionNodeRegistration,send:(suffix:string,body:unknown)=>Promise<any>){
    if(this.timer)clearInterval(this.timer)
    this.registration=registration;this.send=send
    this.timer=setInterval(()=>{void this.flush().catch(()=>undefined)},1200);this.timer.unref?.()
    void this.flush().catch(()=>undefined)
  }
  ready(){return Boolean(this.registration&&!this.closing)}
  async followup(task:PrivateTask,body:unknown){
    if(!this.send||!this.ready())throw new LocalDataError(503,'Hub 跟进服务尚未连接。')
    return this.send('/private-tasks/'+encodeURIComponent(task.id)+'/followup',body)
  }
  async schedule(task:PrivateTask,body:unknown){
    if(!this.send||!this.ready())throw new LocalDataError(503,'Hub 定时服务尚未连接。')
    return this.send('/private-tasks/'+encodeURIComponent(task.id)+'/schedule',body)
  }
  async memory(task:PrivateTask,body:unknown){
    if(!this.send||!this.ready())throw new LocalDataError(503,'Hub 记忆服务尚未连接。')
    return this.send('/private-tasks/'+encodeURIComponent(task.id)+'/memory',body)
  }
  localStatus(agentId:string,sid:string){
    const session=this.store.session(agentId,sid),consent=this.store.remoteConsent(sid)
    return {ready:this.ready(),enabled:Boolean(consent?.enabled&&consent.node_id===this.registration?.nodeId&&consent.workspace_id===session.workspace_id)}
  }
  async allow(agentId:string,sid:string,enabled:boolean){
    if(!this.registration||!this.send||this.closing)throw new LocalDataError(503,'本机执行环境正在连接，请稍后重试。')
    const session=this.store.session(agentId,sid),consentId=randomUUID()
    const name=this.store.workspaceChoices(agentId,sid).items.find(item=>item.id===session.workspace_id)?.name||'本机工作空间'
    // Disable locally first. A rejected/lost Hub acknowledgement cannot grant execution.
    this.store.setRemoteConsent(agentId,sid,this.registration.nodeId,false,consentId)
    for(const active of this.active.values())if(active.task.session_id===sid)void this.stop(active)
    const result=await this.send('/private-bindings',{agent_id:agentId,session_id:sid,enabled,consent_id:consentId,workspace_ref:session.workspace_id,workspace_name:name})
    if(this.closing)throw new LocalDataError(401,'请重新登录。')
    if(enabled)this.store.setRemoteConsent(agentId,sid,this.registration.nodeId,true,consentId)
    return result
  }
  pollInput():PrivateTaskPoll {
    return {version:1,active:[...this.active.values()].map(a=>({id:a.task.id,cursor:this.store.remoteReceipt(a.task.id)?.cursor||0})),busy_agents:this.input.busyAgents()}
  }
  accept(deliveries:PrivateTaskDelivery[]){
    if(this.closing)return
    const incoming=new Map(deliveries.map(d=>[d.task.id,d]))
    for (const id of this.preparing.keys()) {
      const delivery = incoming.get(id)
      if (!delivery || terminal(delivery.task.state)) this.preparing.delete(id)
      else this.preparing.set(id, delivery)
    }
    for(const active of this.active.values()){
      const item=incoming.get(active.task.id)
      if(!item||terminal(item.task.state)){void this.stop(active);continue}
      active.leaseUntil=Date.parse(item.lease_until)
      this.commands(active,item)
    }
    for(const item of deliveries){
      if(terminal(item.task.state)||this.active.has(item.task.id))continue
      const old=this.store.remoteReceipt(item.task.id)
      if(old){void this.flush().catch(()=>undefined);continue}
      if (deviceWorkspaceGrantId(item.task.consent_id)) {
        if (!this.preparing.has(item.task.id)) void this.prepare(item)
      } else this.start(item)
    }
  }
  private async prepare(item: PrivateTaskDelivery) {
    const task = item.task, registration = this.registration
    this.preparing.set(task.id, item)
    try {
      if (!this.input.prepareGrant || task.node_id !== registration?.nodeId) throw new Error('工作空间授权不可用。')
      await this.input.prepareGrant(task)
      const current = this.preparing.get(task.id)
      if (current && !this.closing && this.registration === registration && Date.parse(current.lease_until) > Date.now() && current.task.state === 'running') {
        this.input.selectGrantWorkspace?.(task)
        this.start(current)
      }
    } catch {
      if (!this.closing && this.registration === registration && this.preparing.has(task.id)) this.reject(task)
    } finally { this.preparing.delete(task.id) }
  }
  private reject(task: PrivateTask) {
    void this.send?.('/private-tasks/'+encodeURIComponent(task.id)+'/report',{revision:1,snapshot:{phase:'interrupted',output:'',approvals:[]},failure:true}).catch(()=>undefined)
  }
  private start(item: PrivateTaskDelivery) {
    try { if (!this.store.claimRemoteTask(item.task)) return }
    catch { this.reject(item.task); return }
    const active: Active = {task:item.task,leaseUntil:Date.parse(item.lease_until),done:Promise.resolve(),snapshot:{phase:'preparing',output:'',approvals:[]},commands:Promise.resolve(),stopping:false}
    this.active.set(item.task.id, active)
    active.done = this.execute(active).finally(() => { if (this.active.get(item.task.id) === active) this.active.delete(item.task.id) })
    this.commands(active, item)
  }
  private commands(active:Active,delivery:PrivateTaskDelivery){
    active.commands=active.commands.then(async()=>{
      for(const item of delivery.commands){
        if(item.sequence<=(this.store.remoteReceipt(active.task.id)?.cursor||0))continue
        try{
          if(item.command.type==='cancel')await this.stop(active)
          else if(item.command.type==='steer'){if(!this.input.steer)throw new Error('此设备版本不支持插话，请升级 App。');await this.input.steer(active.task,item.command.message,item.request_id)}
          else this.input.decide(active.task,item.command.id,item.command.decision,item.command.action_digest)
        }catch(error){
          if(item.command.type==='steer'){
            const id=`steer:${item.request_id||item.sequence}`
            recordPrivateTaskEvent(active.snapshot,'tool_call',{toolCallId:id,toolName:'steer',arguments:JSON.stringify({message:item.command.message})})
            recordPrivateTaskEvent(active.snapshot,'tool_result',{toolCallId:id,toolName:'steer',isError:true,content:`插话未确认送达，请检查当前工具授权和运行状态后重新发送。${error instanceof Error?error.message:''}`})
            this.store.saveRemoteSnapshot(active.task.id,active.snapshot)
          }
        }
        this.store.remoteCursor(active.task.id,item.sequence)
      }
    }).catch(()=>undefined)
  }
  private async stop(active:Active){
    if(active.stopping)return
    active.stopping=true
    await this.input.cancel(active.task).catch(()=>undefined)
  }
  private async validate(active:Active){
    if(this.closing||active.stopping||!this.registration||active.task.node_id!==this.registration.nodeId||!Number.isFinite(active.leaseUntil)||Date.now()>=active.leaseUntil)throw new LocalDataError(409,'远程任务连接已失效。')
    const c=this.store.remoteConsent(active.task.session_id),session=this.store.session(active.task.agent_id,active.task.session_id)
    if (deviceWorkspaceGrantId(active.task.consent_id)) {
      if (this.input.validateGrant && session.workspace_id === active.task.workspace_ref) {
        this.input.validateGrant(active.task)
        return
      }
      throw new LocalDataError(403, '本机工作空间授权已变化。')
    }
    if(!c?.enabled||c.consent_id!==active.task.consent_id||c.node_id!==this.registration.nodeId||c.workspace_id!==active.task.workspace_ref||session.workspace_id!==c.workspace_id)throw new LocalDataError(403,'本机会话未授权此任务或工作空间已变化。')
  }
  private approvalSnapshot(active:Active){
    const text=(v:unknown)=>typeof v==='string'?v:JSON.stringify(v??'')
    const approvals=this.input.approvals(active.task).slice(0,32)
    if(this.store.hubConversation(active.task.session_id)?.kind==='hub-device'){
      if(approvals.length)active.snapshot.phase='waiting-local-approval'
      else if(active.snapshot.phase==='waiting-local-approval')active.snapshot.phase='working'
      return []
    }
    if(approvals.some(a=>[a.tool_name,a.tool_input,a.summary,a.severity].some(v=>text(v).length>8000)))active.snapshot.phase='waiting-local-approval'
    return approvals.filter(a=>typeof a.action_digest==='string'&&a.action_digest.length>0&&a.action_digest.length<=256&&[a.tool_name,a.tool_input,a.summary,a.severity].every(v=>text(v).length<=8000)).map(a=>({id:String(a.id),action_digest:text(a.action_digest),tool_name:text(a.tool_name).slice(0,8000),tool_input:text(a.tool_input).slice(0,8000),summary:text(a.summary).slice(0,8000),severity:text(a.severity).slice(0,8000),created_at:Number(a.created_at),timeout_ms:Number(a.timeout_ms)}))
  }
  private async execute(active:Active){
    let failure=''
    const watch=setInterval(()=>{void this.validate(active).catch(()=>this.stop(active));active.snapshot.approvals=this.approvalSnapshot(active);this.store.saveRemoteSnapshot(active.task.id,active.snapshot)},500);watch.unref?.()
    try{
      await this.validate(active)
      const response=await this.input.execute(active.task,()=>this.validate(active))
      if(!response.ok||!response.body)throw new LocalDataError(response.status,'本机未能开始任务。')
      const reader=response.body.getReader(),decoder=new TextDecoder()
      let carry=''
      try{while(true){
        const next=await reader.read();if(next.done)break
        carry+=decoder.decode(next.value,{stream:true})
        if(carry.length>4*1024*1024)throw new Error('Invalid task stream')
        const frames=carry.split(/\r?\n\r?\n/);carry=frames.pop()||''
        for(const frame of frames){
          const type=frame.split('\n').find(l=>l.startsWith('event:'))?.slice(6).trim()
          const raw=frame.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trim()).join('\n')
          if(!raw)continue
          const data=JSON.parse(raw)
          if(data.run_id&&data.run_id!==active.task.id)throw new Error('Task identity mismatch')
          recordPrivateTaskEvent(active.snapshot,type||'',data)
          if(type==='model_retry'&&data.state==='retrying'&&Number(data.discardTextChars)>0)active.snapshot.output=active.snapshot.output.slice(0,-Number(data.discardTextChars))
          if(type==='run.completed'&&typeof data.finalText==='string')active.snapshot.output=data.finalText.slice(-32768)
          if(type==='text_delta')active.snapshot.output=(active.snapshot.output+String(data.delta||'')).slice(-32768)
          if(type==='run.progress')active.snapshot.phase=String(data.phase||'working').slice(0,80)
          if(type==='tool_call')active.snapshot.phase='working'
          if(type==='run.failed'||type==='run.cancelled')active.snapshot.phase=type.slice(4)
          if(type==='run.completed')active.snapshot.phase='completed'
        }
      }}finally{reader.releaseLock()}
    }catch{failure='本机未能完成任务，请检查执行状态；不会自动重放。';active.snapshot.phase='interrupted';await this.stop(active)}
    finally{
      clearInterval(watch);active.snapshot.approvals=[]
      this.store.saveRemoteSnapshot(active.task.id,active.snapshot)
      this.store.finishRemoteTask(active.task.id,failure)
      void this.flush().catch(()=>undefined)
    }
  }
  private flush():Promise<void>{
    if(this.reporting)return this.reporting
    if(!this.send)return Promise.resolve()
    const job=this.reportAll();this.reporting=job
    void job.finally(()=>{if(this.reporting===job)this.reporting=undefined}).catch(()=>undefined)
    return job
  }
  private async reportAll(){
    for(const receipt of this.store.remotePendingReports()){
      if((this.retry.get(receipt.id)?.at||0)>Date.now())continue
      const task=JSON.parse(receipt.task_json) as PrivateTask
      try{
      const run=receipt.finished?this.store.runs(task.agent_id,task.session_id).find(r=>r.run_id===task.id):undefined
      const history=run?this.store.conversationUpload(task.agent_id,task.session_id,this.deviceId,task.id):undefined
        const ack=await this.send!('/private-tasks/'+encodeURIComponent(task.id)+'/report',{revision:receipt.revision,snapshot:JSON.parse(receipt.snapshot_json),...(history?{history}:receipt.finished?{failure:true}:{})})
        if(ack.ack!==receipt.revision)throw new Error('Task acknowledgement mismatch')
        if(ack.history?.synced===true&&ack.history.session_id===task.session_id&&ack.history.run_id===task.id&&Number.isSafeInteger(ack.history.history_order)&&ack.history.history_order>0)this.store.conversationSynced(task.session_id,task.id,ack.history.history_order)
        this.store.ackRemoteReport(task.id,receipt.revision,Boolean(receipt.finished&&terminal(ack.state)),ack.followup_visible)
        this.retry.delete(task.id)
      }catch(error){
        const failures=(this.retry.get(task.id)?.failures||0)+1;this.retry.set(task.id,{failures,at:Date.now()+Math.min(30000,1000*2**Math.min(failures,5))})
        if(error instanceof LocalDataError&&[404,410].includes(error.status))this.store.ackRemoteReport(task.id,receipt.revision,Boolean(receipt.finished))
      }
    }
  }
  close():Promise<void>{return this.closed??=this.shutdown()}
  private async shutdown(){
    this.closing=true;if(this.timer)clearInterval(this.timer)
    const active=[...this.active.values()];await Promise.allSettled(active.map(a=>this.stop(a)))
    await Promise.allSettled(active.map(a=>a.done));await Promise.allSettled(active.map(a=>a.commands));await this.reporting?.catch(()=>undefined)
  }
}
