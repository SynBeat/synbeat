import { serviceError } from './serviceErrors'
import { localText, currentLanguage } from './language'
import type { RoomJoinConsent } from '@synbeat/types'
import { clearOrganizationContext, directoryEntry, rememberOrganization, resourceOrganization, scopeResourceUrl } from './organizationContext'
import { resolveAvatarAsset } from './avatarAssets'

export function directMessageForPeer(message: TaskMessage, peer: string): TaskMessage {
  if(message.id)rememberOrganization(message.id,directoryEntry(peer).organization)
  if (!peer.includes('~')) return message
  const metadata = message.metadata || {}
  const attachments = Array.isArray(metadata.attachments) ? metadata.attachments.map(file =>
    typeof file?.path === 'string' && file.workspace_id!=='direct-attachment' ? { ...file, path: file.path.split('/').pop() } : file
  ) : []
  return { ...message, metadata: { ...metadata, attachments, workspace_id: 'direct:' + peer } }
}

function roomFileSpaces(roomId: string, workspaceId: string, local: boolean) {
  const route = local ? '/api/desktop/group' : '/api/workspace'
  return request<{items: RoomFileSpace[]}>(`${route}/rooms/${encodeURIComponent(roomId)}/file-spaces`, {params: {workspace_id: workspaceId}}).then(result => {
    for (const space of result.items) rememberOrganization(space.id, resourceOrganization(roomId))
    return result
  })
}

function withAgentAvatar(agent: Agent): Agent {
  return { ...agent, avatarDataUrl: resolveAvatarAsset(agent.avatarAsset, agent.avatarDataUrl) }
}
import type { AgentDeviceWorkspaceGrant, ExecutionDeviceList, PrivateExecutionMode, PrivateExecutionView, PrivateLoopPermissionMode, PrivateTask } from '@synbeat/types'
import { connectHub, connectDurableHub, type HubEventPage } from './hubConnection'
import { collectConversationMessages, type ConversationHistory, type ConversationMessagePage } from './conversationLoading'
export type { ConversationHistory } from './conversationLoading'
import { isNativeMobile, mobileHubOrigin } from './mobileNative'
import { consumeAgentStream, type RunSnapshot } from './agentStream'
import { createSerialPoll } from './serialPoll'
import { createRequestSignal } from './requestSignal'
import { nativeViewReader } from './nativeViewReader'
import { measureSince } from './timings'
const TOKEN_KEY = 'hub_access_token'
const USER_KEY = 'hub_username'
import type { TeamDesktopBridge, WorkAssistantDelegation } from '@synbeat/types'
export type { WorkAssistantDelegation } from '@synbeat/types'

declare global {
  interface Window {
    __SYNBEAT_HUB_URL__?: string
    synbeatHubDesktop?: TeamDesktopBridge
    synbeatDesktop?: TeamDesktopBridge
  }
}

export class ApiError extends Error {
  readonly detail: string
  constructor(readonly status: number, detail: string) {
    super(serviceError(detail))
    this.detail = this.message
  }
}

/** Both desktop editions keep the Hub credential in Electron's main process. */
export function desktopTransport() {
  return window.synbeatDesktop ?? window.synbeatHubDesktop
}

function baseUrl() {
  const desktop = desktopTransport()
  if (desktop?.version === 1) return desktop.apiOrigin
  if (isNativeMobile()) {
    const origin = mobileHubOrigin()
    if (!origin) throw new ApiError(422, localText("Connect to your Team server first.", "请先连接你的 Team 服务器。"))
    return origin
  }
  return (window.__SYNBEAT_HUB_URL__ || localStorage.getItem('synbeat_hub_url') || import.meta.env.VITE_SYNBEAT_HUB_URL || '').replace(/\/$/, '')
}

export function getToken() {
  if (desktopTransport()) return null
  return localStorage.getItem(TOKEN_KEY) || localStorage.getItem('access_token')
}

type DirectorySnapshot = { workspace_id: string; path: string; entries: WorkspaceFile[]; notice?: string }
let directoryScope = ''
const directoryRequests = new Map<string, Promise<DirectorySnapshot>>()
const directorySnapshots = new Map<string, { value: DirectorySnapshot; at: number }>()
function directoryKey(workspaceId: string, path: string, sessionId?: string | null) {
  const scope = JSON.stringify([baseUrl(), getToken()])
  if (scope !== directoryScope) { directorySnapshots.clear(); directoryRequests.clear(); directoryScope = scope }
  return JSON.stringify([workspaceId, path, sessionId || ''])
}
/** Short-lived display snapshots only. Every visit still revalidates permissions. */
export function peekWorkspaceDirectory(workspaceId: string, path = '', sessionId?: string | null) {
  if (desktopTransport()) return undefined
  const entry = directorySnapshots.get(directoryKey(workspaceId, path, sessionId))
  return entry && Date.now() - entry.at < 30_000 ? entry.value : undefined
}
function readWorkspaceDirectory(workspaceId: string, path = '', sessionId?: string | null) {
  const key = directoryKey(workspaceId, path, sessionId), scope = directoryScope
  const pending = directoryRequests.get(key)
  if (pending) return pending
  const promise = request<DirectorySnapshot>(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files/directory`, { params: { path, ...(sessionId ? { session_id: sessionId } : {}) }, timeoutMs: workspaceId.startsWith('device-files:') ? 35000 : 15000 })
    .then(value => {
      if (!desktopTransport() && scope === directoryScope && directoryRequests.get(key) === promise) {
        directorySnapshots.delete(key)
        directorySnapshots.set(key, { value, at: Date.now() })
        if (directorySnapshots.size > 100) directorySnapshots.delete(directorySnapshots.keys().next().value!)
      }
      return value
    }).catch(error => { if (scope === directoryScope && directoryRequests.get(key) === promise) directorySnapshots.delete(key); throw error })
    .finally(() => { if (directoryRequests.get(key) === promise) directoryRequests.delete(key) })
  directoryRequests.set(key, promise)
  return promise
}

export async function clearSession() {
  clearOrganizationContext()
  provisionedForToken = null; provisionInFlight = null
  directorySnapshots.clear(); directoryRequests.clear(); directoryScope = ''
  fileDownloads.clear(); fileDownloadScope = ''; fileDownloadGeneration++
  localStorage.removeItem(TOKEN_KEY)
  localStorage.removeItem(USER_KEY)
  localStorage.removeItem('access_token')
  const desktop = desktopTransport()
  if (desktop) await fetch(`${desktop.apiOrigin}/api/desktop/logout`, { method: 'POST' }).catch(() => undefined)
}

async function directPages<T>(kind:'conversations'|'unreads',organization?:string){
  const items:T[]=[];let after:string|undefined
  do {
    const page=await request<{items:T[];next_cursor?:string|null}>('/api/hub/direct/'+kind,{params:{organization_context:organization,after},timeoutMs:15000})
    items.push(...page.items)
    if(!page.next_cursor)return {items}
    if(!/^[a-f0-9-]{36}$/.test(page.next_cursor)||after!==undefined&&page.next_cursor<=after)throw new Error(localText("Invalid direct chat cursor.", "私聊分页游标无效。"))
    after=page.next_cursor
  } while(true)
}

async function request<T>(path: string, options: { method?: string; body?: unknown; params?: Record<string, string | undefined>; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
  if (options.method && options.method !== 'GET' && path.startsWith('/api/workspace/')) { directorySnapshots.clear(); directoryRequests.clear() }
  const url = new URL(`${baseUrl()}${path}`, window.location.origin)
  for (const [key, value] of Object.entries(options.params || {})) if (value) url.searchParams.set(key, value)
  scopeResourceUrl(url, options.body)
  const headers: Record<string, string> = {}
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  const formBody = options.body instanceof FormData
  if (options.body !== undefined && !formBody) headers['Content-Type'] = 'application/json'
  const remoteWrite = Boolean(options.method && ['POST', 'PUT'].includes(options.method) && path.includes('/device-files%3A'))
  const uncertainWrite = localText("Save status unknown. Refresh and verify the file before trying again.", "尚未确认保存结果，请刷新文件核对后再操作。")
  const deadline = createRequestSignal(options.timeoutMs, options.signal)
  const signal = deadline.signal
  try {
    let response: Response
    try {
      response = await fetch(url, {
        method: options.method || 'GET',
        cache: 'no-store',
        signal,
        headers,
        body: options.body === undefined ? undefined : formBody ? options.body as FormData : JSON.stringify(options.body),
      })
    } catch (reason) {
      if (options.signal?.aborted) throw reason
      throw new ApiError(0, remoteWrite ? uncertainWrite : localText("Cannot connect to SynBeat Hub", "无法连接 SynBeat Hub"))
    }
    if (!response.ok) {
      const text = await response.text()
      throw new ApiError(response.status, httpFailureMessage(response.status, text, response.statusText))
    }
    if (response.status === 204) return undefined as T
    const text = await response.text()
    if (!text) return undefined as T
    const data = JSON.parse(text)
    const organization = url.searchParams.get('organization_context')
    if (organization && (url.pathname.includes('/rooms/') || /\/(?:schedules|work-items|runs|tasks)(?:\/|$)/.test(url.pathname))) {
      for (const row of Array.isArray(data?.items) ? data.items : [data]) {
        if (!row || typeof row !== 'object') continue
        for (const field of ['work_item_id','process_run_id','run_id','runtime_run_id','task_id','workspace_id','room_id']) {
          if (typeof row[field] === 'string') rememberOrganization(row[field], organization)
        }
        if (typeof row.id === 'string' && /\/(?:schedules|work-items|runs|tasks)(?:\/[^/]+)?$/.test(url.pathname)) rememberOrganization(row.id, organization)
      }
    }
    return data as T
  } catch (reason) {
    if (!options.signal?.aborted && deadline.timedOut) throw new ApiError(408, remoteWrite ? uncertainWrite : localText("SynBeat Hub timed out. Try again.", "连接 SynBeat Hub 超时，请重试"))
    throw reason
  } finally { deadline.dispose() }
}

function httpFailureMessage(status: number, text: string, statusText: string): string {
  try {
    const data = JSON.parse(text) as { detail?: string }
    if (data?.detail) return data.detail
  } catch { /* Non-JSON response (e.g. reverse proxy HTML error page). */ }
  if (status === 413) return localText("Upload exceeds the server limit of 20 MiB.", "上传文件过大，超出服务器限制（最大 20 MiB）。")
  if (status === 502 || status === 503 || status === 504) return localText("SynBeat Hub is unavailable or the gateway timed out. Try again later.", "SynBeat Hub 暂时不可用或网关超时，请稍后重试。")
  const trimmed = text.trim()
  if (trimmed && !/^<(?:!doctype|html)\b/i.test(trimmed)) return trimmed
  return statusText || (currentLanguage() === 'en' ? `Request failed (HTTP ${status})` : `请求失败（HTTP ${status}）`)
}

async function rawFailure(response: Response): Promise<ApiError> {
  const text = await response.text()
  return new ApiError(response.status, httpFailureMessage(response.status, text, response.statusText))
}

export async function publishSkillArchive(mode: 'zip' | 'folder', input: { archive?: File; files?: Array<{ path: string; file: File }>; target?: ManagedCatalogItem }): Promise<CatalogCard> {
  const formData = new FormData()
  formData.append('mode', mode)
  if(input.target?.revision !== undefined) {
    formData.append('item_id',input.target.id); formData.append('expected_revision',String(input.target.revision)); formData.append('scope',input.target.scope)
    if(input.target.workspace_id) formData.append('workspace_id',input.target.workspace_id)
  }
  if (mode === 'zip' && input.archive) formData.append('archive', input.archive)
  else if (mode === 'folder' && input.files?.length) {
    formData.append('manifest', JSON.stringify({ files: input.files.map((entry) => ({ path: entry.path })) }))
    for (const entry of input.files) formData.append('files', entry.file, entry.path)
  }
  const headers: Record<string, string> = {}
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  let response: Response
  try {
    response = await fetch(`${baseUrl()}/api/hub/catalog/skills/publish`, { method: 'POST', headers, body: formData })
  } catch {
    throw new ApiError(0, localText("Cannot connect to SynBeat Hub", "无法连接 SynBeat Hub"))
  }
  if (!response.ok) throw await rawFailure(response)
  const result = await response.json()
  return result.item && result.version ? { ...result.item, ...result.version, id: result.item.id, version_id: result.version.id } as CatalogCard : result as CatalogCard
}

/** Deliver a task from the web: no workstation identity, the member acts as themselves. */
export async function submitTaskDelivery(taskId: string, input: { message?: string; file?: File | null; files?: File[]; delegationId?: string; version?:number;form_data?:Record<string,string>;file_paths?:string[] }): Promise<{ id: string; status: string; publication_errors?: string[] }> {
  if(input.version!==undefined)return request(`/api/hub/tasks/${encodeURIComponent(taskId)}/submit`,{method:'POST',body:workflowDeliveryBody({version:input.version,message:input.message??'',form_data:input.form_data,file_paths:input.file_paths},[...(input.file?[input.file]:[]),...(input.files??[])])})
  const formData = new FormData()
  formData.append('message', input.message || '')
  const files = [...(input.file ? [input.file] : []), ...(input.files || [])]
  for (const file of files) formData.append('files', file)
  formData.append('paths', JSON.stringify(files.map(file => file.webkitRelativePath || file.name)))
  if (input.delegationId) formData.append('delegation_id', input.delegationId)
  const headers: Record<string, string> = {}
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  let response: Response
  try {
    response = await fetch(`${baseUrl()}/api/hub/tasks/${encodeURIComponent(taskId)}/submit`, { method: 'POST', headers, body: formData })
  } catch {
    throw new ApiError(0, localText("Cannot connect to SynBeat Hub", "无法连接 SynBeat Hub"))
  }
  if (!response.ok) throw await rawFailure(response)
  return (await response.json()) as { id: string; status: string; publication_errors?: string[] }
}

function workflowDeliveryBody(body:Record<string,unknown>,files:File[]=[]){
  if(!files.length)return body
  const form=new FormData();form.set('payload',JSON.stringify({...body,upload_names:files.map(f=>f.webkitRelativePath||f.name)}))
  for(const file of files)form.append('files',file)
  return form
}

/** Overwrite one text file in a Workspace. */
export async function writeWorkspaceFile(workspaceId: string, path: string, content: string): Promise<{ workspace_id: string; path: string; size: number }> {
  const separator = path.lastIndexOf('/')
  const directory = separator >= 0 ? path.slice(0, separator) : ''
  const filename = separator >= 0 ? path.slice(separator + 1) : path
  const formData = new FormData()
  formData.append('path', directory)
  formData.append('file', new File([content], filename, { type: 'text/markdown' }))
  const headers: Record<string, string> = {}
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  let response: Response
  try {
    response = await fetch(scopeResourceUrl(new URL(`${baseUrl()}/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files`, window.location.origin)), { method: 'POST', headers, body: formData })
  } catch {
    throw new ApiError(0, localText("Cannot connect to SynBeat Hub", "无法连接 SynBeat Hub"))
  }
  if (!response.ok) throw await rawFailure(response)
  return (await response.json()) as { workspace_id: string; path: string; size: number }
}

export async function downloadSkillArchive(id: string): Promise<Blob> {
  const headers: Record<string, string> = {}
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  let response: Response
  try {
    response = await fetch(`${baseUrl()}/api/hub/catalog/skills/${encodeURIComponent(id)}/download`, { headers })
  } catch {
    throw new ApiError(0, localText("Cannot connect to SynBeat Hub", "无法连接 SynBeat Hub"))
  }
  if (!response.ok) throw await rawFailure(response)
  return response.blob()
}

export interface Identity {
  user_id: string
  username: string
  email: string
  hub_capabilities?: { postgres_identity_preview?:boolean; legacy_context_history?:boolean; agent_home?:boolean; agent_routines?:boolean; runtime_administration?:boolean; unsafe_bypass_allowed: boolean; durable_events?: boolean; working_copy_files?: boolean; cloud_permission_modes?: boolean; shared_private_conversations?: boolean; private_execution_control?: boolean; remote_tool_execution?: boolean; hub_private_conversations?: boolean; hub_device_conversations?: boolean; hub_execution_harnesses?:string[]; hub_dsh_conversations?:boolean; hub_opencode_conversations?:boolean; newest_private_history?:boolean; room_activity?:boolean }
  role: string
  organization_id: string
  membership_role: string
  avatar_data_url?: string | null
}

export interface ConversationWorkspaceView {
  current_id: string; can_manage: boolean; items: Array<{ id: string; name: string; storage: 'local' | 'hub'; location?: string }>
}
export interface Workspace {
  id: string
  slug: string
  name: string
  kind: 'personal' | 'project' | 'company' | 'room'
  relationship: 'personal' | 'owned' | 'shared' | 'company' | null
  status: 'active' | 'archived'
}

export interface OrganizationInvitation { id: string; organization_id: string; organization_name?: string; invited_by?: string; username?: string | null; role: string; status?: string; expires_at: string }
export interface OrganizationMember {
  organization_id?: string
  organization_name?: string
  user_id: string
  username: string
  avatar_data_url?: string | null
  email?: string | null
  role: string
  membership_role: string
  status: string
}

export interface DirectConversation {
  peer_user_id: string
  username: string
  latest_message: TaskMessage
}

export interface OrganizationInfo {
  id: string
  slug: string
  name: string
  role: string
  membership_id: string
  created_at: string
}

export interface WorkspaceMember {
  version?: number
  user_id: string
  username: string
  avatar_data_url?: string | null
  workspace_id: string
  role: string
  status: string
}

export interface WorkItemAgentMember {
  id: string
  work_item_id: string
  agent_id: string
  status: 'active' | 'removed'
  added_by: string
  joined_at: string
  agent: Agent
}

export interface RoomInvitation {
  id: string; room_id: string; organization_id: string; join_organization: boolean; status: string; expires_at: string
}
export interface RoomInvitationPreview extends RoomInvitation {
  room_name: string; organization_name: string; invited_by: string; needs_organization_membership: boolean; access_description: string
}

export interface Room {
  workspace_version?: number
  version?: number
  execution_capabilities?: {cloud_tasks:boolean;workflows?:boolean;work_items?:boolean;assistant_delegations?:{private_text:boolean;team:boolean;files:boolean}}
  asset_capabilities?: {memory:boolean;portable_skills:boolean;memory_revision:boolean;skill_revision?:boolean}
  organization_id?: string
  published_agents?: Record<string,string>
  workspace_name?: string
  workspace_choices?: Array<{ id: string; name: string }>
  id: string
  workspace_id: string
  space_mode?: 'dedicated' | 'legacy_shared'
  conversation_kind?: 'collaboration' | 'agent_team'
  steward_agent_id?: string | null
  name: string
  avatar_members?: Array<{ kind: 'human' | 'agent'; id: string; name: string; avatar_data_url?: string | null; avatar_asset?: string }>
  description: string
  announcement?: string | null
  announced_by?: string | null
  announced_at?: string | null
  permission_mode?: PermissionMode
  status: 'active' | 'archived'
  created_by: string
  created_at: string
  updated_at: string
  unread_count: number
  latest_message: TaskMessage | null
  my_role: 'owner' | 'admin' | 'manager' | 'member' | 'viewer' | null
  work_items: WorkItem[]
  active_work_item: WorkItem | null
}

export type PermissionMode = 'request' | 'auto' | 'full' | 'default' | 'accept_edits' | 'explore' | 'dont_ask' | 'bypass'

export type FileShareResult = { items: Array<{ path: string; sha256: string; size: number }>; published: number }

export interface RoomCloudSettings {
  network_enabled?:boolean;network_available?:boolean;
  room_id:string;agent_id:string;workspace_id:string;can_configure:boolean;enabled:boolean;ready:boolean;available:boolean;
  version:number;consent_id:string|null;read_only:boolean;permission_mode:'request'|'full';member_grant_id:string;model_configured:boolean
}
export interface RoomCloudTask {
  id:string;room_id:string;agent_id:string;agent_name:string;state:string;message:string;created_at:string;ended_at:string|null;
  started_at?:string|null;schedule_notification?:string|null;
  request_message_id:string;published_room_message_id:string|null;attempt:number;version:number;snapshot:import('@synbeat/types').PrivateTaskSnapshot;
  error:string;superseded?:boolean;requires_review:boolean;can_control:boolean;can_retry?:boolean;work_delegation_id?:string|null
}
export type RoomCloudControl={type:'cancel'}|{type:'review';version:number;attempt:number}|{type:'approval';id:string;action_digest:string;decision:'approved'|'rejected'}

export type RoomFileSpace = { id: string; name: string; storage: 'local' | 'hub'; agent_id?: string; read_only: boolean; busy?: boolean; canonical?:boolean }

export interface RoomMember {
  id: string
  room_id: string
  subject_type: 'user' | 'agent'
  subject_id: string
  role: 'owner' | 'admin' | 'manager' | 'member' | 'viewer'
  version?: number
  grant_id?: string
  skillGrantsJson?: string
  memoryGrantsJson?: string
  agent?: Agent
  user?: { user_id: string; numeric_user_id: number; username: string; role: string; status: string; avatar_data_url?: string | null }
}

export interface Agent {
  sourceAgentId?: string
  nativeRuntimeConnectionId?: string | null
  nativeRuntimeRevision?: number
  nativeHarness?: 'codex' | 'claude-code' | null
  summary?: boolean
  avatarAsset?: string
  id: string
  name: string
  avatarDataUrl?: string | null
  harnessKind: string
  harnessConfigJson?: string
  llmProvider?: string
  llmModel: string
  capabilitiesJson: string
  createdBy: string
  roomExecution?: { kind: 'desktop' | 'server' | 'unconfigured'; location: string; state: 'online' | 'offline' | 'working' | 'unavailable' | 'configured' | 'unconfigured'; configured: boolean }
  createdAt?: string
  updatedAt?: string
  revision?: number
}

export interface LlmProvider {
  version?:number
  organizationId?: string
  modelCapabilities?:import('@synbeat/types').ModelCapabilities
  id: string
  name: string
  kind: string
  baseUrl: string
  models: string[]
  enabled: boolean
  shared: boolean
  can_manage?: boolean
  owner: string
  api_key_set?: boolean
  official_pool?: boolean
  official_models?: string[]
  official_default_model?: string | null
}

/** Callable model allowlist for a provider; official trial pools only permit registered models. */
export function selectableProviderModels(provider?: LlmProvider | null): string[] {
  if (!provider) return []
  return provider.official_pool ? (provider.official_models ?? []) : provider.models
}

/** Preferred default model when switching to a provider in UI pickers. */
export function defaultModelForProvider(provider?: LlmProvider | null): string {
  if (!provider) return ''
  const allowed = selectableProviderModels(provider)
  if (provider.official_pool && provider.official_default_model && allowed.includes(provider.official_default_model)) {
    return provider.official_default_model
  }
  return allowed[0] || ''
}

/** Models configured on an official-pool provider that are NOT registered in official_model_models. */
export function unregisteredOfficialModels(provider?: LlmProvider | null): string[] {
  if (!provider?.official_pool) return []
  const allowed = new Set(provider.official_models ?? [])
  return provider.models.filter(model => !allowed.has(model))
}

/** True when a provider is an official trial pool and `model` is not in its registered allowlist. */
export function isUnregisteredOfficialModel(provider?: LlmProvider | null, model?: string | null): boolean {
  if (!provider?.official_pool || !model?.trim()) return false
  return !(provider.official_models ?? []).includes(model.trim())
}

export interface CatalogStatus {
  configured: boolean
  root: string | null
  skills: number
  mcps: number
}

export interface OfficialModel {
  version?:number
  configured: boolean; name: string; reason?: string; provider_id?: string; model?: string
  registered_models?: string[]
  user_daily_requests?: number; org_daily_requests?: number; concurrent_requests?: number; task_requests?: number
  /** Per-request output budget the Hub enforces, and the most this deployment allows. */
  max_output_tokens?: number; max_output_tokens_ceiling?: number
  used_requests: number; remaining_requests: number; reset_timezone: string
}
export interface OfficialInstallation {
  agent_id: string | null; agent_ids: string[]; room_id: string | null; version: string; available: boolean; created?: boolean
}
export interface OfficialTemplateCard extends CatalogCard {
  kind: 'agent' | 'agent_team'; example: string; roles: string[]; installation?: OfficialInstallation
  members?: Array<{ name: string; description: string; role: string; avatar_data_url?: string | null }>
  avatar_data_url?: string | null
  avatar_members?: Room['avatar_members']
}

export interface CatalogCard {
  id: string
  name: string
  description: string
  version: string
  category: string
  author?: string
  url?: string
  files?: string[]
  dependencies?: Array<{ id: string; version?: string } | string>
  version_id?: string
  review_status?: CatalogReviewStatus
}

export type FileDownloadOptions = { signal?: AbortSignal; onProgress?: (loaded: number, total?: number) => void; maxBytes?: number }
const fileDownloads = new Map<string, { blob: Blob; etag: string; at: number }>()
let fileDownloadScope = '', fileDownloadGeneration = 0

/** Memory-only bytes, always reauthorized and revalidated before reuse. */
async function downloadFile(path: string, options: FileDownloadOptions = {}): Promise<Blob> {
  const headers: Record<string, string> = {}
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  const scope = JSON.stringify([baseUrl(), token]), url = scopeResourceUrl(new URL(`${baseUrl()}${path}`, window.location.origin)).toString()
  if (scope !== fileDownloadScope) { fileDownloads.clear(); fileDownloadScope = scope; fileDownloadGeneration++ }
  const generation = fileDownloadGeneration
  const saved = !desktopTransport() ? fileDownloads.get(url) : undefined
  const cached = saved && Date.now() - saved.at < 5 * 60_000 ? saved : undefined
  if (cached) headers['If-None-Match'] = cached.etag
  const deadline = createRequestSignal(120_000, options.signal)
  const checkSize = (size: number) => { if (options.maxBytes !== undefined && size > options.maxBytes) throw new ApiError(413, localText("Download this large file to view it.", "文件较大，请下载后查看。")) }
  try {
    const response = await fetch(url, { headers, signal: deadline.signal, cache: 'no-store' })
    if (response.status === 304 && cached) { checkSize(cached.blob.size); options.onProgress?.(cached.blob.size, cached.blob.size); return cached.blob }
    if (!response.ok) { fileDownloads.delete(url); throw await rawFailure(response) }
    // fetch decodes compressed responses; the wire length is not a byte limit
    // or an accurate progress total for the decoded stream.
    const total = response.headers.get('Content-Encoding') ? undefined : Number(response.headers.get('Content-Length')) || undefined
    if (total && options.maxBytes !== undefined && total > options.maxBytes) { await response.body?.cancel(); checkSize(total) }
    let loaded = 0, lastProgress = 0
    options.onProgress?.(0, total)
    // Meter the stream without retaining/copying every chunk in a JS array.
    const metered = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        loaded += chunk.byteLength; checkSize(loaded)
        if (Date.now() - lastProgress >= 100) { options.onProgress?.(loaded, total); lastProgress = Date.now() }
        controller.enqueue(chunk)
      },
    }))
    const blob = metered ? await new Response(metered, { headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/octet-stream' } }).blob() : await response.blob()
    checkSize(blob.size)
    const etag = response.headers.get('ETag')
    if (etag && blob.size <= 8 * 1024 * 1024 && !desktopTransport() && generation === fileDownloadGeneration) {
      fileDownloads.delete(url); fileDownloads.set(url, { blob, etag, at: Date.now() })
      let bytes = [...fileDownloads.values()].reduce((sum, entry) => sum + entry.blob.size, 0)
      while (bytes > 32 * 1024 * 1024 || fileDownloads.size > 32) {
        const first = fileDownloads.keys().next().value!; bytes -= fileDownloads.get(first)!.blob.size; fileDownloads.delete(first)
      }
    }
    options.onProgress?.(blob.size, total || blob.size)
    return blob
  } catch (error) {
    if (options.signal?.aborted) throw error
    if (deadline.timedOut) throw new ApiError(408, localText("File read timed out. Try again.", "文件读取超时，请重试"))
    if (error instanceof ApiError) throw error
    throw new ApiError(0, localText("Could not read the file. Check your connection and try again.", "文件读取失败，请检查网络后重试"))
  } finally { deadline.dispose() }
}

export function downloadArtifactFile(blobRef: string, options?: FileDownloadOptions): Promise<Blob> {
  return downloadFile(`/api/hub/files/${encodeURIComponent(blobRef)}/download`, options)
}
export function downloadDirectAttachment(path:string,options?:FileDownloadOptions):Promise<Blob>{
  const parts=path.split('/')
  if(parts.length!==2||!parts[0]||['.','..'].includes(parts[0])||!/^[0-9]$/.test(parts[1]))return Promise.reject(new ApiError(422,localText("Invalid attachment ID.", "附件标识无效。")))
  return downloadFile(`/api/hub/direct/attachments/${encodeURIComponent(parts[0])}/${parts[1]}`,options)
}

export function downloadWorkspaceFile(workspaceId: string, path: string, sessionId?: string | null, options?: FileDownloadOptions, project?: import('@synbeat/types').NativeRuntimeSelection): Promise<Blob> {
  if (project) return nativeProjectFile(project,'download',path,options?.signal).then(({base64}) => {
    const raw = atob(base64), bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    return new Blob([bytes], { type: 'application/octet-stream' })
  })
  const query = new URLSearchParams({ path })
  if (sessionId) query.set('session_id', sessionId)
  return downloadFile(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files/download?${query.toString()}`, options)
}
export function downloadWorkflowDelivery(work:string,file:string,options?:FileDownloadOptions){
  return downloadFile(`/api/hub/work-items/${encodeURIComponent(work)}/files/${encodeURIComponent(file)}`,options)
}
export function downloadChangeSetFile(id:string,file:string,variant:'base'|'proposed',options?:FileDownloadOptions){
  return downloadFile(`/api/hub/change-sets/${encodeURIComponent(id)}/files/${encodeURIComponent(file)}?variant=${variant}`,options)
}
export interface WorkChangeSet {
  id:string;work_item_id:string;workspace_id:string;run_id:string;status:string;version:number;summary:string;can_review:boolean;
  created_at:string;updated_at:string;reviewed_by:string|null;review_reason:string|null;rollback_reason:string|null;
  files:Array<{id:string;target_path:string;delivery_file_id:string|null;change:'add'|'update'|'delete';base_sha256:string|null;sha256:string|null;size:number}>;
}
export interface WorkChangeSetInput {request_id:string;summary:string;files:Array<{delivery_file_id:string|null;target_path:string}>}

export type CatalogReviewStatus = 'pending' | 'approved' | 'rejected' | 'revoked'
export type CatalogLifecycleStatus = 'active' | 'unlisted' | 'suspended'

export interface CatalogVersion {
  review_revision?: number
  id: string
  item_id: string
  version: string
  published_by: string
  review_status: CatalogReviewStatus
  submitted_at: string
  reviewed_at?: string | null
  reviewed_by?: string
  review_reason?: string
  created_at: string
}

export interface ManagedCatalogItem {
  metadata?: {url?:string;transport?:'http'|'sse';readme?:string}
  dependencies?: Array<{id:string;version?:string}>
  workspace_id?: string | null
  revision?: number
  has_pending_version?: boolean
  id: string
  organization_id: string
  scope: string
  kind: 'skill' | 'mcp'
  name: string
  description: string
  author?: string
  version: string
  review_status: CatalogReviewStatus
  lifecycle_status: CatalogLifecycleStatus
  current_version_id?: string | null
  published_by: string
  created_at: string
  updated_at: string
  versions: CatalogVersion[]
}

export interface CatalogInstall {
  revision?: number
  grant_id?: string
  id: string
  organizationId: string
  workspaceId: string
  itemId: string
  version: string
  installedBy: string
  enabled: boolean
  runtimeReady?: boolean
  installedAt: string
  revokedAt: string | null
  updatedAt: string
}

function catalogInstallDto(row: CatalogInstall | Record<string, unknown>): CatalogInstall {
  if (!('workspace_id' in row)) return row as CatalogInstall
  return {id:String(row.id),organizationId:String(row.organization_id),workspaceId:String(row.workspace_id),itemId:String(row.item_id),
    version:String(row.version ?? ''),installedBy:'',enabled:row.enabled === true,runtimeReady:row.usable === true,
    installedAt:String(row.created_at),updatedAt:String(row.updated_at),revokedAt:null,revision:Number(row.revision),grant_id:String(row.grant_id)}
}
function catalogGrant(row?: CatalogInstall) { return row?.revision !== undefined ? {revision:row.revision,grant_id:row.grant_id} : undefined }
async function catalogInstalls(workspaceId?: string): Promise<{items:CatalogInstall[]}> {
  const items:CatalogInstall[]=[]
  let offset = 0
  while(true) {
    const page = await request<{items:Array<CatalogInstall | Record<string,unknown>>;next_offset?:number|null}>('/api/hub/catalog/installs', {params:{workspace_id:workspaceId,offset:String(offset)}})
    items.push(...page.items.map(catalogInstallDto))
    if(page.next_offset == null) return {items}
    if(!Number.isSafeInteger(page.next_offset) || page.next_offset <= offset) throw new ApiError(502,localText("Invalid directory page.", "目录分页无效。"))
    offset = page.next_offset
  }
}

export interface AgentCatalogBinding {
  revision?: number
  grant_id?: string
  usable?: boolean
  id: string
  organizationId: string
  workspaceId: string
  agentId: string
  itemId: string
  version: string
  enabled: boolean
  boundBy: string
  boundAt: string
  revokedAt: string | null
  catalog_item?: { id: string; name: string; kind: string; version: string; capabilities: string[] } | null
}

function agentCatalogBinding(row:AgentCatalogBinding|Record<string,unknown>):AgentCatalogBinding {
  if(!('item_id' in row))return row as AgentCatalogBinding
  return {id:String(row.id),organizationId:String(row.organization_id),workspaceId:String(row.workspace_id),agentId:String(row.agent_id),itemId:String(row.item_id),
    version:String(row.version??''),enabled:row.enabled===true,usable:row.usable===true,revision:Number(row.revision),grant_id:String(row.grant_id),
    boundBy:'',boundAt:String(row.created_at),revokedAt:null}
}
function portableExpected(row?:AgentPortableSkillBinding){return row?.room_grant?{revision:row.room_grant.revision,grant_id:row.room_grant.grant_id}:undefined}

export interface RuntimeAdministrationAlert {id:string;code:string|null;message:string;status:'open'|'acknowledged'|'resolved';last_seen_at:string}
export interface ArchiveEntry {
  id:string; kind:'room'|'team'|'history'|'private'; title:string; workspace_id:string|null; workspace:string|null
  ts:string; version:number|null; can_restore:boolean; history_count?:number
}
export interface AdminRun {
  id:string; state:string; username:string; workspace:string|null; workspace_id:string; conversation:string|null
  session_id:string|null; room_id:string|null; agent:string; agent_id:string; started_at:string; ended_at:string|null; failure_code:string|null; failure_message?:string|null
}
export interface AdminModelRequest {
  attempt: number; seq: number; http_status: number; error_code: string | null; error_message: string | null; created_at: string
}
export interface RuntimeAdministrationEvent {id:string;ts:string;actor_user:string;action:string;object_type:string;object_id:string}
export interface RuntimeAdministrationDelivery {id:string;action:string;object_id:string;status:'pending'|'processing'|'delivered'|'failed'|'dead_letter';attempts:number}

export interface AgentMemory {
  historySupported?: boolean
  agentId: string
  organizationId: string
  content: string
  version: number
  updatedBy: string
  updatedAt: string | null
}

export interface RoomSkillGrant {binding_id:string;item_id:string;version_id:string;grant_id:string;revision:number}
export interface AgentPortableSkillBinding {
  id: string
  organizationId: string
  agentId: string
  itemId: string
  version: string
  enabled: boolean
  boundBy: string
  boundAt: string
  revokedAt: string | null
  updatedAt: string
  usable?: boolean
  room_grant?: RoomSkillGrant
  catalog_item?: { id: string; name: string; description?: string; kind: string; version: string; lifecycle_status?: string } | null
}

function portableSkillBinding(row: AgentPortableSkillBinding | Record<string, unknown>): AgentPortableSkillBinding {
  if (!('item_id' in row)) return row as AgentPortableSkillBinding
  return {id:String(row.id),organizationId:String(row.organization_id),agentId:String(row.agent_id),itemId:String(row.item_id),
    version:typeof row.version==='string'?row.version:localText("Version unavailable", "版本不可用"),enabled:row.enabled===true,boundBy:String(row.owner_user_id),boundAt:String(row.created_at),
    revokedAt:null,updatedAt:String(row.updated_at),usable:row.usable===true,
    catalog_item:{id:String(row.item_id),name:typeof row.name==='string'?row.name:String(row.item_id),description:String(row.description??''),kind:'skill',version:typeof row.version==='string'?row.version:''},
    room_grant:{binding_id:String(row.id),item_id:String(row.item_id),version_id:String(row.version_id),grant_id:String(row.grant_id),revision:Number(row.revision)}}
}

async function readPortableSkills(path:string,includeDisabled=false) {
  const items:AgentPortableSkillBinding[]=[]
  let offset=0
  for(let page=0;page<20;page++) {
    const result=await request<{items:(AgentPortableSkillBinding|Record<string,unknown>)[];next_offset?:number|null}>(path,{params:{limit:'100',offset:String(offset),...(includeDisabled?{include_disabled:'true'}:{})}})
    items.push(...result.items.map(portableSkillBinding))
    if(result.next_offset==null)return {items}
    if(!Number.isSafeInteger(result.next_offset)||result.next_offset<=offset)throw new ApiError(422,localText("Invalid skill page. Reload the list.", "技能列表分页无效，请重新读取。"))
    offset=result.next_offset
  }
  throw new ApiError(422,localText("Skill list too large. Reload the list.", "技能列表过大，请重新读取。"))
}

export interface ScheduleRun {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'skipped'
  session_id: string | null
  runtime_run_id: string | null
  result_text: string
  error: string | null
  queued_at: string
  started_at: string | null
  completed_at: string | null
}

export interface UsageSummary {
  input: number; output: number; total: number; cache_read: number; cache_write: number
  records: number; reported: number; partial: number; unknown: number; active: number
  input_reported: number; output_reported: number; cache_read_reported: number; cache_write_reported: number
}
export interface UsageReport {
  scope: 'me' | 'organization'; from: string; to: string; timezone: string; first_record_at: string | null
  summary: UsageSummary; today: UsageSummary
  daily: Array<UsageSummary & { id: string }>
  agents: Array<UsageSummary & { id: string; name: string }>
  models: Array<UsageSummary & { id: string; model: string; funding: 'shared' | 'personal' }>
  members: Array<UsageSummary & { id: string; name: string }>
}
export interface RunUsage extends UsageSummary { run_id: string; models: string[]; sources: string[]; chain: UsageSummary | null }

export interface Schedule {
  storage_backend?: 'postgres'
  version?: number
  expires_at?: string | null
  cancelled_at?: string | null
  notification_mode?: string
  created_by_agent?: string | null
  source_message_id?: string | null
  source_text?: string | null
  can_manage?: boolean
  latest_run?: { status: ScheduleRun['status']; queued_at: string } | null
  id: string
  name: string
  description: string
  cron_expression: string
  timezone: string
  enabled: boolean
  agent_id: string | null
  room_id: string | null
  session_id?: string | null
  prompt: string
  last_run_at: string | null
  next_run_at: string | null
  created_at: string
}

export interface WorkItem {
  storage_backend?:'postgres'
  id: string
  workspace_id: string
  process_run_id: string
  source: 'process' | 'self_created'
  title: string
  description: string
  state: string
  run_status?: string | null
  creator: string
  active_task_id: string | null
  active_task_status: string | null
  active_assignee: string | null
  active_assignee_type: 'agent' | 'user' | null
  requires_my_action?: boolean
  my_action?: 'review' | 'receive' | 'work' | null
  unread_count: number
  created_at: string
  updated_at: string
}

export interface TaskMessage {
  mentions?:import('@synbeat/types').RoomMentionEntity[]
  unrecognized_mentions?:string[]
  id?: string
  sequence?: number
  user: string
  ts: string | null
  text: string
  sender_type?: 'human' | 'agent' | 'system'
  sender_id?: string
  reply_to_message_id?: string | null
  pinned_at?: string | null
  pinned_by_user_id?: number | null
  execution_state?: 'completed' | 'failed' | 'cancelled' | null
  metadata?: Record<string, unknown>
}

export interface RoomWorkActivity {
  work_item_id: string
  work_title: string
  workspace_id: string
  task_ids: string[]
  task: { id: string; status: string; to_agent?: string; to_user?: string; station_name?: string; updated_at: string; failure_message?: string | null }
}

export interface RoomAgentJob {
  can_retry?: boolean
  postgres?:boolean
  published_message_id?:string|null
  schedule_notification?: string
  task_id?: string | null
  work_delegation_id?: string | null
  id: string
  room_id: string
  message_id: string
  chain_id?: string | null
  hop?: number
  initiated_by?: 'agent' | 'human'
  agent_id: string
  agent_name: string
  status: 'queued' | 'retry_wait' | 'running' | 'cancel_requested' | 'cancelled' | 'interrupted' | 'completed' | 'failed'
  error: string | null
  run_id: string | null
  progress: {
    final_text?: string
    output_text?: string
    waiting_reason?: 'device_offline' | 'device_busy' | 'capacity' | 'agent_busy'
    execution_target?: 'desktop-node' | 'server'
    execution_backend?: 'desktop-sandbox' | 'server-sandbox' | 'room-hub-loop' | 'server-native' | 'unconfigured'
    execution_node_id?: string | null
    phase?: string
    startup?: { phase: 'preparing' | 'waiting' | 'active' | 'device'; since: string }
    tool_calls?: number
    tools_completed?: number
    current_tool?: string
    next_attempt_at?: string
    tools?: Array<{ id: string; name: string; status: 'running' | 'completed' | 'failed' }>
    events?: Array<
      | { kind: 'text'; text: string }
      | { kind: 'thinking'; text: string }
      | { kind: 'tool'; id: string; name: string; input: string; result?: string; state: 'running' | 'completed' | 'failed' }
    >
    model_requests?: { attempts: number; ok: number; retrying?: boolean; last_status?: number; last_error?: string }
  }
  attempt: number
  max_attempts: number
  next_attempt_at: string | null
  last_heartbeat_at: string | null
  created_at: string
  started_at: string | null
  completed_at: string | null
}

export interface RoomMemoryProposal {
  id: string
  room_id: string
  workspace_id: string
  status: 'draft' | 'applied' | 'rejected' | 'superseded'
  generation_mode: 'extractive' | 'manual' | 'rollback' | 'model_summarized' | 'agent'
  version?: number
  source_from_sequence: number
  source_to_sequence: number
  source_message_ids: string[]
  source_messages: TaskMessage[]
  source_proposal_id: string | null
  generator_label: string | null
  base_content: string
  base_sha256: string
  proposed_content: string
  created_by: string
  reviewed_by: string | null
  created_at: string
  updated_at: string
  reviewed_at: string | null
  applied_at: string | null
}

export interface TeamNotification {
  metadata?:Record<string,unknown>
  id: string
  kind: string
  title: string
  body: string
  source_type: string
  source_id: string
  read_at: string | null
  created_at: string
}

export interface RunTask {
  files?:import('@synbeat/types').WorkflowDeliveryFile[]
  version?:number
  storage_backend?:'postgres'
  can_submit?:boolean
  iteration?:number
  attempt?:number
  loop_entry?:string|null
  can_review?: boolean
  failure_message?: string | null
  id: string
  station_id: string
  station_name?: string
  status: string
  to_user: string
  to_agent: string
  round: number
  message: string
  updated_at: string | null
}

export interface StoredRoomWorkflow {
  id:string;run_id:string;work_item_id:string;room_id:string;workspace_id:string;title:string;description:string;graph:PipelineGraph;
  work_item_version:number;archived_at:string|null;source:'process'|'self_created';
  definition_id:string|null;definition_version:number|null;
  state:string;version:number;blocked_reason:string|null;can_manage:boolean;storage_backend:'postgres';created_at:string;updated_at:string;source_message_id:string|null;
  nodes:Array<{id:string;station_id:string;round:number;iteration:number;attempt:number;loop_entry:string|null;state:string;version:number;job_id:string|null;result:string;name:string;type:string;assignee:string;can_complete:boolean;
    deadline_at:string|null;retry_at:string|null;retry_of_node_id:string|null;failure_kind:string|null;failure_code:string|null;failure_routed?:boolean;execution_policy:WorkflowExecutionPolicy|null;
    can_wake:boolean;wait_until:string|null;chosen_to:string|null;form_schema:PipelineFormField[];form_data:Record<string,string|number>;approval:WorkflowApprovalSummary|null;files:import('@synbeat/types').WorkflowDeliveryFile[]}>
}
export interface WorkflowApprovalSummary {mode:'any'|'all';required:number;approved:number;legacy_completed:boolean;form_source:string|null;reviewers:Array<{name:string;decision:'approved'|'rejected'|null;decided_at:string|null}>}
export interface WorkflowReviewDecision {reviewer:string;decision:'approved'|'rejected';message:string;form_data:Record<string,string|number>;created_at:string}

export interface RunDetail {
  id: string
  name?: string
  workspace_id?: string | null
  status: string
  snapshot: {
    stations: Array<Omit<PipelineStation,'type'>&{type?:string}>
    edges: PipelineEdge[]
  }
  tasks: RunTask[]
}

export type PipelineStationType = 'start' | 'end' | 'human_task' | 'agent_task' | 'approval_task' | 'wait_task' | 'parallel_gateway' | 'exclusive_gateway'
export interface PipelineFormField {key:string;type?:'text'|'textarea'|'number'|'select';label?:string;required?:boolean;options?:string[]}
interface WorkflowExecutionPolicy {timeout_seconds?:number;retry?:{max_attempts:number;strategy?:'fixed'|'exponential';delay_seconds?:number;max_delay_seconds?:number}}
export interface PipelineStation {
  working_files?:string[]
  id: string
  name: string
  type: PipelineStationType
  actor_user?: string
  actor_agent?: string
  hint?: string
  layout?: { x: number; y: number }
  form_schema?:PipelineFormField[]
  wait_policy?:{mode:'manual'|'timer';delay_seconds?:number}
  approval_policy?:{mode:'any'|'all';approvers:string[]}
  execution_policy?:WorkflowExecutionPolicy
}
export interface PipelineEdge { from: string; to: string; condition?: string; default?: boolean; outcome?: 'success' | 'failure' | 'timeout' | 'always' }
export interface PipelineGraph { stations: PipelineStation[]; edges: PipelineEdge[]; variables?: Record<string, string | number | boolean>; loop_policy?: { max_rounds: number } }
export interface PipelineDefinition { id: string; name: string; version: number; stations_graph: PipelineGraph; revision?:number; current_version?:number; archived_at?:string|null; storage_backend?:'postgres' }
export interface PipelineRun { id: string; work_item_id?: string | null; status: string; version?:number; work_item_version?:number }

export interface RuntimeState {
  nodes: Array<{
    station_id: string
    state: string
    current_task: RunTask | null
    agent?: { agent_id: string | null } | null
  }>
  edges?: Array<{ from: string; to: string; condition: string; traversed: boolean; traversal_count: number; last_route: string | null }>
}

export interface Artifact {
  metadata?: { room_files?: Record<string, { workspace_id: string; path: string }> }
  blob_ref?: string
  id: string
  name: string
  kind: string
  source_type: string
  created_by: string
  created_at: string
}

export interface WorkspaceFile {
  workspace_id?: string
  protected?: boolean
  storage?: 'local' | 'hub'
  space_kind?: 'colleague' | 'group' | 'agent' | 'agent_team' | 'project' | 'group-draft'
  path: string
  name?: string
  is_dir?: boolean
  size: number
  mtime: number
}

export interface AgentSession {
  id: string
  native_connection_id?: string
  has_managed_history?: boolean
  version?: number
  agent_id: string
  title: string | null
  workspace_id: string | null
  room_id: string | null
  work_item_id: string | null
  task_id: string | null
  storage?: 'local' | 'hub'
  shared?: boolean
  execution_kind?: 'hub' | 'hub-loop' | 'hub-device'
  execution_device_id?: string
  device_files_available?: boolean
  scope?: 'private' | 'group'
  created_at: string
  closed_at: string | null
  work_delegation?: WorkAssistantDelegation
  execution_preference?: 'cloud_loop'|'device_loop'
  execution_setup_required?:boolean
}

export interface AgentConversationSync {
  available: boolean
  local_sessions: Array<{id:string;title:string|null;created_at:string}>
  pending_runs:number
  last_error:string
  synced_at:string|null
}
export interface AgentMessage {
  run_started_at?: string
  run_ended_at?: string
  run_state?: string
  failure_code?: string | null
  failure_message?: string | null
  id: number
  run_id: string
  role: string
  content: string
  tool_name: string | null
  tool_call_id: string | null
  is_error: boolean
  created_at: string
}

export interface AgentRun {
  run_id: string
  state: string
  started_at: string
  ended_at?: string
  failure_message?: string | null
  progress?:{phase:string;since:number}
}

export interface ToolApproval {
  id: string
  action_digest?: string
  session_id: string
  tool_name: string
  tool_input: Record<string, unknown>
  severity: 'low' | 'medium' | 'high'
  summary: string
  created_at: number
  timeout_ms: number
}

export interface RoomApproval extends ToolApproval {
  local_device?: boolean
  job_id: string
  agent_id: string
  agent_name: string
}

export type AgentStreamEvent = Record<string, unknown> & {
  run_id?: string
  delta?: string
  message?: string
  toolCallId?: string
  toolName?: string
  arguments?: string
  content?: string
  isError?: boolean
}

function privateAgentsPath() { return window.synbeatDesktop?.version === 1 ? '/api/desktop/private/agents' : '/api/agents' }
function privateAgentPath(agentId: string) { return `${privateAgentsPath()}/${encodeURIComponent(agentId)}` }
async function prepareCollaborationAgents(ids: Array<string | undefined>) {
  if (window.synbeatDesktop?.version !== 1) return
  for (const id of new Set(ids.filter((id): id is string => Boolean(id)))) await request(`${privateAgentPath(id)}/collaboration-identity`, { method: 'POST', body: {} })
}


async function prepareRoomExecution(roomId: string, ids: Array<string | undefined>) {
  if (window.synbeatDesktop?.version !== 1) return
  const failures: string[] = []
  for (const id of new Set(ids.filter((id): id is string => Boolean(id)))) {
    try {
      await request(`/api/desktop/group/rooms/${encodeURIComponent(roomId)}/agents/${encodeURIComponent(id)}`, { method: 'POST', body: { enabled: true, automatic: true } })
    } catch (reason) { failures.push(reason instanceof Error ? reason.message : localText("Could not set execution mode", "执行方式配置失败")) }
  }
  // Membership has already succeeded. Do not turn this into a failed creation
  // that encourages the user to create a duplicate room/team.
  if (failures.length) window.dispatchEvent(new CustomEvent('synbeat:execution-setup-error', { detail: (currentLanguage() === 'en' ? `Joined, but local execution setup failed: ${[...new Set(failures)].join('；')}` : `已加入成功，但本机执行未能自动配置：${[...new Set(failures)].join('；')}`) }))
}


/** SQL history is paged oldest first. A chat longer than one page shows its
 * newest whole turns at once; the first page still supplies the title text. */
async function newestHistory<M extends { role: string; content: string }>(first: ConversationMessagePage<M>, newest: () => Promise<ConversationMessagePage<M>>): Promise<ConversationHistory<M>> {
  const lead = first.items.find(row => row.role === 'user' && row.content)?.content
  if (!first.next_cursor) return { items: first.items, revision: first.revision, older: null, lead }
  const latest = await newest()
  return { items: latest.items, revision: latest.revision, older: latest.next_cursor ?? null, lead }
}
const newestPage = <M>(path: string, after: string | undefined, signal?: AbortSignal) =>
  request<ConversationMessagePage<M>>(path, { signal, timeoutMs: 15000, params: { latest: '1', after, limit: '200' } })

let provisionedForToken: string | null = null
let provisionInFlight: Promise<unknown> | null = null

type NativeChatTarget=Pick<Agent,'id'|'nativeRuntimeConnectionId'|'nativeRuntimeRevision'>
export function remoteChat<T>(agent:NativeChatTarget,session:string,action:import('@synbeat/types').NativeRemoteAction,signal?:AbortSignal){
  if(!agent.nativeRuntimeConnectionId||!agent.nativeRuntimeRevision||!session)
    return Promise.reject<T>(new ApiError(409,localText('Refresh the agent connection.','请刷新智能体连接。')))
  if(action.kind==='view'||action.kind==='toolDetail')return readRemoteView<T>(agent,session,action,signal)
  const start=performance.now()
  return request<T>('/api/agents/'+encodeURIComponent(agent.id)+'/sessions/'+encodeURIComponent(session)+'/native-tasks/remote',{
    method:'POST',body:{connectionId:agent.nativeRuntimeConnectionId,bindingRevision:agent.nativeRuntimeRevision,action},
    signal,timeoutMs:['warm','submit','projects','codexFork','history'].includes(action.kind)?75000:20000})
    .finally(()=>recordNativeTime(action.kind,start))
}
// Retain just the latest duration per operation. Do not attach chat or device data.
function recordNativeTime(operation:string,start:number){measureSince('native.'+operation,start)}
type ProjectFileResults = {
  directory: { entries: WorkspaceFile[]; notice?: string }
  read: { content: string; size: number }
  download: { base64: string; filename: string }
}
export function nativeProjectFile<K extends import('@synbeat/types').FileBrowseOperation>(
  selection:import('@synbeat/types').NativeRuntimeSelection,operation:K,path:string,signal?:AbortSignal
) {
  const {agentId,sessionId,connectionId,bindingRevision,workspaceGrantId}=selection
  if (!window.synbeatDesktop) return remoteChat<ProjectFileResults[K]>(
    {id:agentId,nativeRuntimeConnectionId:connectionId,nativeRuntimeRevision:bindingRevision},sessionId,
    {kind:'projectFiles',workspaceGrantId,operation,path},signal)
  return request<ProjectFileResults[K]>('/api/desktop/private/agents/'+encodeURIComponent(agentId)+'/sessions/'+encodeURIComponent(sessionId)+'/native-files',{
    method:'POST',body:{connectionId,bindingRevision,workspaceGrantId,operation,path},signal
  })
}

type ViewAction=Extract<import('@synbeat/types').NativeRemoteAction,{kind:'view'|'toolDetail'}>
async function readRemoteView<T>(agent:NativeChatTarget,session:string,action:ViewAction,parent?:AbortSignal,
  receive?:(value:import('@synbeat/types').NativeTaskDelta)=>void):Promise<T>{
  const path='/api/agents/'+encodeURIComponent(agent.id)+'/sessions/'+encodeURIComponent(session)+'/native-tasks/remote'
  const token=getToken(),start=performance.now()
  const deadline=createRequestSignal(48_000,parent)
  const signal=deadline.signal!
  try{
    const data={connectionId:agent.nativeRuntimeConnectionId,bindingRevision:agent.nativeRuntimeRevision,action}
    const url=scopeResourceUrl(new URL(baseUrl()+path+'?stream=3',window.location.origin),data)
    // A pre-v3 Hub expects JSON for plain views and SSE only for follows.
    const response=await fetch(url,{method:'POST',cache:'no-store',signal,
      headers:{Accept:receive?'text/event-stream':'application/json, text/event-stream','Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
      body:JSON.stringify(data)})
    if(!response.ok)throw await rawFailure(response)
    if(!response.headers.get('content-type')?.includes('text/event-stream'))return await response.json() as T
    const read=nativeViewReader()
    let last:T|undefined,first=true
    await consumeAgentStream(response,(event,value)=>{
      if(first){first=false;recordNativeTime('firstFrame',start)}
      if(value.status!==200)throw new ApiError(Number(value.status),(value.body as {detail?:string})?.detail||'')
      const body=read(value.body,event==='native.end')
      if(body===undefined)return
      if(event==='native.end')last=body as T
      else if(event==='native.progress'){
        const {delta}=body as {delta?:import('@synbeat/types').NativeTaskDelta}
        if(!receive||!delta)throw Error('Unexpected native progress')
        receive(delta)
      }
    },signal)
    if(last===undefined)throw Error('Incomplete native reply')
    return last
  }catch(error){
    if(parent?.aborted||error instanceof ApiError)throw error
    throw new ApiError(0,localText('Could not complete the transfer.','会话传输未完成。'))
  }finally{deadline.dispose();recordNativeTime(action.kind,start)}
}
export function followNativeChat(agent:NativeChatTarget,session:string,follow:string,cursor:number,signal:AbortSignal,
  receive:(value:import('@synbeat/types').NativeTaskDelta)=>void){
  type Page=Awaited<ReturnType<typeof api.nativeActivityPage>> & {more?:boolean;tag?:string}
  return readRemoteView<Page>(agent,session,{kind:'view',follow,cursor},signal,receive)
}
function codexChatAction<T>(selection:import('@synbeat/types').NativeRuntimeSelection,sourceSessionId?:string,signal?:AbortSignal){
  const {agentId,sessionId,connectionId,bindingRevision,workspaceGrantId}=selection
  if(!window.synbeatDesktop)return remoteChat<T>({id:agentId,nativeRuntimeConnectionId:connectionId,nativeRuntimeRevision:bindingRevision},
    sessionId,sourceSessionId?{kind:'codexFork',workspaceGrantId,sourceSessionId}:{kind:'codexWriter',workspaceGrantId},signal)
  return request<T>('/api/desktop/private/agents/'+encodeURIComponent(agentId)+'/sessions/'+encodeURIComponent(sessionId)+'/native-history',{
    method:'POST',signal,timeoutMs:sourceSessionId?75000:15000,body:{connection_id:connectionId,revision:bindingRevision,
      workspace_grant_id:workspaceGrantId,action:sourceSessionId?'branch':'writer',id:sourceSessionId}})
}
export const api = {
  remoteFolders:(agent:NativeChatTarget,session:string,signal?:AbortSignal)=>
    remoteChat<import('@synbeat/types').NativeRemoteFolders>(agent,session,{kind:'folders'},signal),
  setNativeRemoteAccess:(connection_id:string,enabled:boolean)=>request<{enabled:boolean}>('/api/desktop/private/native-runtimes/remote',{method:'POST',body:{connection_id,enabled}}),
  legacyStates:(offset=0,signal?:AbortSignal,organization?:string)=>request<{items:{source_table:string;source_id:string;title:string|null;status:string|null}[];hasMore:boolean}>('/api/hub/legacy-conversations/states',{params:{organization_context:organization,offset:String(offset)},signal}),
  legacyState:(table:string,id:string,signal?:AbortSignal,organization?:string)=>request<{record:{source_table:string;source_id:string;source:Record<string,string|number|null>};readOnly:true}>('/api/hub/legacy-conversations/states/'+encodeURIComponent(table)+'/'+encodeURIComponent(id),{signal,params:{organization_context:organization}}),
  legacyArtifacts:(offset=0,signal?:AbortSignal,organization?:string)=>request<{items:{id:string;name:string;kind:string;size:number;parent_table:string|null;parent_id:string|null}[];hasMore:boolean}>('/api/hub/legacy-conversations/artifacts',{params:{organization_context:organization,offset:String(offset)},signal}),
  legacyArtifactDownload:(id:string,options?:FileDownloadOptions,organization?:string)=>downloadFile('/api/hub/legacy-conversations/artifacts/'+encodeURIComponent(id)+'/download'+(organization?'?'+new URLSearchParams({organization_context:organization}):''),options),
  legacyWorkRuns:(offset=0,signal?:AbortSignal,organization?:string)=>request<{items:{id:string;name:string;status:string;created_at:string}[];hasMore:boolean;readOnly:true}>('/api/hub/legacy-conversations/work',{params:{organization_context:organization,offset:String(offset)},signal}),
  legacyWorkRecords:(run:string,offset=0,signal?:AbortSignal,organization?:string)=>request<{items:{source_table:string;source_id:string;source:Record<string,string|number|null>}[];hasMore:boolean;readOnly:true}>('/api/hub/legacy-conversations/work/'+encodeURIComponent(run),{params:{organization_context:organization,offset:String(offset)},signal}),
  legacyMemories:(offset=0,signal?:AbortSignal,organization?:string)=>request<{items:{agent_id:string;version:number;updated_at:string}[];hasMore:boolean}>('/api/hub/legacy-conversations/memories',{params:{organization_context:organization,offset:String(offset)},signal}),
  legacyMemoryVersions:(agent:string,before?:number,signal?:AbortSignal,organization?:string)=>request<{current:{agent_id:string;version:number;content:string;source_updated_by:string;updated_at:string};items:{id:string;version:number;content:string;created_at:string;created_by:string;change_summary:string}[];next:number|null;readOnly:true}>('/api/hub/legacy-conversations/memories/'+encodeURIComponent(agent),{params:{organization_context:organization,before:before===undefined?undefined:String(before)},signal}),
  legacyContextSessions:(offset=0,roomId?:string,signal?:AbortSignal,organization?:string)=>request<{items:{id:string;room_id:string|null;agent_id:string;agent_name:string;title:string|null;source_scope:'private'|'group';created_at:string;closed_at:string|null;work_item_id:string|null;task_id:string|null}[];hasMore:boolean}>('/api/hub/legacy-conversations',{params:{organization_context:organization,offset:String(offset),room_id:roomId},signal}),
  legacyContextMessages:(session:string,after?:{turn:number;message:number},signal?:AbortSignal,organization?:string)=>request<{items:{id:string;run_id:string;role:string;content:string;tool_name:string|null;is_error:boolean;created_at:string;run_state:string;turn_sequence:number;message_sequence:number}[];next:{turn:number;message:number}|null;readOnly:true}>('/api/hub/legacy-conversations/'+encodeURIComponent(session)+'/messages',{params:{organization_context:organization,turn:after?String(after.turn):undefined,message:after?String(after.message):undefined},signal}),
  executionDevices: (signal?: AbortSignal,after?:string) => request<ExecutionDeviceList>('/api/hub/runtime/devices'+(after?'?after='+encodeURIComponent(after):''), { signal }),
  revokeExecutionDevice: (id:string,epoch:string) => request(`/api/hub/runtime/nodes/${encodeURIComponent(id)}`,{method:'DELETE',body:{epoch}}),
  removeMobileDevice: (id: string) => request(`/api/hub/runtime/devices/mobile-presence/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  reportMobileDevice: (id: string, platform: ExecutionDeviceList['phones'][number]['platform']) => request('/api/hub/runtime/devices/mobile-presence', { method: 'POST', body: { id, platform } }),
  agentDeviceWorkspaces: (agent: string, signal?: AbortSignal,after?:string) => request<{ items: AgentDeviceWorkspaceGrant[];next_cursor?:string|null }>(`/api/agents/${encodeURIComponent(agent)}/device-workspaces`, { signal,params:{after} }),
  revokeAgentWorkspace: (agent: string, grant: string,consent?:Pick<AgentDeviceWorkspaceGrant,'version'|'grant_id'>) => request(`/api/agents/${encodeURIComponent(agent)}/device-workspaces/${encodeURIComponent(grant)}`, { method: 'DELETE',...(consent?.version!==undefined?{body:consent}:{}) }),
  retryFolderRestore:()=>request<{ok:boolean}>('/api/desktop/private/local-folders/restore',{method:'POST',body:{}}),
  localFolderStatus:(signal:AbortSignal)=>request<{native?:boolean;nativeStage?:'verifying'|'registering'|'ready'|'failed'|'unavailable';stage:'verifying'|'registering'|'restoring'|'ready'|'disconnected'|'unavailable'|'failed'}>('/api/desktop/private/local-folders/status',{signal}),
  localFolders: (signal?:AbortSignal)=>request<{node_id?:string;local_node_id?:string;restore_issue?:'unavailable'|'retry';can_pick:boolean;file_access_available:boolean;items:Array<{workspace_id:string;workspace_name:string;location:string;pending:boolean;available?:boolean;read_only:boolean;project_memory:boolean;file_access:boolean}>}>('/api/desktop/private/local-folders',{signal}),
  pickLocalFolder: ()=>request<{workspace_id:string;name:string;location:string}|{cancelled:true}>('/api/desktop/private/local-folders/pick',{method:'POST',timeoutMs:180000}),
  saveLocalFolder: (input:{workspace_id:string}&({remove:true}|{read_only:boolean;project_memory:boolean;file_access:boolean}))=>request<{ok:true}>('/api/desktop/private/local-folders',{method:'POST',body:input}),
  localAgentWorkspaces: (agent: string, signal?: AbortSignal) => request<ConversationWorkspaceView & { native_node_id?:string; node_id?: string; connected: boolean; can_pick: boolean; file_access_available?: boolean; hub_device_file_access?: boolean }>(`/api/desktop/private/agents/${encodeURIComponent(agent)}/workspace-grants`, { signal }),
  authorizeAgentWorkspace: (agent: string, input: ({ workspace_id: string } | { pick_directory: true }) & { read_only: boolean; project_memory: boolean; file_access?: boolean }) => request<{ id: string } | { cancelled: true }>(`/api/desktop/private/agents/${encodeURIComponent(agent)}/workspace-grants`, { method: 'POST', body: input }),
  selectAgentWorkspace: (agent: string, session: string, grant: string, mode: PrivateExecutionMode, cloud_config?: { provider_id: string; model: string } | null, observed?: {version:number;grant_version:number;expected_grant_id:string}) => request<PrivateExecutionView>(`/api/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/execution/device-workspace`, { method: 'POST', body: { grant_id: grant, mode, ...(cloud_config !== undefined ? { cloud_config } : {}), ...observed } }),
  registration: () => request<{ mode: 'open' | 'invite-only' }>('/api/hub/auth/registration'),
  async register(username: string, password: string, registrationCode?: string) {
    const data = await request<Identity & { access_token: string }>('/api/hub/auth/register', { method: 'POST', body: { username, password, registration_code: registrationCode || undefined } })
    provisionInFlight = null
    if (!desktopTransport()) {
      localStorage.setItem(TOKEN_KEY, data.access_token)
      localStorage.setItem('access_token', data.access_token)
      localStorage.setItem(USER_KEY, data.username)
    }
    return data
  },
  async login(username: string, password: string) {
    const data = await request<Identity & { access_token: string }>('/api/hub/auth/login', { method: 'POST', body: { username, password } })
    provisionInFlight = null
    if (!desktopTransport()) {
      localStorage.setItem(TOKEN_KEY, data.access_token)
      localStorage.setItem('access_token', data.access_token)
      localStorage.setItem(USER_KEY, data.username)
    }
    return data
  },
  me: () => request<Identity>('/api/hub/auth/me'),
  updateMyAvatar: (avatarDataUrl: string | null) => request<Identity>('/api/hub/auth/me/avatar', { method: 'PATCH', body: { avatar_data_url: avatarDataUrl } }),
  agents: async (summary = false): Promise<{ items: Agent[] }> => {
    const token = getToken()
    if (provisionedForToken !== token || !provisionInFlight) {
      provisionedForToken = token
      provisionInFlight = request('/api/hub/catalog/official/default', { method: 'POST', timeoutMs: 5000 })
    }
    const pending = provisionInFlight
    const list = () => request<{ items: Agent[] }>(privateAgentsPath(), { timeoutMs: 15000, params: summary ? { view: 'summary' } : undefined })
    // Provisioning runs beside the list instead of ahead of it. The list is
    // read once more when the assistant may have been created: the Hub made it,
    // did not say, or never answered. A refusal that arrived created nothing.
    const [again, result] = await Promise.all([
      pending.then((value: unknown) => !(typeof value === 'object' && value !== null && 'created' in value && value.created === false), error => {
        // Retry transient provisioning failures on the next refresh.
        if (provisionInFlight === pending) provisionInFlight = null
        if (error instanceof ApiError && error.status === 401) throw error
        return !(error instanceof ApiError && error.status > 0)
      }),
      list(),
    ])
    return { items: (again ? await list() : result).items.map(withAgentAvatar) }
  },
  agent: (id: string, signal?: AbortSignal) => request<Agent>(privateAgentPath(id), { signal }).then(withAgentAvatar),
  setNativePermission:(agent:Agent,session:string,mode:'request'|'full'|'auto',grant?:string)=>{
    if(window.synbeatDesktop)return request<{mode:'request'|'full'|'auto'}>(`/api/desktop/private/agents/${encodeURIComponent(agent.id)}/sessions/${encodeURIComponent(session)}/native-permission`,{method:'PUT',
      body:mode==='auto'?{mode,connection_id:agent.nativeRuntimeConnectionId,revision:agent.nativeRuntimeRevision,workspace_grant_id:grant}:{mode}})
    if(mode==='auto')throw new Error(localText('Confirm on the connected computer.','请在已连接的电脑上确认。'))
    return remoteChat<{mode:'request'|'full'}>(agent,session,{kind:'permission',mode})
  },

  warmNativeRuntime: (agent:string,session:string,connection_id:string,revision:number,workspace_grant_id:string,signal:AbortSignal,publish=false) => !window.synbeatDesktop
    ? remoteChat({id:agent,nativeRuntimeConnectionId:connection_id,nativeRuntimeRevision:revision},session,{kind:'warm',workspaceGrantId:workspace_grant_id},signal)
    : request(`/api/desktop/private/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/native-tasks?warm=1`,{method:'POST',body:{connection_id,revision,workspace_grant_id,publish},signal,timeoutMs:50000}),
  nativeWorking:(signal:AbortSignal)=>request<{agents:string[]}>('/api/desktop/private/native-working',{signal}),
  forgetNativeProjects:(connection_id:string)=>request('/api/desktop/private/native-runtimes/projects',{method:'POST',body:{connection_id,enabled:false}}),
  nativeProjects:<T extends 'list'|'select'|'restore'>(agent:string,connection_id:string,revision:number,action:T,project_id?:string,signal?:AbortSignal)=>
    request<T extends 'list'?import('@synbeat/types').NativeProjectList:import('@synbeat/types').AgentDeviceWorkspaceGrant&{location:string}>(
      '/api/desktop/private/agents/'+encodeURIComponent(agent)+'/native-projects',{method:'POST',body:{connection_id,revision,action,project_id},signal,timeoutMs:95000}),
  nativeHistory:(selection:import('@synbeat/types').NativeRuntimeSelection,action:'list'|'preview'|'resume'|'fork'|'current'|'show'|'link'|'handoff'|'reconnect',id?:string,signal?:AbortSignal)=>
    !window.synbeatDesktop&&['list','current','preview','resume','fork'].includes(action)
    ? remoteChat<import('@synbeat/types').NativeHistoryResponse>({id:selection.agentId,nativeRuntimeConnectionId:selection.connectionId,nativeRuntimeRevision:selection.bindingRevision},selection.sessionId,
        {kind:'history',workspaceGrantId:selection.workspaceGrantId,operation:action as 'list'|'current'|'preview'|'resume'|'fork',ref:id},signal)
    : request<import('@synbeat/types').NativeHistoryResponse>('/api/desktop/private/agents/'+encodeURIComponent(selection.agentId)+'/sessions/'+encodeURIComponent(selection.sessionId)+'/native-history',
      {method:'POST',body:{connection_id:selection.connectionId,revision:selection.bindingRevision,workspace_grant_id:selection.workspaceGrantId,action,id},signal,timeoutMs:95000}),
  codexWriter:(selection:import('@synbeat/types').NativeRuntimeSelection,signal:AbortSignal)=>
    codexChatAction<import('@synbeat/types').NativeWriterStatus>(selection,undefined,signal),
  codexFork:(selection:import('@synbeat/types').NativeRuntimeSelection,sourceSessionId:string)=>
    codexChatAction<{linked:boolean}>(selection,sourceSessionId),
  nativeFolderHistory:(agent:string,signal?:AbortSignal,session?:string)=>request<{items:import('@synbeat/types').NativeChatScope[];currentFileProject?:import('@synbeat/types').NativeRemoteFolders['currentFileProject']}>('/api/desktop/private/agents/'+encodeURIComponent(agent)+'/native-folder-history',{signal,params:{session_id:session}}),
  nativeActivityPage: (agent:string,session:string,signal:AbortSignal,params:{follow?:string;cursor?:string;before?:string})=>request<{items:import('@synbeat/types').NativeRuntimeTaskView[];permissionMode?:'request'|'full'|'auto';delta?:undefined}|{delta:import('@synbeat/types').NativeTaskDelta}>(`/api/desktop/private/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/native-tasks`,{signal,params}),
  localNativeTasks: (agent: string, session: string, signal?: AbortSignal) => request<{ items: import('@synbeat/types').NativeRuntimeTaskView[] }>(`/api/desktop/private/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/native-tasks`, { signal }),
  submitLocalNativeTask: (agent: string, session: string, message: string, requestId: string, workspaceGrantId: string, connectionId: string, revision?:number|null) => request<import('@synbeat/types').NativeRuntimeTask>(`/api/desktop/private/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/native-tasks`, { method: 'POST', body: { message, request_id: requestId, workspace_grant_id: workspaceGrantId, expected_connection_id:connectionId,expected_revision:revision??undefined }, timeoutMs: 60000 }),
  cancelLocalNativeTask: (agent: string, session: string, task: string) => request(`/api/desktop/private/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/native-tasks/${encodeURIComponent(task)}/cancel`, { method: 'POST', body: {} }),
  reviewLocalNativeTask: (agent: string, session: string, task: string) => request<{ok:true}|{waitingForLease:true}>(`/api/desktop/private/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/native-tasks/${encodeURIComponent(task)}/review`, { method: 'POST', body: {version:1,process_stopped:true,files_checked:true} }),
  decideLocalNativeTask: (agent: string, session: string, task: string, approval: string, digest: string, decision: 'approved' | 'rejected') => request(`/api/desktop/private/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/native-tasks/${encodeURIComponent(task)}/approvals/${encodeURIComponent(approval)}`, { method: 'POST', body: { action_digest: digest, decision } }),
  nativeCodexSetup: (signal?: AbortSignal) => request<{ probe: import('@synbeat/types').NativeRuntimeProbe | null; action: import('@synbeat/types').NativeRuntimeSetupAction | null }>('/api/desktop/private/native-runtimes/codex', { signal, timeoutMs:75000 }),
  startNativeCodexSetup: (kind: 'login' | 'windows_sandbox') => request<{ action: import('@synbeat/types').NativeRuntimeSetupAction }>('/api/desktop/private/native-runtimes/codex/' + (kind === 'login' ? 'login' : 'windows-sandbox'), { method: 'POST', body: {}, timeoutMs: 25000 }),
  cancelNativeCodexLogin: (id: string) => request<{ action: import('@synbeat/types').NativeRuntimeSetupAction }>('/api/desktop/private/native-runtimes/codex/cancel-setup', { method: 'POST', body: { action_id: id }, timeoutMs: 15000 }),
  openNativeCodexLogin: (id: string) => request('/api/desktop/private/native-runtimes/codex/open-login', { method: 'POST', body: { action_id: id } }),
  nativeAccess:(signal:AbortSignal)=>request<{nodeId?:string;approvals:{id:string;kind:'codex'|'claude-code';remote?:boolean}[];starting:boolean}>('/api/desktop/private/native-runtimes/access',{signal}),
  nativeReadiness: (signal:AbortSignal) => request<{ready:boolean}>('/api/desktop/private/native-runtimes/readiness',{signal}),
  registerNativeCodex: () => request<{ probe: import('@synbeat/types').NativeRuntimeProbe; connection: import('@synbeat/types').NativeRuntimeConnection }>('/api/desktop/private/native-runtimes/codex/register', { method: 'POST', body: {policy:'codex-native-v1'}, timeoutMs: 90000 }),
  nativeRuntimeConnections: (signal?: AbortSignal, after?: string) => request<{ items: import('@synbeat/types').NativeRuntimeConnection[]; next_cursor?: string | null }>('/api/hub/runtime/native-connections', { signal, params: { after } }),
  revokeNativeRuntimeConnection: (id: string) => request<import('@synbeat/types').NativeRuntimeConnection>('/api/hub/runtime/native-connections/' + encodeURIComponent(id), { method: 'DELETE' }),
  agentRuntimeBinding: (id: string, signal?: AbortSignal) => request<import('@synbeat/types').AgentRuntimeBinding>('/api/agents/' + encodeURIComponent(id) + '/runtime-binding', { signal }),
  setAgentRuntimeBinding: (id: string, connectionId: string | null, revision: number) => request<import('@synbeat/types').AgentRuntimeBinding>('/api/agents/' + encodeURIComponent(id) + '/runtime-binding', { method: 'PUT', body: { connection_id: connectionId, expected_revision: revision } }),
  nativeClaudeSetup: (signal:AbortSignal)=>request<{probe:import('@synbeat/types').NativeRuntimeProbe|null}>('/api/desktop/private/native-runtimes/claude-code',{signal,timeoutMs:70000}),
  probeNativeClaude: (signal?:AbortSignal) => request<{probe: import('@synbeat/types').NativeRuntimeProbe}>('/api/desktop/private/native-runtimes/claude-code/probe',{method:'POST',body:{},signal,timeoutMs:70000}),
  registerNativeClaude: () => request<{probe:import('@synbeat/types').NativeRuntimeProbe;connection: import('@synbeat/types').NativeRuntimeConnection}>('/api/desktop/private/native-runtimes/claude-code/register',{method:'POST',body:{policy:'claude-stream-v2'},timeoutMs:90000}),
  probeNativeCodex: (signal?:AbortSignal) => request<{ probe: import('@synbeat/types').NativeRuntimeProbe }>('/api/desktop/private/native-runtimes/codex/probe', { method: 'POST', body: {}, signal, timeoutMs: 75000 }),
  officialTemplates: () => request<{ items: OfficialTemplateCard[]; model: OfficialModel }>('/api/hub/catalog/official'),
  officialModel: ( organization?: string) => request<OfficialModel>('/api/hub/catalog/official-model', {params:{organization_context:organization}}),
  applyOfficialModel: (id: string) => request<{ provider_id: string; model: string }>(`/api/hub/catalog/official/agents/${encodeURIComponent(id)}/model`, { method: 'POST' }),
  configureOfficialModel: (body: { version?:number; provider_id: string; model: string; models?: string[]; user_daily_requests: number; org_daily_requests: number; concurrent_requests: number; task_requests: number; max_output_tokens: number }, organization?: string) => request<OfficialModel>('/api/hub/catalog/official-model', { params: {organization_context:organization}, method: 'PUT', body }),
  installOfficialTemplate: (id: string) => request<OfficialInstallation>(`/api/hub/catalog/official/${encodeURIComponent(id)}/install`, { method: 'POST' }),
  saveHubRuntime: (id:string | undefined, body:Record<string,unknown>) => request<Agent>(id ? '/api/agents/'+encodeURIComponent(id) : '/api/agents', {method:id?'PATCH':'POST',body}).then(withAgentAvatar),
  createAgent: (body: { name: string; harness_kind?: string; harness_config?: Record<string, unknown>; llm_provider?: string; llm_model?: string; avatar_data_url?: string | null }) => request<Agent>(privateAgentsPath(), { method: 'POST', body }).then(withAgentAvatar),
  updateAgent: (agentId: string, patch: { expected_revision?: number; name?: string; harness_kind?: string; harness_config?: Record<string, unknown>; llm_provider?: string; llm_model?: string; avatar_data_url?: string | null }) => request<Agent>(privateAgentPath(agentId), { method: 'PATCH', body: patch }).then(withAgentAvatar),
  removeAgent: (agentId: string) => request<void>(privateAgentPath(agentId), { method: 'DELETE' }),
  llmProviders: (signal?: AbortSignal, organization?: string) => request<{ items: LlmProvider[] }>('/api/llm/providers', { signal, params: {organization_context:organization} }),
  followups: (roomId: string) => request<FollowupList>(`/api/followups/${encodeURIComponent(roomId)}`),
  agentFollowupSettings: (agentId: string) => request<{ enabled: boolean }>(`/api/followups/agents/${encodeURIComponent(agentId)}/settings`),
  configureFollowups: (agentId: string, enabled: boolean) => request(`/api/followups/agents/${encodeURIComponent(agentId)}/settings`, { method: 'PUT', body: { enabled } }),
  privateFollowups: (agentId: string, sessionId: string) => request<FollowupList>(`/api/followups/private/${encodeURIComponent(agentId)}/${encodeURIComponent(sessionId)}`),
  updatePrivateFollowup: (agentId: string, sessionId: string, id: string, body: { action?: 'cancel'; due_at?: string; version?: number }) => request(`/api/followups/private/${encodeURIComponent(agentId)}/${encodeURIComponent(sessionId)}/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
  updateFollowup: (roomId: string, id: string, body: { action?: 'cancel'; due_at?: string; version?: number }) => request(`/api/followups/${encodeURIComponent(roomId)}/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
  schedules: (scope?: { room_id?: string; agent_id?: string }) => request<{ items: Schedule[] }>('/api/schedules', { params: scope }),
  usageReport: (params: { from: string; to: string; timezone: string; scope?: string; organization_context?: string; agent_id?: string; funding?: string }) => request<UsageReport>('/api/usage', { params }),
  runUsage: (id: string, signal?: AbortSignal) => request<RunUsage>(`/api/usage/runs/${encodeURIComponent(id)}`, { signal, timeoutMs: 15000 }),
  scheduleRuns: (id: string) => request<{ items: ScheduleRun[] }>(`/api/schedules/${encodeURIComponent(id)}/runs`),
  createSchedule: async (body: { name: string; description?: string; cron_expression: string; timezone?: string; agent_id?: string; room_id?: string; session_id?: string; prompt?: string; enabled?: boolean }) => { if (body.room_id) await prepareCollaborationAgents([body.agent_id]); return request<Schedule>('/api/schedules', { method: 'POST', body }) },
  updateSchedule: (id: string, patch: { version?:number; name?: string; description?: string; cron_expression?: string; timezone?: string; agent_id?: string; room_id?: string; prompt?: string; enabled?: boolean }) => request<Schedule>(`/api/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  toggleSchedule: (id: string, version?:number) => request<Schedule>(`/api/schedules/${encodeURIComponent(id)}/toggle`, { method: 'POST', ...(version!==undefined?{body:{version}}:{}) }),
  removeSchedule: (id: string) => request<void>(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  catalogStatus: () => request<CatalogStatus>('/api/hub/catalog/status'),
  catalogSkills: (offset=0) => request<{ items: CatalogCard[]; next_offset?:number|null }>('/api/hub/catalog/skills',{params:{offset:String(offset)}}),
  catalogMcps: (offset=0) => request<{ items: CatalogCard[]; next_offset?:number|null }>('/api/hub/catalog/mcps',{params:{offset:String(offset)}}),
  catalogInstalls,
  catalogMyItems: (offset = 0) => request<{ items: ManagedCatalogItem[]; next_offset?: number | null }>('/api/hub/catalog/me/items', { params: { offset:String(offset) } }),
  catalogAdminItems: (offset = 0, publicReview=false) => request<{ items: ManagedCatalogItem[]; next_offset?: number | null }>(publicReview?'/api/hub/catalog/admin/public-items':'/api/hub/catalog/admin/items', { params: { offset:String(offset) } }),
  catalogVersions: (id: string, offset = 0) => request<{ items: CatalogVersion[]; next_offset: number | null }>(`/api/hub/catalog/items/${encodeURIComponent(id)}/versions`, { params: { offset:String(offset) } }),
  catalogPublishMcp: async (body: { id: string; name: string; version: string; url: string; transport?:'http'|'sse';description?: string; readme?: string }, target?:ManagedCatalogItem) => {
    const result=await request<CatalogCard & {item?:CatalogCard;version?:any}>('/api/hub/catalog/mcps/publish', {method:'POST',body:{...body,
      ...(target?{item_id:target.id,scope:target.scope,workspace_id:target.workspace_id??undefined,expected_revision:target.revision,dependencies:target.dependencies}:{})}})
    return result.item&&result.version?{...result.item,...result.version,id:result.item.id,version_id:result.version.id} as CatalogCard:result as CatalogCard
  },
  catalogReviewVersion: (item: ManagedCatalogItem, version: CatalogVersion, status: 'approved' | 'rejected', reason?: string) => item.revision === undefined
    ? request(`/api/hub/catalog/versions/${encodeURIComponent(version.id)}/review`, { method: 'POST', body: { status, reason } })
    : request(`/api/hub/catalog/items/${encodeURIComponent(item.id)}/versions/${encodeURIComponent(version.id)}/review`, { method: 'POST', body: { status, reason, item_revision: item.revision, review_revision: version.review_revision } }),
  catalogLifecycle: (item: ManagedCatalogItem, status: 'active' | 'unlisted' | 'suspended', reason?: string, admin = false) => item.revision === undefined
    ? request(`/api/hub/catalog/${admin ? 'admin/' : ''}items/${encodeURIComponent(item.id)}/${status === 'active' ? 'restore' : status === 'unlisted' ? 'unlist' : 'suspend'}`, { method: 'POST', body: { reason } })
    : request(`/api/hub/catalog/items/${encodeURIComponent(item.id)}`, { method: 'PATCH', body: { lifecycle_status: status, expected_revision: item.revision, reason } }),
  catalogInstall: (itemId: string, workspaceId: string, version?: string, previous?: CatalogInstall, versionId?: string) => request<CatalogInstall>(`/api/hub/catalog/items/${encodeURIComponent(itemId)}/install`, { method: 'POST', body: { workspace_id: workspaceId, ...(versionId ? {version_id:versionId} : {version}), expected:catalogGrant(previous) } }).then(catalogInstallDto),
  catalogUninstall: (itemId: string, workspaceId: string, previous?: CatalogInstall) => request<CatalogInstall>(`/api/hub/catalog/items/${encodeURIComponent(itemId)}/install`, { method: 'DELETE', body: { workspace_id: workspaceId, expected:catalogGrant(previous) } }).then(catalogInstallDto),
  catalogInstallToRoom: (itemId: string, roomId: string, version?: string) => request<CatalogInstall>(`/api/hub/catalog/items/${encodeURIComponent(itemId)}/install`, { method: 'POST', body: { room_id: roomId, version } }),
  catalogUninstallFromRoom: (itemId: string, roomId: string) => request<CatalogInstall>(`/api/hub/catalog/items/${encodeURIComponent(itemId)}/install`, { method: 'DELETE', body: { room_id: roomId } }),
  agentCatalogBindings: async (agentId: string, workspaceId: string) => {
    const items:AgentCatalogBinding[]=[]; let offset=0
    do {
      const page=await request<{items:Array<AgentCatalogBinding|Record<string,unknown>>;next_offset?:number|null}>(`/api/agents/${encodeURIComponent(agentId)}/catalog-bindings`,{params:{workspace_id:workspaceId,offset:String(offset)}})
      items.push(...page.items.map(agentCatalogBinding))
      if(page.next_offset==null)return {items}
      if(!Number.isSafeInteger(page.next_offset)||page.next_offset<=offset)throw new ApiError(502,localText("Invalid skill binding page.", "技能绑定分页无效。"))
      offset=page.next_offset
    } while(true)
  },
  bindAgentCatalog: (agentId: string, body: { workspace_id: string; catalog_item_id: string }, previous?:AgentCatalogBinding) => request<AgentCatalogBinding>(`/api/agents/${encodeURIComponent(agentId)}/catalog-bindings`, { method: 'POST', body:{...body,expected:previous?.revision===undefined?undefined:{revision:previous.revision,grant_id:previous.grant_id}} }).then(agentCatalogBinding),
  unbindAgentCatalog: (agentId: string, bindingId: string, previous?:AgentCatalogBinding) => request<AgentCatalogBinding>(`/api/agents/${encodeURIComponent(agentId)}/catalog-bindings/${encodeURIComponent(bindingId)}`, { method: 'DELETE', body:previous?.revision===undefined?undefined:{workspace_id:previous.workspaceId,expected:{revision:previous.revision,grant_id:previous.grant_id}} }).then(agentCatalogBinding),
  privateExecutionView:(agent:string,sid:string)=>request<PrivateExecutionView>('/api/agents/'+encodeURIComponent(agent)+'/sessions/'+encodeURIComponent(sid)+'/execution',{timeoutMs:10000}),
  localExecutionEnvironment:(agent:string,sid:string)=>request<import('@synbeat/types').LocalExecutionEnvironment>(`/api/desktop/private/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(sid)}/execution-environment`),
  pickExecutionWorkspace:(agent:string,sid:string)=>request<import('@synbeat/types').LocalExecutionEnvironment&{selected_id?:string}>(`/api/desktop/private/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(sid)}/execution-environment/workspaces`,{method:'POST',body:{pick_directory:true},timeoutMs:180000}),
  selectExecutionEnvironment:(agent:string,sid:string,value:import('@synbeat/types').SelectExecutionEnvironment)=>request<import('@synbeat/types').LocalExecutionEnvironment>(`/api/desktop/private/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(sid)}/execution-environment`,{method:'POST',body:value,timeoutMs:45000}),
  configureCloudExecution:(agent:string,sid:string,config:{provider_id:string|null;model:string|null;version?:number})=>request<PrivateExecutionView>('/api/agents/'+encodeURIComponent(agent)+'/sessions/'+encodeURIComponent(sid)+'/execution/config',{method:'POST',body:config}),
  bindCloudSandbox:(agent:string,sid:string,value:{enabled:boolean;workspace_id?:string;read_only?:boolean;project_memory?:boolean;cloud_config?:{provider_id:string;model:string}|null;version?:number})=>request<PrivateExecutionView>(`/api/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(sid)}/execution/sandbox`,{method:'POST',body:value,timeoutMs:45000}),
  allowCloudExecution:(agent:string,sid:string,enabled:boolean,readOnly:boolean,projectMemory=false)=>request('/api/desktop/private/agents/'+encodeURIComponent(agent)+'/sessions/'+encodeURIComponent(sid)+'/tool-execution',{method:'POST',body:{enabled,read_only:readOnly,project_memory:projectMemory},timeoutMs:30000}),
  localCloudTools:(agent:string,sid:string,grantId?:string)=>request<{workspace_grant_id?:string;consent_id?:string;approvals:import('@synbeat/types').ApprovalRequest[]}>('/api/desktop/private/agents/'+encodeURIComponent(agent)+'/sessions/'+encodeURIComponent(sid)+'/tool-execution',{params:{grant_id:grantId}}),
  decideCloudTool:(agent:string,sid:string,id:string,decision:'approved'|'rejected',actionDigest:string)=>request('/api/desktop/private/agents/'+encodeURIComponent(agent)+'/sessions/'+encodeURIComponent(sid)+'/tool-execution/approvals/'+encodeURIComponent(id),{method:'POST',body:{decision,action_digest:actionDigest}}),
  allowPrivateExecution:(agent:string,sid:string,enabled:boolean)=>request<PrivateExecutionView>('/api/desktop/private/agents/'+encodeURIComponent(agent)+'/sessions/'+encodeURIComponent(sid)+'/remote-execution',{method:'POST',body:{enabled},timeoutMs:30000}),
  setPrivatePermissionMode:(agent:string,sid:string,consentId:string,permissionMode:PrivateLoopPermissionMode,version?:number)=>request<PrivateExecutionView | Required<Pick<PrivateExecutionView,'permission_mode'|'settings_version'>>>('/api/agents/'+encodeURIComponent(agent)+'/sessions/'+encodeURIComponent(sid)+'/execution/permission-mode',{method:'POST',params:{response:'permission'},body:{expected_consent_id:consentId,permission_mode:permissionMode,...(version===undefined?{}:{version})}}),
  submitPrivateTask:(agent:string,sid:string,message:string,requestId:string,expectedConsentId?:string)=>request<PrivateTask>('/api/agents/'+encodeURIComponent(agent)+'/sessions/'+encodeURIComponent(sid)+'/execution/tasks',{method:'POST',params:{initial_progress:'1'},body:{message,request_id:requestId,expected_consent_id:expectedConsentId},timeoutMs:15000}),
  controlPrivateTask:(agent:string,sid:string,task:string,body:{type:'cancel'|'approval'|'review'|'steer';message?:string;id?:string;decision?:'approved'|'rejected';action_digest?:string;request_id:string;settings_version?:number;process_stopped?:true})=>request<PrivateTask>('/api/agents/'+encodeURIComponent(agent)+'/sessions/'+encodeURIComponent(sid)+'/execution/tasks/'+encodeURIComponent(task)+'/control',{method:'POST',body,timeoutMs:15000}),
  agentMemory: (agentId: string) => request<AgentMemory>(`/api/agents/${encodeURIComponent(agentId)}/memory`),
  archiveIndex:(organization:string,signal:AbortSignal,params:Record<string,string>)=>request<{items:ArchiveEntry[];spaces:{id:string;name:string}[]}>('/api/hub/legacy-conversations/archive-index',{signal,params:{...params,organization_context:organization}}),
  deleteArchivedRoom:(organization:string,id:string,version:number)=>request('/api/hub/rooms/'+encodeURIComponent(id)+'/archive',{method:'DELETE',params:{version:String(version),organization_context:organization}}),
  deleteArchivedSession:(organization:string,id:string)=>request('/api/hub/legacy-conversations/'+encodeURIComponent(id),{method:'DELETE',params:{organization_context:organization}}),
  adminRunPage:(params:Record<string,string|undefined>,signal:AbortSignal)=>request<{items:AdminRun[];counts:Record<string,number>;spaces:{id:string;name:string}[];users:string[]}>('/api/hub/runtime/run-page',{params,signal}),
  adminToolCalls:(id:string,signal:AbortSignal)=>request<{items:{id:number;tool_name:string;content:string;created_at:string}[]}>('/api/hub/runtime/runs/'+encodeURIComponent(id)+'/tool-calls',{signal}),
  adminModelRequests:(id:string,signal:AbortSignal)=>request<{items:AdminModelRequest[]}>('/api/hub/runtime/runs/'+encodeURIComponent(id)+'/model-requests',{signal}),
  runtimeAdministration:(signal?:AbortSignal)=>request<{running_count:number;recent_failure_count:number;alerts:RuntimeAdministrationAlert[]}>('/api/hub/runtime/overview',{signal}),
  runtimeAdministrationEvents:(cursor?:string,signal?:AbortSignal)=>
    request<{items:RuntimeAdministrationEvent[];next_cursor:string|null}>('/api/hub/audit/events',{params:{limit:'30',cursor},signal}),
  runtimeAdministrationDeliveries:(signal?:AbortSignal)=>
    request<{items:RuntimeAdministrationDelivery[];counts:Record<RuntimeAdministrationDelivery['status'],number>}>('/api/hub/runtime/outbox',{params:{limit:'20'},signal}),
  acknowledgeRuntimeAdministrationAlert:(id:string)=>request<RuntimeAdministrationAlert>(`/api/hub/runtime/alerts/${encodeURIComponent(id)}/acknowledge`,{method:'POST'}),
  requeueRuntimeAdministrationDelivery:(id:string)=>request(`/api/hub/runtime/outbox/${encodeURIComponent(id)}/requeue`,{method:'POST'}),
  agentMemoryVersions: (agentId:string,before?:number,signal?:AbortSignal) => request<{items:Array<{version:number;content:string;change_summary:string;created_at:string}>;next_before:number|null}>(`/api/agents/${encodeURIComponent(agentId)}/memory/versions`,{signal,params:{limit:'20',before:before===undefined?undefined:String(before)}}),
  restoreAgentMemory: (agentId:string,sourceVersion:number,expectedVersion:number) => request<AgentMemory>(`/api/agents/${encodeURIComponent(agentId)}/memory/restore/${sourceVersion}`,{method:'POST',body:{expected_version:expectedVersion}}),
  updateAgentMemory: (agentId: string, content: string, expectedVersion: number) => request<AgentMemory>(`/api/agents/${encodeURIComponent(agentId)}/memory`, { method: 'PUT', body: { content, expected_version: expectedVersion } }),
  agentGroupSkills: async (agentId: string) => {
    try { return await readPortableSkills(`/api/agents/${encodeURIComponent(agentId)}/portable-skills`) }
    catch (error) { if (window.synbeatDesktop && error instanceof ApiError && error.status === 404) return { items: [] as AgentPortableSkillBinding[] }; throw error }
  },
  agentPortableSkills: (agentId: string, includeDisabled=false) => readPortableSkills(`${privateAgentPath(agentId)}/portable-skills`,includeDisabled),
  attachAgentPortableSkill: (agentId: string, catalogItemId: string, previous?:AgentPortableSkillBinding, versionId?:string) => request<AgentPortableSkillBinding>(`${privateAgentPath(agentId)}/portable-skills`, { method: 'POST', body: { catalog_item_id: catalogItemId,version_id:versionId,expected:portableExpected(previous) } }),
  detachAgentPortableSkill: (agentId: string, bindingId: string, previous?:AgentPortableSkillBinding) => request<AgentPortableSkillBinding>(`${privateAgentPath(agentId)}/portable-skills/${encodeURIComponent(bindingId)}`, { method: 'DELETE',body:previous?.room_grant?{expected:portableExpected(previous)}:undefined }),
  members: (organization?: string) => request<{ items: OrganizationMember[] }>('/api/hub/organizations/current/members', { params: { organization_context: organization, status: 'active' }, timeoutMs: 15000 }),
  organizations: () => request<{ items: OrganizationInfo[] }>('/api/hub/organizations'),
  switchOrganization: async (organizationId: string) => {
    const data = await request<Identity & { access_token: string }>(`/api/hub/organizations/${encodeURIComponent(organizationId)}/switch`, { method: 'POST' })
    provisionInFlight = null
    clearOrganizationContext()
    if (!desktopTransport()) {
      localStorage.setItem(TOKEN_KEY, data.access_token)
      localStorage.setItem('access_token', data.access_token)
      localStorage.setItem(USER_KEY, data.username)
    }
    return data
  },
  createOrganization: (name: string) => request<OrganizationInfo>('/api/hub/organizations', { method: 'POST', body: { name } }),
  organizationInvitations: () => request<{ items: OrganizationInvitation[] }>('/api/hub/organizations/invitations'),
  sentOrganizationInvitations: (id: string) => request<{ items: OrganizationInvitation[] }>(`/api/hub/organizations/${encodeURIComponent(id)}/invitations`),
  previewOrganizationInvitation: (code: string) => request<OrganizationInvitation>('/api/hub/organizations/invitations/preview', { method: 'POST', body: { code } }),
  acceptOrganizationInvitation: (body: { id?: string; code?: string }) => request<{ organization_id: string }>('/api/hub/organizations/invitations/accept', { method: 'POST', body }),
  declineOrganizationInvitation: (id: string) => request(`/api/hub/organizations/invitations/${encodeURIComponent(id)}/decline`, { method: 'POST' }),
  revokeOrganizationInvitation: (org: string, id: string) => request(`/api/hub/organizations/${encodeURIComponent(org)}/invitations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  addMember: (organizationId: string, body: { username: string; role?: string }) => request<OrganizationInvitation & { code: string }>(`/api/hub/organizations/${encodeURIComponent(organizationId)}/members`, { method: 'POST', body }),
  leaveOrganization: (id: string) => request<{ok: boolean; sign_in_required?: boolean}>(`/api/hub/organizations/${encodeURIComponent(id)}/leave`, { method: 'POST' }),
  updateMember: (userId: string, patch: { role?: string }, organization?: string) => request<OrganizationMember>(`/api/hub/organizations/current/members/${encodeURIComponent(userId)}`, { params: {organization_context: organization}, method: 'PATCH', body: patch }),
  removeMember: (userId: string, organization?: string) => request<{ ok: boolean }>(`/api/hub/organizations/current/members/${encodeURIComponent(userId)}`, { params: {organization_context: organization}, method: 'DELETE' }),
  resetMemberPassword: (userId: string, newPassword: string) => request<{ ok: boolean }>(`/api/hub/organizations/current/members/${encodeURIComponent(userId)}/reset-password`, { method: 'POST', body: { new_password: newPassword } }),
  changePassword: (oldPassword: string, newPassword: string) => request<{ ok: boolean }>('/api/hub/auth/change-password', { method: 'POST', body: { old_password: oldPassword, new_password: newPassword } }),
  createLlmProvider: (body: { name: string; kind?: string; api_key?: string; base_url?: string; models?: string[]; model_capabilities?: import('@synbeat/types').ModelCapabilities; shared?: boolean; enabled?: boolean }, organization?: string) => request<LlmProvider>('/api/llm/providers', { params: {organization_context:organization}, method: 'POST', body }),
  updateLlmProvider: (id: string, patch: { version?:number; name?: string; kind?: string; api_key?: string; base_url?: string; models?: string[]; model_capabilities?: import('@synbeat/types').ModelCapabilities; shared?: boolean; enabled?: boolean }, organization?: string) => request<LlmProvider>(`/api/llm/providers/${encodeURIComponent(id)}`, { params: {organization_context:organization}, method: 'PATCH', body: patch }),
  removeLlmProvider: (id: string, version?:number) => request<void>(`/api/llm/providers/${encodeURIComponent(id)}`, { method: 'DELETE',params:{version:version===undefined?undefined:String(version)} }),
  localWorkspaceMemory: (workspaceId: string) => request<{ content: string; sha256: string }>(`/api/desktop/private/workspaces/${encodeURIComponent(workspaceId)}/memory`),
  workspaceMemory: async (workspaceId:string):Promise<{content:string;version:string}> => {
    if(workspaceId.startsWith('local-agent:')||workspaceId.startsWith('local-space:')) {
      const local=await request<{content:string;sha256:string}>(`/api/desktop/private/workspaces/${encodeURIComponent(workspaceId)}/memory`)
      return {content:local.content,version:local.sha256}
    }
    return request(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/memory`)
  },
  saveWorkspaceMemory: async (workspaceId:string,content:string,expectedVersion:string):Promise<{content:string;version:string}> => {
    if(workspaceId.startsWith('local-agent:')||workspaceId.startsWith('local-space:')) {
      const local=await request<{content:string;sha256:string}>(`/api/desktop/private/workspaces/${encodeURIComponent(workspaceId)}/memory`,{method:'PUT',body:{content,expected_sha256:expectedVersion}})
      return {content:local.content,version:local.sha256}
    }
    return request(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/memory`,{method:'PUT',body:{content,expected_version:expectedVersion}})
  },
  saveLocalWorkspaceMemory: (workspaceId: string, content: string, expectedSha: string) => request<{ content: string; sha256: string }>(`/api/desktop/private/workspaces/${encodeURIComponent(workspaceId)}/memory`, { method: 'PUT', body: { content, expected_sha256: expectedSha } }),
  conversationWorkspaces: (kind: 'room' | 'agent', id: string, sessionId?: string) => request<ConversationWorkspaceView>(kind === 'agent' && window.synbeatDesktop ? `/api/desktop/private/agents/${encodeURIComponent(id)}/workspaces` : `/api/hub/conversation-workspaces/${kind === 'room' ? 'rooms' : 'agents'}/${encodeURIComponent(id)}`, { params: sessionId ? { session_id: sessionId } : undefined }),
  changeRoomWorkspace: (id: string, body: { workspace_id?: string; name?: string }) => request<ConversationWorkspaceView>(`/api/hub/conversation-workspaces/rooms/${encodeURIComponent(id)}`, { method: 'POST', body }),
  workspaces: (organization?: string) => request<{ items: Workspace[] }>('/api/hub/organizations/current/workspaces', { params: { organization_context: organization }, timeoutMs: 15000 }),
  workspaceMembers: (workspaceId: string) => request<{ items: WorkspaceMember[] }>(`/api/hub/organizations/current/workspaces/${encodeURIComponent(workspaceId)}/members`),
  workItems: async () => {
    const items=new Map<string,WorkItem>(),seen=new Set<string>()
    let before:string|undefined
    for(;;){
      const page=await request<{items:WorkItem[];next_cursor?:string|null}>('/api/hub/work-items',{params:{mine:'true',before}})
      for(const item of page.items)items.set(item.id,item)
      if(!page.next_cursor)return {items:[...items.values()]}
      if(typeof page.next_cursor!=='string'||seen.has(page.next_cursor)||seen.size>=1000)throw new Error(localText("Could not load the work list. Reload it.", "工作列表分页异常，请重新加载。"))
      seen.add(page.next_cursor);before=page.next_cursor
    }
  },
  workChangeSets: (work:string,before?:string,signal?:AbortSignal) => request<{items:WorkChangeSet[];can_review:boolean;next_before:string|null}>(`/api/hub/work-items/${encodeURIComponent(work)}/change-sets`,{params:{before},signal}).then(result=>{
    for(const item of result.items)rememberOrganization(item.id,resourceOrganization(work));return result
  }),
  collectWorkChangeSet: (work:string,body:WorkChangeSetInput) => request<WorkChangeSet>(`/api/hub/work-items/${encodeURIComponent(work)}/change-sets/collect`,{method:'POST',body}).then(item=>{rememberOrganization(item.id,resourceOrganization(work));return item}),
  reviewWorkChangeSet: (id:string,version:number,decision:'approve'|'reject',reason='') => request<WorkChangeSet>(`/api/hub/change-sets/${encodeURIComponent(id)}/review`,{method:'POST',body:{version,decision,reason}}),
  rollbackWorkChangeSet: (id:string,version:number,reason:string) => request<WorkChangeSet>(`/api/hub/change-sets/${encodeURIComponent(id)}/rollback`,{method:'POST',body:{version,reason}}),
  workAssistantDelegations: (workId: string) => request<{ items: WorkAssistantDelegation[] }>(`/api/hub/work-items/${encodeURIComponent(workId)}/assistant-delegations`),
  teamWorkDelegations: (teamId: string) => request<{ items: WorkAssistantDelegation[] }>(`/api/hub/rooms/${encodeURIComponent(teamId)}/assistant-delegations`),
  desktopGroupFiles: (teamId: string, agentId: string) => request<{ workspace_id: string; files: WorkspaceFile[] }>(`/api/desktop/group/rooms/${encodeURIComponent(teamId)}/agents/${encodeURIComponent(agentId)}`),
  workAssistantDelegation: (workId: string, id: string) => request<WorkAssistantDelegation>(`/api/hub/work-items/${encodeURIComponent(workId)}/assistant-delegations/${encodeURIComponent(id)}`),
  deliverWorkAssistant:(workId:string,id:string,body:{message:string;form_data:Record<string,string>;file_paths?:string[]},files:File[]=[]) =>
    request<WorkAssistantDelegation>(`/api/hub/work-items/${encodeURIComponent(workId)}/assistant-delegations/${encodeURIComponent(id)}/deliver`,{method:'POST',body:workflowDeliveryBody(body,files)}),
  delegateWorkAssistant: async (workId: string, body: { task_id: string; room_id: string; agent_id: string; execution_kind: 'hub-private' | 'hub-team'; team_id?: string; file_paths: string[]; node_version?:number; request_id?:string }) => {
    if (body.execution_kind === 'hub-private' && body.node_version===undefined) await prepareCollaborationAgents([body.agent_id])
    return request<{ delegation: WorkAssistantDelegation; session: AgentSession | null; created: boolean }>(`/api/hub/work-items/${encodeURIComponent(workId)}/assistant-delegations`, { method: 'POST', body })
  },
  rooms: async (summary = false, organization?: string): Promise<{ items: Room[] }> => {
    const result = await request<{ items: Room[] }>('/api/hub/rooms', { timeoutMs: 15000, params: { view: summary ? 'summary' : undefined, status: 'active', organization_context: organization } })
    return { items: result.items.filter(room => room.status !== 'archived').map(room => ({ ...room, avatar_members: room.avatar_members?.map(member => ({ ...member, avatar_data_url: resolveAvatarAsset(member.avatar_asset, member.avatar_data_url) })) })) }
  },
  room: (roomId: string, signal?: AbortSignal) => request<Room>(`/api/hub/rooms/${encodeURIComponent(roomId)}`,{signal,timeoutMs:15000}),
  // What runs in the account's private conversations and what is unread in them. `shown` names the
  // conversation on screen: the Hub answers one unread count per Agent and that conversation's own
  // count apart. `bySession` asks an older Hub, which has no such count, for every session instead.
  hubPrivateActivity: (shown?:{agentId:string;sessionId:string}, bySession=false) => request<{unreads?:Array<{agent_id:string;session_id?:string;unread_count:number}>;visible?:{agent_id:string;session_id:string;unread_count:number}|null;items: Array<{id:string;agent_id:string;session_id:string;approvals:Array<{id:string;summary:string}>}>}>('/api/agents/activity/private',{params:{...(bySession?{group_by:'session'}:{}),...(shown?{agent:shown.agentId,session:shown.sessionId}:{})}}),
  privateActivity: () => request<{items: Array<{agent_id:string;session_id:string;run_id:string;approvals:ToolApproval[]}>;unreads:Array<{agent_id:string;session_id?:string;unread_count:number}>}>('/api/desktop/private/activity',{params:{group_by:'session'}}),
  markHubPrivateRead: (agentId:string,sessionId:string,throughId:number) => request(`/api/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}/read`,{method:'POST',body:{through_id:throughId}}),
  markPrivateRead: (agentId:string,sessionId:string,throughId:number) => request(`/api/desktop/private/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}/read`,{method:'POST',body:{through_id:throughId}}),
  notifications: async (organization?: string) => {
    const items:TeamNotification[]=[];let before:string|undefined
    do{
      const page=await request<{items:TeamNotification[];next_cursor?:string|null}>('/api/hub/runtime/notifications',{params:{organization_context:organization,before},timeoutMs:15000})
      items.push(...page.items)
      for(const item of page.items)rememberOrganization(item.id,organization)
      if(!page.next_cursor)return {items,unread_count:items.filter(i=>!i.read_at).length}
      if(!/^[1-9][0-9]*$/.test(page.next_cursor)||before!==undefined&&BigInt(page.next_cursor)>=BigInt(before))throw new ApiError(500,localText("Invalid notification cursor.", "通知分页标识无效。"))
      before=page.next_cursor
    }while(true)
  },
  markNotificationRead: (id: string) => request<TeamNotification>(`/api/hub/runtime/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' }),
  clearNotification: (id: string) => request<{ cleared_ids: string[] }>(`/api/hub/runtime/notifications/${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 15000 }),
  clearNotifications: (scope: 'read' | 'all', organization?: string) => request<{ cleared_ids: string[] }>('/api/hub/runtime/notifications/clear', { method: 'POST', params: { organization_context: organization }, body: { scope }, timeoutMs: 15000 }),
  contacts: async (organization?: string) => {
    const items:OrganizationMember[]=[]
    let before:string|undefined
    do {
      const page=await request<{items:OrganizationMember[];next_cursor?:string|null}>('/api/hub/direct/contacts',
        {params:{organization_context:organization,limit:'200',before},timeoutMs:15000})
      items.push(...page.items)
      if(!page.next_cursor)return {items}
      if(!/^[1-9][0-9]{0,18}$/.test(page.next_cursor)||before!==undefined&&BigInt(page.next_cursor)>=BigInt(before))throw new Error(localText("Invalid contact cursor.", "联系人分页游标无效。"))
      before=page.next_cursor
    } while(true)
  },
  addContact: (userId: string) => request<{ user_id: string; username: string; added_at: string }>(`/api/hub/direct/contacts/${encodeURIComponent(userId)}`, { method: 'POST' }),
  removeContact: (userId: string) => request<{ ok: boolean }>(`/api/hub/direct/contacts/${encodeURIComponent(userId)}`, { method: 'DELETE' }),
  directConversations: (organization?: string) => directPages<DirectConversation>('conversations',organization),
  directMessages: (userId: string, signal?: AbortSignal, before?:number) => request<{ workspace_id: string; items: TaskMessage[];has_more?:boolean }>(`/api/hub/direct/${encodeURIComponent(userId)}/messages`, { signal,params:{before:before===undefined?undefined:String(before)}, timeoutMs: 15000 }).then(result => ({workspace_id: 'direct:' + userId,has_more:result.has_more??false, items: result.items.map(message => directMessageForPeer(message, userId))})),
  markDirectMessageRead: (userId:string,messageId:string) => request(`/api/hub/direct/${encodeURIComponent(userId)}/read`,{method:'POST',body:{message_id:messageId}}),
  postDirectMessage: (userId: string, message: string, files: File[] = [], requestId?:string) => {
    if (!files.length) return request<TaskMessage & { workspace_id?: string }>(`/api/hub/direct/${encodeURIComponent(userId)}/messages`, { method: 'POST', timeoutMs: 15000, body: { message, ...(requestId?{request_id:requestId}:{}) } })
    const form = new FormData()
    form.append('message', message)
    if(requestId)form.append('request_id',requestId)
    for (const file of files) form.append('files', file, file.name)
    return request<TaskMessage & { workspace_id?: string }>(`/api/hub/direct/${encodeURIComponent(userId)}/messages`, { method: 'POST', timeoutMs: 120000, body: form })
  },
  createRoom: async (body: { name: string; description?: string; workspace_id?: string; user_ids?: string[]; agent_ids?: string[]; conversation_kind?: 'collaboration' | 'agent_team'; steward_agent_id?: string; authorize_agent_execution?:RoomJoinConsent }, roomOrganization?: string) => {
    const people = (body.user_ids || []).map(directoryEntry)
    const organization = people.length ? people[0].organization : roomOrganization
    if (people.some(person => person.organization !== organization)) throw new ApiError(422, localText("Select colleagues from the same organization.", "请选择同一组织的同事。"))
    await prepareCollaborationAgents([...(body.agent_ids || []), body.steward_agent_id])
    const room = await request<Room>('/api/hub/rooms', { method: 'POST', params: { organization_context: organization }, body: { ...body, user_ids: people.map(person => person.id) } })
    rememberOrganization(room.id, organization)
    rememberOrganization(room.workspace_id, organization)
    if (!room.execution_capabilities?.cloud_tasks) await prepareRoomExecution(room.id, (body.agent_ids || []).map(id => room.published_agents?.[id] || id))
    return room
  },
  roomInvitations: (id: string) => request<{ items: RoomInvitation[]; can_invite_organization: boolean }>(`/api/hub/rooms/${encodeURIComponent(id)}/invitations`),
  createRoomInvitation: (id: string, joinOrganization: boolean) => request<RoomInvitation & { code: string }>(`/api/hub/rooms/${encodeURIComponent(id)}/invitations`, { method: 'POST', body: { join_organization: joinOrganization } }),
  revokeRoomInvitation: (id: string, invitationId: string) => request(`/api/hub/rooms/${encodeURIComponent(id)}/invitations/${encodeURIComponent(invitationId)}`, { method: 'DELETE' }),
  previewRoomInvitation: (code: string) => request<RoomInvitationPreview>('/api/hub/rooms/invitations/preview', { method: 'POST', body: { code } }),
  acceptRoomInvitation: async (code: string) => {
    const result = await request<{ room_id: string; organization_id: string; workspace_id: string }>('/api/hub/rooms/invitations/accept', { method: 'POST', body: { code } })
    rememberOrganization(result.room_id, result.organization_id); rememberOrganization(result.workspace_id, result.organization_id)
    return result
  },
  updateAgentTeam: async (roomId: string, body: { name: string; description: string; agent_ids: string[]; steward_agent_id: string;authorize_agent_execution?:RoomJoinConsent;version?:number;members?:{agent_id:string;version:number;grant_id:string}[] }) => { await prepareCollaborationAgents([...(body.agent_ids || []), body.steward_agent_id]); const room = await request<Room>(`/api/hub/rooms/${encodeURIComponent(roomId)}/agent-team`, { method: 'PATCH', body }); if (!room.execution_capabilities?.cloud_tasks) await prepareRoomExecution(roomId, [...body.agent_ids, body.steward_agent_id]); return room },
  archivedRooms: (organization:string,offset:number,limit:number,signal:AbortSignal) =>
    request<{items:Room[]}>('/api/hub/rooms',{params:{organization_context:organization,status:'archived',limit:String(limit),offset:String(offset)},signal}),
  restoreWorkspace: (organization:string,id:string,version:number) =>
    request(`/api/shared-workspaces/${encodeURIComponent(id)}`,{method:'PATCH',params:{organization_context:organization},body:{status:'active',version}}),
  archiveRoom: (roomId: string, version?:number) => request<{ id: string; status: 'archived'; workspace_id: string }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/archive`, { method: 'POST',body:version===undefined?undefined:{version} }),
  roomMessage: (roomId: string, messageId: string, signal?: AbortSignal) => request<TaskMessage>(`/api/hub/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(messageId)}`, { signal, timeoutMs: 15000 }),
  roomMessages: (roomId: string, signal?: AbortSignal, page?: {limit?:number;before?:number;after?:number}) => request<{ items: TaskMessage[]; pinned?:TaskMessage[]; has_more?: boolean }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/messages`, { signal, timeoutMs: 15000, params: page ? Object.fromEntries(Object.entries(page).map(([key,value])=>[key,String(value)])) : undefined }),
  roomWorkActivity: (roomId: string, signal?: AbortSignal) => request<{ items: RoomWorkActivity[] }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/work-activity`, { signal, timeoutMs: 15000 }),
  roomAgentJobs: (roomId: string, signal?: AbortSignal, revision?: string) => request<{ items: RoomAgentJob[]; revision?: string; unchanged?: boolean }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/agent-jobs`, { signal, params: { revision }, timeoutMs: 15000 }),
  roomActiveJobs: (roomId: string, signal?: AbortSignal) => request<{ items: RoomAgentJob[] }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/agent-jobs`, { signal, params: { active_only: '1' }, timeoutMs: 15000 }),
  retryRoomAgentJob: (roomId: string, jobId: string) => request<{ id: string; status: 'queued'; attempt: number; next_attempt_at: string }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/agent-jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST' }),
  cancelRoomAgentJob: (roomId: string, jobId: string) => request<{ id: string; status: 'cancel_requested' | 'cancelled' | 'completed' }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/agent-jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),
  roomMemory: (roomId: string) => request<{content:string;version:string;workspace_id:string}>(`/api/hub/rooms/${encodeURIComponent(roomId)}/memory`),
  roomMemoryProposals: (roomId: string) => request<{ items: RoomMemoryProposal[] }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/memory-proposals`),
  createRoomMemoryProposal: (roomId: string, body: { request_id?:string;source_from_sequence?: number; proposed_content?: string; expected_content?: string } = {}) => request<RoomMemoryProposal & { notice?: string }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/memory-proposals`, { method: 'POST', body:{...body,request_id:body.request_id??crypto.randomUUID()} }),
  createMemoryRollback: (roomId: string, proposalId: string) => request<RoomMemoryProposal>(`/api/hub/rooms/${encodeURIComponent(roomId)}/memory-proposals/${encodeURIComponent(proposalId)}/rollback`, { method: 'POST',body:{request_id:crypto.randomUUID()} }),
  updateRoomMemoryProposal: (roomId: string, proposalId: string, proposedContent: string,version?:number) => request<RoomMemoryProposal>(`/api/hub/rooms/${encodeURIComponent(roomId)}/memory-proposals/${encodeURIComponent(proposalId)}`, { method: 'PATCH', body: { proposed_content: proposedContent,...(version===undefined?{}:{version}) } }),
  applyRoomMemoryProposal: (roomId: string, proposalId: string,version?:number) => request<RoomMemoryProposal>(`/api/hub/rooms/${encodeURIComponent(roomId)}/memory-proposals/${encodeURIComponent(proposalId)}/apply`, { method: 'POST',body:version===undefined?{}:{version} }),
  rejectRoomMemoryProposal: (roomId: string, proposalId: string,version?:number) => request<RoomMemoryProposal>(`/api/hub/rooms/${encodeURIComponent(roomId)}/memory-proposals/${encodeURIComponent(proposalId)}/reject`, { method: 'POST',body:version===undefined?{}:{version} }),
  localRoomPermissions: (roomId:string,mode?:PermissionMode) => request<{mode:PermissionMode}>(`/api/desktop/group/rooms/${encodeURIComponent(roomId)}/permissions`,mode?{method:'POST',body:{mode}}:undefined),
  roomApprovals: async (roomId: string) => {
    const hub=await request<{items:RoomApproval[]}>(`/api/hub/rooms/${encodeURIComponent(roomId)}/approvals`)
    if(!window.synbeatDesktop)return hub
    const local=await request<{items:RoomApproval[]}>(`/api/desktop/group/rooms/${encodeURIComponent(roomId)}/approvals`)
    return {items:[...local.items,...hub.items]}
  },
  decideRoomApproval: (roomId: string, approvalId: string, decision: 'approved' | 'rejected',localDevice=false) => request<{ approval_id: string; decision: 'approved' | 'rejected' }>(`${localDevice?'/api/desktop/group':'/api/hub'}/rooms/${encodeURIComponent(roomId)}/approvals/${encodeURIComponent(approvalId)}`, { method: 'POST', body: { decision } }),
  updateRoomPermissionMode: (roomId: string, permissionMode: PermissionMode) => request<Room>(`/api/hub/rooms/${encodeURIComponent(roomId)}/permission-mode`, { method: 'PATCH', body: { permission_mode: permissionMode } }),
  postRoomMessage: (roomId: string, message: string, files: File[] = [], replyToMessageId?: string | null, workDelegationId?: string | null, requestId:string=crypto.randomUUID(), mentions?:import("@synbeat/types").RoomMentionPick[]) => {
    if (!files.length) return request<TaskMessage>(`/api/hub/rooms/${encodeURIComponent(roomId)}/messages`, { method: 'POST', timeoutMs: 15000, body: { request_id:requestId,message, ...(mentions?.length?{mentions}:{}), thread_key: 'general', ...(workDelegationId ? { work_delegation_id: workDelegationId } : {}), ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}) } })
    const form = new FormData()
    if(mentions?.length) form.append('mentions',JSON.stringify(mentions))
    form.append('message', message); form.append('thread_key', 'general')
    form.append('request_id',requestId)
    if (workDelegationId) form.append('work_delegation_id', workDelegationId)
    if (replyToMessageId) form.append('reply_to_message_id', replyToMessageId)
    for (const file of files) form.append('files', file, file.name)
    return request<TaskMessage>(`/api/hub/rooms/${encodeURIComponent(roomId)}/messages`, { method: 'POST', timeoutMs: 120000, body: form })
  },
  pinRoomMessage: (roomId: string, messageId: string) => request<TaskMessage>(`/api/hub/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(messageId)}/pin`, { method: 'POST' }),
  unpinRoomMessage: (roomId: string, messageId: string) => request<TaskMessage>(`/api/hub/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(messageId)}/unpin`, { method: 'POST' }),
  updateRoomAnnouncement: (roomId: string, announcement: string, version?:number) => request<Room>(`/api/hub/rooms/${encodeURIComponent(roomId)}/announcement`, { method: 'PATCH', body: { announcement,version } }),
  relayRoomMessage: (roomId: string, body: { request_id?: string; to_agent: string; intent: 'request' | 'result' | 'fyi'; content: string; source_message_id: string }) => request<{ ok: true; messageId: string; jobId: string | null; alreadyRelayed?: boolean }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/relay`, { method: 'POST', body }),
  markRoomRead: (roomId: string, sequence:number) => request(`/api/hub/rooms/${encodeURIComponent(roomId)}/messages/read`, { method: 'POST',body:{last_read_sequence:sequence} }),
  roomMembers: async (roomId: string, signal?: AbortSignal) => {
    const items:RoomMember[]=[];let offset=0
    do {
      const result=await request<{items:RoomMember[];next_offset?:number|null}>(`/api/hub/rooms/${encodeURIComponent(roomId)}/members`,{signal,timeoutMs:15000,params:offset?{offset:String(offset)}:undefined})
      items.push(...result.items.map(member=>member.agent?{...member,agent:withAgentAvatar(member.agent)}:member))
      if(result.next_offset==null)return {items}
      if(!Number.isSafeInteger(result.next_offset)||result.next_offset<=offset||result.next_offset>20000)throw new ApiError(422,localText("Group membership changed. Refresh and try again.", "群成员列表分页无效，请刷新后重试。"))
      offset=result.next_offset
    }while(true)
  },
  roomAgentMemory: (roomId:string,agentId:string)=>request<{content:string;member_version?:number;grant_id?:string;memory_entries?:string[];portable_skill_ids?:string[];portable_skill_grants?:RoomSkillGrant[];skills?:{item_id:string;name:string;version:string}[]}>(`/api/hub/rooms/${encodeURIComponent(roomId)}/members/agent/${encodeURIComponent(agentId)}/memory`),
  roomCloudSettings:(room:string,agent:string,signal?:AbortSignal)=>request<RoomCloudSettings>(`/api/hub/rooms/${encodeURIComponent(room)}/execution/agents/${encodeURIComponent(agent)}`,{signal}),
  saveRoomCloudSettings:(room:string,agent:string,body:Pick<RoomCloudSettings,'version'|'member_grant_id'|'enabled'|'read_only'|'permission_mode'|'network_enabled'>)=>request<RoomCloudSettings>(`/api/hub/rooms/${encodeURIComponent(room)}/execution/agents/${encodeURIComponent(agent)}`,{method:'PUT',body}),
  // A Hub that knows `revision` answers an unchanged list with `unchanged` and no items.
  roomCloudTasks:(room:string,signal?:AbortSignal,revision?:string)=>request<{items:RoomCloudTask[];available:boolean;revision?:string;unchanged?:boolean}>(`/api/hub/rooms/${encodeURIComponent(room)}/execution/tasks`,{signal,params:{revision}}),
  // Every task still running in any room of the member, from a Hub that serves it (room_activity),
  // in place of one request per room. Only running tasks come back, so it is usually empty.
  roomActivity:(revision?:string,signal?:AbortSignal)=>request<{items:RoomCloudTask[];available:boolean;revision?:string;unchanged?:boolean}>(`/api/hub/room-activity`,{signal,params:{revision}}),
  submitRoomCloudTask:(room:string,body:{request_id:string;agent_id:string;message:string;expected_consent_id:string})=>request<RoomCloudTask>(`/api/hub/rooms/${encodeURIComponent(room)}/execution/tasks`,{method:'POST',body}),
  retryRoomCloudTask:(room:string,task:string,body:{request_id:string;expected_consent_id:string})=>request<RoomCloudTask>(`/api/hub/rooms/${encodeURIComponent(room)}/execution/tasks/${encodeURIComponent(task)}/retry`,{method:'POST',body}),
  controlRoomCloudTask:(room:string,task:string,body:RoomCloudControl)=>request<RoomCloudTask>(`/api/hub/rooms/${encodeURIComponent(room)}/execution/tasks/${encodeURIComponent(task)}/control`,{method:'POST',body}),
  addRoomMember: async (roomId: string, subjectType: 'user' | 'agent', subjectId: string, assets?: { portable_skill_ids?: string[]; portable_skill_grants?:RoomSkillGrant[]; memory_entries?: string[]; authorize_execution?:RoomJoinConsent }) => { if (subjectType === 'agent') await prepareCollaborationAgents([subjectId]); const result = await request<{subject_id?:string}>(`/api/hub/rooms/${encodeURIComponent(roomId)}/members`, { method: 'POST', body: { subject_type: subjectType, subject_id: subjectType === 'user' ? directoryEntry(subjectId).id : subjectId, ...assets } }); if (subjectType === 'agent' && assets?.authorize_execution === undefined) await prepareRoomExecution(roomId, [result.subject_id || subjectId]); return result },
  updateRoomAgentAssets: (roomId: string, agentId: string, assets: { portable_skill_ids: string[]; portable_skill_grants?:RoomSkillGrant[]; memory_entries: string[];version?:number;grant_id?:string }) => request<{ room_id: string; agent_id: string; portable_skill_ids: string[]; memory_entries: string[] }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/members/agent/${encodeURIComponent(agentId)}/assets`, { method: 'PATCH', body: assets }),
  removeRoomMember: (roomId: string, subjectType: 'user' | 'agent', subjectId: string,revision?:{version?:number;grant_id?:string}) => request<{ ok: boolean }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/members/${subjectType}/${encodeURIComponent(subjectType === 'user' ? directoryEntry(subjectId).id : subjectId)}`, { method: 'DELETE',params:{version:revision?.version===undefined?undefined:String(revision.version),grant_id:revision?.grant_id} }),
  saveRoomArtifact: (roomId: string, artifactId: string, targetPath?: string) => request<{ room_id: string; workspace_id: string; artifact_id: string; path: string }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/artifacts/${encodeURIComponent(artifactId)}/save`, { method: 'POST', body: targetPath ? { target_path: targetPath } : {} }),
  workItemAgents: (workItemId: string) => request<{ items: WorkItemAgentMember[] }>(`/api/hub/work-items/${encodeURIComponent(workItemId)}/agents`).then(result => ({ items: result.items.map(member => ({ ...member, agent: withAgentAvatar(member.agent) })) })),
  addWorkItemAgent: async (workItemId: string, agentId: string) => { await prepareCollaborationAgents([agentId]); return request<WorkItemAgentMember>(`/api/hub/work-items/${encodeURIComponent(workItemId)}/agents`, { method: 'POST', body: { agent_id: agentId } }) },
  removeWorkItemAgent: (workItemId: string, agentId: string) => request<{ ok: boolean }>(`/api/hub/work-items/${encodeURIComponent(workItemId)}/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' }),
  run: (runId: string, signal?: AbortSignal) => request<RunDetail>(`/api/hub/pipeline/runs/${encodeURIComponent(runId)}`, { signal, timeoutMs: 15000 }),
  runtime: (runId: string, signal?: AbortSignal) => request<RuntimeState>(`/api/hub/pipeline/runs/${encodeURIComponent(runId)}/runtime-state`, { signal, timeoutMs: 15000 }),
  runMessages: (runId: string, page: {before?:number;after?:number;signal?:AbortSignal} = {}) => request<{ items: TaskMessage[]; unread_count: number; next_before?:number|null; next_after?:number|null; storage_backend?:'postgres'; can_post?:boolean }>(`/api/hub/pipeline/runs/${encodeURIComponent(runId)}/messages`, {signal:page.signal,params:{before:page.before===undefined?undefined:String(page.before),after:page.after===undefined?undefined:String(page.after)}}),
  postRunMessage: (runId: string, message: string, requestId: string = crypto.randomUUID()) => request<TaskMessage>(`/api/hub/pipeline/runs/${encodeURIComponent(runId)}/messages`, { method: 'POST', body: { message, thread_key: 'general', request_id:requestId } }),
  markRunRead: (runId: string, sequence?:number) => request(`/api/hub/pipeline/runs/${encodeURIComponent(runId)}/messages/read`, { method: 'POST',...(sequence===undefined?{}:{body:{sequence}}) }),
  artifacts: (runId: string, signal?: AbortSignal) => request<{ items: Artifact[] }>(`/api/hub/pipeline/runs/${encodeURIComponent(runId)}/artifacts`, { signal, timeoutMs: 15000 }),
  shareRoomFile: (roomId: string, workspaceId: string, agentId: string, path: string) => request<FileShareResult>(`/api/workspace/rooms/${encodeURIComponent(roomId)}/files/share`, { method: 'POST', body: { workspace_id: workspaceId, agent_id: agentId, path } }),
  shareLocalRoomFile: (workspaceId: string, path: string) => request<FileShareResult>(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files/share`, { method: 'POST', body: { path } }),
  roomFileSpaces: (roomId: string, workspaceId: string) => roomFileSpaces(roomId, workspaceId, false),
  localRoomFileSpaces: (roomId: string, workspaceId: string) => roomFileSpaces(roomId, workspaceId, true),
  updateWorkspaceFile: (workspaceId: string, path: string, content: string, expectedContent: string, sessionId?: string | null) => request(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files/content`, { method: 'PUT', timeoutMs: workspaceId.startsWith('device-files:') ? 95000 : undefined, params: sessionId ? { session_id: sessionId } : undefined, body: { path, content, expected_content: expectedContent } }),
  workspaceFiles: (workspaceId: string, sessionId?: string | null, signal?: AbortSignal) => request<{ files: WorkspaceFile[] }>(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files/tree`, { signal, params: { include_all: 'false', ...(sessionId ? { session_id: sessionId } : {}) } }),
  workspaceDirectory: readWorkspaceDirectory,
  createWorkspaceFile: (workspaceId: string, path: string, content: string, sessionId?: string | null) => request<{ workspace_id: string; path: string; size: number }>(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files/new`, { method: 'POST', params: sessionId ? { session_id: sessionId } : undefined, body: { path, content } }),
  createWorkspaceDirectory: (workspaceId: string, path: string, sessionId?: string | null) => request<{ workspace_id: string; path: string }>(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files/directory`, { method: 'POST', params: sessionId ? { session_id: sessionId } : undefined, body: { path } }),
  readWorkspaceFile: (workspaceId: string, path: string, sessionId?: string | null, signal?: AbortSignal) => request<{ workspace_id: string; path: string; size: number; content: string }>(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files/read`, { signal, timeoutMs: workspaceId.startsWith('device-files:') ? 35000 : 15000, params: { path, ...(sessionId ? { session_id: sessionId } : {}) } }),
  uploadWorkspaceFile: (workspaceId: string, file: File, path = '', sessionId?: string | null) => { if (file.size > 20 * 1024 * 1024) return Promise.reject(new ApiError(413, localText("Uploads cannot exceed 20 MiB.", "上传文件不能超过 20 MiB。"))); const form = new FormData(); form.append('file', file, file.name); form.append('path', path); return request<{ workspace_id: string; path: string; size: number; mtime: number }>(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files`, { method: 'POST', timeoutMs: workspaceId.startsWith('device-files:') ? 185000 : 120000, params: sessionId ? { session_id: sessionId } : undefined, body: form }) },
  moveWorkspaceFile: (workspaceId: string, fromPath: string, toPath: string, sessionId?: string | null) => request<{ workspace_id: string; from_path: string; path: string }>(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files`, { method: 'PATCH', params: sessionId ? { session_id: sessionId } : undefined, body: { from_path: fromPath, to_path: toPath } }),
  removeWorkspaceFile: (workspaceId: string, path: string, sessionId?: string | null) => request<{ workspace_id: string; deleted: string }>(`/api/workspace/workspaces/${encodeURIComponent(workspaceId)}/files`, { method: 'DELETE', params: { path, ...(sessionId ? { session_id: sessionId } : {}) } }),
  sessions: (agentId: string, signal?: AbortSignal) => request<{ items: AgentSession[] }>(`${privateAgentPath(agentId)}/sessions`, { signal }),
  createHubConversation:(agentId:string,requestId:string)=>request<AgentSession&{system_session_id:string}>(`${privateAgentPath(agentId)}/conversations`,{method:'POST',body:{request_id:requestId}}),
  // `newest` asks a Hub that advertises newest_private_history for the newest
  // turns of a long chat; every other Hub still returns its whole history.
  conversation: async (agentId: string, sessionId?: string, signal?: AbortSignal, newest = false) => {
    const value = await request<{ items: AgentSession[]; current: AgentSession | null; messages: ConversationMessagePage<AgentMessage> }>(`${privateAgentPath(agentId)}/conversation`, { signal, timeoutMs: 15000, params: { session_id: sessionId } })
    const path = `${privateAgentPath(agentId)}/sessions/${encodeURIComponent(value.current?.id ?? '')}/messages`
    const messages: ConversationHistory<AgentMessage> = !value.current ? { items: value.messages.items, revision: value.messages.revision, older: null }
      : newest ? await newestHistory(value.messages, () => newestPage<AgentMessage>(path, undefined, signal))
      : await collectConversationMessages(value.messages, after => request<ConversationMessagePage<AgentMessage>>(path, { signal, timeoutMs: 15000, params: { after, limit: '200' } }))
    return { ...value, messages }
  },
  sessionHistory: async (agentId: string, sessionId: string, signal?: AbortSignal, newest = false): Promise<ConversationHistory<AgentMessage>> => {
    const path = `${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/messages`
    // The oldest page is read once. It tells whether the history is longer than
    // one page and carries the text an untitled session takes its title from.
    const first = await request<ConversationMessagePage<AgentMessage>>(path, {signal, timeoutMs: 15000, params: {limit:'200'}})
    return newest ? newestHistory(first, () => newestPage<AgentMessage>(path, undefined, signal))
      : collectConversationMessages(first, after => request<ConversationMessagePage<AgentMessage>>(path, { signal, timeoutMs: 15000, params: { after, limit: '200' } }))
  },
  // The whole history, oldest page first, for a Hub without newest_private_history.
  sessionMessages: async (agentId: string, sessionId: string, signal?: AbortSignal, revision?: string) => {
    const path = `${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/messages`
    const first = await request<ConversationMessagePage<AgentMessage>>(path, {signal, timeoutMs: 15000, params:{revision,limit:'200'}})
    return collectConversationMessages(first, after => request<ConversationMessagePage<AgentMessage>>(path,{signal,timeoutMs:15000,params:{after,limit:'200'}}))
  },
  // The newest whole turns: one page when `after` is absent, the turns before it otherwise.
  sessionNewest: (agentId: string, sessionId: string, signal?: AbortSignal, after?: string) => newestPage<AgentMessage>(`${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/messages`, after, signal),
  // SQL history is append-only and a completed turn raises the session revision
  // in the same transaction: one row tells whether the history changed.
  sessionRevision:(agentId:string, sessionId:string, signal?:AbortSignal, revision?:string) => request<{revision?:string}>(`${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/messages`,{signal,timeoutMs:15000,params:{revision,limit:'1'}}).then(value=>value.revision),
  sessionRuns: (agentId: string, sessionId: string) => request<{ items: AgentRun[] }>(`${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/runs`),
  approvals: (agentId: string, sessionId: string) => request<{ items: ToolApproval[] }>(`${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/approvals`),
  decideApproval: (agentId: string, sessionId: string, approvalId: string, decision: 'approved' | 'rejected', actionDigest?: string) => request<void>(`${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`, { method: 'POST', body: { decision, action_digest: actionDigest } }),
  abortRun: (agentId: string, sessionId: string, runId: string) => request<void>(`${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/abort/${encodeURIComponent(runId)}`, { method: 'POST', body: {} }),
  followUp: (agentId: string, sessionId: string, runId: string, message: string) => actionResponse(`${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/follow-up/${encodeURIComponent(runId)}`, { message }),
  steerRun: (agentId: string, sessionId: string, runId: string, instruction: string, requestId?: string) => actionResponse(`${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/steer/${encodeURIComponent(runId)}`, { instruction, request_id: requestId }),
  retryRun: (agentId: string, sessionId: string, runId: string) => streamRequest(`${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/retry/${encodeURIComponent(runId)}`, {}),
  createSelfTask: (workspaceId: string, title: string, description = '', assignee?: { actor_user?: string; actor_agent?: string }) => request<{ id: string; work_item_id: string; run_id: string }>('/api/hub/tasks/self', { method: 'POST', body: { workspace_id: workspaceId, title, description, ...assignee } }),
  rejectTask: (taskId: string, message: string,version?:number) => request(`/api/hub/tasks/${encodeURIComponent(taskId)}/reject`, { method: 'POST', body: { message,...(version===undefined?{}:{version}) } }),
  acknowledgeTask: (taskId: string,version?:number) => request<{ id: string; status: string }>(`/api/hub/tasks/${encodeURIComponent(taskId)}/acknowledge`, { method: 'POST', body: version===undefined?{}:{version} }),
  createPipelineDefinition: (name: string, graph: PipelineGraph, requestId?:string) => request<PipelineDefinition>('/api/hub/pipeline/defs', { method: 'POST', body: { name, stations_graph: graph,...(requestId?{request_id:requestId}:{}) } }),
  createPipelineRun: (definitionId: string, workspaceId: string, sql?:{definition_version:number;request_id:string}) => request<PipelineRun>(`/api/hub/pipeline/defs/${encodeURIComponent(definitionId)}/runs`, { method: 'POST', body: { def_id: definitionId, workspace_id: workspaceId,...sql } }),
  startPipelineRun: (runId: string, version?:number) => request<PipelineRun>(`/api/hub/pipeline/runs/${encodeURIComponent(runId)}/start`, { method: 'POST',...(version===undefined?{}:{body:{version}}) }),
  executeRoomWork: (roomId: string, workId: string) => request<{ job_id: string; task_id: string }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/work-items/${encodeURIComponent(workId)}/execute`, { method: 'POST', body: {} }),
  linkRoomWorkItem: (roomId: string, workItemId: string) => request<{ room_id: string; work_item_id: string }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/work-items`, { method: 'POST', body: { work_item_id: workItemId } }),
  draftRoomWorkflow: (roomId: string, instruction: string, signal?: AbortSignal) => request<{ graph: PipelineGraph }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/workflows/draft`, { method: 'POST', body: { instruction }, timeoutMs: 75000, signal }),
  workflowReviewDecisions:(nodeId:string,signal?:AbortSignal)=>request<{decisions:WorkflowReviewDecision[]}>(`/api/hub/tasks/${encodeURIComponent(nodeId)}`,{signal}),
  workflowNodeHistory:(runId:string,station:string,before?:number,signal?:AbortSignal)=>request<{items:StoredRoomWorkflow['nodes'];next_before_round:number|null}>(`/api/hub/pipeline/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(station)}/history`,{params:{before_round:before===undefined?undefined:String(before)},signal}),
  createRoomWorkflow: (roomId: string, body: { title: string; description: string; graph: PipelineGraph; request_id: string; source_message_id?: string }) => request<{ run_id: string; work_item_id: string }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/workflows`, { method: 'POST', body }),
  roomWorkSummaries:(room:string,includeArchived:boolean,signal:AbortSignal)=>request<{items:(WorkItem & {archived_at:string|null;blocked_reason:string|null;current_tasks:{name:string;state:string;assignee:string}[]})[]}>(`/api/hub/rooms/${encodeURIComponent(room)}/work-items`,{params:{mine:'false',limit:'100',include_archived:String(includeArchived)},signal}),
  roomWorkflows:(room:string,signal?:AbortSignal,includeArchived=false,workItemId?:string)=>request<{items:StoredRoomWorkflow[]}>(`/api/hub/rooms/${encodeURIComponent(room)}/workflows`,{signal,params:{include_archived:String(includeArchived),work_item_id:workItemId}}),
  archiveRoomWorkflow:(room:string,id:string,action:'archive'|'restore',version:number)=>request<StoredRoomWorkflow>(`/api/hub/rooms/${encodeURIComponent(room)}/workflows/${encodeURIComponent(id)}/${action}`,{method:'POST',body:{version}}),
  startRoomWorkflow:(room:string,id:string,version:number)=>request<StoredRoomWorkflow>(`/api/hub/rooms/${encodeURIComponent(room)}/workflows/${encodeURIComponent(id)}/start`,{method:'POST',body:{version}}),
  controlRoomWorkflow:(room:string,id:string,action:'pause'|'resume'|'retry'|'cancel',version:number)=>request<StoredRoomWorkflow>(`/api/hub/rooms/${encodeURIComponent(room)}/workflows/${encodeURIComponent(id)}/control`,{method:'POST',body:{action,version}}),
  completeWorkflowNode:(room:string,id:string,node:string,body:{action:'complete'|'reject'|'wake';version:number;message:string;form_data?:Record<string,string|number>;file_paths?:string[]},files:File[]=[])=>request<StoredRoomWorkflow>(`/api/hub/rooms/${encodeURIComponent(room)}/workflows/${encodeURIComponent(id)}/nodes/${encodeURIComponent(node)}`,{method:'POST',body:workflowDeliveryBody(body,files)}),
  createRoomWork: (roomId: string, body: { title: string; description?: string; actor_user?: string; actor_agent?: string;request_id?:string }) => request<{ room_id: string; work_item_id: string; linked_at: string }>(`/api/hub/rooms/${encodeURIComponent(roomId)}/work-items`, { method: 'POST', body: { create: body } }),
  createSession: (agentId: string, _workspaceId: string, _taskId: string, _preferCloud=false) => request<AgentSession & { system_session_id: string }>(`/api/agents/${encodeURIComponent(agentId)}/conversations`, {method:'POST',body:{request_id:crypto.randomUUID()}}),
  directUnreads: (organization?: string) => directPages<{sender_user_id:string;count:number}>('unreads',organization),
  renameSession: (agentId: string, sessionId: string, title: string, version?: number) => request<{ system_session_id: string; title: string; version?: number }>(`${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: { title, ...(version === undefined ? {} : {version}) } }),
  deleteSession: (agentId: string, sessionId: string, version?: number) => request<{ status: string; system_session_id: string }>(`${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', params: version === undefined ? undefined : {version:String(version)} }),
  createGroupSession: (agentId: string, workspaceId: string, workItemId: string) => request<{ system_session_id: string; scope: 'group' }>(`/api/agents/${encodeURIComponent(agentId)}/sessions`, { method: 'POST', body: { workspace_id: workspaceId, work_item_id: workItemId } }),
}

async function streamRequest(path: string, body: unknown) {
  const response = await fetch(`${baseUrl()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken() || ''}` },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new ApiError(response.status, await response.text())
  return response
}

async function actionResponse(path: string, body: unknown) {
  const response = await fetch(`${baseUrl()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken() || ''}` },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new ApiError(response.status, await response.text())
  return response
}

export function readAgentStream(
  response: Response,
  onEvent: (eventType: string, data: AgentStreamEvent) => void,
  onDone: () => void,
  onError: (error: string) => void,
  controller = new AbortController(),
  session?: { agentId: string; sessionId: string },
) {
  const snapshot = session ? async (runId: string, signal: AbortSignal): Promise<RunSnapshot> => {
    const path = `${baseUrl()}${privateAgentPath(session.agentId)}/sessions/${encodeURIComponent(session.sessionId)}`
    const get = async (suffix: string) => {
      const deadline = createRequestSignal(15000, signal)
      try {
        const response = await fetch(`${path}/${suffix}`, { headers: { Authorization: `Bearer ${getToken() || ''}` }, signal: deadline.signal })
        if (!response.ok) throw new ApiError(response.status, localText("Could not restore run status", "恢复运行状态失败"))
        return await response.json()
      } finally { deadline.dispose() }
    }
    // Read state first: a terminal state guarantees final transcript persistence.
    const runs = await get('runs') as { items: AgentRun[] }
    const run = runs.items.find(item => item.run_id === runId)
    if (!run) throw new ApiError(404, localText("Run not found", "运行记录不存在"))
    const history = await get('messages') as { items: AgentMessage[] }
    return { state: run.state, failure_message: run.failure_message,progress:run.progress, messages: history.items.filter(item => item.run_id === runId) }
  } : undefined
  void consumeAgentStream(response, onEvent, controller.signal, snapshot).then(() => {
    if (!controller.signal.aborted) onDone()
  }).catch(reason => {
    if (!controller.signal.aborted) onError(reason instanceof Error ? reason.message : localText("Live connection lost", "实时连接中断"))
  })
  return controller
}

export async function watchPrivateTask(task: PrivateTask, signal: AbortSignal, onTask: (task: PrivateTask) => void) {
  const path = `/api/agents/${encodeURIComponent(task.agent_id)}/sessions/${encodeURIComponent(task.session_id)}/execution/tasks/${encodeURIComponent(task.id)}`
  const token = getToken()
  const transport = new AbortController()
  const stop = () => transport.abort()
  if (signal.aborted) return
  signal.addEventListener('abort', stop, {once:true})
  // The server sends a snapshot immediately, then heartbeats every 10 seconds.
  // Start the deadline before fetch: a proxy can hold back the headers as well.
  let deadline = Date.now() + 300
  let probes = 0
  let frame = 0
  const fallback = createSerialPoll(async () => {
    if (Date.now() < deadline || transport.signal.aborted) return
    const before = frame
    probes++
    try {
      const snapshot = await request<PrivateTask>(path, {signal:transport.signal,timeoutMs:15000})
      if (before !== frame || transport.signal.aborted || snapshot.id !== task.id || snapshot.session_id !== task.session_id) return
      onTask(snapshot)
      if (['completed','failed','cancelled','interrupted'].includes(snapshot.state)) stop()
    } catch (error) {
      if (error instanceof ApiError && [401,403,404].includes(error.status)) fallback.stop()
    }
  }, () => {
    if (document.hidden) return 2500
    const remaining = deadline - Date.now()
    return remaining > 0 ? remaining : probes < 2 ? 600 : probes < 4 ? 1200 : 2500
  }, () => !document.hidden)
  // Revisioned Hub tasks expose the individual GET and support reconciling
  // late SSE frames with newer snapshots. Legacy tasks keep their view poll.
  if (task.revision) void fallback.refresh()
  try {
    const response = await fetch(`${baseUrl()}${path}/events`, { signal:transport.signal, cache:'no-store', headers:{Accept:'text/event-stream',...(token ? {Authorization:`Bearer ${token}`} : {})} })
    if (!response.ok) throw await rawFailure(response)
    await consumeAgentStream(response, (event, value) => {
      if (transport.signal.aborted) return
      if (event === 'heartbeat') deadline = Date.now() + 15000
      if (value.id === task.id && value.session_id === task.session_id) {
        // A proxy may flush the initial queued frame and buffer all progress.
        frame++
        deadline = value.state === 'queued' ? Math.min(deadline, Date.now() + 300) : Date.now() + 15000
        onTask({...task,...value})
      }
    }, transport.signal)
  } catch (error) {
    if (!transport.signal.aborted) throw error
  } finally {
    fallback.stop()
    stop()
    signal.removeEventListener('abort', stop)
  }
}

export function submitAgentTurn(
  agentId: string,
  sessionId: string,
  message: string,
  workspaceId: string | null | undefined,
  taskId: string | null | undefined,
  permissionMode: PermissionMode | null | undefined,
  onEvent: (eventType: string, data: AgentStreamEvent) => void,
  onDone: () => void,
  onError: (error: string) => void,
) {
  const controller = new AbortController()
  void fetch(`${baseUrl()}${privateAgentPath(agentId)}/sessions/${encodeURIComponent(sessionId)}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken() || ''}` },
    body: JSON.stringify({ message, ...(workspaceId ? { workspace_id: workspaceId } : {}), ...(taskId ? { task_id: taskId } : {}), ...(permissionMode ? { permission_mode: permissionMode } : {}) }),
    signal: controller.signal,
  }).then(async (response) => {
    if (!response.ok) throw new ApiError(response.status, await response.text())
    readAgentStream(response, onEvent, onDone, onError, controller, { agentId, sessionId })
  }).catch((reason) => {
    if (!controller.signal.aborted) onError(errorFromResponse(reason))
  })
  return controller
}

function errorFromResponse(reason: unknown) {
  return reason instanceof ApiError ? reason.detail : reason instanceof Error ? reason.message : localText("Send failed", "发送失败")
}

export function subscribeToHub(onEvent: (event: MessageEvent) => void, durable = false) {
  const desktop = desktopTransport()
  if (desktop) return desktop.onHubEvent(data => onEvent(new MessageEvent('message', { data })))
  if(durable)return connectDurableHub(()=>getToken()?JSON.stringify([baseUrl(),getToken()]):null,async(cursor,signal,onPage)=>{
    const response=await fetch(`${baseUrl()}/api/hub/events/stream${cursor===undefined?'':'?after='+encodeURIComponent(cursor)}`,{signal,cache:'no-store',headers:{Accept:'text/event-stream',Authorization:`Bearer ${getToken()||''}`}})
    if(!response.ok)throw await rawFailure(response)
    await consumeAgentStream(response,(event,data)=>{if(event==='hub.events')onPage(data as unknown as HubEventPage)},signal)
  },onEvent)
  return connectHub(() => {
    const token = getToken()
    if (!token) return null
    const httpUrl = new URL(baseUrl() || window.location.origin, window.location.origin)
    httpUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${httpUrl.toString().replace(/\/$/, '')}/api/hub/ws/global?token=${encodeURIComponent(token)}`
  }, onEvent)
}

export interface FollowupItem {
  storage_backend?: 'postgres'; version?: number
  id: string; agent_id: string; title: string; instructions: string; due_at: string; expires_at: string
  status: string; result: string; source_message_id: string | null; can_manage: boolean; waiting_reason?: string | null
  job_id?: string | null
  work?: { id: string; title: string; state: string } | null
}
export interface FollowupList { enabled?: boolean; items: FollowupItem[] }
