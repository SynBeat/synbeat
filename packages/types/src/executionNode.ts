import type { PrivateTaskDelivery } from './privateExecutionControl.js'
import type { NativeRuntimeTaskDelivery } from './native-runtime.js'
import type { RemoteToolDelivery } from './remoteToolQueue.js'
import type { ExecutorAgentConfig, ExecutorCommand, ExecutorEvent, RunGrantSkill, SignedRunGrant } from './index.js'

/** v1 is a single-device, Hub-authoritative room Run. No native paths or private Agent state. */
export interface NodeRunEnvelope {
  version: 1
  nodeId: string
  epoch: string
  roomId: string
  requesterUserId: number
  providerId: string
  grant: SignedRunGrant
  agent: ExecutorAgentConfig
  submit: Extract<ExecutorCommand, { type: 'submit' }>
  contextFiles: Array<{ path: string; content: string }>
  workDelegation?: { id: string; workItemId: string; files: Array<{ name: string; size: number; sha256: string }> }
}
export interface ExecutionNodeRegistration {
  version: 2; nodeId: string; epoch: string; token: string; publicKey: string; leaseMs: number
  /** Authenticated registration identity; never inferred from a task payload. */
  nativeIdentity?: { organizationId: string; ownerUserId: number; publicUserId: string }
  /** Explicit control capabilities; omitted by older servers. */
  control?: { managedTasks: boolean; nativeTasks: boolean; deviceFiles?:boolean; sqlManagedTasks?:boolean; sqlCloudTools?:boolean; workspaceResume?:boolean; workspaceConsentVersion: 2
    /** The Hub accepts a node channel socket; clients without it keep polling. */
    nodeWebSocket?:boolean
    /** The Hub carries streamed relay replies on that socket; clients without it post them over HTTP. */
    remoteReply?:boolean
    /** The Hub polls the cloud tool and device file queues in the same frame; clients without it keep two HTTP polls. */
    nodeChannelPolls?:boolean
    /** The Hub pushes the signed-in account's event pages on that socket; clients without it keep polling for them. */
    nodeChannelEvents?:boolean }
}
export interface NodePollResponse {
  file_requests?: import('./deviceFiles.js').DeviceFileRequest[]
  native_tasks?: NativeRuntimeTaskDelivery[]
  private_tasks?: PrivateTaskDelivery[]
  tool_execution?: RemoteToolDelivery[]
  leaseUntil: string
  /** Envelopes are sent only for newly seen runs; every run has its own command cursor. */
  runs: Array<{runId:string;run?:NodeRunEnvelope;commands:Array<{sequence:number;command:ExecutorCommand}>}>
}
export interface NodeEventBatch {
  events: Array<{ sequence: number; event: ExecutorEvent }>
}
export interface NodeSkillArchive extends RunGrantSkill { archive: string }
export interface PublishedNodeArtifact { runId: string; roomId: string; path: string; sha256: string; size: number }

/** Native protection is verified locally, not remotely attested. */
const DESKTOP_NODE_CAPABILITIES = {
  groupConcurrency:'per-agent',
  modelProtocol:'harness-specific',skillProjection:'verified-readonly',publishing:'explicit-files',
  mcp:false,nativeSubagents:false,hardResourceQuotas:false,
} as const

export function desktopNodeCapabilities(harnesses:readonly string[], platform:'darwin'|'win32'='darwin', privateTasks=false, remoteTools=false, deviceFiles=false, windowsNativeExecution=false) {
  const kinds=['pi','dsh','opencode','hermes'].filter(kind=>harnesses.includes(kind))
  if(!kinds.includes('pi')||kinds.length!==harnesses.length)throw new Error('Unsupported desktop engine list')
  if(!['darwin','win32'].includes(platform)||platform==='win32'&&(kinds.length!==1||kinds[0]!=='pi'))throw new Error('Unsupported desktop platform or engine list')
  return {...DESKTOP_NODE_CAPABILITIES,...(privateTasks?{privateTaskControl:1 as const}:{}),...(remoteTools?{remoteToolExecution:1 as const}:{}),...(deviceFiles?{deviceFiles:1 as const}:{}),platform,sandbox:platform==='win32'?'none':'macos-seatbelt',...(platform==='win32'?{execution:'windows-native',commandShell:'powershell',filesystemIsolation:false,localExecutionConsent:windowsNativeExecution?'accepted':'required'}:{}),harnesses:kinds,modelProtocols:Object.fromEntries(kinds.map(kind=>[kind,'provider-specific']))}
}
export const MAC_PI_NODE_CAPABILITIES=desktopNodeCapabilities(['pi'])
export const MAC_DESKTOP_NODE_CAPABILITIES=desktopNodeCapabilities(['pi','dsh'])
