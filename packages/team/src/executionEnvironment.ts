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

export function environmentMode(view:PrivateExecutionView|null,local:LocalExecutionEnvironment|null):PrivateExecutionMode {
  // The Agent always runs in the Hub; a device only hosts tools. Legacy sessions that
  // were pinned to device_loop keep reporting their saved preference until re-selected.
  return view?.binding?.enabled?view.binding.execution_mode||'cloud_loop':view?.execution_preference||local?.preference||'cloud_loop'
}
export function environmentStatus(view:PrivateExecutionView|null,local:LocalExecutionEnvironment|null,unavailable=false) {
  const b=view?.binding
  if(unavailable||!view)return {label:localText("Checking connection", "连接状态待确认"),ready:false}
  if(view.cloud_supported===false&&view.unavailable_reason)return {label:view.unavailable_reason,ready:false}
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
