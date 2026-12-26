import type {AgentDeviceWorkspaceGrant,DeviceFileResult,FileBrowseOperation,NativeRemoteCommand,NativeRemoteFolders,NativeRemoteReply,NativeRuntimeTaskView} from '@synbeat/types'
import {hostname} from 'node:os'
import {createHash} from 'node:crypto'
import {basename} from 'node:path'
import {LocalDataError,type PrivateStore} from './privateStore.js'
import {projectTools,projectView,toolRevision} from './nativeView.js'

type Context={
  store:PrivateStore
  nodeId:string
  check():void
  view?(id:string):Promise<NativeRuntimeTaskView|undefined>
  projectReady?(projectId:string,grantId:string):boolean
  roster():Promise<AgentDeviceWorkspaceGrant[]>
  readProject(grant:string,operation:FileBrowseOperation,path:string):DeviceFileResult
  dispatch(request:Request):Promise<Response|undefined>
}
const identifier=(s:string)=>{
  if(typeof s!=='string'||!/^[a-zA-Z0-9_:-][a-zA-Z0-9_.:-]{0,159}$/.test(s))throw new LocalDataError(422,'远程请求格式无效。')
  return s
}
const part=(s:string)=>encodeURIComponent(identifier(s))
const changed=()=>new LocalDataError(409,'目录授权已变化，请重新选择执行环境。')

// Reconcile the Hub's active grants with the local directory list. The phone
// cannot supply a path, create a project or choose broader permissions.
async function folders(ctx:Context,cmd:NativeRemoteCommand):Promise<NativeRemoteFolders>{
  const {store,nodeId}=ctx,{agentId,connectionId}=cmd
  const rows=await ctx.roster()
  ctx.check()
  const local=store.folderPolicies()
  const shared=new Map<string,AgentDeviceWorkspaceGrant>()
  const fileGrants=new Map<string,string>()
  for(const g of rows){
    if(g.device_id!==nodeId||!g.online||g.usable===false||!g.workspace_id.startsWith('local-space:'))continue
    const existing=store.workspaceGrant(g.agent_id,g.id)
    if(!existing||existing.node_id!==nodeId||existing.workspace_id!==g.workspace_id||!!existing.read_only!==g.read_only)continue
    if(existing.file_access&&g.file_access)fileGrants.set(existing.workspace_identity,g.id)
    const old=shared.get(g.workspace_id)
    if(!old||g.agent_id===agentId||old.agent_id!==agentId&&g.read_only)shared.set(g.workspace_id,g)
  }
  const device={device_id:nodeId,device_name:hostname(),online:true,usable:true,native_dsh:false}
  for(const p of local)if(p.pending&&!shared.has(p.workspace_id)){
    shared.set(p.workspace_id,{...device,id:'pending:'+p.workspace_id,agent_id:'',workspace_id:p.workspace_id,
      workspace_name:p.workspace_name,read_only:p.read_only,project_memory:p.project_memory,file_access:p.file_access})
  }
  const items:NativeRemoteFolders['items']=[...shared.values()]
  for(const grant of store.nativeProjects.authorized(agentId,connectionId,nodeId)){
    if(store.nativeProjects.restricted(grant.path))continue
    const fileGrantId=fileGrants.get(grant.identity)
    items.push({...device,id:grant.grant_id,agent_id:agentId,workspace_id:grant.workspace_id,...(fileGrantId?{fileGrantId}:{}),
      workspace_name:basename(grant.path),read_only:false,project_memory:false,file_access:false})
  }
  // Only expose names for attached chats on this tool and an authorized folder.
  // A send also checks folder access, but does not need the history index.
  const allowed=new Set(items.map(item=>item.workspace_id))
  const attached=cmd.action.kind==='folders'?store.nativeTasks.titledFolderHistory(agentId):[]
  const history=attached.filter(item=>item.nodeId===nodeId&&item.connectionId===connectionId&&allowed.has(item.workspaceRef))
  // A filtered chat is not a blank chat. Disclose no title, path or old grant.
  const current=attached.find(row=>row.sessionId===cmd.sessionId)
  const unavailable=current&&!history.includes(current)
  const files=unavailable&&current.nodeId===nodeId&&current.connectionId===connectionId&&
    store.nativeProjects.scope(connectionId)?.kind===cmd.harness?store.nativeProjects.fileProject(agentId,current):undefined
  return {nodeId,items,history,...(unavailable?{currentFolderUnavailable:true}:{}),
    ...(files&&allowed.has(files.workspace_id)?{currentFileProject:files}:{})}
}

export async function runNativeRemote(ctx:Context,cmd:NativeRemoteCommand,signal:AbortSignal):Promise<NativeRemoteReply>{
  const {agentId,sessionId,action,connectionId,bindingRevision}=cmd
  const base='https://desktop.invalid/api/desktop/private/agents/'+part(agentId)
  const task=base+'/sessions/'+part(sessionId)+'/native-tasks'
  const call=async(path:string,body?:object)=>{
    ctx.check()
    signal.throwIfAborted()
    const response=await ctx.dispatch(new Request(path,{signal,...(body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{})}))
    if(!response)throw new LocalDataError(404,'当前操作不可用。')
    const value=await response.json()
    ctx.check()
    if(!response.ok)throw new LocalDataError(response.status,typeof value?.detail==='string'?value.detail:'电脑未能完成此操作。')
    return value
  }
  // A successful write stays successful even if the optional presentation is
  // unavailable. Older clients still see the original top-level acknowledgement.
  const acknowledge=async(status:number,body:Record<string,unknown>,id:string)=>{
    const view=await ctx.view?.(id).catch(()=>undefined)
    ctx.check()
    if(view&&view.task.id===id&&view.task.agentId===agentId&&view.task.sessionId===sessionId&&
        view.task.connectionId===connectionId&&view.task.nodeId===ctx.nodeId&&Buffer.byteLength(JSON.stringify(view))<=12*1024)
      return {status,body:{...body,view}}
    return {status,body}
  }
  ctx.check()
  if(action.kind==='folders')return {status:200,body:await folders(ctx,cmd)}
  if(action.kind==='projectFiles'){
    const body=ctx.readProject(identifier(action.workspaceGrantId),action.operation,action.path)
    ctx.check()
    return {status:200,body}
  }
  if(action.kind==='projects'){
    // Discover only on opening the picker. IDs are resolved on the host, never by a supplied path.
    const scope=ctx.store.nativeProjects.scope(connectionId)
    if(scope&&(scope.node!==ctx.nodeId||scope.kind!==cmd.harness))throw changed()
    const result=await call(base+'/native-projects',{connection_id:connectionId,revision:bindingRevision,
      action:action.projectId===undefined?'list':'select',project_id:action.projectId})
    if(action.projectId===undefined){
      const list=result as import('@synbeat/types').NativeProjectList
      return {status:200,body:{enabled:list.enabled,projects:list.projects.map(({id,name,updatedAt,directoryOnly,previouslySelected})=>
        ({id,name,updatedAt,directoryOnly,previouslySelected}))}}
    }
    const {id,workspace_id,workspace_name,device_name}=result
    return {status:200,body:{id,workspace_id,workspace_name,device_name,agent_id:agentId,device_id:ctx.nodeId,
      read_only:false,project_memory:false,file_access:false,native_dsh:false,online:true,usable:true}}
  }
  if(action.kind==='history'){
    const grant=identifier(action.workspaceGrantId)
    if(!['list','preview','resume','fork','current'].includes(action.operation))throw changed()
    if(!ctx.store.nativeProjects.grant(agentId,grant)){
      const local=ctx.store.workspaceGrant(agentId,grant)
      if(!local||!(await ctx.roster()).some(g=>g.agent_id===agentId&&g.id===grant&&g.device_id===ctx.nodeId&&
        g.online&&g.usable!==false&&g.workspace_id===local.workspace_id))throw changed()
    }
    const result=await call(base+'/sessions/'+part(sessionId)+'/native-history',{
      connection_id:connectionId,revision:bindingRevision,workspace_grant_id:grant,action:action.operation,id:action.ref})
    return {status:200,body:result}
  }
  if(action.kind==='codexWriter'||action.kind==='codexFork'){
    if(cmd.harness!=='codex')throw changed()
    const result=await call(base+'/sessions/'+part(sessionId)+'/native-history',{
      connection_id:connectionId,revision:bindingRevision,workspace_grant_id:identifier(action.workspaceGrantId),
      action:action.kind==='codexWriter'?'writer':'branch',id:action.kind==='codexFork'?identifier(action.sourceSessionId):undefined})
    // Never forward a CLI thread ID or a local transcript.
    return {status:200,body:action.kind==='codexWriter'
      ?{writerLocked:result.writerLocked,canFork:result.canFork,...(result.needsReconnect===true?{needsReconnect:true}:{})}:{linked:result.linked===true}}
  }
  const last=ctx.store.nativeTasks.folderForSession(agentId,sessionId)
  if(last&&(last.connectionId!==connectionId||last.nodeId!==ctx.nodeId))throw changed()
  if(action.kind==='permission'){
    if(action.mode!=='request'&&(cmd.harness!=='codex'||action.mode!=='full'))throw new LocalDataError(422,'只能在本机开启无人值守。')
    // Reuse the local preference. The signed folder and sandbox stay unchanged.
    const response=await ctx.dispatch(new Request(base+'/sessions/'+part(sessionId)+'/native-permission',{
      method:'PUT',signal,headers:{'content-type':'application/json'},body:JSON.stringify({mode:action.mode})}))
    if(!response)throw changed()
    return {status:response.status,body:await response.json()}
  }
  if(action.kind==='toolDetail'){
    if(!cmd.parts||!Number.isInteger(action.index)||action.index<0||action.index>=64)throw new LocalDataError(422,'工具记录无效。')
    const view=await ctx.view?.(identifier(action.taskId))
    ctx.check()
    signal.throwIfAborted()
    if(!view||view.task.id!==action.taskId||view.task.agentId!==agentId||view.task.sessionId!==sessionId||
        view.task.connectionId!==connectionId||view.task.nodeId!==ctx.nodeId)throw new LocalDataError(404,'未找到工具记录。')
    const tool=view.content.tools[action.index]
    if(!tool||toolRevision(tool)!==action.revision)throw new LocalDataError(409,'工具记录已更新，请刷新会话。')
    return {status:200,body:{arguments:tool.arguments,result:tool.result}}
  }
  if(action.kind==='view'){
    const query=new URLSearchParams()
    if(action.follow){query.set('follow',identifier(action.follow));query.set('cursor',String(action.cursor??0))}
    if(action.before)query.set('before',identifier(action.before))
    const result=await call(task+'?'+query)
    if(cmd.parts&&result.delta?.tools)result.delta.tools=projectTools(result.delta.id,result.delta.tools)
    if(result.items){
      result.items=result.items.filter((row:NativeRuntimeTaskView)=>row.task.connectionId===connectionId&&row.task.nodeId===ctx.nodeId)
      if(cmd.parts)result.items=result.items.map(projectView)
      // Page whole turns. The transport splits a large single turn without
      // changing transcript offsets, controls or the history cursor.
      let total=0
      for(let i=result.items.length-1;i>=0;i--){
        total+=Buffer.byteLength(JSON.stringify(result.items[i]))+1
        if(total>384*1024&&i<result.items.length-1){
          result.items=result.items.slice(i+1)
          result.more=true
          break
        }
      }
      if(!action.before&&!action.follow){
        const tag=createHash('sha256').update(JSON.stringify(result)).digest('hex')
        if(action.ifNoneMatch===tag)return {status:200,body:{unchanged:true}}
        result.tag=tag
      }
    }
    return {status:200,body:result}
  }
  if(action.kind==='warm'){
    // Hints cannot create a grant, restore a project, send draft text or start work.
    const id=identifier(action.workspaceGrantId)
    const project=ctx.store.nativeProjects.grant(agentId,id)
    const saved=project??ctx.store.workspaceGrant(agentId,id)
    if(!saved||saved.node_id!==ctx.nodeId||last&&last.workspaceRef!==saved.workspace_id||
       project&&(project.connection!==connectionId||project.kind!==cmd.harness||ctx.store.nativeProjects.restricted(project.path)))throw changed()
    return {status:200,body:await call(task+'?warm=1',{connection_id:connectionId,revision:bindingRevision,workspace_grant_id:id,publish:true})}
  }
  if(action.kind==='submit'){
    // A tool project has its own device-scoped grant. Do not paginate all
    // account devices for it. Preparation still checks the local folder identity,
    // account, consent and the Hub's active grant before dispatch.
    let grantId=identifier(action.workspaceGrantId)
    const project=ctx.store.nativeProjects.grant(agentId,grantId)
    if(project){
      if(project.connection!==connectionId||project.kind!==cmd.harness||project.node!==ctx.nodeId||
        ctx.store.nativeProjects.restricted(project.path)||last&&last.workspaceRef!==project.workspace_id)throw changed()
      if(!ctx.projectReady?.(project.id,grantId)){
        const restored=await call(base+'/native-projects',{action:'restore',project_id:project.id,connection_id:connectionId,revision:bindingRevision})
        if(restored.id!==grantId||restored.workspace_id!==project.workspace_id)throw changed()
      }
    }else{
      // A grant already scoped to this agent is checked by nativeLocalContext
      // and again by the Hub transaction. Only shared/pending folders need the roster.
      const saved=ctx.store.workspaceGrant(agentId,grantId)
      if(saved){
        if(saved.node_id!==ctx.nodeId||!saved.workspace_id.startsWith('local-space:')||
           last&&last.workspaceRef!==saved.workspace_id)throw changed()
      }else{
        const {items}=await folders(ctx,cmd)
        const folder=items.find(row=>row.id===grantId)
        if(!folder||last&&last.workspaceRef!==folder.workspace_id||folder.workspace_id.startsWith('native-project:'))throw changed()
        if(folder.agent_id!==agentId){
          const pending=folder.agent_id===''
          const grant=await call(base+'/workspace-grants',{workspace_id:folder.workspace_id,read_only:folder.read_only,
            project_memory:pending&&folder.project_memory,file_access:pending&&!!folder.file_access})
          const saved=ctx.store.workspaceGrant(agentId,grant.id)
          if(!saved||saved.workspace_id!==folder.workspace_id||!!saved.read_only!==folder.read_only)throw changed()
          grantId=grant.id
        }
      }
    }
    const result=await call(task,{message:action.message,request_id:action.requestId,workspace_grant_id:grantId,
      expected_connection_id:connectionId,expected_revision:bindingRevision})
    return acknowledge(201,result,result.id)
  }
  const receipt=ctx.store.nativeTasks.get(action.taskId)
  const source=receipt?JSON.parse(receipt.task_json):action.kind==='review'
    ? ctx.store.nativeTasks.views(agentId,sessionId).find(row=>row.task.id===action.taskId)?.task:undefined
  if(!source||source.agentId!==agentId||source.sessionId!==sessionId||source.nodeId!==ctx.nodeId||source.connectionId!==connectionId)throw changed()
  const path=task+'/'+part(action.taskId)
  if(action.kind==='cancel')return acknowledge(200,await call(path+'/cancel',{}),action.taskId)
  if(action.kind==='decision')return acknowledge(200,await call(path+'/approvals/'+part(action.approvalId),{decision:action.decision,action_digest:action.digest}),action.taskId)
  if(action.kind==='review'&&action.processStopped===true&&action.filesChecked===true)
    return {status:200,body:await call(path+'/review',{version:1,process_stopped:true,files_checked:true})}
  throw new LocalDataError(422,'远程请求格式无效。')
}
