/** One subprocess per check. Cancellation only stops it when the last caller leaves. */
export class SharedCheck<T>{
  private readonly controller=new AbortController()
  private users=0
  private retained=false
  readonly result:Promise<T>
  constructor(run:(signal:AbortSignal)=>Promise<T>){
    this.result=run(this.controller.signal)
  }
  get cancelled(){return this.controller.signal.aborted}
  join(signal?:AbortSignal):Promise<T>{
    if(!signal){this.retained=true;return this.result}
    signal.throwIfAborted()
    this.users++
    return new Promise<T>((resolve,reject)=>{
      const cancel=()=>{
        if(--this.users===0&&!this.retained)this.controller.abort()
        reject(signal.reason)
      }
      signal.addEventListener('abort',cancel,{once:true})
      this.result.then(resolve,reject).finally(()=>signal.removeEventListener('abort',cancel))
    })
  }
}
