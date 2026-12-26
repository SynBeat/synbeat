import { localText } from './language'
import { bindingWorkspaceGrantId, type LocalExecutionEnvironment, type PrivateExecutionMode, type PrivateExecutionView } from '@synbeat/types'

export const cloudSandboxLabel = () => localText("Cloud sandbox (offline)", "云端沙箱（离线）")

export function boundEnvironmentChoice(view: PrivateExecutionView): string {
  const binding = view.binding
  if (!binding?.enabled) return ''
  if (binding.execution_target === 'cloud_sandbox') return binding.workspace_ref ? `cloud:${binding.workspace_ref}` : ''
  const grant = view.device_workspaces?.find(item => item.id === bindingWorkspaceGrantId(binding))
  return grant?.id || 'current-device'
}

/** Display only. A remembered folder must never become a new execution or file grant. */
type ChatWorkspace = {id:string;agent_id:string;workspace_id:string|null;has_managed_history?:boolean}

export function savedFolderIssue(view: PrivateExecutionView | null, chat?: ChatWorkspace | null) {
  const binding = view?.binding
  if (!view || binding?.execution_target === 'cloud_sandbox' || binding?.enabled && binding.online) return
  const id = bindingWorkspaceGrantId(binding) || view.settings?.device_grant_id
  if (!id) {
    // Old imported chats can have a workspace but no saved execution settings.
    // A chat workspace alone says nothing about a previous computer folder.
    if (binding || !chat || !view.device_workspaces) return
    const task = view.task
    if (task && (task.session_id !== chat.id || task.agent_id !== chat.agent_id)) return
    if (task?.execution_target === 'device') {
      const matches = view.device_workspaces.filter(g => g.agent_id === chat.agent_id &&
        g.device_id === task.node_id && g.workspace_id === task.workspace_ref)
      const grant = matches.length === 1 ? matches[0] : undefined
      return {
        name: grant?.workspace_name || localText('Previous local folder', '上次的本地目录'),
        device: grant?.device_name, label: localText('Confirm folder', '待确认'),
        hint: localText('The last task used a computer folder. Confirm the folder before continuing.', '上次任务使用了电脑目录，请确认目录后再继续。'),
      }
    }
    if (!chat.has_managed_history && !task) return
    const cloudRun = task?.execution_target === 'cloud_sandbox'
    const ref = cloudRun ? task.workspace_ref : chat.workspace_id
    const workspace = ref && view.cloud_sandbox?.items.find(item => item.id === ref)
    if (!workspace) return
    return {
      name: workspace.name, device: localText('Cloud workspace', '云端工作空间'),
      label: localText('Confirm environment', '待确认'),
      hint: cloudRun
        ? localText('The last task used this cloud workspace. Confirm the environment to continue.', '上次任务使用了这个云端工作空间，请确认执行环境后再继续。')
        : localText('This is the chat’s workspace. The last execution environment is unknown. Choose one to continue.', '这是会话所属的工作空间，未能确认上次的执行环境。请先选择执行环境。'),
    }
  }
  const folder = view.device_workspaces?.find(item => item.id === id)
  const name = binding?.workspace_name || folder?.workspace_name || localText('Previous local folder', '上次的本地目录')
  const device = binding?.device_name || folder?.device_name
  const revision = view.settings?.device_grant_version
  const changed = revision != null && folder?.version != null && revision !== folder.version
  // During device registration a grant can be temporarily unusable without being revoked.
  if (folder?.usable === false && changed) return {
    name, device, label: localText('Access required', '待授权'),
    hint: localText('Renew folder access in Connectors or choose another environment.', '请在连接器中重新授权此目录，或选择其他执行环境。'),
  }
  if (folder?.usable === false || !folder && !binding?.enabled) return {
    name, device, label: localText('Unavailable', '暂不可用'),
    hint: localText('Check the computer connection and folder access in Connectors.', '请检查电脑连接和连接器中的目录授权。'),
  }
  if (folder && (!binding?.enabled || changed || folder.online && !binding.online)) return {
    name, device, label: localText('Confirm folder', '待确认'),
    hint: localText('Select this folder again to confirm it for this chat.', '请重新选择此目录，确认在当前会话中使用。'),
  }
}

export function environmentMode(view:PrivateExecutionView|null,local:LocalExecutionEnvironment|null):PrivateExecutionMode {
  // The Agent always runs in the Hub; a device only hosts tools. Legacy sessions that
  // were pinned to device_loop keep reporting their saved preference until re-selected.
  return view?.binding?.enabled?view.binding.execution_mode||'cloud_loop':view?.execution_preference||local?.preference||'cloud_loop'
}
export function environmentStatus(view:PrivateExecutionView|null,local:LocalExecutionEnvironment|null,unavailable=false,issue=savedFolderIssue(view)) {
  const b=view?.binding
  if(unavailable||!view)return {label:localText("Checking connection", "连接状态待确认"),ready:false}
  if(view.cloud_supported===false&&view.unavailable_reason)return {label:view.unavailable_reason,ready:false}
  if(issue)return {label:issue.label,ready:false}
  if(b?.enabled&&b.execution_target==='device'&&view.device_execution_available===false)return {label:localText("Device execution service not ready", "设备执行服务尚未就绪"),ready:false}
  if(!b?.enabled&&view.device_workspaces)return {label:localText("Choose an execution environment", "待选择执行环境"),ready:false}
  if(local?.setup_required&&b?.execution_target!=='cloud_sandbox'&&!bindingWorkspaceGrantId(b))return {label:localText("Finish environment setup", "待完成环境设置"),ready:false}
  if(!b?.enabled)return {label:localText("Authorize an execution environment", "待授权执行环境"),ready:false}
  if(view.task?.requires_review||view.reviews?.length||view.more_reviews)return {label:localText("Review the previous run", "需要检查上次执行结果"),ready:false}
  if(b.execution_target==='cloud_sandbox')return {label:b.online?(view.cloud_sandbox?.public_network&&!b.read_only?localText("Cloud sandbox", "云端沙箱"):cloudSandboxLabel()):localText("Cloud sandbox unavailable", "云端沙箱不可用"),ready:b.online}
  if(b.execution_target==='device'&&view.device_execution_modes&&!view.device_execution_modes.includes(b.execution_mode||'cloud_loop'))return {label:localText("The selected device mode is disabled. Choose another environment.", "所选设备运行模式已停用，请重新选择执行环境"),ready:false}
  if(!b.online)return {label:b.execution_mode==='cloud_loop'?localText("Device offline. Cannot run yet.", "设备离线，暂不能执行"):localText("Device offline. Tasks will wait until it reconnects.", "设备离线，任务将等待上线"),ready:false}
  if(b.execution_mode==='cloud_loop'&&b.cloud_tools_online===false)return {label:localText("Computer tool channel disconnected", "电脑工具通道尚未连接"),ready:false}
  return {label:localText("Online", "在线"),ready:true}
}
export function preferCloudForNewSession(input:{desktop:boolean;supported:boolean;harness:string;shared:boolean;hubConversations?:boolean;hubOpenCodeConversations?:boolean;hubHarnesses?:readonly string[];hubDshConversations?:boolean}) {
  const eligible=input.hubHarnesses?.includes(input.harness) ?? (input.harness==='pi'||input.harness==='opencode'&&input.hubConversations===true&&input.hubOpenCodeConversations===true||input.harness==='dsh'&&input.hubConversations===true&&input.hubDshConversations===true)
  return (input.desktop||input.hubConversations===true)&&input.supported&&eligible&&input.shared
}
