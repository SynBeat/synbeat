import type { LocalExecutionFactory } from './nativeExecution.js'

function readyOrCancelled<T>(ready:Promise<T>,signal:AbortSignal):Promise<T>{
  signal.throwIfAborted()
  return new Promise((resolve,reject)=>{
    const aborted=()=>{signal.removeEventListener('abort',aborted);reject(signal.reason)}
    signal.addEventListener('abort',aborted,{once:true})
    ready.then(value=>{signal.removeEventListener('abort',aborted);resolve(value)},error=>{signal.removeEventListener('abort',aborted);reject(error)})
  })
}

/** Login can open local data while executors remain gated on verified runtime readiness. */
export function deferredExecution<T>(ready:Promise<T>,create:(runtime:T)=>LocalExecutionFactory):LocalExecutionFactory{
  const lifetime=new AbortController()
  let active:LocalExecutionFactory|undefined
  const factory:LocalExecutionFactory=async input=>{
    const signal=input.signal?AbortSignal.any([input.signal,lifetime.signal]):lifetime.signal
    const runtime=await readyOrCancelled(ready,signal)
    signal.throwIfAborted()
    active??=create(runtime)
    return active({...input,signal})
  }
  factory.invalidate=async id=>{await active?.invalidate?.(id)}
  factory.close=async()=>{lifetime.abort();await active?.close?.()}
  return factory
}
