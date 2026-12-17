import {ToolChannelQueue} from './grantRenewal.js'
import {createHash} from 'node:crypto'
import {PostgresToolOpeningFailed} from './postgresToolOpening.js'
import {canonicalJson,encodeRunGrantCapability,toolEnvironmentBoundary} from '@synbeat/security'
import {PostgresEnvironmentStore,ExecutionStoreError,EnvironmentStoreError,type PostgresDatabase,type EnvironmentReservation,type EnvironmentAuthorization,type EnvironmentReceipt,type PostgresExecutionMaintenance} from '@synbeat/core/postgres'
import type {PostgresExecutionAuthorizationService} from './postgresExecutionAuthorization.js'
import type {PostgresToolAuthorizationService} from './postgresToolAuthorization.js'
import type {SandboxInstanceRef} from './sandboxOrchestratorService.js'
import type {SandboxOrchestrator} from './sandboxExecutionManager.js'
import {SandboxProviderTimeout,SandboxPreflightFailed,validateSandboxLaunchSpec,type SandboxProvider,type SandboxLaunchSpec,type SandboxHandle,type SandboxExit,type SandboxProtocolChannel,type SandboxToolChannel,type SandboxToolRun} from '../worker/sandboxProvider.js'

interface Entry {
  reservation:EnvironmentReservation;store:PostgresEnvironmentStore;ref:EnvironmentAuthorization;spec:SandboxLaunchSpec;
  handle?:SandboxHandle;backend?:string;monitor?:Promise<SandboxExit>;cleanup?:Promise<void>;timer?:ReturnType<typeof setTimeout>;
  cancelled:boolean;cleaned:boolean;lastHeartbeat:number;heartbeating?:Promise<boolean>;
  idle:boolean;generation:number;boundary:string;mutating?:Promise<void>;watch?:ReturnType<typeof setInterval>;watching?:Promise<void>;
  toolChannel?:SandboxToolChannel;toolServed?:string;creationRejected?:boolean
}
function boundaryHash(spec:SandboxLaunchSpec,agentVersion:number):string {
  const {runId:_run,attempt:_attempt,issuedAt:_issued,expiresAt:_expires,policyDecisionId:_decision,...boundary}=spec.grant.payload
  return createHash('sha256').update(canonicalJson({boundary:spec.grant.payload.toolExecution?toolEnvironmentBoundary(spec.grant.payload):boundary,agentVersion,image:spec.image,workspaceSource:spec.workspaceSource,
    teamWorkspaceSource:spec.teamWorkspaceSource,workInputSource:spec.workInputSource,skillSources:spec.skillSources})).digest('hex')
}
/** Actual provider boundary backed by PostgreSQL. The stable providerKey must
 * identify this backend/node, not just its technology (for example 'docker'). */
export class PostgresSandboxOrchestrator implements SandboxOrchestrator {
  private readonly entries=new Map<string,Entry>()
  private readonly completed=new Map<string,{exit?:SandboxExit;error?:Error}>()
  private readonly timeoutMs:number
  private readonly env:NodeJS.ProcessEnv
  private toolAcquisitions:Promise<void>=Promise.resolve()
  constructor(private readonly database:PostgresDatabase,private readonly authorization:Pick<PostgresExecutionAuthorizationService,'checkActive'>,
    private readonly provider:SandboxProvider,private readonly options:{providerKey:string;workerId:string;operationTimeoutMs?:number;env?:NodeJS.ProcessEnv;toolAuthorization?:Pick<PostgresToolAuthorizationService,'checkActive'>}) {
    if(!options.providerKey?.trim()||options.providerKey.length>200||!options.workerId?.trim()||options.workerId.length>200) throw new Error('Stable provider key and worker identity are required.')
    this.timeoutMs=options.operationTimeoutMs??30000;this.env=options.env??process.env
    if(!Number.isInteger(this.timeoutMs)||this.timeoutMs<1||this.timeoutMs>120000) throw new Error('Invalid provider operation timeout.')
  }
  private authorize(spec:SandboxLaunchSpec) {
    const authority=spec.grant.payload.toolExecution?this.options.toolAuthorization:this.authorization
    if(!authority) throw new Error('PostgreSQL tools authorization is not configured.')
    return authority.checkActive(encodeRunGrantCapability(spec.grant))
  }
  private async bounded<T>(operation:Promise<T>):Promise<T> {
    let timer:ReturnType<typeof setTimeout>|undefined
    try {return await Promise.race([operation,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new SandboxProviderTimeout()),this.timeoutMs)})])}
    finally {if(timer) clearTimeout(timer)}
  }
  private remember(id:string,value:{exit?:SandboxExit;error?:Error}) {
    this.completed.set(id,value);this.entries.delete(id)
    if(this.completed.size>256) this.completed.delete(this.completed.keys().next().value!)
  }
  private clearTimers(entry:Entry) {
    if(entry.timer) clearTimeout(entry.timer)
    if(entry.watch) clearInterval(entry.watch)
  }
  private expireAt(entry:Entry,expiresAt:string) {
    if(entry.timer) clearTimeout(entry.timer)
    const generation=entry.generation
    entry.timer=setTimeout(()=> {
      if(generation===entry.generation) void this.cleanup(entry,'expired').catch(()=>undefined)
    },Math.max(1,Date.parse(expiresAt)-Date.now()))
    entry.timer.unref?.()
  }
  async launch(original:SandboxLaunchSpec):Promise<SandboxInstanceRef> {
    const spec=structuredClone(original);validateSandboxLaunchSpec(spec,this.env)
    const {context}=await this.authorize(spec).catch(error=>{throw new PostgresToolOpeningFailed(error)})
    const ref:EnvironmentAuthorization={jobId:context.jobId,attempt:context.attempt,grantDigest:spec.grant.payloadDigest,purpose:spec.grant.payload.toolExecution?'tools':'runtime'}
    const store=new PostgresEnvironmentStore(this.database,{organizationId:context.organizationId,userId:context.userId})
    const boundary=boundaryHash(spec,context.agent.version)
    const reservation=await store.reserve(ref,{providerKind:this.provider.kind,providerKey:this.options.providerKey,workerId:this.options.workerId,
      image:spec.image,boundaryHash:boundary}).catch(error=>{
        // Domain rejections occur before commit; an ambiguous SQL/network
        // failure must still keep the attempt fenced for durable recovery.
        if(error instanceof ExecutionStoreError||error instanceof EnvironmentStoreError) throw new PostgresToolOpeningFailed(error)
        throw error
      })
    const entry:Entry={reservation,store,ref,spec,cancelled:false,cleaned:false,lastHeartbeat:0,idle:false,generation:0,boundary}
    this.entries.set(reservation.id,entry)
    try {await store.activate(ref,reservation,'starting')}
    catch(error) {
      // No provider call is issued if the durable start transition is uncertain.
      await store.transition(reservation,'destroyed',{reason:'activation_failed'})
      this.entries.delete(reservation.id);throw new PostgresToolOpeningFailed(error)
    }
    this.expireAt(entry,reservation.expiresAt)
    let confirmedBackend:string|undefined
    const pending=Promise.resolve().then(()=>this.provider.launch(reservation.id,spec,async (backend,complete)=>{
      entry.backend=backend
      await store.transition(reservation,complete?'created':'observed',{backendRef:backend})
      if(complete) confirmedBackend=backend
      if(entry.cancelled) throw new Error('Sandbox launch was cancelled.')
    })).catch(error=>{
      if(error instanceof SandboxPreflightFailed) entry.creationRejected=true
      throw error
    })
    // A timeout cannot cancel a provider create. A late handle is destroyed; it
    // is never attached to a new attempt or allowed to submit work.
    void pending.then(async handle=> {
      if(entry.cancelled) {
        entry.handle=handle;entry.backend=handle.backendRef
        try {await this.cleanup(entry,'late_launch_cleanup')}
        catch {
          // Recovery may already own the SQL receipt. Stop this exact late
          // handle even if the old worker can no longer release its fences.
          await entry.store.transition(reservation,'created',{backendRef:handle.backendRef}).catch(()=>undefined)
          await this.bounded(this.provider.cancel(handle.backendRef)).catch(()=>undefined)
          await this.bounded(this.provider.destroy(handle.backendRef))
          await entry.store.transition(reservation,'destroyed',{reason:'late_launch_cleanup'}).catch(()=>undefined)
        }
        this.remember(reservation.id,{error:new Error('Sandbox launch was cancelled.')})
      }
    },async()=>{
      if(entry.cancelled&&entry.creationRejected) {
        await entry.cleanup?.catch(()=>undefined)
        await this.cleanup(entry,'preflight_failed')
        this.remember(reservation.id,{error:new Error('Sandbox preflight failed.')})
      }
    }).catch(()=>{})
    try {
      entry.handle=await this.bounded(pending)
      entry.backend=entry.handle.backendRef
      if(!entry.backend?.trim()) throw new Error('Sandbox provider returned an empty backend reference.')
      if(confirmedBackend!==entry.backend) await store.transition(reservation,'created',{backendRef:entry.backend})
      if(entry.cancelled) throw new Error('Sandbox launch was cancelled.')
      await store.activate(ref,reservation,'running')
      entry.monitor=(async()=> {
        let exit:SandboxExit
        try {exit=await entry.handle!.wait()} catch {exit={exitCode:1,failureCode:'provider_wait_failed'}}
        try {await this.cleanup(entry,exit.exitCode===0?'process_exited':'process_failed');this.remember(reservation.id,{exit});return exit}
        catch(error) {this.remember(reservation.id,{error:error instanceof Error?error:new Error('Sandbox cleanup failed.')});throw error}
      })()
      void entry.monitor.catch(()=>{})
      return {id:reservation.id,runId:context.jobId,attempt:context.attempt,provider:this.provider.kind,backendRef:entry.backend,state:'running'}
    } catch(error) {
      if(error instanceof SandboxProviderTimeout) console.warn('[sandbox-launch-timeout]',{jobId:context.jobId,attempt:context.attempt,resource:confirmedBackend?'complete':entry.backend?'observed':'none'})
      entry.cancelled=true
      await this.cleanup(entry,'launch_failed').catch(()=>undefined)
      if(entry.cleaned) {this.remember(reservation.id,{error:new Error('Sandbox launch failed.')});throw new PostgresToolOpeningFailed(error)}
      throw error
    }
  }
  private async cleanup(entry:Entry,reason:string):Promise<void> {
    if(entry.cleaned) return
    if(entry.cleanup) return entry.cleanup
    entry.cancelled=true
    this.clearTimers(entry)
    const work=(async()=> {
      // A reuse transaction may already have rotated the receipt. Cleanup must
      // wait for its outcome before using the current owner capability.
      await entry.mutating?.catch(()=>undefined)
      try {
        await entry.store.transition(entry.reservation,'stopping',{reason})
        if(entry.creationRejected) {
          await entry.store.transition(entry.reservation,'creation_rejected',{reason:'preflight_failed'})
          entry.cleaned=true
          return
        }
        if(entry.toolChannel) await this.bounded(entry.toolChannel.close()).catch(()=>undefined)
        const observed=entry.handle?{backendRef:entry.handle.backendRef,creationComplete:true}
          :this.provider.recoveryLookup?await this.bounded(this.provider.recoveryLookup(entry.reservation.id,entry.backend))
          :{backendRef:await this.bounded(this.provider.lookup(entry.reservation.id)),creationComplete:false}
        const backend=observed.backendRef
        if(!backend) throw new Error('Sandbox creation remains unconfirmed; workspace remains fenced.')
        entry.backend=backend
        await entry.store.transition(entry.reservation,observed.creationComplete?'created':'observed',{backendRef:backend})
        await this.bounded(this.provider.cancel(backend)).catch(()=>undefined)
        await this.bounded(this.provider.destroy(backend))
        if(!observed.creationComplete) throw new Error('Sandbox creation remains unconfirmed; workspace remains fenced.')
        await entry.store.transition(entry.reservation,'destroyed',{reason})
        entry.cleaned=true
      } catch(error) {
        await entry.store.transition(entry.reservation,'orphaned',{reason:'cleanup_unconfirmed'}).catch(()=>undefined)
        throw error
      }
    })()
    entry.cleanup=work
    try {await work} finally {if(!entry.cleaned) entry.cleanup=undefined}
  }
  async connect(id:string):Promise<SandboxProtocolChannel> {
    const entry=this.entries.get(id)
    if(!entry?.handle||!await this.heartbeat(id)) throw new Error('Sandbox is not active in this worker.')
    return this.bounded(entry.handle.connect())
  }
  async waitForExit(id:string):Promise<SandboxExit> {
    const entry=this.entries.get(id)
    if(entry?.monitor) return entry.monitor
    const finished=this.completed.get(id)
    if(finished?.exit) return finished.exit
    throw finished?.error??new Error('Sandbox is not owned by this worker.')
  }
  async heartbeat(id:string):Promise<boolean> {
    const entry=this.entries.get(id)
    if(!entry||entry.cancelled||entry.cleaned) return false
    if(entry.mutating) {await entry.mutating.catch(()=>undefined);return !entry.cancelled&&!entry.cleaned}
    if(entry.idle) return true
    if(Date.now()-entry.lastHeartbeat<1000) return true
    if(entry.heartbeating) return entry.heartbeating
    const generation=entry.generation
    const work=entry.store.activate(entry.ref,entry.reservation,'heartbeat').then(()=>{
      if(generation===entry.generation) entry.lastHeartbeat=Date.now()
      return !entry.cancelled&&!entry.cleaned
    },async()=> {
      if(generation!==entry.generation) return !entry.cancelled&&!entry.cleaned
      await this.cleanup(entry,'authorization_ended').catch(()=>undefined);return false
    })
    entry.heartbeating=work
    try {return await work} finally {if(entry.heartbeating===work) entry.heartbeating=undefined}
  }
  async setAwaitingApproval(id:string,awaiting:boolean):Promise<boolean> {
    const entry=this.entries.get(id)
    if(!entry||entry.cancelled||entry.cleaned||entry.idle||entry.mutating) return false
    const generation=entry.generation
    try {await entry.store.activate(entry.ref,entry.reservation,awaiting?'awaiting_approval':'approval_finished');return generation===entry.generation&&!entry.cancelled}
    catch {if(generation===entry.generation) await this.cleanup(entry,'authorization_ended').catch(()=>undefined);return false}
  }
  async idle(id:string,expiresAt:string,_retainLease?:boolean):Promise<void> {
    const entry=this.entries.get(id)
    if(!entry||entry.cancelled||entry.cleaned||entry.idle||entry.mutating) throw new Error('Sandbox is not active in this worker.')
    const generation=++entry.generation
    this.clearTimers(entry);entry.heartbeating=undefined
    const work=(async()=> {
      entry.reservation.expiresAt=await entry.store.idle(entry.ref,entry.reservation,expiresAt)
      entry.idle=true
    })()
    entry.mutating=work
    try {await work}
    catch(error) {entry.mutating=undefined;await this.cleanup(entry,'idle_failed').catch(()=>undefined);throw error}
    finally {if(entry.mutating===work) entry.mutating=undefined}
    if(entry.cancelled) throw new Error('Sandbox was cancelled while becoming idle.')
    this.expireAt(entry,entry.reservation.expiresAt)
    entry.watch=setInterval(()=> {
      if(entry.cancelled||entry.cleaned||generation!==entry.generation||entry.watching) return
      const watch=entry.store.keepIdle(entry.ref,entry.reservation).catch(async()=> {
        if(generation===entry.generation) await this.cleanup(entry,'idle_authorization_ended').catch(()=>undefined)
      })
      entry.watching=watch
      void watch.finally(()=>{if(entry.watching===watch) entry.watching=undefined})
    },2000)
    entry.watch.unref?.()
  }
  async reuse(id:string,original:SandboxLaunchSpec):Promise<SandboxInstanceRef> {
    const spec=structuredClone(original);validateSandboxLaunchSpec(spec,this.env)
    const {context}=await this.authorize(spec)
    const entry=this.entries.get(id)
    if(!entry?.handle||entry.cancelled||entry.cleaned||!entry.idle||entry.mutating) throw new Error('Sandbox environment is no longer reusable.')
    const ref:EnvironmentAuthorization={jobId:context.jobId,attempt:context.attempt,grantDigest:spec.grant.payloadDigest,purpose:spec.grant.payload.toolExecution?'tools':'runtime'}
    const store=new PostgresEnvironmentStore(this.database,{organizationId:context.organizationId,userId:context.userId})
    ++entry.generation;this.clearTimers(entry);entry.heartbeating=undefined;entry.watching=undefined
    const work=(async()=> {
      const reused=await store.reuse(ref,entry.reservation,boundaryHash(spec,context.agent.version))
      entry.reservation={...entry.reservation,token:reused.token,jobId:ref.jobId,attempt:ref.attempt,expiresAt:reused.expiresAt}
      entry.store=store;entry.ref=ref;entry.spec=spec;entry.backend=reused.backendRef;entry.idle=false;entry.lastHeartbeat=0
      await this.provider.prepareTeamWorkspace?.(spec)
    })()
    entry.mutating=work
    try {await work}
    catch(error) {entry.mutating=undefined;await this.cleanup(entry,'reuse_failed').catch(()=>undefined);throw error}
    finally {if(entry.mutating===work) entry.mutating=undefined}
    if(entry.cancelled) throw new Error('Sandbox reuse was cancelled.')
    this.expireAt(entry,entry.reservation.expiresAt)
    return {id,runId:ref.jobId,attempt:ref.attempt,provider:this.provider.kind,backendRef:entry.backend!,state:'running'}
  }
  /** One local acquisition queue; SQL fences still arbitrate all workers. */
  async acquireTools(original:SandboxLaunchSpec,options:{idleMs?:number;capacity?:number}={}):Promise<{instance:SandboxInstanceRef;channel:SandboxToolRun}> {
    const spec=structuredClone(original),capacity=options.capacity??4,idleMs=options.idleMs??600000
    if(!spec.grant.payload.toolExecution||!Number.isInteger(capacity)||capacity<1||capacity>32||!Number.isInteger(idleMs)||idleMs<1||idleMs>1800000) throw new Error('Invalid tool environment options.')
    const acquire=async()=> {
      validateSandboxLaunchSpec(spec,this.env)
      const {context}=await this.authorize(spec).catch(error=>{throw new PostgresToolOpeningFailed(error)}),boundary=boundaryHash(spec,context.agent.version),g=spec.grant.payload
      const same=(entry:Entry)=>{const old=entry.spec.grant.payload;return old.organizationId===g.organizationId&&old.workspaceId===g.workspaceId&&old.agentId===g.agentId&&old.systemSessionId===g.systemSessionId}
      const live=()=>[...this.entries.values()].filter(e=>e.ref.purpose==='tools'&&!e.cancelled&&!e.cleaned)
      const discardIdle=async(entry:Entry,reason:string)=>{
        // A predecessor may still need recovery. This attempt has not yet
        // acquired a receipt or dispatched a tool, so it can fail separately.
        try {await this.cancel(entry.reservation.id,reason)}
        catch(error) {throw new PostgresToolOpeningFailed(error)}
      }
      let selected:Entry|undefined
      for(const entry of live()) {
        if(same(entry)&&!entry.idle) throw new Error('Tool environment already has an active execution.')
        if(!entry.idle) continue
        if(same(entry)&&entry.boundary===boundary&&Date.parse(entry.reservation.expiresAt)>Date.now()) selected=entry
        else {
          const old=entry.spec.grant.payload,writes=(p:typeof g)=>!p.teamWorkspace&&p.workspace.access==='write'
          if(same(entry)||old.organizationId===g.organizationId&&old.workspaceId===g.workspaceId&&(writes(old)||writes(g))) await discardIdle(entry,'idle_tools_replaced')
        }
      }
      if(!selected&&live().length>=capacity) {
        const idle=live().filter(e=>e.idle).sort((a,b)=>Date.parse(a.reservation.expiresAt)-Date.parse(b.reservation.expiresAt))[0]
        if(!idle) throw new Error('All tool environments are busy.')
        await discardIdle(idle,'tool_capacity_reclaimed')
      }
      let instance:SandboxInstanceRef
      if(selected) {
        try {instance=await this.reuse(selected.reservation.id,spec)}
        catch(error) {
          await this.cancel(selected.reservation.id,'tool_reuse_failed')
          if(!(error instanceof Error)||error.message!=='Sandbox environment is no longer reusable.') throw new PostgresToolOpeningFailed(error)
          instance=await this.launch(spec)
        }
      } else instance=await this.launch(spec)
      try {return {instance,channel:await this.connectTools(instance.id,idleMs)}}
      catch(error) {await this.cancel(instance.id,'tool_connect_failed');throw new PostgresToolOpeningFailed(error)}
    }
    const work=this.toolAcquisitions.then(acquire)
    this.toolAcquisitions=work.then(()=>{},()=>{})
    return work
  }
  private async connectTools(id:string,idleMs:number):Promise<SandboxToolRun> {
    const entry=this.entries.get(id)
    if(!entry?.handle?.connectTools||entry.ref.purpose!=='tools'||entry.cancelled||entry.cleaned||entry.idle||entry.toolServed===entry.ref.jobId) throw new Error('Tool environment cannot be reattached.')
    const generation=entry.generation,jobId=entry.ref.jobId,current=()=>entry.generation===generation&&entry.ref.jobId===jobId&&!entry.cancelled&&!entry.cleaned
    if(entry.toolChannel) await this.bounded(entry.toolChannel.authorize(entry.spec.grant))
    else {
      const connecting=entry.handle.connectTools()
      void connecting.then(channel=>{if(!current()) return channel.close()},()=>{}).catch(()=>{})
      entry.toolChannel=await this.bounded(connecting)
    }
    if(!current()) throw new Error('Tool environment was cancelled while connecting.')
    entry.toolServed=jobId
    const channel=entry.toolChannel,abort=new AbortController();const queue=new ToolChannelQueue(),controls=new ToolChannelQueue();let closed=false,checking=false
    const close=async()=> {
      if(closed) return;closed=true;clearInterval(timer);abort.abort()
      if(current()) await this.cancel(id,'tool_channel_closed')
    }
    const timer=setInterval(()=> {
      if(!current()) {closed=true;clearInterval(timer);abort.abort();return}
      if(closed||checking) return
      checking=true
      void this.heartbeat(id).then(async alive=>{if(!alive&&current()) await close()},async()=>{if(current()) await close()})
        .catch(()=>{}).finally(()=>{checking=false})
    },2000);timer.unref?.()
    return {
      execute:(call,signal,dispatched)=>queue.run(async()=> {
        signal?.throwIfAborted()
        if(closed||!current()) throw new Error('Tool environment is unavailable or busy.')
        await entry.store.activate(entry.ref,entry.reservation,'heartbeat')
        if(!current()||closed) throw new Error('Tool authorization ended.')
        const result=channel.execute(call,signal?AbortSignal.any([signal,abort.signal]):abort.signal)
        if(channel.renew && call.operation.operation==='command') dispatched?.()
        return await result
      }),
      renew:(grant)=>controls.run(async()=> {
        if(closed||!current()) throw new Error('Tool environment is unavailable or busy.')
        const next=structuredClone(grant)
        if(channel.renew) await this.bounded(channel.renew(next))
        if(!current()||closed) throw new Error('Tool authorization ended.')
        entry.spec.grant=next
        entry.ref={...entry.ref,grantDigest:next.payloadDigest}
        entry.reservation={...entry.reservation,expiresAt:next.payload.expiresAt}
        this.expireAt(entry,entry.reservation.expiresAt)
      }),
      release:async()=> {
        if(closed||queue.busy||controls.busy||!current()) throw new Error('An unfinished tool execution cannot become idle.')
        try {
          await this.bounded(channel.deauthorize())
          if(!current()) throw new Error('Tool environment was cancelled.')
          await this.idle(id,new Date(Date.now()+idleMs).toISOString())
          closed=true;clearInterval(timer);abort.abort()
        } catch(error) {await close().catch(()=>undefined);throw error}
      },close,
    }
  }
  async cancel(id:string,reason='cancelled'):Promise<boolean> {
    const entry=this.entries.get(id)
    if(!entry) return this.completed.has(id)
    await this.cleanup(entry,/^[a-z][a-z0-9_]{0,79}$/.test(reason)?reason:'cancelled');return true
  }
  /** Called only after human workspace authorization. Serialize with tool
   * acquisition so a just-reused environment cannot be stopped as "idle". */
  async releaseIdleWorkspace(organizationId:string,workspaceId:string):Promise<void> {
    const work=this.toolAcquisitions.then(async()=> {
      for(const entry of this.entries.values()) {
        if(entry.ref.purpose==='tools'&&entry.idle&&!entry.cancelled&&!entry.cleaned
          &&entry.spec.grant.payload.organizationId===organizationId&&entry.spec.grant.payload.workspaceId===workspaceId) {
          await this.cancel(entry.reservation.id,'workspace_file_access')
        }
      }
    })
    this.toolAcquisitions=work.then(()=>{},()=>{})
    await work
  }
  async close():Promise<void> {
    const results=await Promise.allSettled([...this.entries.keys()].map(id=>this.cancel(id,'manager_closed')))
    const failed=results.find(r=>r.status==='rejected');if(failed?.status==='rejected') throw failed.reason
  }
}

/** Function-only recovery can inspect operational provider receipts, never
 * tenant prompts, model secrets or filesystem paths. Missing is not stopped
 * when a previously attempted create has never produced a confirmed handle. */
export async function reapPostgresEnvironments(input:{maintenance:PostgresExecutionMaintenance;provider:SandboxProvider;providerKey:string;workerId:string;limit?:number;operationTimeoutMs?:number}) {
  const rows=await input.maintenance.claimEnvironments(input.providerKey,input.workerId,input.limit??20)
  let reaped=0,unconfirmed=0
  const change=async(receipt:EnvironmentReceipt,action:'observed'|'created'|'stopping'|'orphaned'|'destroyed',backend:string|null=null,reason:string|null=null)=> {
    if(!await input.maintenance.transitionEnvironment(receipt,action,backend,reason)) throw new Error('Recovery ownership changed.')
  }
  const bounded=async<T>(promise:Promise<T>):Promise<T>=> {
    let timer:ReturnType<typeof setTimeout>|undefined
    try {return await Promise.race([promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Recovery operation timed out.')),input.operationTimeoutMs??30000)})])}
    finally {if(timer) clearTimeout(timer)}
  }
  for(const row of rows) {
    try {
      if(row.provider_kind!==input.provider.kind) throw new Error('Provider key refers to a different backend kind.')
      const observed=row.creation_confirmed?{backendRef:row.backend_ref,creationComplete:true}
        :!row.launch_attempted?{backendRef:null,creationComplete:true}
        :input.provider.recoveryLookup?await bounded(input.provider.recoveryLookup(row.id,row.backend_ref))
        :{backendRef:await bounded(input.provider.lookup(row.id)),creationComplete:false}
      const backend=observed.backendRef
      if(backend) {
        await change(row,observed.creationComplete?'created':'observed',backend)
        await bounded(input.provider.cancel(backend)).catch(()=>undefined)
        await bounded(input.provider.destroy(backend))
      }
      if(!observed.creationComplete) throw new Error('Creation is unconfirmed.')
      await change(row,'destroyed',null,'orphan_recovered');reaped++
    } catch {
      unconfirmed++;await change(row,'orphaned',null,'recovery_unconfirmed').catch(()=>undefined)
    }
  }
  return {reaped,unconfirmed}
}
