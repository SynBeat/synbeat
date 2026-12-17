// Test-only Hub session seed; production sessions are always created by Hub.
import { randomUUID } from 'node:crypto'
import type { PrivateStore } from './privateStore.js'
export function hubSessionFixture(store:PrivateStore,agent:string){
  const id='hub-'+randomUUID()
  store.importHubConversation(agent,{id,title:null,created_at:new Date().toISOString(),workspace_id:'workspace',execution_kind:'hub-device'})
  return store.session(agent,id)
}
export function claimHubTaskFixture(store:PrivateStore,agent:string,sid:string,message:string){
  const id='local-'+randomUUID()
  store.claimRemoteTask({id,agent_id:agent,session_id:sid,node_id:'node',consent_id:'fixture',workspace_ref:store.session(agent,sid).workspace_id,message,state:'running',created_at:new Date().toISOString(),ended_at:null,error:'',snapshot:{phase:'running',output:'',approvals:[]}})
  return id
}
export function beginHubRunFixture(store:PrivateStore,agent:string,sid:string,message:string){
  const run=store.beginRun(agent,sid,message,claimHubTaskFixture(store,agent,sid,message))
  store.conversationSynced(sid,run)
  return run
}
