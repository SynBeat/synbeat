import {notifyPrivateTask} from './privateTaskWake.js'
import {PostgresExecutionStore,PostgresPrivateTaskStore,PostgresScheduleStore,PostgresWorkflowStore,type PostgresDatabase,type PostgresExecutionMaintenance,type TenantScope} from '@synbeat/core/postgres'
import {PostgresExecutionRunner,type PostgresExecutionRunnerOptions} from './postgresExecutionRunner.js'
import {postgresScheduleTiming} from './postgresScheduleTiming.js'

export interface PostgresDispatchRuntime {
  cloudAvailable():boolean
  prepareFor(scope:TenantScope):PostgresExecutionRunnerOptions['prepare']
  collectFilesFor?(scope:TenantScope):PostgresExecutionRunnerOptions['collectFiles']
  recover?(maintenance:PostgresExecutionMaintenance):Promise<unknown>
  close():Promise<void>
}
/** Discovery only reveals bounded actor scopes. Every claim/start/tool/model
 * call still rechecks current tenant authorization and its durable attempt. */
export class PostgresExecutionDispatcher {
  private readonly abort=new AbortController()
  private readonly active=new Map<symbol,Promise<void>>()
  private loop:Promise<void>|undefined
  private closing:Promise<void>|undefined
  private maintenanceWork:Promise<void>|undefined
  private lastMaintenance=0
  private lastHealthy=0
  private wakeWaiter:(()=>void)|undefined
  private lastScope:string|undefined
  constructor(private readonly options:{database:PostgresDatabase;maintenance:PostgresExecutionMaintenance;runtime?:PostgresDispatchRuntime;
    workerId:string;capacity?:number;pollMs?:number;timing?:Pick<PostgresExecutionRunnerOptions,'leaseMs'|'heartbeatMs'|'timeoutMs'|'stopGraceMs'>;
    cleanupDeviceFiles?:()=>Promise<void>;
    deliverExternalEvents?:(signal:AbortSignal)=>Promise<void>;
    onError?:(stage:'discovery'|'execution'|'maintenance')=>void}) {
    if(!options.workerId?.trim()||options.workerId.length>120||!Number.isInteger(options.capacity??4)||(options.capacity??4)<1||(options.capacity??4)>32
      ||!Number.isInteger(options.pollMs??500)||(options.pollMs??500)<50||(options.pollMs??500)>5000) throw new Error('Invalid PostgreSQL dispatcher configuration.')
  }
  deviceAvailable=()=>Boolean(this.loop)&&!this.abort.signal.aborted&&Date.now()-this.lastHealthy<15000
  available=()=>Boolean(this.loop)&&!this.abort.signal.aborted&&Boolean(this.options.runtime?.cloudAvailable())&&Date.now()-this.lastHealthy<15000
  private wakePending=false
  wake=()=>{if(this.wakeWaiter)this.wakeWaiter();else this.wakePending=true}
  start() {
    if(this.abort.signal.aborted) throw new Error('A stopped dispatcher cannot restart.')
    this.loop??=this.run()
  }
  private error(stage:'discovery'|'execution'|'maintenance') {try{this.options.onError?.(stage)}catch{/* diagnostics cannot stop cleanup */}}
  private recover() {
    if(this.maintenanceWork||Date.now()-this.lastMaintenance<5000) return
    this.lastMaintenance=Date.now()
    const m=this.options.maintenance
    this.maintenanceWork=(async()=> {
      const delivery=this.options.deliverExternalEvents?.(this.abort.signal).catch(()=>this.error('maintenance'))
      const results=await Promise.allSettled([m.recoverExpired(),m.recoverModelUsage(),m.expireApprovals(),m.recoverToolCalls(),m.sweepDevicePresence(),this.options.runtime?.recover?.(m),this.options.cleanupDeviceFiles?.()])
      if(results.some(r=>r.status==='rejected')) this.error('maintenance')
      if(!this.abort.signal.aborted){
        try{
          for(const scope of await m.scheduleScopes(32,this.options.runtime?.cloudAvailable()??false)){
            if(this.abort.signal.aborted)break
            try{await new PostgresScheduleStore(this.options.database,scope,postgresScheduleTiming).fireDue(8,this.options.runtime?.cloudAvailable()??false)}
            catch{this.error('maintenance')}
          }
          for(const scope of await m.workflowScopes(32)){
            if(this.abort.signal.aborted)break
            try{await new PostgresWorkflowStore(this.options.database,scope).reconcile(8,this.options.runtime?.cloudAvailable()??false)}
            catch{this.error('maintenance')}
          }
          this.wake()
        }catch{this.error('maintenance')}
      }
      await delivery
    })().finally(()=>{this.maintenanceWork=undefined})
  }
  private async run() {
    while(!this.abort.signal.aborted) {
      this.wakePending=false
      try {
        const runtime=this.options.runtime
        const discoveryStarted=performance.now()
        const discovered=runtime?.cloudAvailable()?await this.options.maintenance.cloudDispatchScopes(64):[]
        if(process.env.SYNBEAT_EXECUTION_DIAGNOSTICS==='1'){
          try{console.info('[postgres-dispatch-discovery]',JSON.stringify({elapsedMs:Math.round(performance.now()-discoveryStarted),scopes:discovered.length,active:this.active.size}))}catch{/* Observational only. */}
        }
        const scopeKey=(scope:TenantScope)=>JSON.stringify([scope.organizationId,scope.userId])
        const offset=discovered.findIndex(scope=>scopeKey(scope)===this.lastScope)+1
        const scopes=[...discovered.slice(offset),...discovered.slice(0,offset)]
        this.lastHealthy=Date.now()
        for(const scope of scopes) {
          if(this.abort.signal.aborted||this.active.size>=(this.options.capacity??4)||!runtime?.cloudAvailable()) break
          // Scope is an authorization boundary, not an execution mutex. SQL
          // claims enforce session/resource exclusion across all dispatchers.
          const key=Symbol()
          this.lastScope=scopeKey(scope)
          const store=new PostgresExecutionStore(this.options.database,scope),tasks=new PostgresPrivateTaskStore(this.options.database,scope)
          const runner=new PostgresExecutionRunner(store,{workerId:this.options.workerId,...this.options.timing,dispatchKind:'cloud',lifecycleProgress:true,
            onTransaction:process.env.SYNBEAT_EXECUTION_DIAGNOSTICS==='1'?event=>console.info('[postgres-execution-transaction]',JSON.stringify(event)):undefined,
            onStage:event=>{
              if(event.phase==='claimed'||event.phase==='started'||event.phase==='finished')notifyPrivateTask(event.jobId)
              if(process.env.SYNBEAT_EXECUTION_DIAGNOSTICS==='1')console.info('[postgres-execution-phase]',JSON.stringify(event))
            },
            prepare:runtime.prepareFor(scope),collectFiles:runtime.collectFilesFor?.(scope),
            progress:(lease,revision,messages,phase,modelRequests)=>tasks.writeProgress(lease,revision,messages,phase,undefined,modelRequests)})
          const work=runner.runNext(this.abort.signal).then(result=>{if(result)this.wake()},()=>this.error('execution')).finally(()=>{this.active.delete(key)})
          this.active.set(key,work)
        }
      } catch {this.lastHealthy=0;this.error('discovery')}
      // Recovery must continue even when cloud discovery or the runtime is unavailable.
      this.recover()
      if(this.abort.signal.aborted) break
      if(this.wakePending)continue
      await new Promise<void>(resolve=> {
        const finish=()=>{clearTimeout(timer);this.wakeWaiter=undefined;resolve()}
        const timer=setTimeout(finish,this.options.pollMs??500);timer.unref?.();this.wakeWaiter=finish
        if(this.abort.signal.aborted)finish()
      })
    }
  }
  close() {return this.closing??=(async()=> {
    this.abort.abort();this.wake()
    await this.loop
    await Promise.allSettled([...this.active.values()])
    await this.maintenanceWork
    await this.options.runtime?.close()
  })()}
}
