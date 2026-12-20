import type { ApprovalRequest } from './index.js'

/** A local observation only. It neither grants execution nor proves plan entitlement. */
export interface NativeRuntimeProbe {
  harnessKind: 'codex' | 'claude-code'
  checkedAt: string
  installation: 'found' | 'not_found' | 'launcher_only' | 'unverified' | 'configured_missing'
  installationSource?: 'desktop' | 'manual' | 'npm' | 'cli'
  version?: string
  protocol: 'available' | 'unavailable' | 'not_checked'
  authentication: 'present' | 'required' | 'not_required' | 'unknown'
  accountType?: 'chatgpt' | 'apiKey' | 'amazonBedrock'
  /** Codex's Windows setup observation, not proof that SynBeat's permission profile is enforceable. */
  windowsSandbox?: 'not_checked' | 'ready' | 'not_configured' | 'update_required' | 'check_unavailable'
  issue?: 'version_failed' | 'protocol_failed' | 'timeout' | 'cancelled' | 'process_failed'
}

/** Ephemeral, desktop-local onboarding. Never a runnable connection attestation. */
export interface NativeRuntimeSetupAction {
  id: string
  kind: 'login' | 'windows_sandbox'
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'
  /** Official browser login URL, removed when this login attempt ends. */
  authUrl?: string
}

/** Device availability only. Execution requires separate consent and a signed task grant. */
export interface NativeRuntimeConnection {
  id: string
  organizationId: string
  ownerUserId: number
  harnessKind: 'codex' | 'claude-code'
  host: { kind: 'device'; nodeId: string; name: string; online: boolean }
  status: 'online' | 'offline' | 'revoked'
  createdAt: string
  revokedAt: string | null
}

export interface AgentRuntimeBinding {
  agentId: string
  revision: number
  /** null explicitly selects the Agent's existing managed Provider configuration. */
  access: { mode: 'native_runtime'; connectionId: string } | null
  connection: NativeRuntimeConnection | null
}

/** A single native task lease. It is never a managed model gateway capability. */
export interface NativeRuntimeRunGrant {
  version: 1
  kind: 'native-runtime'
  organizationId: string
  ownerUserId: number
  nodeId: string
  nodeEpoch: string
  connectionId: string
  bindingRevision: number
  credentialGeneration: number
  agentId: string
  systemSessionId: string
  runId: string
  workspaceRef: string
  permissionMode: 'read-only' | 'workspace-write'
  harness: 'codex' | 'claude-code'
  runtimeVersion: string
  binaryDigest: string
  permissionProfileId: string
  permissionProfileDigest: string
  nativeModelId: string
  instructionsDigest: string
  requestDigest: string
  issuedAt: string
  expiresAt: string
}
export interface SignedNativeRuntimeRunGrant {
  payload: NativeRuntimeRunGrant
  payloadDigest: string
  signature: string
}

/** Device-authenticated runtime metadata. Never includes paths, login data or instructions. */
export type NativeRuntimeConfiguration = Pick<NativeRuntimeRunGrant, 'credentialGeneration' | 'runtimeVersion' | 'binaryDigest' | 'permissionProfileId' | 'permissionProfileDigest' | 'nativeModelId' | 'instructionsDigest'>
export interface NativeRuntimePreparation {
  version: 1
  agentId: string
  sessionId: string
  connectionId: string
  bindingRevision: number
  workspaceGrantId: string
  configuration: NativeRuntimeConfiguration
}
export type NativeRuntimeSelection = Omit<NativeRuntimePreparation, 'version' | 'configuration'>

/** Safe Hub metadata; local paths, native history and credentials stay on the device. */
export type NativeRuntimeTaskState = 'queued' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'unknown'
export interface NativeRuntimeTask {
  id: string
  agentId: string
  sessionId: string
  connectionId: string
  nodeId: string
  workspaceRef: string
  state: NativeRuntimeTaskState
  createdAt: string
  endedAt: string | null
  /** Unknown outcomes retain the execution lock until device/Hub reconciliation exists. */
  requiresReview: boolean
  /** Owner confirmed the process stopped and checked effects, not successful completion. */
  reviewedAt?: string
}
export interface NativeRuntimeTaskPoll {
  version: 1
  active: string[]
}
export interface NativeRuntimeTaskDelivery {
  task: NativeRuntimeTask
  /** Present only on the initial claim, never replayed by a later poll. */
  start?: { query: string; grant: SignedNativeRuntimeRunGrant }
  /** Only an acknowledged running task can receive a renewed lease. */
  renewal?: SignedNativeRuntimeRunGrant
}
export interface NativeRuntimeTaskReport {
  version: 1
  /** Report only after the owned process has stopped and its journal is durable. */
  outcome: 'completed' | 'failed' | 'cancelled' | 'unknown'
}

/** Bounded presentation stored only in the owner's desktop profile, never a Hub report. */
export interface NativeRuntimeTaskContent {
  /** Last signed lease deadline, for local review UI only. Hub decides eligibility. */
  reviewAfter?: number
  startedAt?: number
  endedAt?: number
  outputText: string
  reasoningSummary: string
  /** Ordered positions in the streamed text/reasoning and stable tool array. Absent on older receipts. */
  timeline?: Array<{kind:'text'|'thinking';end:number}|{kind:'tool';index:number}>
  /** Preserved only when a terminal answer differs from the combined text stream. */
  streamText?:string
  tools: Array<{ id: string; name: string; state: 'running' | 'completed' | 'failed'; arguments: string; result: string; startedAt?: number; endedAt?: number }>
  error: string | null
  truncated: boolean
}
export interface NativeTaskDelta {
  id:string
  cursor:number
  output:string
  reasoning:string
  append:boolean
  tools?:NativeRuntimeTaskContent['tools']
  status:Omit<NativeRuntimeTaskContent,'outputText'|'reasoningSummary'|'tools'>
  approvals:ApprovalRequest[]
  controllable:boolean
  state:'running'|'cancelling'
}
/** A local choice, never included in a Hub submission or a managed agent configuration. */
export interface NativeHistoryLink {
  id:string
  mode:'resume'|'fork'
  activeId?:string
  linkedAt?:number
  credentialGeneration:number
}
/** null means we have no reliable activity snapshot. Only false allows attaching. */
export type NativeHistoryEntry={id:string;title:string;updatedAt:number;busy:boolean|null}
export type NativeProject={id:string;name:string;location:string;updatedAt:number;previouslySelected?:boolean;directoryOnly?:boolean}
export type NativeProjectList={enabled:boolean;projects:NativeProject[];runtimeOverlap?:boolean}
export type NativeHistoryMessage={role:'user'|'assistant';text:string;at?:number}
export type NativeHistoryResponse={items:NativeHistoryEntry[];emptyReason?:'no-transcripts'|'already-listed';handoff?:{id:string;harness:'codex'|'claude-code';legacy?:boolean};messages?:NativeHistoryMessage[];link?:Pick<NativeHistoryLink,'id'|'mode'|'activeId'>;cancelled?:boolean;needsConsent?:boolean}

export interface NativeRuntimeTaskView {
  task: NativeRuntimeTask
  requestText?: string
  content: NativeRuntimeTaskContent
  approvals: ApprovalRequest[]
  controllable: boolean
}

export const NATIVE_RUNTIME_UNSUPPORTED = '此智能体已绑定原生连接，请在连接所在电脑的桌面私聊中执行。当前入口不支持原生执行；如需受管执行，请在智能体设置显式切换执行来源。'

/** Defense for managed executors receiving a serialized Agent from the Hub. */
export function assertManagedRuntimeAgent(agent: { nativeRuntimeConnectionId?: unknown }) {
  if (agent.nativeRuntimeConnectionId != null) throw new Error(NATIVE_RUNTIME_UNSUPPORTED)
}
