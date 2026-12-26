import { localText, currentLanguage } from '../language'
import { useEffect, useRef, useState } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import { bindingWorkspaceGrantId, type LocalExecutionEnvironment, type PrivateExecutionMode, type PrivateExecutionView, type PrivateLoopPermissionMode, type PrivateTask, type SelectExecutionEnvironment } from '@synbeat/types'
import { api, ApiError, watchPrivateTask, type AgentSession } from '../api'
import { Button } from './ui/button'
import { ChatMarkdown } from './chat/ChatMarkdown'
import { environmentStatus, savedFolderIssue } from '../executionEnvironment'
import { cloudTaskPhases, reconcilePrivateTask } from '../privateTaskState'
import { sameContent } from '../pollGuards'

// Request identifiers must also work on explicitly trusted HTTP Hub origins.
export const privateRequestId=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,'0')).join('')
export const isPrivateTaskActive=(task:PrivateTask|null|undefined)=>Boolean(task&&['queued','running','cancelling'].includes(task.state))
export function usePrivateExecutionControl(agentId:string|undefined,session:AgentSession|null,supported:boolean,onHistory:()=>void,agentModelKey?:string,pushedEvents=false){
  const scope=(agentId||'')+':'+(session?.id||'')
  const legacyHubDevice=session?.execution_kind==='hub-device'
  const hubManaged=session?.execution_kind==='hub-loop'||legacyHubDevice
  const eligible=Boolean(supported&&agentId&&session?.agent_id===agentId&&!session.closed_at&&hubManaged&&(!window.synbeatDesktop||session.shared))
  const fixedWorkspace=Boolean(session?.work_delegation)
  const [data,setData]=useState<{scope:string;view:PrivateExecutionView}|null>(null)
  const [error,setError]=useState(''),[unavailable,setUnavailable]=useState(false)
  const [operations,setOperations]=useState<Record<string,number>>({})
  type OperationKind='configuration'|'permission'|'task'
  const operationKey=(kind:OperationKind)=>JSON.stringify([scope,kind])
  const pending=(kind:OperationKind)=>Boolean(operations[operationKey(kind)])
  const permissionBusy=pending('permission')||pending('configuration')
  const busy=permissionBusy||pending('task')
  const [environmentDialog,setEnvironmentDialog]=useState<'select'|'reauthorize'|null>(null)
  const setEnvironmentOpen=(open:boolean)=>setEnvironmentDialog(open?'select':null)
  const opened=useRef('')
  const [local,setLocal]=useState<{scope:string;value:LocalExecutionEnvironment}|null>(null)
  const localRef=useRef(local);localRef.current=local
  const refreshLocal=async()=>{
    if(!window.synbeatDesktop||!agentId||!session)return null
    const value=await api.localExecutionEnvironment(agentId,session.id)
    if(current.current===scope){setLocal({scope,value});localRef.current={scope,value}}
    return value
  }
  const [localTools,setLocalTools]=useState<{scope:string;value:Awaited<ReturnType<typeof api.localCloudTools>>}|null>(null)
  const current=useRef(scope);current.current=scope
  const permissionUpdates=useRef(new Map<string,Promise<void>>())
  const viewRevision=useRef(0)
  const history=useRef(onHistory);history.current=onHistory
  const acknowledged=useRef(new Set<string>()),requests=useRef(new Map<string,{key:string;id:string}>())
  const view=eligible&&data?.scope===scope?data.view:null
  const hubDevice=legacyHubDevice||Boolean(view?.device_execution_modes?.includes('device_loop'))
  const streamTaskId=view?.task&&(view.task.execution_mode==='cloud_loop'||hubDevice)&&isPrivateTaskActive(view.task)?view.task.id:undefined
  const refreshHistory=(task:PrivateTask)=>{
    if(isPrivateTaskActive(task)||acknowledged.current.has(task.id))return
    acknowledged.current.add(task.id)
    history.current()
  }
  const acceptTask=(task:PrivateTask)=>{
    const taskScope=task.agent_id+':'+task.session_id
    if(current.current!==taskScope)return
    viewRevision.current++
    setData(previous=>previous?.scope===taskScope?{scope:taskScope,view:{...previous.view,task:reconcilePrivateTask(previous.view.task,task)}}:previous)
    refreshHistory(task)
  }
  useEffect(()=>{
    const initialTask=view?.task
    if(!streamTaskId||!initialTask)return
    const controller=new AbortController()
    let retry:ReturnType<typeof setTimeout>|undefined
    const connect=()=>{
      void watchPrivateTask(initialTask,controller.signal,task=>{
        if(controller.signal.aborted||current.current!==scope)return
        setData(previous=>previous?.scope===scope&&previous.view.task?.id===task.id
          ?{scope,view:{...previous.view,task:reconcilePrivateTask(previous.view.task,task)}}:previous)
        refreshHistory(task)
      }).catch(error=>{
        if(!controller.signal.aborted&&!(error instanceof ApiError&&[401,403,404,409].includes(error.status))){
          retry=setTimeout(connect,2000)
        }
      })
    }
    connect()
    return()=>{controller.abort();clearTimeout(retry)}
  },[scope,streamTaskId])
  const refresh=async()=>{
    if(!eligible||!agentId||!session)return null
    const revision=viewRevision.current
    const value=await api.privateExecutionView(agentId,session.id)
    if(current.current===scope&&revision===viewRevision.current){
      setData(previous=>{
        const next={scope,view:{...value,task:reconcilePrivateTask(previous?.scope===scope?previous.view.task:null,value.task)}}
        // An unchanged poll keeps the previous view: its readers re-render on any new object.
        return previous?.scope===scope&&sameContent(previous.view,next.view)?previous:next
      })
      setUnavailable(false)
    }
    if(window.synbeatDesktop&&localRef.current?.scope!==scope)await refreshLocal().catch(()=>null)
    const boundGrantId=bindingWorkspaceGrantId(value.binding)
    if(window.synbeatDesktop&&value.binding&&(boundGrantId||value.binding.execution_mode==='cloud_loop'&&value.binding.execution_target!=='cloud_sandbox')){
      const local=await api.localCloudTools(agentId,session.id,boundGrantId??value.binding.consent_id).catch(()=>null)
      if(current.current===scope)setLocalTools(local?{scope,value:local}:null)
    }else if(current.current===scope)setLocalTools(null)
    return value
  }
  const refreshedModelKey=useRef('')
  useEffect(()=>{
    let live=true,polling=false,dirty=false,timer:ReturnType<typeof setTimeout>|undefined
    setError('');setUnavailable(false);setEnvironmentOpen(false)
    // The first read of a session belongs to this poll. The model-key effect
    // below only answers a later change of the Agent's model binding.
    const poll=async()=>{
      if(!live)return
      if(polling){dirty=true;return}
      polling=true;dirty=false
      let delay=6000
      try{
        const value=await refresh()
        if(!live||!value)return
        if(isPrivateTaskActive(value.task))delay=value.task?.execution_mode==='cloud_loop'||legacyHubDevice||value.device_execution_modes?.includes('device_loop')?6000:1200
        // A computer goes offline when its heartbeat runs out, which writes nothing
        // on the device. Without pushed events this poll is what notices it. With
        // them the Hub raises the event itself, and this is only the fallback for one that was missed.
        else if(value.binding?.enabled)delay=pushedEvents?60000:15000
        if(value.task)refreshHistory(value.task)
      }catch(error){if(live)setUnavailable(true);if(live&&error instanceof ApiError&&[401,403,404].includes(error.status)){setData(null);history.current()}}
      finally{polling=false}
      if(live)timer=setTimeout(()=>void poll(),document.visibilityState==='visible'?(dirty?0:delay):10000)
    }
    const resume=()=>{if(document.visibilityState==='visible'){clearTimeout(timer);void poll()}}
    const invalidate=(event:Event)=>{
      const data=(event as CustomEvent<{type?:string;agent_id?:string;session_id?:string;room_id?:string}>).detail
      // The Hub also tells this account when the settings of this session changed on
      // another device, or when one of its computers was registered, replaced or
      // revoked. Both change what this control shows.
      if(data?.type==='hub.reconnected'||data?.type==='workspace.changed'||data?.type==='device.changed'||
        (['execution.changed','approval.changed','binding.changed'].includes(data?.type||'')&&!data.room_id&&data.agent_id===agentId&&data.session_id===session?.id))resume()
    }
    if(eligible)window.addEventListener('synbeat:hub-event',invalidate)
    if(eligible){refreshedModelKey.current=agentModelKey??'';void poll();document.addEventListener('visibilitychange',resume);window.addEventListener('synbeat:resume',resume);window.addEventListener('online',resume);window.addEventListener('pageshow',resume)}
    return()=>{live=false;clearTimeout(timer);window.removeEventListener('synbeat:hub-event',invalidate);document.removeEventListener('visibilitychange',resume);window.removeEventListener('synbeat:resume',resume);window.removeEventListener('online',resume);window.removeEventListener('pageshow',resume)}
  },[scope,eligible,pushedEvents])
  useEffect(()=>{
    if(!eligible||!agentModelKey||refreshedModelKey.current===agentModelKey)return
    refreshedModelKey.current=agentModelKey
    void refresh().catch(()=>undefined)
  },[agentModelKey,eligible])
  const act=async(operation:()=>Promise<unknown>,refreshAfter=true,kind:OperationKind='configuration')=>{
    const key=operationKey(kind)
    setOperations(previous=>({...previous,[key]:(previous[key]??0)+1}));setError('')
    try{
      await operation()
      if(refreshAfter){await refreshLocal().catch(()=>null);await refresh()}
    }catch(e){
      if(current.current===scope)setError(e instanceof Error?e.message:localText("Action incomplete. Try again.", "操作未完成，请重试。"))
      const recover=async()=>{await refreshLocal().catch(()=>null);await refresh().catch(()=>{if(current.current===scope)setUnavailable(true)})}
      // A failed send must release the composer immediately; recovery reads can
      // themselves time out and are not part of the submission acknowledgement.
      if(kind==='task'||kind==='permission')void recover();else await recover()
      throw e
    }finally{
      setOperations(previous=>{const next={...previous};if(next[key]>1)next[key]--;else delete next[key];return next})
    }
  }
  const localEnvironment=local?.scope===scope?local.value:null
  const localToolStatus=localTools?.scope===scope?localTools.value:null
  // PostgreSQL Hub identifies the grant in binding.workspace_grant_id; legacy SQLite encoded it in consent_id.
  const bindingGrantId=bindingWorkspaceGrantId(view?.binding)
  const ownsByGrant=Boolean(bindingGrantId&&localToolStatus?.workspace_grant_id===bindingGrantId)
  const localConsent=bindingGrantId?localToolStatus?.consent_id:localEnvironment?.device_consent_id
  const ownsDeviceWorkspace=ownsByGrant||Boolean(localConsent&&localConsent===view?.binding?.consent_id)
  const binding=view?.binding
  const executionWorkspace=binding?.enabled&&binding.workspace_ref&&(binding.execution_target==='cloud_sandbox'||ownsDeviceWorkspace)
    ? {id:binding.workspace_ref,name:binding.workspace_name}
    : undefined
  const folderIssue=savedFolderIssue(view,session)
  const requiresSetup=eligible&&!fixedWorkspace&&Boolean(view)&&(view?.device_workspaces ? !binding?.enabled
    : binding?.execution_target!=='cloud_sandbox'&&(!binding?.enabled||(localEnvironment?.setup_required??session?.execution_setup_required??false)))
  useEffect(()=>{if(requiresSetup&&!folderIssue&&opened.current!==scope){opened.current=scope;setEnvironmentOpen(true)}},[requiresSetup,scope,folderIssue])
  return {scope,eligible,hubManaged,hubDevice,fixedWorkspace,ownsDeviceWorkspace,view,folderIssue,error,busy,permissionBusy,unavailable,localEnvironment,environmentOpen:!fixedWorkspace&&Boolean(environmentDialog),setEnvironmentOpen,reauthorizeWorkspace:()=>setEnvironmentDialog('reauthorize'),reauthorizingWorkspace:environmentDialog==='reauthorize',refreshEnvironment:async()=>{const candidate=await refreshLocal().catch(()=>null);return [await refresh(),candidate] as const},requiresSetup,
    pickWorkspace:async()=>{let selected:string|undefined;await act(async()=>{const value=await api.pickExecutionWorkspace(agentId!,session!.id);selected=value.selected_id;if(current.current===scope)setLocal({scope,value})});return selected},
    selectAgentWorkspace:(id:string,mode:PrivateExecutionMode,config?:{provider_id:string;model:string}|null,selected?:import('@synbeat/types').AgentDeviceWorkspaceGrant)=>act(async()=>{
      const grant=view?.device_workspaces?.find(item=>item.id===id)??(selected?.agent_id===agentId&&selected?.id===id?selected:undefined)
      if(view?.settings_version!==undefined&&(!grant?.version||!grant.grant_id))throw new Error(localText("Workspace permissions changed. Refresh and retry.", "工作区授权信息已变化，请刷新后重试。"))
      await api.selectAgentWorkspace(agentId!,session!.id,id,mode,config,view?.settings_version===undefined?undefined:{version:view.settings_version,grant_version:grant!.version!,expected_grant_id:grant!.grant_id!})
      history.current()
    }),
    selectSandboxWorkspace:(id:string,readOnly:boolean,projectMemory:boolean,cloudConfig?:{provider_id:string;model:string}|null)=>act(async()=>{
      await api.bindCloudSandbox(agentId!,session!.id,{enabled:true,workspace_id:id,read_only:readOnly,project_memory:projectMemory,...(cloudConfig!==undefined?{cloud_config:cloudConfig}:{}),version:view?.settings_version})
      history.current()
    }),
    followAgentModel:()=>act(async()=>{
      await api.configureCloudExecution(agentId!,session!.id,{provider_id:null,model:null,version:view?.settings_version})
      history.current()
    }),
    selectEnvironment:(value:SelectExecutionEnvironment,config?:{provider_id:string;model:string}|null)=>act(async()=>{
      if(window.synbeatDesktop){
        const selected=await api.selectExecutionEnvironment(agentId!,session!.id,{...value,settings_version:view?.settings_version,...(value.mode==='cloud_loop'&&config!==undefined?{cloud_config:config}:{})})
        if(current.current===scope)setLocal({scope,value:selected})
      }else{
        if(value.execution_target!=='cloud_sandbox')throw new Error(localText("Authorize local tools in the app on the target computer.", "本机工具需要在目标电脑的 App 中授权。"))
        await api.bindCloudSandbox(agentId!,session!.id,{enabled:true,workspace_id:value.workspace_id,read_only:value.read_only,project_memory:value.project_memory,...((config!==undefined?config:value.cloud_config)!==undefined?{cloud_config:config!==undefined?config:value.cloud_config}:{}),version:view?.settings_version})
      }
      history.current()
    }),memoryTarget:agentId&&session?{agentId,sessionId:session.id}:null,enabled:Boolean(view?.binding?.enabled),active:isPrivateTaskActive(view?.task),
    executionWorkspace,acceptTask,
    localApprovals:ownsDeviceWorkspace&&binding?.execution_mode==='cloud_loop'?localToolStatus?.approvals||[]:[],
    decideLocal:(id:string,decision:'approved'|'rejected',digest:string)=>act(async()=>{
      await api.decideCloudTool(agentId!,session!.id,id,decision,digest)
      setLocalTools(previous=>previous?.scope===scope?{scope,value:{...previous.value,approvals:previous.value.approvals.filter(item=>item.id!==id)}}:previous)
    },false,'task'),
    allow:(enabled:boolean,mode:'device_loop'|'cloud_loop'='cloud_loop',readOnly=false,config?:{provider_id:string;model:string},projectMemory=false)=>act(async()=>{
      if(!enabled&&view?.binding?.execution_target==='cloud_sandbox')return api.bindCloudSandbox(agentId!,session!.id,{enabled:false,version:view.settings_version})
      if(enabled&&mode==='cloud_loop'&&config)await api.configureCloudExecution(agentId!,session!.id,{...config,version:view?.settings_version})
      const previous=view?.binding?.execution_mode||'cloud_loop'
      if(enabled&&view?.binding?.enabled&&previous!==mode){
        if(previous==='cloud_loop')await api.allowCloudExecution(agentId!,session!.id,false,false)
        else await api.allowPrivateExecution(agentId!,session!.id,false)
      }
      return mode==='cloud_loop'?api.allowCloudExecution(agentId!,session!.id,enabled,readOnly,projectMemory):api.allowPrivateExecution(agentId!,session!.id,enabled)
    }),
    setPermissionMode:(mode:PrivateLoopPermissionMode)=>{
      const pending=permissionUpdates.current.get(scope)
      if(pending)return pending
      const update=act(async()=>{
        viewRevision.current++
        let value:Awaited<ReturnType<typeof api.setPrivatePermissionMode>>
        try { value=await api.setPrivatePermissionMode(agentId!,session!.id,binding!.consent_id,mode,view?.settings_version) }
        catch(error) {
          if(!(error instanceof ApiError)||error.status!==409)throw error
          const latest=await api.privateExecutionView(agentId!,session!.id)
          // A stale preference revision is safe to refresh; a new workspace
          // consent must still be explicitly confirmed by the user.
          if(!latest.binding?.enabled||latest.binding.consent_id!==binding!.consent_id)throw error
          value=await api.setPrivatePermissionMode(agentId!,session!.id,binding!.consent_id,mode,latest.settings_version)
        }
        viewRevision.current++
        // A permission response may have read task state before a concurrent
        // send committed. Only submission/polling/streaming owns task updates.
        if(current.current===scope)setData(previous=>previous?.scope===scope&&previous.view.binding?.consent_id===binding!.consent_id&&(value.settings_version??0)>=(previous.view.settings_version??0)
          ?{scope,view:{...previous.view,...value,task:previous.view.task}}:previous)
      },false,'permission').finally(()=>{permissionUpdates.current.delete(scope)})
      permissionUpdates.current.set(scope,update)
      return update
    },
    waitPermissionUpdate:(agent:string,sid:string)=>permissionUpdates.current.get(agent+':'+sid),
    submit:async(text:string,consentId:string,initialRequestId?:string)=>{
      await permissionUpdates.current.get(scope)
      const key=JSON.stringify([text,consentId])
      const pending=requests.current.get(scope)
      const id=pending?.key===key?pending.id:initialRequestId||privateRequestId()
      requests.current.set(scope,{key,id})
      await act(async()=>{
        const task=await api.submitPrivateTask(agentId!,session!.id,text,id,consentId)
        acceptTask(task)
      },false,'task')
      if(requests.current.get(scope)?.id===id)requests.current.delete(scope)
    },
    control:(type:'cancel'|'approval'|'review',id?:string,decision?:'approved'|'rejected',actionDigest?:string)=>act(async()=>{
      const deviceReview=type==='review'&&view?.task?.execution_target==='device'
      if(deviceReview&&!window.confirm(localText("Verify the task process stopped on the device and check for file changes. Confirmation allows new tasks. Have you completed these checks?", "请确认执行设备上的任务进程已经停止，并检查本次任务可能修改的文件。确认后允许发起新任务，是否已完成这些检查？")))return
      const task=await api.controlPrivateTask(agentId!,session!.id,view!.task!.id,{type,id,decision,action_digest:actionDigest,request_id:privateRequestId(),...(deviceReview?{process_stopped:true}:{}),...(type==='review'&&view?.settings_version!==undefined?{settings_version:view.settings_version}:{})})
      if(type==='approval'&&current.current===scope){
        viewRevision.current++
        setData(previous=>previous?.scope===scope&&previous.view.task?.id===task.id
          ?{scope,view:{...previous.view,task:reconcilePrivateTask(previous.view.task,task)}}:previous)
        refreshHistory(task)
      }
    },type!=='approval','task'),
  }
}
export type Control=ReturnType<typeof usePrivateExecutionControl>
export function PrivateEnvironmentTrigger({control,loading=false,onOpen,native}:{native?:{name?:string;title?:string;restoring?:boolean};control:Control;loading?:boolean;onOpen?:()=>void}){
  const {view,localEnvironment,unavailable}=control
  const current=!loading&&control.eligible
  const status=current?environmentStatus(view,localEnvironment,unavailable,control.folderIssue):null
  const binding=current?view?.binding:null
  const sandbox=binding?.execution_target==='cloud_sandbox'
  const offlineSandbox=sandbox&&(!view?.cloud_sandbox?.public_network||binding?.read_only)
  const location=sandbox?localText("Cloud sandbox", "云端沙箱"):binding?.device_name
  const activeModel=view?.cloud_config?.model
  const modelDiffers=Boolean(view?.cloud_config_overridden&&view.agent_model&&(view.cloud_config?.provider_id!==view.agent_model.provider_id||view.cloud_config?.model!==view.agent_model.model))
  const open=native?onOpen:control.fixedWorkspace?undefined:onOpen||(current?()=>control.setEnvironmentOpen(true):undefined)
  const issue=current&&!native?control.folderIssue:undefined
  const name=native?native.name:issue?.name||binding?.workspace_name
  const modelLabel=activeModel?(currentLanguage()==='en'?`Model ${activeModel}${view?.cloud_config_overridden?' (chat override)':''}`:`模型 ${activeModel}${view?.cloud_config_overridden?'（本会话指定）':''}`):undefined
  const title=native?.title??(loading?localText("Loading execution environment", "正在加载执行环境"):open
    ?[issue?.device||location,name,modelLabel,status?.label,issue?.hint].filter(Boolean).join(' · ')
    :localText("This chat does not support environment changes", "当前会话不支持更改执行环境"))
  return <Button type="button" variant="ghost" size="sm" className="min-w-0" aria-label={localText("Execution environment", "执行环境")} title={title}
    data-testid="execution-environment-trigger" data-ready={native?Boolean(native.name):status?.ready??false} disabled={loading||control.busy||!open} onClick={open}>
    <SlidersHorizontal/>
    <span className="truncate">{native?.restoring?localText("Restoring folder…","正在恢复目录…"):name||(!native&&status?status.label:localText("Execution environment", "执行环境"))}</span>
    {issue?<span className="shrink-0 text-xs text-muted-foreground">· {status?.label}</span>:modelDiffers
      ?<span className="shrink-0 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">{localText("Model pinned", "已固定模型")}</span>
      :!native&&name&&status&&(!status.ready||offlineSandbox)&&<span className="shrink-0 text-[10px] text-muted-foreground">{status.ready?localText("Tools offline", "工具无网络"):status.label}</span>}
  </Button>
}

export function PrivateExecutionControl({control,inHistory,inlineReply=false}:{control:Control;inHistory:boolean;inlineReply?:boolean}){
  if(!control.eligible)return null
  const {view}=control,task=view?.task,binding=view?.binding
  const showTask=Boolean(task&&((isPrivateTaskActive(task)&&!inlineReply)||(!inHistory&&!inlineReply)||task.requires_review||task.state==='interrupted'||task.snapshot.phase==='waiting-local-approval'))
  if(!showTask&&!control.error)return null
  const labels:Record<string,string>={queued:task?.execution_mode==='cloud_loop'?localText("Waiting for cloud execution", "等待云端执行"):localText("Waiting for device to start", "等待设备开始"),running:task?.execution_mode==='cloud_loop'?(task.execution_target==='cloud_sandbox'?localText("Agent on Hub, tools in cloud sandbox", "智能体在 Hub 运行，工具在云端沙箱执行"):localText("Cloud agent using local tools", "智能体正在云端运行，工具在本机执行")):localText("Running locally", "正在本机执行"),cancelling:localText("Stopping", "正在停止"),completed:localText("Completed", "已完成"),failed:localText("Run failed", "执行失败"),cancelled:localText("Stopped", "已停止"),interrupted:localText("Run interrupted. Review results", "执行已中断，需要检查结果")}
  return <div data-testid="private-execution-control" className="ml-11 space-y-2 text-xs">
    {showTask&&task&&<div data-testid="private-task-progress" className="space-y-2">
      {!inlineReply&&<><strong role="status" className="text-muted-foreground">{['queued','running','cancelling'].includes(task.state)&&task.execution_mode==='cloud_loop'&&cloudTaskPhases[task.snapshot.phase]|| (task.state==='queued'&&!binding?.online?(task.execution_mode==='cloud_loop'?localText("Waiting for cloud execution service", "等待云端执行服务恢复"):localText("Waiting for device to reconnect", "等待设备上线")):labels[task.state])}</strong>
      {!inHistory&&<p className="whitespace-pre-wrap text-muted-foreground">{task.message}</p>}
      {!inHistory&&task.snapshot.output&&<div className="break-words text-sm"><ChatMarkdown compact streaming={isPrivateTaskActive(task)}>{task.snapshot.output}</ChatMarkdown></div>}
      {isPrivateTaskActive(task)&&task.snapshot.model_requests?.retrying&&<p role="status" className="text-muted-foreground">{localText("Attempts: ", "已尝试")} {task.snapshot.model_requests.attempts} {localText(", retrying", "次，正在重试")}{task.snapshot.model_requests.last_error?`：${task.snapshot.model_requests.last_error}`:''}</p>}
      {task.error&&<p className={task.state==='cancelled'?'text-muted-foreground':'text-destructive'}>{task.error}</p>}</>}
      {task.snapshot.phase==='waiting-local-approval'&&<p>{localText("View and handle the full approval request in the app.", "此操作的完整授权信息需在 App 中查看和处理。")}</p>}
      {task.requires_review&&<Button size="sm" variant="secondary" disabled={control.busy} onClick={()=>void control.control('review').catch(()=>undefined)}>{localText("Results checked, allow new tasks", "已检查执行结果，允许发起新任务")}</Button>}
    </div>}
    {control.error&&<p role="alert" className="text-destructive">{control.error}</p>}
  </div>
}
