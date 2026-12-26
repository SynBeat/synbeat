import type { AgentDeviceWorkspaceGrant, NativeProject, NativeRemoteFolders } from '@synbeat/types'

export type ProjectList = {
  enabled:boolean
  projects:(Omit<NativeProject,'location'>&{location?:string})[]
  runtimeOverlap?:boolean
}
type Entry<T> = {list:T;at:number}
type Lookup<T> = {controller:AbortController;result:Promise<T>}

// A picker may close while a read is still running. Keep that one read for the
// next open in the same chat. These lists never authorize a task or file access.
class NativePickerLists<T> {
  private readonly recent=new Map<string,Entry<T>>()
  private readonly pending=new Map<string,Lookup<T>>()
  constructor(private readonly now:()=>number,private readonly freshFor:(list:T)=>number,private readonly limit:number){}
  peek(scope:string){
    const entry=this.recent.get(scope)
    if(!entry)return
    const age=this.now()-entry.at
    if(age<0||age>=180_000)return
    return {list:entry.list,fresh:!this.pending.has(scope)&&age<this.freshFor(entry.list)}
  }
  load(scope:string,read:(signal:AbortSignal)=>Promise<T>){
    const existing=this.pending.get(scope)
    if(existing)return existing.result
    const controller=new AbortController()
    const result=Promise.resolve().then(()=>{
      controller.signal.throwIfAborted()
      return read(controller.signal)
    }).then(list=>{
      controller.signal.throwIfAborted()
      this.recent.delete(scope)
      if(this.freshFor(list)>0)this.recent.set(scope,{list,at:this.now()})
      if(this.recent.size>this.limit)this.recent.delete(this.recent.keys().next().value!)
      return list
    }).catch(error=>{
      if(!controller.signal.aborted)this.recent.delete(scope)
      throw error
    }).finally(()=>{
      if(this.pending.get(scope)?.controller===controller)this.pending.delete(scope)
    })
    this.pending.set(scope,{controller,result})
    return result
  }
  cancel(scope:string){
    this.pending.get(scope)?.controller.abort()
    this.pending.delete(scope)
  }
  invalidate(scope:string){
    this.recent.delete(scope)
  }
  forget(scope:string){
    this.cancel(scope)
    this.invalidate(scope)
  }
  clear(){
    for(const scope of this.pending.keys())this.cancel(scope)
    this.recent.clear()
  }
}

export class NativeProjectLists extends NativePickerLists<ProjectList> {
  constructor(now=()=>performance.now()){super(now,list=>!list.enabled?0:list.projects.length?30_000:5_000,8)}
}

// The remote roster includes chat titles. Only retain the current chat's
// response in memory, and join an ongoing restore even if a prior read is fresh.
export class NativeFolderLists extends NativePickerLists<NativeRemoteFolders> {
  constructor(now=()=>performance.now()){super(now,list=>list.items.length?60_000:5_000,1)}
}

export class SharedFolderLists extends NativePickerLists<(AgentDeviceWorkspaceGrant & {location?:string})[]> {
  constructor(now=()=>performance.now()){super(now,items=>items.length?60_000:5_000,1)}
}
