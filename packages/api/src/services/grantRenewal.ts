import {setTimeout as delay} from 'node:timers/promises'

/** Only retry a database transaction known to have rolled back. A lost
 * response after commit or worker activation must never trigger a replay. */
export async function retryGrantTransaction<T>(issue:()=>Promise<T>,expiresAt:number,signal:AbortSignal) {
  for(let attempt=0;;attempt++) {
    signal.throwIfAborted()
    if(Date.now()>=expiresAt) throw new Error('Runtime deadline expired')
    try {return await issue()} catch(error) {
      const code=(error as {code?:string}|null)?.code
      const wait=100*2**attempt
      if(attempt>=3||!code||!['40001','40P01','55P03'].includes(code)||Date.now()+wait>=expiresAt) throw error
      await delay(wait,undefined,{signal})
    }
  }
}

/** One sandbox control pipe. Reservations are synchronous so that release
 * cannot overtake a call waiting for a renewal acknowledgement. */
export class ToolChannelQueue {
  private tail=Promise.resolve()
  private pending=0
  get busy(){return this.pending>0}
  run<T>(work:()=>Promise<T>):Promise<T> {
    this.pending++
    const result=this.tail.then(work).finally(()=>{this.pending--})
    this.tail=result.then(()=>{},()=>{})
    return result
  }
}
