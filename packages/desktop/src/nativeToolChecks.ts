import {setTimeout as delay} from 'node:timers/promises'
import {NativeToolError, type NativeToolKind} from '@synbeat/types'
import {SharedCheck} from './sharedCheck.js'

/** Read-only preparation only. Never wrap a submission, turn, approval or file operation. */
export async function retryNativeRead<T>(signal:AbortSignal,read:()=>Promise<T>,transient:(error:unknown)=>boolean){
  signal.throwIfAborted()
  try{return await read()}
  catch(error){
    signal.throwIfAborted()
    if(!transient(error))throw error
    await delay(250,undefined,{signal})
    return read()
  }
}

const canRetryInspection=(error:unknown)=>error instanceof NativeToolError&&
  (error.reason==='login-check'||error.reason==='login-timeout')

/** Each signed-in profile owns one gate per installed tool. Keep live verification
 * separate from fresh login checks. No completed probe is cached by this gate. */
export class NativeToolChecks<T>{
  private readonly pending=new Map<string,SharedCheck<T>>()
  constructor(private readonly tool:NativeToolKind){}
  run(scope:string,signal:AbortSignal,inspect:(signal:AbortSignal)=>Promise<T>){
    signal.throwIfAborted()
    let job=this.pending.get(scope)
    if(!job||job.cancelled){
      const current=new SharedCheck(s=>retryNativeRead(s,async()=>{
        try{return await inspect(s)}
        catch(error){
          s.throwIfAborted()
          if(error instanceof NativeToolError)throw error
          if((error as {killed?:boolean})?.killed||error instanceof Error&&error.name==='TimeoutError')
            throw new NativeToolError(this.tool,'login-timeout')
          throw new NativeToolError(this.tool,'login-check')
        }
      },canRetryInspection))
      this.pending.set(scope,current)
      const clear=()=>{if(this.pending.get(scope)===current)this.pending.delete(scope)}
      void current.result.then(clear,clear)
      job=current
    }
    return job.join(signal)
  }
}
