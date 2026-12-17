import { localText, currentLanguage } from '../language'
import { useEffect, useRef, useState } from 'react'
import type { PrivateExecutionView } from '@synbeat/types'
import { api, defaultModelForProvider, isUnregisteredOfficialModel, selectableProviderModels, type LlmProvider } from '../api'
import { boundEnvironmentChoice, cloudSandboxLabel, environmentMode, environmentStatus } from '../executionEnvironment'
import type { Control } from './PrivateExecutionControl'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'

export function ExecutionEnvironmentDialog({ control, localBusy = false, onPermissions, nativeAgentId }: { control: Control; localBusy?: boolean; onPermissions: () => void; nativeAgentId?: string }) {
  if (!control.view?.device_workspaces) return <LegacyEnvironmentDialog control={control} localBusy={localBusy} />
  if (!control.environmentOpen) return null
  return <DeviceEnvironmentDialog key={control.scope} control={control} localBusy={localBusy} onPermissions={onPermissions} nativeAgentId={nativeAgentId} />
}

function DeviceEnvironmentDialog({ control, localBusy, onPermissions, nativeAgentId }: { control: Control; localBusy: boolean; onPermissions: () => void; nativeAgentId?: string }) {
  const view = control.view!, grants = view.device_workspaces!, cloud = view.cloud_sandbox
  const binding = view.binding?.enabled ? view.binding : undefined
  const currentChoice = boundEnvironmentChoice(view)
  const agentModel = view.agent_model ?? null
  const [choice, setChoice] = useState(currentChoice)
  const [overrideModel, setOverrideModel] = useState(Boolean(view.cloud_config_overridden) || !agentModel)
  const [provider, setProvider] = useState(view.cloud_config?.provider_id || '')
  const [model, setModel] = useState(view.cloud_config?.model || '')
  const [providers, setProviders] = useState<LlmProvider[]>([])
  const [projectMemory, setProjectMemory] = useState(Boolean(binding?.project_memory))
  const [readOnly, setReadOnly] = useState(Boolean(binding?.read_only))
  const [error, setError] = useState('')
  const [nativeNode, setNativeNode] = useState('')
  const modelTouched = useRef(false)
  useEffect(() => {
    const controller = new AbortController()
    void control.refreshEnvironment().catch(() => undefined)
    if (nativeAgentId) void api.agentRuntimeBinding(nativeAgentId, controller.signal).then(result => {
      if (!controller.signal.aborted && result.connection && !result.connection.revokedAt) setNativeNode(result.connection.host.nodeId)
    }).catch(() => { if (!controller.signal.aborted) setError(localText("Cannot verify the Codex connection. Refresh and try again.", "无法确认 Codex 连接，请刷新后重试。")) })
    else void api.llmProviders(controller.signal).then(result => setProviders(result.items.filter(item => item.enabled)))
      .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : localText("Could not load model services.", "模型服务未能加载。")) })
    return () => controller.abort()
  }, [])
  useEffect(() => {
    if (modelTouched.current) return
    setOverrideModel(Boolean(view.cloud_config_overridden) || !view.agent_model)
    setProvider(view.cloud_config?.provider_id || '')
    setModel(view.cloud_config?.model || '')
  }, [view.cloud_config?.provider_id, view.cloud_config?.model, view.cloud_config_overridden, view.agent_model?.provider_id, view.agent_model?.model])
  const personalNative = Boolean(nativeAgentId)
  const target = grants.find(item => item.id === choice)
  const scopedGrants = grants.filter(item => !personalNative || item.device_id === nativeNode)
  const usableGrants = scopedGrants.filter(item => item.usable !== false)
  const invalidGrants = scopedGrants.filter(item => item.usable === false)
  const boundGrant = grants.find(item => item.id === currentChoice)
  const boundGrantInvalid = boundGrant?.usable === false
  const selectableGrants = boundGrantInvalid && boundGrant ? [boundGrant, ...usableGrants] : usableGrants
  const sandbox = choice.startsWith('cloud:')
  const cloudWorkspace = cloud?.items.find(item => `cloud:${item.id}` === choice)
  const existingDevice = choice === 'current-device' && currentChoice === choice
  const blocked = localBusy || control.busy || control.active || view.task?.requires_review
  const selectedProvider = providers.find(item => item.id === provider)
  const providerModels = selectableProviderModels(selectedProvider)
  const staleOfficialSelection = overrideModel && isUnregisteredOfficialModel(selectedProvider, model)
  const agentProviderObj = agentModel ? providers.find(item => item.id === agentModel.provider_id) : undefined
  const staleAgentOfficial = !overrideModel && Boolean(agentModel) && isUnregisteredOfficialModel(agentProviderObj, agentModel?.model)
  const modelReady = overrideModel
    ? Boolean(provider && model.trim() && !staleOfficialSelection)
    : Boolean(agentModel?.provider_id && agentModel.model && !staleAgentOfficial)
  const usableTarget = target && target.usable !== false ? target : undefined
  // The Agent always runs in the Hub ("brain"); the chosen computer folder only hosts tools.
  const ready = personalNative ? Boolean(usableTarget && usableTarget.device_id === nativeNode) : existingDevice || Boolean(view.cloud_supported && modelReady && (usableTarget || cloudWorkspace && cloud?.available))
  async function select() {
    setError('')
    const config = overrideModel
      ? { provider_id: provider, model: model.trim() }
      : (view.cloud_config_overridden ? null : undefined)
    try {
      // Reuse the directory selection; native task submission has its own signed execution path.
      if (target) await control.selectAgentWorkspace(target.id, 'cloud_loop', personalNative ? undefined : config)
      else if (cloudWorkspace) await control.selectSandboxWorkspace(cloudWorkspace.id, readOnly, projectMemory, config)
      control.setEnvironmentOpen(false)
    } catch (reason) { setError(reason instanceof Error ? reason.message : localText("Environment switch incomplete.", "环境切换未完成。")) }
  }
  return <Dialog open onOpenChange={open => { if (!control.busy) control.setEnvironmentOpen(open) }}><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-[580px]">
    <DialogHeader><DialogTitle>{localText("Choose execution environment", "选择执行环境")}</DialogTitle><DialogDescription>{personalNative ? localText("Choose an authorized folder on the computer running Codex. Codex uses its own account and model settings.", "选择 Codex 所在电脑上已授权的工作目录。使用 Codex 自己的账号和模型配置。") : localText("The agent runs in the cloud. Choose where tools run, either in a cloud sandbox or an authorized computer folder.", "智能体始终在云端运行；这里选择工具执行的位置：云端沙箱，或已授权的电脑目录。")}</DialogDescription></DialogHeader>
    <div className="space-y-3 text-sm">
      <label className="block space-y-1">{localText("Workspace", "工作空间")}<select aria-label={localText("Execution workspace", "执行工作空间")} className="w-full rounded-md border border-border bg-background p-2" value={choice} disabled={blocked} onChange={event => {
        const value = event.target.value
        setChoice(value)
        setProjectMemory(value === currentChoice && Boolean(binding?.project_memory))
        setReadOnly(value === currentChoice && Boolean(binding?.read_only))
      }}>
        <option value="" disabled>{localText("Choose workspace", "请选择工作空间")}</option>
        {!personalNative && currentChoice === 'current-device' && <option value="current-device">{binding?.device_name} · {binding?.workspace_name} {localText("· Authorized for this chat", "· 当前会话授权")}</option>}
        {!personalNative && cloud?.items.map(item => <option key={item.id} value={`cloud:${item.id}`} disabled={!cloud.available}>{cloud.public_network ? localText("Cloud sandbox", "云端沙箱") : cloudSandboxLabel()} · {item.name}{cloud.available ? '' : ' ' + localText("· Unavailable", "· 不可用")}</option>)}
        {selectableGrants.map(item => <option key={item.id} value={item.id} disabled={item.usable===false}>{item.device_name} · {item.workspace_name} · {item.usable===false?localText("Authorization expired for this chat", "授权已失效（当前会话）"):item.online ? localText("Online", "在线") : localText("Offline", "离线")} · {item.read_only ? localText("Read only", "只读") : localText("Read and write", "读写")}</option>)}
      </select></label>
      {boundGrantInvalid && <Alert variant="warning"><AlertIcon variant="warning" /><AlertDescription className="text-xs">{localText("Folder access expired. Choose another workspace or renew access under Manage agent permissions.", "当前会话绑定的电脑目录授权已失效，请改选其他工作空间，或前往「管理智能体执行权限」重新授权。")}</AlertDescription></Alert>}
      {personalNative && <p className="text-xs text-muted-foreground">{localText("Both folder permissions and the native permissions confirmed when connecting Codex apply. Submit and approve tasks in the app on this computer.", "目录权限与连接时确认的 Codex 原生权限共同生效。任务需要在这台电脑的 App 中提交与审批。")}</p>}
      {!personalNative && sandbox && <p className="text-xs text-muted-foreground">{readOnly ? localText("Read-only spaces allow file reads only.", "只读空间只允许读取文件。") : cloud?.public_network ? localText("Manage network access in the chat composer’s permissions menu.", "联网授权在对话输入框的权限菜单中管理。") : localText("Sandbox tools cannot access the internet. Choose an authorized computer workspace to use websites or external services.", "沙箱内的工具无法联网。需要访问网页或外部服务时，请选择已授权的电脑空间。")}</p>}
      {!personalNative && !view.cloud_supported && view.unavailable_reason && <p className="text-xs text-muted-foreground">{view.unavailable_reason}</p>}
      {usableTarget && (personalNative || view.cloud_supported || !view.unavailable_reason) && <p className="text-xs text-muted-foreground">{!personalNative&&view.device_execution_available===false?localText("You can save this device now. Its task service is still starting.", "可以保存设备选择，设备任务执行服务尚未就绪。"):usableTarget.online ? localText("The desktop app is online. Tools will run in the authorized folder on this computer.", "目标电脑的 App 已在线，工具将在这台电脑的授权目录中执行。") : localText("The computer is offline. Save your choice now and assign tasks once it reconnects.", "目标电脑离线。可以保存此选择，电脑重新上线后即可派活。")}</p>}
      {view.more_device_workspaces && <p className="text-xs text-muted-foreground">{localText("Showing the first 200 device workspaces. Remove unused grants in permission settings.", "仅显示前 200 个设备工作区，请在执行权限管理中整理不再使用的授权。")}</p>}
      {!usableGrants.length && <p className="text-xs text-muted-foreground">{invalidGrants.length ? localText("All folder grants have expired. Renew them under Manage agent permissions.", "现有电脑目录授权均已失效，请前往「管理智能体执行权限」重新授权。") : localText("This agent has no authorized computer workspace.", "这个智能体还没有已授权的电脑空间。")}</p>}
      {control.reauthorizingWorkspace && target?.read_only && <p className="text-xs text-muted-foreground">{localText("Update read and write permissions in the agent details on the target computer, then select the workspace again.", "请在目标电脑的智能体详情里更新读写权限，再重新选择工作空间。")}</p>}
      {!personalNative && choice && !existingDevice && view.cloud_supported && <div className="space-y-2.5 rounded-xl border border-border bg-muted/25 p-3">
        {agentModel && <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">{localText("Model settings", "模型配置")}</span>
          <div className="inline-flex rounded-lg bg-secondary p-0.5 text-xs" role="group" aria-label={localText("Model source", "模型来源")}>
            <button type="button" aria-pressed={!overrideModel} disabled={blocked} className={`rounded-md px-2.5 py-1 transition-colors ${!overrideModel ? 'bg-card font-medium text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'}`} onClick={() => { modelTouched.current = true; setOverrideModel(false) }}>{localText("Use agent settings", "跟随智能体")}</button>
            <button type="button" aria-pressed={overrideModel} disabled={blocked} className={`rounded-md px-2.5 py-1 transition-colors ${overrideModel ? 'bg-card font-medium text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'}`} onClick={() => { modelTouched.current = true; setOverrideModel(true); if (!provider && agentModel) { setProvider(agentModel.provider_id); setModel(agentModel.model) } }}>{localText("Override for this chat", "本会话单独指定")}</button>
          </div>
        </div>}
        {!overrideModel && agentModel ? (
          <div className="space-y-1.5 text-xs">
            <p className="m-0 text-foreground">{localText("Current agent model: ", "当前跟随智能体模型：")}<strong>{agentProviderObj?.name || agentModel.provider_id}</strong> · <span className="font-mono">{agentModel.model}</span></p>
            <p className="m-0 text-muted-foreground">{localText("Changes to the agent’s model will automatically apply here.", "后续修改智能体的模型绑定时，本会话会自动同步生效。")}</p>
            {staleAgentOfficial && <Alert variant="warning"><AlertIcon variant="warning" /><AlertDescription className="text-xs">{localText("The agent’s model “", "智能体当前绑定的模型「")}{agentModel.model}{localText("” is outside the beta quota. Change the model in agent details or override it for this chat.", "」未登记到内测额度池，无法调用。请在智能体详情中更换，或切换到“本会话单独指定”。")}</AlertDescription></Alert>}
          </div>
        ) : (
          <div className="space-y-2">
            <label className="block space-y-1">{localText("Cloud model service", "云端模型服务")}<select aria-label={localText("Cloud model service", "云端模型服务")} className="w-full rounded-md border border-border bg-background p-2" value={provider} disabled={blocked} onChange={event => {
              modelTouched.current = true
              const nextProvider = providers.find(item => item.id === event.target.value)
              setProvider(event.target.value)
              setModel(defaultModelForProvider(nextProvider))
            }}><option value="">{localText("Select model service", "选择模型服务")}</option>{provider && !providers.some(item => item.id === provider) && <option value={provider}>{provider}</option>}{providers.map(item => <option key={item.id} value={item.id}>{item.name}{item.official_pool ? ' ' + localText("· Beta quota", "· 内测额度") : ''}</option>)}</select></label>
            {selectedProvider?.official_pool ? (
              <label className="block space-y-1">{localText("Model", "模型")}<select aria-label={localText("Cloud model", "云端模型")} className="w-full rounded-md border border-border bg-background p-2" value={model} disabled={blocked} onChange={event => { modelTouched.current = true; setModel(event.target.value) }}>
                <option value="">{localText("Choose an enrolled beta model", "选择已登记的内测模型")}</option>
                {staleOfficialSelection && <option value={model}>{model}{localText(" (outside beta quota, unavailable)", "（未登记内测额度，不可用）")}</option>}
                {providerModels.map(item => <option key={item} value={item}>{item}</option>)}
              </select></label>
            ) : (
              <>
                <label className="block space-y-1">{localText("Model", "模型")}<input aria-label={localText("Cloud model", "云端模型")} list="private-device-models" className="w-full rounded-md border border-border bg-background p-2" value={model} disabled={blocked} onChange={event => { modelTouched.current = true; setModel(event.target.value) }} /></label>
                <datalist id="private-device-models">{providerModels.map(item => <option value={item} key={item} />)}</datalist>
              </>
            )}
            {staleOfficialSelection && <Alert variant="warning"><AlertIcon variant="warning" /><AlertDescription className="text-xs">{localText("“", "「")}{model}{localText("” is outside this beta quota. Requests will be denied. Choose an enrolled model or another service.", "」未登记到该内测额度池，调用会被拒绝。请改选已登记的内测模型，或切换其他模型服务。")}</AlertDescription></Alert>}
            {selectedProvider?.official_pool && !providerModels.length && <p className="m-0 text-xs text-destructive">{localText("No models are enrolled. Ask an organization admin to check beta model settings.", "该内测服务暂无可用的已登记模型，请联系组织管理员在设置中核对内测模型配置。")}</p>}
            {agentModel && <p className="m-0 text-xs text-muted-foreground">{localText("This chat will keep the chosen model even if the agent’s model changes.", "单独指定后，本会话将固定使用所选模型，不再随智能体模型变更自动切换。")}</p>}
          </div>
        )}
      </div>}
      {!personalNative && sandbox && <div className="flex flex-wrap gap-3 text-xs">
        <label className="flex gap-1"><input type="checkbox" checked={readOnly} disabled={blocked} onChange={event => setReadOnly(event.target.checked)} />{localText("Read only", "只读")}</label>
        <label className="flex gap-1"><input type="checkbox" checked={projectMemory} disabled={blocked} onChange={event => setProjectMemory(event.target.checked)} />{localText("Use space memory", "使用空间记忆")}</label>
      </div>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
    <DialogFooter>
      <Button variant="ghost" disabled={control.busy} onClick={() => { control.setEnvironmentOpen(false); onPermissions() }}>{localText("Manage agent permissions", "管理智能体执行权限")}</Button>
      <Button disabled={blocked || !ready} onClick={() => void select()}>{localText("Use this environment", "使用此环境")}</Button>
    </DialogFooter>
  </DialogContent></Dialog>
}

function LegacyEnvironmentDialog({control,localBusy=false}:{control:Control;localBusy?:boolean}) {
  const open=control.environmentOpen,local=control.localEnvironment,binding=control.view?.binding
  const status=environmentStatus(control.view,local,control.unavailable)
  const [workspace,setWorkspace]=useState(''),[projectMemory,setProjectMemory]=useState(false)
  const [target,setTarget]=useState<'device'|'cloud_sandbox'>('device')
  const [providers,setProviders]=useState<LlmProvider[]>([]),[provider,setProvider]=useState(''),[model,setModel]=useState(''),[error,setError]=useState(''),[loading,setLoading]=useState(false)
  useEffect(()=>{
    if(!open)return
    let live=true;setLoading(true);setError('')
    void Promise.all([control.refreshEnvironment(),api.llmProviders().catch(e=>{if(live)setError(e instanceof Error?e.message:localText("Could not load model services.", "模型服务未能加载。"));return {items:[] as LlmProvider[]}})]).then(([results,p])=>{
      if(!live)return
      const v=results[0],candidate=results[1]
      const activeBinding=v?.binding?.enabled?v.binding:undefined
      const cloud=activeBinding?.execution_target==='cloud_sandbox'
      setTarget(cloud?'cloud_sandbox':'device');setWorkspace(cloud?(activeBinding?.workspace_ref||v?.cloud_sandbox?.items[0]?.id||''):candidate?.current_id||'');setProjectMemory(Boolean(activeBinding?.project_memory))
      setProvider(v?.cloud_config?.provider_id||'');setModel(v?.cloud_config?.model||'');setProviders(p.items.filter(item=>item.enabled))
    },e=>{if(live)setError(e instanceof Error?e.message:localText("Could not load environment details.", "环境信息未能加载。"))}).finally(()=>{if(live)setLoading(false)})
    return()=>{live=false}
  },[open,control.scope])
  const sameReadOnlyBinding=Boolean(binding?.enabled&&binding.read_only&&binding.execution_target===target&&binding.workspace_ref===workspace)
  const authorizeWrite=control.reauthorizingWorkspace&&sameReadOnlyBinding
  const selectedProvider=providers.find(p=>p.id===provider)
  const providerModels=selectableProviderModels(selectedProvider)
  const staleOfficialSelection=isUnregisteredOfficialModel(selectedProvider,model)
  const change=async()=>{
    setError('')
    try{await control.selectEnvironment({mode:'cloud_loop',execution_target:target,workspace_id:workspace,read_only:sameReadOnlyBinding&&!authorizeWrite,project_memory:projectMemory},{provider_id:provider,model});control.setEnvironmentOpen(false)}catch(e){setError(e instanceof Error?e.message:localText("Cannot switch environments. Check permissions and try again.", "环境切换未完成，请检查当前授权后重试。"))}
  }
  const blocked=control.busy||loading||localBusy||control.active||Boolean(control.view?.task?.requires_review)
  const sandbox=target==='cloud_sandbox',cloud=control.view?.cloud_sandbox
  const ready=sandbox?Boolean(cloud?.available&&control.view?.cloud_supported&&provider&&model.trim()&&!staleOfficialSelection):Boolean(local&&local.cloud_available&&control.view?.cloud_supported&&provider&&model.trim()&&!staleOfficialSelection)
  return <Dialog open={open} onOpenChange={value=>{if(!control.busy)control.setEnvironmentOpen(value)}}><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-[580px]"><DialogHeader><DialogTitle>{localText("Choose execution environment", "选择执行环境")}</DialogTitle><DialogDescription>{localText("The agent runs in the cloud. Choose the tool location and workspace here. The agent keeps the same identity, chat history, and memory.", "智能体始终在云端运行，这里只选择工具执行的位置和工作空间。智能体身份、对话和智能体记忆继续使用同一套记录。")}</DialogDescription></DialogHeader>
    <div className="space-y-4 text-sm">
      {loading&&<p role="status">{localText("Checking environment and model services…", "正在确认环境与模型服务…")}</p>}
      <fieldset className="space-y-2"><legend className="mb-2 font-medium">{localText("Tool location", "工具执行位置")}</legend><div className="flex flex-wrap gap-2"><Button aria-pressed={!sandbox} variant={!sandbox?'default':'secondary'} disabled={blocked||!window.synbeatDesktop} onClick={()=>{setTarget('device');setWorkspace(local?.current_id||'')}}>{localText("This computer", "这台电脑")}</Button>{(!control.hubDevice||control.view?.cloud_supported)&&<Button aria-pressed={sandbox} variant={sandbox?'default':'secondary'} disabled={blocked||!control.view?.cloud_supported} onClick={()=>{setTarget('cloud_sandbox');setWorkspace(binding?.execution_target==='cloud_sandbox'?binding.workspace_ref||'':cloud?.items[0]?.id||'')}}>{cloudSandboxLabel()}</Button>}</div></fieldset>
      {!window.synbeatDesktop&&<p className="text-xs text-muted-foreground">{localText("Open this chat in the app on the target computer and grant access to local tools.", "要使用本机工具，请在目标电脑的 App 打开此会话并授权。")}</p>}
      <div className="rounded-md border p-3"><strong>{sandbox?localText("Cloud sandbox", "云端沙箱"):(currentLanguage() === 'en' ? `This computer · ${local?.device_name||localText("App approval required", "需要 App 授权")}` : `这台电脑 · ${local?.device_name||'需要 App 授权'}`)}</strong><p className="mt-1 text-xs text-muted-foreground">{sandbox?(cloud?.available?localText("Sandbox tools cannot access the internet. Choose an authorized computer workspace to use websites or external services.", "沙箱内的工具无法联网。需要访问网页或外部服务时，请选择已授权的电脑空间。"):cloud?.reason||localText("Update and configure the Hub to support cloud sandbox tools.", "Hub 尚不支持云端工具沙箱，请先更新并配置服务器。")):local?.cloud_available?localText("The agent runs on the Hub. Files and commands use the authorized folder on this computer.", "智能体在 Hub 运行，文件和命令在这台电脑的授权目录中执行。"):localText("Tool service connecting. Refresh shortly.", "工具服务正在连接，请稍后刷新。")}</p>{binding?.enabled&&<p className="mt-1 text-xs text-muted-foreground">{localText("Current binding: ", "当前绑定：")}{binding.device_name} · {binding.workspace_name} · {status.label}。</p>}</div>
      <label className="block space-y-1">{localText("Workspace", "工作空间")}<select aria-label={localText("Execution workspace", "执行工作空间")} className="w-full rounded-md border bg-background p-2" value={workspace} disabled={blocked} onChange={e=>setWorkspace(e.target.value)}>{(sandbox?cloud?.items:local?.items)?.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select><span className="block break-all text-xs text-muted-foreground">{sandbox?localText("Only your own cloud projects appear here. Local projects stay on your computer.", "仅列出本人拥有的云端项目，不会上传或复制本机项目。"):local?.items.find(w=>w.id===workspace)?.location||localText("App-managed local workspace", "App 管理的本机工作空间")}</span></label>
      {!sandbox&&<Button variant="secondary" disabled={blocked||!window.synbeatDesktop} onClick={()=>{setError('');void control.pickWorkspace().then(id=>{if(id)setWorkspace(id)}).catch(e=>setError(e instanceof Error?e.message:localText("Could not add folder.", "文件夹未能添加。")))}}>{localText("Choose local folder…", "选择本机文件夹…")}</Button>}
      <div className="space-y-3"><p className="text-xs text-muted-foreground">{sandbox?localText("The agent runs on the Hub. Files and commands use the selected cloud project. Submitted tasks can continue after you close the app.", "智能体在 Hub 运行，文件和命令在所选云端项目执行。关闭 App 后，已提交的任务可以继续。"):localText("The agent runs on the Hub. Files and commands use the selected computer. Keep its app online.", "智能体在 Hub 运行，文件和命令在所选电脑执行；这台电脑的 App 需要保持在线。")}{localText("The Hub and the selected model process chat messages, data read by tools, and results.", "对话、工具读取内容和结果会交给 Hub 与所选模型处理。")}</p><label className="block space-y-1">{localText("Cloud model service", "云端模型服务")}<select aria-label={localText("Cloud model service", "云端模型服务")} className="w-full rounded-md border bg-background p-2" value={provider} disabled={blocked} onChange={e=>{const next=providers.find(p=>p.id===e.target.value);setProvider(e.target.value);setModel(defaultModelForProvider(next))}}><option value="">{localText("Choose an option", "请选择")}</option>{providers.map(p=><option key={p.id} value={p.id}>{p.name}{p.official_pool?' ' + localText("· Beta quota", "· 内测额度"):''}</option>)}</select></label>{selectedProvider?.official_pool?<label className="block space-y-1">{localText("Model", "模型")}<select aria-label={localText("Cloud model", "云端模型")} className="w-full rounded-md border bg-background p-2" value={model} disabled={blocked} onChange={e=>setModel(e.target.value)}><option value="">{localText("Choose an enrolled beta model", "选择已登记的内测模型")}</option>{staleOfficialSelection&&<option value={model}>{model}{localText(" (outside beta quota, unavailable)", "（未登记内测额度，不可用）")}</option>}{providerModels.map(item=><option key={item} value={item}>{item}</option>)}</select></label>:<label className="block space-y-1">{localText("Model", "模型")}<input aria-label={localText("Cloud model", "云端模型")} className="w-full rounded-md border bg-background p-2" value={model} disabled={blocked} onChange={e=>setModel(e.target.value)}/></label>}{staleOfficialSelection&&<Alert variant="warning"><AlertIcon variant="warning" /><AlertDescription className="text-xs">{localText("“", "「")}{model}{localText("” is outside this beta quota. Choose an enrolled model or another service.", "」未登记到该内测额度池，请改选已登记的内测模型或切换其他服务。")}</AlertDescription></Alert>}<p className="text-xs text-muted-foreground">{sameReadOnlyBinding&&!authorizeWrite?localText("This workspace is read-only.", "当前工作空间按只读授权。"):localText("Access includes reading, writing, and running commands in this workspace.", "授权包含工作空间内的读写和命令执行。")}{!sandbox && localText("Choose permissions for each turn in the chat composer.", "每轮权限在对话输入框中选择。")}</p><label className="flex items-start gap-2"><input type="checkbox" checked={projectMemory} disabled={blocked} onChange={e=>setProjectMemory(e.target.checked)}/><span>{localText("Read the project’s AGENTS.md each turn", "每轮读取当前项目 AGENTS.md")}<span className="mt-1 block text-xs text-muted-foreground">{localText("The Hub and model receive the contents. Reads are logged. Missing files count as empty memory. Permission, validation, and read errors are displayed.", "内容会交给 Hub 和模型并保留读取记录；文件不存在时按空项目记忆继续；权限、内容校验或读取异常会显示具体错误。")}</span></span></label></div>
      {localBusy&&<p role="status">{localText("Stop the local agent in this chat before switching environments.", "本机智能体正在运行，请先在会话中停止任务，再切换执行环境。")}</p>}
      {control.active&&<p role="status">{localText("Wait for the task to finish or stop it in the composer before switching.", "请等待当前任务结束，或回到输入框停止任务后再切换环境。")}</p>}
      {control.view?.task?.requires_review&&<p role="alert">{localText("Close this window and review the previous run before switching.", "请先关闭此窗口，检查上次执行结果并确认，再切换环境。")}</p>}
      {(error||control.error)&&<p role="alert" className="text-destructive">{error||control.error}</p>}
      <p className="text-xs text-muted-foreground">{localText("Switching revokes the old grant first. Failure will not restore it or switch to another mode. Offline devices never cause automatic reassignment.", "切换会先关闭旧授权；失败后不会自动恢复旧环境或改用其他运行方式。设备离线时不会自动换电脑执行。")}</p>
    </div>
    <DialogFooter><Button variant="secondary" disabled={control.busy||loading} onClick={()=>{void control.refreshEnvironment().catch(e=>setError(e instanceof Error?e.message:localText("Refresh failed.", "刷新失败。")))}}>{localText("Refresh status", "刷新状态")}</Button>{binding?.enabled&&(binding.execution_target==='cloud_sandbox'||!control.hubDevice||control.ownsDeviceWorkspace)&&<Button variant="secondary" disabled={blocked} onClick={()=>void control.allow(false,'cloud_loop').then(()=>control.setEnvironmentOpen(false)).catch(()=>undefined)}>{localText("Revoke current access", "关闭当前授权")}</Button>}<Button disabled={blocked||!ready||!workspace} onClick={()=>void change()}>{authorizeWrite?localText("Allow workspace reads and writes", "授权工作空间读写"):localText("Use this environment", "使用此环境")}</Button></DialogFooter>
  </DialogContent></Dialog>
}
