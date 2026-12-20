import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import type { ExecutionNodeRegistration } from '@synbeat/types'
import { LocalDataError, type PrivateStore } from './privateStore.js'

export function workspaceIdentity(path:string) {
  const stat=lstatSync(path)
  if(!stat.isDirectory()||stat.isSymbolicLink())throw new LocalDataError(409,'工作文件夹已变化，请重新授权。')
  return createHash('sha256').update(JSON.stringify([realpathSync(path),stat.dev,stat.ino])).digest('hex')
}

type Send = (suffix:string,body:unknown)=>Promise<unknown>

/** Reconcile local consent once per signed-in device epoch, independently of engine startup. */
export class WorkspaceResume {
  private epoch?:string
  nodeId?:string
  pending=false
  issue?:'update_hub'|'retry'
  constructor(private store:PrivateStore,private workspace:(id:string)=>string,private files:boolean){}
  stop(){this.epoch=undefined;this.pending=false}
  start(reg:ExecutionNodeRegistration,send:Send){
    if(this.nodeId===reg.nodeId&&this.epoch===reg.epoch)return
    this.nodeId=reg.nodeId
    this.epoch=reg.epoch
    this.issue=undefined
    this.pending=true
    const current=()=>this.epoch===reg.epoch&&this.nodeId===reg.nodeId
    void this.restore(reg,send,current).catch(()=>{if(current())this.issue='retry'})
      .finally(()=>{if(current())this.pending=false})
  }
  private async restore(reg:ExecutionNodeRegistration,send:Send,current:()=>boolean){
    const checked=new Map<string,string>()
    const rows=this.store.workspaceGrantsForDevice(reg.nodeId).flatMap(g=>{
      if(g.file_access&&(!this.files||!reg.control?.deviceFiles))return []
      if(!checked.has(g.workspace_id)){
        try{checked.set(g.workspace_id,workspaceIdentity(this.workspace(g.workspace_id)))}
        catch{checked.set(g.workspace_id,'')}
      }
      if(!g.workspace_identity||checked.get(g.workspace_id)!==g.workspace_identity)return []
      return [{id:g.id,agent_id:g.agent_id,workspace_ref:g.workspace_id,read_only:!!g.read_only,
        project_memory:!!g.project_memory,file_access:!!g.file_access}]
    })
    if(!rows.length)return
    if(!reg.control?.workspaceResume){this.issue='update_hub';return}
    for(let i=0;i<rows.length&&current();i+=16){
      const body={items:rows.slice(i,i+16)}
      try{await send('/restore-workspaces',body)}
      catch(error){
        // A lost reply is safe to retry. The Hub only advances a stale epoch once.
        if(error instanceof LocalDataError&&error.status<500)throw error
        await new Promise(resolve=>setTimeout(resolve,750))
        if(!current())return
        await send('/restore-workspaces',body)
      }
    }
  }
}
