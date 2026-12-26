import type { ApprovalRequest } from './index.js'

export const nativeToolNames = {codex:'Codex','claude-code':'Claude Code'} as const
export type NativeToolKind = keyof typeof nativeToolNames
/** Placeholder for browsing folders and history before a chat has been created. */
export const NATIVE_DRAFT_SESSION_ID = 'native-draft'

/** The only tool error details permitted on the wire or in a task receipt. */
export const nativeFailureReasons = [
  'installation','signature-timeout','login-check','login-timeout','signed-out','changed',
  'history','start','initialize','disconnected','protocol','limit','service','rate-limit','network','turn',
  'busy','activity','configuration','model','sandbox','windows-setup','binding','worker','unconfirmed',
] as const
export type NativeFailureReason = typeof nativeFailureReasons[number]
export function nativeFailureCode(tool:NativeToolKind, reason:NativeFailureReason){
  return 'native-tool/'+tool+'/'+reason
}
/** Never forward free-form CLI output or categories from an unrelated tool. */
export function parseNativeFailure(code:unknown){
  if(typeof code!=='string'||!code.startsWith('native-tool/'))return
  const parts=code.split('/')
  if(parts.length!==3||!Object.hasOwn(nativeToolNames,parts[1]))return
  const reason=nativeFailureReasons.find(value=>value===parts[2])
  if(reason)return {tool:parts[1] as NativeToolKind,reason}
}
export class NativeToolError extends Error {
  constructor(readonly tool:NativeToolKind,readonly reason:NativeFailureReason,internalMessage?:string){
    super(internalMessage??nativeFailureCode(tool,reason))
  }
  get publicCode(){return nativeFailureCode(this.tool,this.reason)}
  get status(){
    return this.reason==='signed-out'?403:['changed','busy','activity'].includes(this.reason)?409:503
  }
}

/** A local observation only. It neither grants execution nor proves plan entitlement. */
export interface NativeRuntimeProbe {
  harnessKind: NativeToolKind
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
  harnessKind: NativeToolKind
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
  harness: NativeToolKind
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
  /** The execution device could only start Codex in read-only mode for this turn. */
  codexReadOnly?: boolean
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
  tools: Array<{ id: string; name: string; state: 'running' | 'completed' | 'failed'; arguments: string; result: string; startedAt?: number; endedAt?: number; detail?: NativeToolDetailRef }>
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
/** A confirmed Codex writer prevents resuming, but can still allow a separate fork. */
export type NativeHistoryEntry={id:string;title:string;updatedAt:number;busy:boolean|null;writerLocked?:boolean}
export type NativeProject={id:string;name:string;location:string;updatedAt:number;previouslySelected?:boolean;directoryOnly?:boolean}
export type NativeProjectList={enabled:boolean;projects:NativeProject[];runtimeOverlap?:boolean}
/** afterTaskId anchors local-only transcript text between the richer SynBeat task rows. */
export type NativeHistoryMessage={role:'user'|'assistant';text:string;at?:number;afterTaskId?:string}
export type NativeHistoryResponse={items:NativeHistoryEntry[];emptyReason?:'no-transcripts'|'already-listed';handoff?:{id:string;harness:'codex'|'claude-code';legacy?:boolean};messages?:NativeHistoryMessage[];link?:Pick<NativeHistoryLink,'id'|'mode'|'activeId'>;cancelled?:boolean;needsConsent?:boolean;needsReconnect?:boolean}

export interface NativeRuntimeTaskView {
  task: NativeRuntimeTask
  requestText?: string
  content: NativeRuntimeTaskContent
  approvals: ApprovalRequest[]
  controllable: boolean
}

export const NATIVE_RUNTIME_UNSUPPORTED = '此智能体已绑定电脑上的工具，请在本人的私聊中使用。当前入口不支持原生执行；如需受管执行，请在智能体设置中切换运行方式。'

/** Defense for managed executors receiving a serialized Agent from the Hub. */
export function assertManagedRuntimeAgent(agent: { nativeRuntimeConnectionId?: unknown }) {
  if (agent.nativeRuntimeConnectionId != null) throw new Error(NATIVE_RUNTIME_UNSUPPORTED)
}

// The desktop closes a stream first. Leave time for the last frame and both
// network hops. Older mobile clients negotiate the original 8s window.
// replyBytes bounds one streamed reply on the node socket; a larger frame uses
// HTTP. bufferBytes bounds what the socket may have waiting before it is replaced.
export const NATIVE_STREAM = {deviceMs:32_000,relayMs:42_000,clientMs:48_000,replyBytes:256*1024,bufferBytes:4*1024*1024} as const
/** Remote presentation only. Full inputs/results stay in the device receipt. */
export type NativeToolDetailRef = {taskId:string;index:number;revision:string}
export type NativeToolDetail = {arguments:string;result:string}
/** One ordered piece of a JSON body. The last piece belongs to the same
 * logical event (progress or end) as the unsplit reply. */
export type NativeViewPiece = {kind:'native.part';offset:number;text:string;last:boolean}
// Answers that end a stream its transport can no longer carry. The owner then
// reads a fresh page and subscribes again. Shared by the Hub, which ends a stream
// with the connection that carried it, and the desktop, which ends one it cannot
// continue on the socket.
export const NATIVE_STREAM_INTERRUPTED={status:503,body:{detail:'电脑连接已中断，正在重新同步。'}} as const
export const NATIVE_STREAM_TOO_LARGE={status:503,body:{detail:'输出更新较大，正在重新同步。'}} as const
export type NativeRemoteTimings = {
  bindingMs?:number; prepareMs?:number; publishMs?:number; submitMs?:number; desktopMs?:number
}
// Only these operations may cross the owner-device bridge. Never send an
// arbitrary desktop API path, local executable, CLI credential or filesystem path.
export type NativeRemoteAction =
  | {kind:'folders'}
  | {kind:'warm';workspaceGrantId:string}
  | {kind:'permission';mode:'request'|'full'}
  | {kind:'projects';projectId?:string}
  | {kind:'projectFiles';workspaceGrantId:string;operation:import('./deviceFiles.js').FileBrowseOperation;path:string}
  | {kind:'history';workspaceGrantId:string;operation:'list'|'current'|'preview'|'resume'|'fork';ref?:string}
  | {kind:'codexWriter';workspaceGrantId:string}
  | {kind:'codexFork';workspaceGrantId:string;sourceSessionId:string}
  | {kind:'view';before?:string;follow?:string;cursor?:number;ifNoneMatch?:string}
  | ({kind:'toolDetail'} & NativeToolDetailRef)
  | {kind:'submit';requestId:string;workspaceGrantId:string;message:string}
  | {kind:'cancel';taskId:string}
  | {kind:'review';taskId:string;processStopped:true;filesChecked:true}
  | {kind:'decision';taskId:string;approvalId:string;digest:string;decision:'approved'|'rejected'}
/** Only these actions may be read again if a socket loses the first reply.
 * Selecting a project and resuming or forking history change device state. */
export function isNativeRemoteRead(action: NativeRemoteAction): boolean {
  return action.kind==='folders'||action.kind==='projectFiles'||action.kind==='view'||action.kind==='toolDetail'||
    action.kind==='codexWriter'||action.kind==='projects'&&action.projectId===undefined||
    action.kind==='history'&&['list','current','preview'].includes(action.operation)
}
export type NativeRemoteCommand = {
  id:string;agentId:string;sessionId:string;connectionId:string;bindingRevision:number
  harness:'codex'|'claude-code';action:NativeRemoteAction;stream?:true;longStream?:true;measure?:true;parts?:true
}
export type NativeRemoteReply={status:number;body:unknown;timings?:NativeRemoteTimings}
export type NativeRemoteProjects={enabled:boolean;projects:Omit<NativeProject,'location'>[]}
export type NativeWriterStatus={writerLocked:boolean|null;canFork:boolean;needsReconnect?:boolean}
/** Only chats already linked to SynBeat. No CLI IDs, paths or transcripts. */
export type NativeChatScope={
  sessionId:string;workspaceRef:string;connectionId:string;nodeId:string
  historyMode?:'resume'|'fork';sourceTitle?:string;submissionTitle?:string
}
export type NativeRemoteFolders={
  nodeId:string
  items:(import('./index.js').AgentDeviceWorkspaceGrant&{fileGrantId?:string})[]
  history:NativeChatScope[]
  /** This chat already has a folder, but its grant is no longer visible. */
  currentFolderUnavailable?:true
  /** A separately authorized file view. Never a grant to resume or start a task. */
  currentFileProject?:Pick<import('./index.js').AgentDeviceWorkspaceGrant,'id'|'agent_id'|'device_id'|'workspace_id'|'workspace_name'>
}
