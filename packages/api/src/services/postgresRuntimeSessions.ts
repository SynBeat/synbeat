import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {RuntimeDriver,RuntimeSessionRef,ApprovalService} from '@synbeat/types'
import type {PostgresHubDriverInput} from './postgresHubRuntime.js'
import {openPostgresResidentModelProxy,type PostgresLoopModelBinding} from './postgresLoopModelProxy.js'

type Driver=RuntimeDriver&{dispose?():Promise<void>}
type Policy={idleMs:number;maxLifetimeMs:number;maxSessions:number}

/** Only host callbacks are rebound. Neither a resident process nor its local token
 * is an authorization grant. Every operation captures the current turn. */
class TurnChannel {
  private active?:PostgresHubDriverInput
  private pending=0
  private readonly idleWaiters=new Set<()=>void>()
  private notifyIdle(){if(this.pending===0)for(const wake of this.idleWaiters){this.idleWaiters.delete(wake);wake()}}
  bind(input:PostgresHubDriverInput){if(this.active||this.pending)throw new Error('Runtime channel is busy');input.signal.throwIfAborted();this.active=input}
  clear(){this.active=undefined;return this.pending===0}
  drain(timeoutMs=2000){
    this.active=undefined
    if(this.pending===0) return Promise.resolve(true)
    return new Promise<boolean>(resolve=>{
      let settled=false
      const done=()=>{if(!settled){settled=true;clearTimeout(timer);this.idleWaiters.delete(done);resolve(this.pending===0)}}
      const timer=setTimeout(done,Math.max(1,timeoutMs))
      timer.unref()
      this.idleWaiters.add(done)
    })
  }
  capture(){const turn=this.active;if(!turn)throw new Error('Runtime has no active turn');turn.signal.throwIfAborted();return turn}
  async call<T>(invoke:(turn:PostgresHubDriverInput)=>Promise<T>):Promise<T>{
    const turn=this.capture();this.pending++
    try{return await invoke(turn)}finally{this.pending--;this.notifyIdle()}
  }
  input(initial:PostgresHubDriverInput,lifetime:AbortSignal):PostgresHubDriverInput {
    const channel=this
    const approvals=new Proxy({} as ApprovalService,{get:(_target,key)=> (...args:unknown[])=>this.call(async turn=>Reflect.apply(Reflect.get(turn.approvals,key),turn.approvals,args))})
    return {...initial,signal:lifetime,get runId(){return channel.capture().runId},
      // ACP captures the entire turn before reading its request body.
      captureTurn:()=>{const turn=this.capture();this.pending++;let released=false;return {...turn,releaseTurn:()=>{if(!released){released=true;this.pending--;this.notifyIdle()}}}},
      execute:(...args)=>this.call(turn=>turn.execute(...args)),memory:(...args)=>this.call(turn=>turn.memory(...args)),
      schedule:(...args)=>this.call(turn=>turn.schedule(...args)),followup:(...args)=>this.call(turn=>turn.followup(...args)),
      approvals,relay:{dispatch:(...args)=>this.call(turn=>turn.relay.dispatch(...args))},
      ...(initial.roomTools?{roomTools:(...args:Parameters<NonNullable<PostgresHubDriverInput['roomTools']>>)=>this.call(turn=>turn.roomTools!(...args))}:{}),
    }
  }
}

class Resident {
  readonly channel=new TurnChannel()
  readonly lifetime=new AbortController()
  readonly created=Date.now()
  used=Date.now()
  busy=true
  timer?:ReturnType<typeof setTimeout>
  workspace=''
  driver?:Driver
  session?:RuntimeSessionRef
  sessionOpening?:Promise<RuntimeSessionRef>
  reference?:string
  proxy?:Awaited<ReturnType<typeof openPostgresResidentModelProxy>>
  closing?:Promise<void>
  opening?:Promise<void>
  constructor(readonly boundary:string){}
  close(){return this.closing??=(async()=>{
    clearTimeout(this.timer);this.channel.clear();this.proxy?.clear();this.lifetime.abort()
    await this.opening?.catch(()=>undefined)
    const stopped=await Promise.allSettled([this.proxy?.close(),(async()=>{
      await this.driver?.dispose?.()
      const opened=await this.sessionOpening?.catch(()=>undefined)??this.session
      if(!this.driver?.dispose&&opened)await this.driver?.closeSession?.(opened)
    })()])
    for(const result of stopped)if(result.status==='rejected')throw result.reason
    if(this.workspace)await rm(this.workspace,{recursive:true,force:true})
  })()}
}

/** Process-local residency; SQL remains the authority and conversation store. */
export class PostgresRuntimeSessions {
  private readonly entries=new Map<string,Resident>()
  private reservation:Promise<unknown>=Promise.resolve()
  private closed=false
  constructor(private readonly policy:Policy){}
  private serialize<T>(work:()=>Promise<T>):Promise<T>{const next=this.reservation.then(work);this.reservation=next.catch(()=>{});return next}
  private async retire(key:string,entry:Resident){await entry.close();if(this.entries.get(key)===entry)this.entries.delete(key)}
  async acquire(key:string,boundary:string,input:PostgresHubDriverInput,model:PostgresLoopModelBinding,factory:(input:PostgresHubDriverInput)=>Driver,predecessor?:string){
    const entry=await this.serialize(async()=>{
      if(this.closed)throw new Error('Runtime pool is closing')
      input.signal.throwIfAborted()
      let entry=this.entries.get(key)
      if(entry?.busy||entry?.closing)throw new Error('Runtime session is busy or closing')
      if(entry&&(entry.boundary!==boundary||entry.reference!==predecessor||Date.now()-entry.created>=this.policy.maxLifetimeMs)){await this.retire(key,entry);entry=undefined}
      if(!entry){
        if(this.entries.size>=this.policy.maxSessions){
          const oldest=[...this.entries].filter(([,value])=>!value.busy&&!value.closing).sort((a,b)=>a[1].used-b[1].used)[0]
          if(!oldest)throw new Error('Runtime capacity is busy')
          await this.retire(...oldest)
        }
        entry=new Resident(boundary);this.entries.set(key,entry)
      }
      clearTimeout(entry.timer);entry.busy=true
      return entry
    })
    try{
      entry.channel.bind(input)
      if(!entry.driver){
        entry.opening=(async()=>{
          entry.workspace=await mkdtemp(join(tmpdir(),'synbeat-pg-loop-'))
          entry.lifetime.signal.throwIfAborted();input.signal.throwIfAborted()
          entry.proxy=await openPostgresResidentModelProxy()
          entry.driver=factory(entry.channel.input({...input,workspace:entry.workspace},entry.lifetime.signal))
        })()
        await entry.opening
      }
      input.signal.throwIfAborted();entry.proxy!.bind(model)
      let released=false
      return {driver:entry.driver!,workspace:entry.workspace,proxy:entry.proxy!,session:entry.session,
        setSession(ref:RuntimeSessionRef){entry.session=ref},
        trackSession(opening:Promise<RuntimeSessionRef>){entry.sessionOpening=opening},
        clear(){const tools=entry.channel.clear(),models=entry.proxy!.clear();return tools&&models},
        async drain(timeoutMs?:number){const [tools,models]=await Promise.all([entry.channel.drain(timeoutMs),entry.proxy!.drain(timeoutMs)]);return tools&&models},
        release:async(retain:boolean,reference?:string)=>{
          if(released)return;released=true
          const toolsDrained=entry.channel.clear(),modelsDrained=entry.proxy!.clear()
          await this.serialize(async()=>{
            if(!retain||!reference||!toolsDrained||!modelsDrained||this.closed||entry.closing){await this.retire(key,entry);return}
            entry.reference=reference
            entry.busy=false;entry.used=Date.now()
            entry.timer=setTimeout(()=>{void this.serialize(async()=>{if(!entry.busy)await this.retire(key,entry)}).catch(error=>console.warn('[runtime] idle cleanup failed',error))},Math.max(1,Math.min(this.policy.idleMs,entry.created+this.policy.maxLifetimeMs-Date.now())))
            entry.timer.unref()
          })
        },
      }
    }catch(error){await this.serialize(()=>this.retire(key,entry));throw error}
  }
  close(){this.closed=true;return this.serialize(async()=>{
    const results=await Promise.allSettled([...this.entries].map(([key,entry])=>this.retire(key,entry)))
    for(const result of results)if(result.status==='rejected')throw result.reason
  })}
}
