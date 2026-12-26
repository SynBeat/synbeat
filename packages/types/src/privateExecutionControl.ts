export const hubExecutionHarnesses = ['pi', 'dsh', 'opencode', 'hermes'] as const
export type HubExecutionHarness = typeof hubExecutionHarnesses[number]
export function isHubExecutionHarness(kind:string): kind is HubExecutionHarness {
  return (hubExecutionHarnesses as readonly string[]).includes(kind)
}

/** Hub control of an explicitly authorized private session and its execution environment. */
export type PrivateLoopPermissionMode = 'request' | 'auto' | 'full'
export type HubPrivateConversationKind = 'hub-loop' | 'hub-device'

export interface PrivateTaskApproval {
  id: string; action_digest: string; tool_name: string; tool_input: string; summary: string; severity: string; created_at: number; timeout_ms: number
}
export interface PrivateTaskSnapshot {
  phase: string
  output: string
  final_text?: string
  approvals: PrivateTaskApproval[]
  tools?: { id: string; name: string; state: 'running' | 'completed' | 'failed' }[]
  events?: PrivateTaskEvent[]
  /** Model requests observed in this attempt; retries inside a framework are visible here. */
  model_requests?: { attempts: number; ok: number; retrying?: boolean; last_status?: number; last_error?: string }
  /** Safe, displayable reason persisted with a failed or cancelled run. */
  failure_message?: string
}
export type PrivateTaskEvent =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'steering'; text: string; id?:string; delivery?:'pending'|'delivered' }
  | { kind: 'tool'; id: string; name: string; input: string; state: 'running' | 'completed' | 'failed'; result?: string; startedAt?: number; endedAt?: number }
export interface PrivateTask {
  /** Ordered SQL snapshot cursor: attempt, job version, progress revision. */
  revision?: string
  continuation?: { source_run_id: string; request_id: string }
  automation?: 'followup' | 'schedule'
  /** Hub-authored instructions delivered only with a claimed device task. */
  followup_instructions?: string
  execution_target?: 'device' | 'cloud_sandbox'
  execution_mode?: 'device_loop' | 'cloud_loop'
  requires_review?: boolean
  id: string; agent_id: string; session_id: string; node_id: string; consent_id: string; workspace_ref: string
  message: string; state: 'queued' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  created_at: string; ended_at: string | null; error: string; snapshot: PrivateTaskSnapshot
}
export interface PrivateTaskControl { sequence: number; request_id?: string; command: { type: 'cancel' } | { type: 'steer'; message: string } | { type: 'approval'; id: string; action_digest: string; decision: 'approved' | 'rejected' } }
export interface PrivateTaskDelivery { task: PrivateTask; lease_until: string; commands: PrivateTaskControl[] }
export interface PrivateTaskPoll { version: 1; active: Array<{ id: string; cursor: number }>; busy_agents: string[] }
export interface PrivateExecutionView {
  available: boolean
  unavailable_reason?: string
  /** Saved selection from the SQL Hub. It can outlive the active binding. */
  settings?: { device_grant_id: string | null; device_grant_version: number | null } | null
  /** Present on SQL-backed Hubs. Mutations must use the version that was read. */
  settings_version?: number
  reviews?: Array<{ agent_id: string; session_id: string; job_id: string; attempt: number }>
  more_reviews?: boolean
  permission_modes?: PrivateLoopPermissionMode[]
  /** Saved for the current execution binding; also applies to its active Run. */
  permission_mode?: PrivateLoopPermissionMode
  execution_preference?: PrivateExecutionMode
  cloud_supported?: boolean
  cloud_config?: { provider_id: string; model: string }
  /** True when the session explicitly pinned a model override instead of inheriting the Agent's current binding. */
  cloud_config_overridden?: boolean
  /** Current model bound on the Agent itself (independent of any session-level override). */
  agent_model?: { provider_id: string; model: string } | null
  device_workspaces?: AgentDeviceWorkspaceGrant[]
  more_device_workspaces?: boolean
  device_execution_available?: boolean
  device_execution_modes?: PrivateExecutionMode[]
  cloud_sandbox?: { available: boolean; public_network?: boolean; reason?: string; items: Array<{ id: string; name: string }>; has_more?: boolean }
  binding?: { enabled: boolean; node_id: string; device_name: string; online: boolean; cloud_tools_online?:boolean; workspace_name: string; workspace_ref?: string; workspace_grant_id?: string; consent_id: string; execution_mode?: 'device_loop' | 'cloud_loop'; execution_target?: 'device' | 'cloud_sandbox'; read_only?: boolean; project_memory?: boolean }
  task: PrivateTask | null
}
export interface AgentDeviceWorkspaceGrant {
  /** SQL consent revision; mutations must use the observed grant identity. */
  version?: number
  grant_id?: string
  usable?: boolean
  file_access?: boolean
  id: string
  agent_id: string
  device_id: string
  device_name: string
  workspace_id: string
  workspace_name: string
  read_only: boolean
  project_memory: boolean
  online: boolean
  native_dsh: boolean
}
export interface ExecutionDeviceList {
  next_cursor?: string | null
  cloud_available: boolean
  computers: Array<{ id: string; name: string; platform: 'darwin' | 'win32' | 'linux'; online: boolean; last_seen_at: string; epoch?:string; revoked?:boolean }>
  phones: Array<{ id: string; platform: 'android' | 'ios' | 'web'; online: boolean; last_seen_at: string }>
  grants: AgentDeviceWorkspaceGrant[]
}
export function deviceWorkspaceGrantId(consentId: string | undefined): string | undefined {
  const scope = consentId?.split(':')
  return scope?.length === 3 && scope[0] === 'workspace-grant' ? scope[1] : undefined
}
/** Resolve the authoritative device workspace grant ID from a session binding.
 * PostgreSQL Hub supplies binding.workspace_grant_id directly; legacy SQLite
 * encoded it inside consent_id ("workspace-grant:<id>:*"). */
export function bindingWorkspaceGrantId(
  binding: { workspace_grant_id?: string | null; consent_id?: string | null } | null | undefined,
): string | undefined {
  if (!binding) return undefined
  const explicit = binding.workspace_grant_id?.trim()
  if (explicit) return explicit
  return deviceWorkspaceGrantId(binding.consent_id ?? undefined)
}
export const PRIVATE_TASK_TERMINAL = ['completed', 'failed', 'cancelled', 'interrupted'] as const

export type PrivateExecutionMode = 'cloud_loop' | 'device_loop'
/** Stable conversation ownership, independent of the selected tool destination. */
export function privateConversationKind(runtimeSessionJson: string | null | undefined): HubPrivateConversationKind | undefined {
  try {
    const kind = JSON.parse(runtimeSessionJson || '{}').metadata?.execution_location
    return kind === 'hub-loop' || kind === 'hub-device' ? kind : undefined
  } catch { return undefined }
}
/** App-only candidate; native directory locations never enter Hub bindings. */
export interface LocalExecutionEnvironment {
  device_name:string
  cloud_available:boolean
  device_available:boolean
  device_consent_id?:string
  preference:PrivateExecutionMode|null
  setup_required:boolean
  current_id:string
  items:Array<{id:string;name:string;storage:string;location?:string}>
}
export interface SelectExecutionEnvironment {
  /** Carries the UI's selection version through the Desktop bridge. */
  settings_version?: number
  execution_target?: 'device' | 'cloud_sandbox'
  mode:PrivateExecutionMode
  workspace_id:string
  read_only:boolean
  project_memory:boolean
  cloud_config?:{provider_id:string;model:string}|null
}
