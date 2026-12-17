import type { PrivateExecutionView, SelectExecutionEnvironment } from '@synbeat/types'
import { LocalDataError, type PrivateStore } from './privateStore.js'

/** Stop/disable/select/grant are sequential. A partial failure never reenables
 * an old environment or falls back to a complete local Agent Loop. */
export async function selectExecutionEnvironment(store:PrivateStore,agent:string,sid:string,value:unknown,input:{
  readView():Promise<PrivateExecutionView>
  validateWorkspace(id:string):void
  pull():Promise<void>
  configure?(config:{provider_id:string|null;model:string|null;version?:number}):Promise<PrivateExecutionView|void>
  cloud?:{allow(agent:string,sid:string,enabled:boolean,readOnly:boolean,projectMemory?:boolean):Promise<unknown>}
  device?:{allow(agent:string,sid:string,enabled:boolean):Promise<unknown>}
  sandbox?:{bind(value:{enabled:boolean;workspace_id?:string;read_only?:boolean;project_memory?:boolean;cloud_config?:{provider_id:string;model:string}|null;version?:number}):Promise<PrivateExecutionView|void>}
}) {
  const v=value as SelectExecutionEnvironment
  if(!v||!['cloud_loop','device_loop'].includes(v.mode)||typeof v.workspace_id!=='string'||typeof v.read_only!=='boolean'||typeof v.project_memory!=='boolean')throw new LocalDataError(422,'请选择有效的执行环境。')
  if(v.execution_target!==undefined&&!['device','cloud_sandbox'].includes(v.execution_target)||v.execution_target==='cloud_sandbox'&&v.mode!=='cloud_loop')throw new LocalDataError(422,'云端沙箱需要云端智能体。')
  const sandbox=v.execution_target==='cloud_sandbox'
  if(v.cloud_config&&(typeof v.cloud_config.provider_id!=='string'||!v.cloud_config.provider_id||typeof v.cloud_config.model!=='string'||!v.cloud_config.model.trim()))throw new LocalDataError(422,'请选择云端模型服务与模型。')
  const session=store.session(agent,sid)
  const hub=store.hubConversation(sid)
  if(hub?.kind==='hub-loop'&&v.mode!=='cloud_loop')throw new LocalDataError(409,'此会话使用云端智能体。')
  if(!sandbox){if(!store.workspaceChoices(agent,sid).items.some(w=>w.id===v.workspace_id))throw new LocalDataError(403,'工作空间不可用。');input.validateWorkspace(v.workspace_id)}
  if(sandbox?!input.sandbox:v.mode==='cloud_loop'?!input.cloud:!input.device)throw new LocalDataError(503,'所选环境的执行服务尚未就绪。')
  await input.pull()
  const view=await input.readView()
  if(!view?.available)throw new LocalDataError(503,'无法确认当前执行环境，请重试。')
  let version=view.settings_version
  if(version!==undefined&&v.settings_version!==version)throw new LocalDataError(409,'执行配置已变化，请刷新后重新选择。')
  const versionBody=()=>version===undefined?{}:{version}
  const accept=(next:PrivateExecutionView|void)=>{
    if(version===undefined)return
    if(!next||next.settings_version!==version+1)throw new LocalDataError(409,'无法确认执行配置版本，请刷新后重试。')
    version=next.settings_version
  }
  if(view.reviews?.length||view.more_reviews||view.task&&(!['completed','failed','cancelled','interrupted'].includes(view.task.state)||view.task.requires_review))throw new LocalDataError(409,'请先停止当前任务并完成结果检查，再切换执行环境。')
  if(v.mode==='cloud_loop'&&!view.cloud_supported)throw new LocalDataError(422,'此会话暂不支持云端智能体。')
  if(sandbox&&(!view.cloud_sandbox?.available||!view.cloud_sandbox.items.some(w=>w.id===v.workspace_id)))throw new LocalDataError(403,'云端沙箱或工作空间不可用。')
  if(!sandbox&&v.mode==='cloud_loop'&&v.cloud_config!==undefined){if(!input.configure)throw new LocalDataError(503,'云端模型配置服务不可用。');accept(await input.configure(v.cloud_config===null?{provider_id:null,model:null,...versionBody()}:{...v.cloud_config,...versionBody()}))}
  // Mark intent before closing old authority so a lost acknowledgement cannot
  // make a subsequent ordinary submit start a different runtime.
  store.setExecutionPreference(agent,sid,v.mode)
  if(store.cloudToolConsent(sid)?.enabled){
    if(!input.cloud)throw new LocalDataError(503,'请先恢复本机工具服务，再关闭旧授权。')
    await input.cloud.allow(agent,sid,false,false)
  }
  if(store.remoteConsent(sid)?.enabled){
    if(!input.device)throw new LocalDataError(503,'请先恢复本机执行服务，再关闭旧授权。')
    await input.device.allow(agent,sid,false)
  }
  if(!sandbox&&view.binding?.enabled&&view.binding.execution_target==='cloud_sandbox'){
    if(!input.sandbox)throw new LocalDataError(503,'请先恢复 Hub 连接，再关闭云端授权。')
    accept(await input.sandbox.bind({enabled:false,...versionBody()}))
  }
  if(sandbox)accept(await input.sandbox!.bind({enabled:true,workspace_id:v.workspace_id,read_only:v.read_only,project_memory:v.project_memory,
    ...(v.cloud_config!==undefined?{cloud_config:v.cloud_config}:{}),...versionBody()}))
  else{
    store.selectWorkspace(agent,v.workspace_id,sid)
    if(v.mode==='cloud_loop')await input.cloud!.allow(agent,sid,true,v.read_only,v.project_memory)
    else await input.device!.allow(agent,sid,true)
  }
  store.setExecutionPreference(agent,sid,v.mode,true)
}
