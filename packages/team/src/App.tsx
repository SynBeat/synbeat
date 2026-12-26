import { localText, currentLanguage } from './language'
import { useMessages } from './messages.i18n'
import { LanguagePicker, useLanguage } from './language'
import {removePickedMention,mentionAt,replaceMention,rebasePicks,type PickedMember} from './roomComposer'
import {roomMentions} from '@synbeat/types'
import { ArchivedRooms } from './components/ArchivedRooms'
import { ArchiveCenter } from './components/ArchiveCenter'
import type { RunNavigation } from './components/RunRecords'
import { OrganizationDirectory, invitationCode } from './components/OrganizationDirectory'
import { watchWorkspaceFiles } from './hubConnection'
import { sessionChangeActions, type SessionChange } from './sessionEvents'
import { approvalChangedFor, fallbackInterval, hubEvent, hubReconnected } from './hubEventPoll'
import { RoomInvitationPanel, RoomJoinDialog } from './components/RoomInvitations'
import { RoomMessageContext } from './components/RoomMessageContext'
import { isPostgresHub, roomTaskBackend } from './roomExecutionAuthority'
import { RuntimeAdministration } from './components/RuntimeAdministration'
import { AgentAssets } from './components/AgentAssets'
import { roomInvitationCode } from './roomInvitationLink'
import { RoomWorkflowDraft } from './components/RoomWorkflowDraft'
import {RoomCloudExecution,useRoomCloudTasks} from './components/RoomCloudExecution'
import {roomCloudConversationJobs,roomCloudTaskJumpTarget,roomSteerDeliveries,steerDeliveryLabel} from './roomCloudConversation'
import {RoomAgentExecutionSettings} from './components/RoomAgentExecutionSettings'
import {RoomWorkflows} from './components/RoomWorkflows'
import { directoryEntry, directoryId, resourceOrganization } from './organizationContext'
import { templateMembers, avatarPresets, presetAvatar, defaultAvatar, avatarImage, findAvatarParticipant } from './avatarAssets'
import { MessageAttachments, fileTransferProgress } from './components/MessageAttachments'
import { DeferredDetails } from './components/DeferredDetails'
import { PanelVisibility } from './components/sidepanel/visibility'
import { peekWorkspaceDirectory } from './api'
import { AgentFollowupSettings } from './components/AgentFollowupSettings'
import { SidePanelProvider } from './components/sidepanel/context'
import { SidePanelWorkspace } from './components/sidepanel/SidePanelWorkspace'
import { agentSessionCacheKey, catchUpTurns, conversationCacheKey, historyTurnStartedAt, loadSelectedConversation, mergeConversationRows } from './conversationLoading'
import { environmentStatus, preferCloudForNewSession } from './executionEnvironment'
import { useMobileViewport } from './useMobileViewport'
import { clearPhoneRoute, readPhoneRoute, usePhoneNavigation, type PhoneView, type SettingsSection } from './usePhoneNavigation'
import { InstallTeamApp, useInstallTeam } from './components/InstallTeamApp'
import { NetworkStatus } from './components/NetworkStatus'
import { MobileHubConnection } from './components/MobileHubConnection'
import { TextSizePreview, TextSizeRow } from './components/TextSizeSettings'
import { MobileAppUpdateEntry } from './components/MobileAppUpdates'
import { isConversationVisible, visibleRoomReadSequence } from './conversationVisibility'
import { isAppVisible, isNativeMobile, mobileHubOrigin } from './mobileNative'
import { emptySubjectSources, loadSubjectSources } from './subjectSources'
import { SubjectLoadStatus } from './components/SubjectLoadStatus'
import { applyStreamFrame, type StreamFrameEntry } from './streamFrame'
import { measureSince } from './timings'
import { forgetSession, isSessionDeleted, withoutDeletedSessions, type DeletedSessions } from './sessionTombstones'
import { clearComposerDrafts, readComposerDraft, subscribeComposerDrafts, useComposerDraft, writeComposerDraft } from './composerDraft'
import { AgentConversationWelcome } from './components/AgentConversationWelcome'
import { OfficialModelSettings } from './components/OfficialModelSettings'
import { Plug } from 'lucide-react'
import { NativeFolderHistory, NativeHandoff, NativeHistoryDialog, useNativeTranscript, useCodexWriter } from './components/NativeHistoryDialog'
import { nativeFolderTarget, otherChatRuntime, returnToNativeChat, unattendedChoice } from './components/nativeFolderTarget'
import { createRequestSignal } from './requestSignal'
import { Connectors, useConnections, runtimeName, toolName, useNativeDirectory, NativeDirectoryDialog } from './components/AgentRuntimeBinding'
import { ExecutionEnvironmentDialog } from './components/ExecutionEnvironment'
import { DevicesSettings, useMobileDevicePresence } from './components/DeviceWorkspaces'
import { isPrivateTaskActive, privateRequestId, PrivateEnvironmentTrigger, PrivateExecutionControl, usePrivateExecutionControl, type Control } from './components/PrivateExecutionControl'
import { privateTaskProgress, privateTaskTiming } from './privateTaskState'
import { remoteChat } from './api'
import { useNativeActivity, useNativeWorking } from './components/NativeTaskActivity'
import { NATIVE_DRAFT_SESSION_ID, bindingWorkspaceGrantId, conversationTitle, knownModelCapability } from '@synbeat/types'
import { displayTime } from './displayTime'
import { lazyFeature } from './components/LazyFeature'
const TeamFlowModal = lazyFeature(() => import('./components/WorkflowFeatures').then(module => module.TeamFlowModal), 'TeamFlowModal', true)
const WorkGraphEditor = lazyFeature(() => import('./components/WorkflowFeatures').then(module => module.WorkGraphEditor), 'WorkGraphEditor', true)
import {mergeSteeredTurns} from './mergeSteeredTurns'
import { useAgentActivity, type AgentActivity } from './useAgentActivity'
import { useNotificationInbox } from './useNotificationInbox'
import { discardResponseTail, finishAgentTools, toolResultState, splitAgentTurn, roomJobBlocks, nativeTaskBlocks, privateTaskBlocks, type AgentBlock } from './agentTurnPresentation'
const UsageDashboard = lazyFeature(() => import('./components/UsageDashboard').then(module => module.UsageDashboard), 'UsageDashboard')
const AgentUsageSummary = lazyFeature(() => import('./components/UsageDashboard').then(module => module.AgentUsageSummary), 'AgentUsageSummary')
import { RunUsage } from './components/RunUsage'
const WorkbenchFollowups = lazyFeature(() => import('./components/WorkbenchFollowups').then(module => module.WorkbenchFollowups), 'WorkbenchFollowups', false, props => props.visible)
const WorkbenchSchedules = lazyFeature(() => import('./components/WorkbenchSchedules').then(module => module.WorkbenchSchedules), 'WorkbenchSchedules', false, props => props.visible)
import { orderRoomConversation } from './roomConversationOrder'
import {roomAgentReply} from './roomAgentReply'
import { isOwnChatMessage, roomExecutions, roomMessageJumpTarget, roomMessageReference, roomRequest, type RoomExecution } from './roomExecutionPresentation'
import { conversationActivityLabel } from './conversationActivity'
import { blockedRoomJobs, roomMessagePresentation, roomJobProcessInConversation } from './roomMessagePresentation'
const ScheduleDialog = lazyFeature(() => import('./components/ScheduleDialog').then(module => module.ScheduleDialog), 'ScheduleDialog', true)
import { useConversationScroll } from './useConversationScroll'
import { LocalWorkspaceMemory } from './components/LocalWorkspaceMemory'
import { ChevronRight, ArrowRight, ShieldCheck } from 'lucide-react'
import { RoomWorkspaceSwitcher } from './components/RoomWorkspaceSwitcher'
import { MemoryEntries, memoryEntries } from './components/MemoryEntries'
import { roomWorkState } from './roomWorkState'
import { isLiveRoomJob, jobsForWork, workbenchItems, workbenchStatus } from './roomWorkbench'
import { WorkDiscussion } from './components/WorkDiscussion'
import { WorkChangeSets } from './components/WorkChangeSets'
import { WorkArtifacts } from './components/WorkArtifacts'
import { DeliveryFiles, WorkflowDeliveryLinks, WorkflowDeliverySelection, WorkflowFormFields } from './components/DeliveryFiles'
import { ConversationFiles, type ConversationFileReference } from './components/ConversationFiles'
import { fileReferenceText } from './fileBrowserState'
import { RoomWorkOverview } from './components/RoomWorkOverview'
import { WorkbenchPanel, WorkbenchTrigger, type WorkbenchPage } from './components/WorkbenchPanel'
import { roomJobQueueState } from './roomJobQueueState'
import { retryCloudRoomJob, stopRoomTask } from './roomTaskActions'
import { AgentTeamMemberPicker, useAgentTeamMembership } from './components/AgentTeamMemberPicker'
import { ConversationCreateMenu } from './components/ConversationCreateMenu'
import { jobTextExcerpt, roomJobContext, roomToolDescription, type RoomJobContext } from './roomJobPresentation'
import { RoomJobContextDetails, RoomJobEvents } from './components/RoomJobEvidence'
import { isTeamRuntime, runtimeCatalogEntry, BUILTIN_RUNTIME_CATALOG } from '@synbeat/types'
import type { PrivateLoopPermissionMode } from '@synbeat/types'
import {
  Activity, Archive, ArrowDown, ArrowLeft, ArrowLeftRight, ArrowUp, AtSign, BadgeCheck, Bell, Bot, BriefcaseBusiness,
  BarChart3, CalendarClock, Check, CheckCircle2, ChevronDown, Circle, CirclePlay, CircleStop, Clock3, Download, FileArchive, FileText, FolderOpen, FolderPlus, FolderUp, History, Inbox,
  Flag, GitFork, KeyRound, LayoutGrid, Lightbulb, Link2, LoaderCircle, LogOut, Megaphone, MessageCircleMore, Monitor, Moon, MoreHorizontal,
  Paperclip, Palette, PanelRightClose, PanelRightOpen, Pencil, Pause, Pin, PinOff, Play, Plus, RefreshCw, Reply, RotateCcw, Search, Settings,
  ShieldAlert, Shuffle, Sparkles, Square, Store, Sun, Trash2, Upload, User, UserPlus, Users, Workflow, Wrench, X,
} from 'lucide-react'
import { Fragment, forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ApiError, api, clearSession, defaultModelForProvider, desktopTransport, directMessageForPeer, downloadSkillArchive, downloadWorkspaceFile, getToken, isUnregisteredOfficialModel, publishSkillArchive, readAgentStream, selectableProviderModels, submitAgentTurn, submitTaskDelivery, subscribeToHub, unregisteredOfficialModels,
  type Agent, type AgentMessage, type AgentSession, type Artifact, type CatalogCard, type CatalogInstall, type CatalogStatus, type Identity, type LlmProvider, type ManagedCatalogItem, type OrganizationInfo,
  type AgentCatalogBinding, type AgentPortableSkillBinding, type OrganizationMember, type PipelineGraph, type PipelineStation, type PipelineStationType, type Room, type RoomWorkActivity, type RoomAgentJob, type RoomMemoryProposal, type RoomApproval, type RunDetail, type RuntimeState, type Schedule, type TaskMessage,
  type PermissionMode, type ToolApproval, type WorkAssistantDelegation, type WorkItem, type Workspace, type WorkspaceFile, type WorkspaceMember,
} from './api'
import { RoomFiles } from './components/RoomFiles'
import { GroupExecutionControl } from './components/GroupExecutionControl'
import { WorkAssistantPicker, WorkAssistantBanner, TeamWorkAssistantBanner } from './components/WorkAssistant'
import { advanceAgentProgress, agentProgressLabel, type AgentProgress } from './agentProgress'
import { AgentTeamDetails } from './components/AgentTeamDetails'
import { ContactRow } from './components/ContactRow'
import { AgentTeams, type AgentTeamsHandle } from './components/AgentTeams'
import { ChatMarkdown } from '@/components/chat/ChatMarkdown'
import { ProcessGroup, ProcessSteps as SharedProcessSteps } from './components/chat/ProcessSteps'
import { RoomAnchorBar } from '@/components/chat/RoomAnchorBar'
import { Alert, AlertDescription, AlertIcon } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DangerZone, DetailHeader, DetailPage, EmptyCard, InsetGroup, PageHeader, PropertyRow, Section, SegmentedControl, SettingRow } from '@/components/ui/detail-primitives'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { NativeSelect } from '@/components/ui/native-select'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

type SubjectKind = 'team' | 'agent' | 'human'
export type Subject = {
  id: string
  kind: SubjectKind
  name: string
  /** The @-text that actually resolves server-side; display names may be dedup aliases like "aero-pi". */
  mentionName?: string
  avatar: string
  avatarDataUrl?: string | null
  avatarMembers?: Room['avatar_members']
  accent: string
  preview: string
  time: string
  unread: number
  meta: string
  presence: 'online' | 'working' | 'offline'
  room?: Room
  workItem?: WorkItem
  agent?: Agent
  member?: OrganizationMember
  recent?: boolean
}
type UiMessage = {
  localTranscript?:boolean
  mentions?:TaskMessage['mentions']
  durationMs?: number
  startedAt?: number
  finalText?: string
  notice?: boolean
  system?: boolean
  noticeMemberId?: string
  noticeWorkId?: string
  avatarId?: string

  id: string
  attachmentWorkspaceId?: string
  author: string
  avatar: string
  avatarDataUrl?: string | null
  accent: string
  text?: string
  time: string
  ts?: string
  mine?: boolean
  runId?: string
  running?: boolean
  modelRetry?: { attempt: number; maxAttempts?: number; status?: number; error?: string }
  connectionStatus?: string
  progress?: AgentProgress
  failure?: string
  stopped?: { label: string; detail?: string }
  retryable?: boolean
  blocks?: AgentBlock[]
  markdown?: boolean
  delivery?: 'follow_up' | 'steer' | 'steer_sending' | 'steer_pending' | 'undelivered'
  steeringRequestId?: string
  activity?: { title: string; detail: string; state: 'done' | 'running' | 'waiting'; action: string; target?: 'work' | 'files'; workItemId?: string }
  workTitle?: string
  agentJob?: RoomAgentJob
  execution?: RoomExecution
  relay?: { fromName: string | null; toName: string; intent: 'request' | 'result' | 'fyi'; content: string; hop: number }
  suggestion?: { agentId: string; agentName: string; fromName: string; sourceMessageId: string; replyExcerpt: string }
  replyTo?: { id: string; author: string; text: string } | 'missing'
  pinnedAt?: string | null
  attachments?: Array<{ name: string; path: string; size: number; type: string; workspace_id?: string }>
}
type QueuedAgentMessage = {
  id: string
  agentId: string
  sessionId: string
  agent: Agent
  session: AgentSession
  text: string
  createdAt: string
  privateConsentId?: string
  error?: string
}
type LiveAgentRun = {
  streamId: string
  agentId: string
  sessionId: string
  session: AgentSession
  runId: string
  messageId: string
  controller: AbortController | null
  done: (() => void) | null
  message: UiMessage
  pendingMessages?:UiMessage[]
  segments?:UiMessage[]
  segmentStartedAt?:number
}
type SendingSteering = { message: QueuedAgentMessage; runId: string; delivery: 'sending' | 'pending'; acknowledged: boolean }
type DetailState = {
  loading: boolean
  loadError?: string
  subjectId?: string
  refreshedAt?: number
  privateReadCursor?: {sessionId:string;throughId:number}
  workspaceId: string | null
  roomId: string | null
  run: RunDetail | null
  runtime: RuntimeState | null
  roomJobs: RoomAgentJob[]
  roomJobsRevision?: string
  roomMessages: TaskMessage[]
  roomPinned?: TaskMessage[]
  workActivity: RoomWorkActivity[]
  roomHasOlder?: boolean
  directRows?:TaskMessage[]
  directHasOlder?:boolean
  /** Cursor to turns older than those in `messages`; absent once the whole history is loaded. */
  historyOlder?: string | null
  /** First user text of the whole session. Untitled sessions take their title from it. */
  historyLead?: string
  selectedWorkId: string | null
  messages: UiMessage[]
  artifacts: Artifact[]
  files: WorkspaceFile[]
  members: WorkspaceMember[]
  sessions: AgentSession[]
  activeSession: AgentSession | null
}
type HubRealtimeEvent = {
  run_id?: string
  organization_id?: string
  agent_id?: string
  session_id?: string
  type?: string
  message_id?: string
  message?: TaskMessage & {workspace_id?:string}
  client_request_id?: string
  room_id?: string
  sender_user_id?: string
  recipient_user_id?: string
  workspace_id?: string
  /** For a session change: created, updated or deleted. */
  state?: string
}

const emptyDetail: DetailState = { loading: false, workspaceId: null, roomId: null, run: null, runtime: null, roomJobs: [], roomMessages: [], workActivity: [], selectedWorkId: null, messages: [], artifacts: [], files: [], members: [], sessions: [], activeSession: null }
const accents = ['#5968df', '#218b7c', '#cf7b35', '#8c62c4', '#c95675', '#6577d8']
const kindLabel = { team: 'groupChat', agent: 'agent', human: 'colleague' } as const
const restrictedPermissionModes: Array<{ value: PermissionMode; label: string; hint: string; tone?: 'danger' }> = [
  { value: 'default', get label() { return localText("Ask as needed", "按需询问") }, get hint() { return localText("Read freely. Confirm each edit, command, and high-risk tool call.", "读取直接进行；编辑、命令和高风险工具逐项确认") } },
  { value: 'accept_edits', get label() { return localText("Auto-approve edits", "自动编辑") }, get hint() { return localText("File edits are automatic. Commands and sensitive tools still require approval.", "文件编辑自动允许；命令及其他敏感工具仍需确认") } },
  { value: 'explore', get label() { return localText("Read only", "只读探索") }, get hint() { return localText("Allow reading and searching only. Block writes and commands.", "只允许读取与检索，写入和命令不可用") } },
  { value: 'dont_ask', get label() { return localText("Deny without asking", "不询问并拒绝") }, get hint() { return localText("Reject actions that require permission. Suitable for unattended read-only tasks.", "需要权限的动作直接拒绝，适合无人看守的只读任务") } },
  { value: 'bypass', get label() { return localText("Full access", "完全访问") }, get hint() { return localText("Allow all tools automatically. Only available if enabled by the Hub.", "所有工具自动允许；仅在 Hub 明确启用时可选") }, tone: 'danger' },
]

const localPermissionModes: typeof restrictedPermissionModes = [
  { value: 'request', get label() { return localText("Request approval", "请求批准") }, get hint() { return localText("Run inside the sandbox. Always ask before accessing external files or the internet.", "沙箱内直接执行；工作区外文件及互联网访问始终询问") } },
  { value: 'auto', get label() { return localText("Review for me", "帮我批准") }, get hint() { return localText("Review extra access automatically. Ask me about risky or uncertain actions.", "自动审查额外访问；风险操作或无法判断时询问你") } },
  { value: 'full', get label() { return localText("Full access", "完全访问") }, get hint() { return localText("Allow computer file and internet access without further tool approvals.", "允许访问电脑文件和互联网，不再请求工具批准") }, tone: 'danger' },
]
const cloudPermissionModes: typeof restrictedPermissionModes = [
  { value: 'request', get label() { return localText("Request approval", "请求批准") }, get hint() { return localText("Run within the workspace. Public network access and authorized MCP calls require approval.", "工作区内直接执行；公网连接和已授权的 MCP 调用需要批准") } },
  { value: 'full', get label() { return localText("Full access", "完全访问") }, get hint() { return localText("Allow workspace operations, network access and authorized MCP calls without repeated approval. Resource permissions stay unchanged.", "工作区内执行、联网及已授权的 MCP 调用无需逐次批准；不扩大资源权限") }, tone: 'danger' },
]
const permissionChoices = (cloudModes = false) => window.synbeatDesktop ? localPermissionModes : cloudModes ? cloudPermissionModes : restrictedPermissionModes
const privateDevicePermissionModes: typeof localPermissionModes = [
  { ...localPermissionModes[0], get hint() { return localText("Run inside the sandbox. Confirm each external operation on the authorized device.", "沙箱内直接执行，工作区外操作在授权设备上逐项确认。") } },
  { ...localPermissionModes[1], get hint() { return localText("Automatically approve low-risk extra file operations. Confirm each command and high-risk operation.", "自动通过低风险的额外文件操作。命令和高风险操作仍须逐项确认。") } },
  { ...localPermissionModes[2], get hint() { return localText("Allow external files and local commands without individual approvals.", "工作区外文件和本机命令无需逐项批准。") } },
]

function RoomPermissionModeSelect({ room, busy, bypassAllowed, cloudModes = false, onChange }: { room: Room; busy: boolean; bypassAllowed: boolean; cloudModes?: boolean; onChange: (mode: PermissionMode) => void }) {
  const effectiveMode = cloudModes && room.permission_mode === 'default' ? 'request' : room.permission_mode || 'default'
  const choices = permissionChoices(cloudModes)
  const mode = [...choices, ...restrictedPermissionModes, ...cloudPermissionModes].find((item) => item.value === effectiveMode) || choices[0]
  const canManage = Boolean(window.synbeatDesktop) || room.my_role === 'owner' || room.my_role === 'admin'
  const [open,setOpen] = useState(false)
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button type="button" aria-label={localText("Group permission mode", "群聊权限模式")} title={localText("Group agent permission mode", "群聊智能体权限模式")} className="composer-permission flex h-[29px] cursor-pointer items-center gap-1.5 rounded-[7px] bg-transparent px-1.5 text-[10px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground disabled:cursor-wait disabled:opacity-50" disabled={busy}>
        {busy ? <LoaderCircle className="spin size-3.5" /> : <ShieldAlert className="size-3.5" />}
        <span>{mode.label}</span><ChevronDown className="size-3" />
      </button>
    </PopoverTrigger>
    <PopoverContent side="top" align="start" sideOffset={9} className="w-[310px] p-1.5">
      <div className="px-2 py-1.5"><strong className="block text-xs font-semibold">{localText("Group agent permissions", "群聊智能体权限")}</strong><p className="m-0 mt-1 text-[10px] leading-relaxed text-muted-foreground">{window.synbeatDesktop ? localText("You control local permissions for future tasks this group starts on your computer.", "作用于这个群之后在你的电脑上启动的任务，由你决定本机权限。") : (currentLanguage() === 'en' ? `Applies to all future agent runs in this group. ${canManage ? localText("You can change the group policy.", "你可以更改群策略。") : localText("Only the group owner and admins can change this.", "仅群主和管理员可以更改。")}` : `统一作用于这个群中之后启动的所有智能体运行。${canManage ? '你可以更改群策略。' : '仅群主和管理员可以更改。'}`)}</p></div>
      <div className="my-1 h-px bg-border" />
      {choices.map((item) => <button type="button" key={item.value} disabled={!canManage || busy || (item.value === 'bypass' && !bypassAllowed)} className={cn('flex w-full cursor-pointer items-start gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent disabled:cursor-default disabled:opacity-55', effectiveMode === item.value && 'bg-primary/[0.07]', item.tone === 'danger' && 'text-destructive')} onClick={() => { setOpen(false); if (effectiveMode !== item.value) onChange(item.value) }}>
        <span className={cn('mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border', effectiveMode === item.value ? 'border-primary bg-primary text-primary-foreground' : 'border-input')}>{effectiveMode === item.value && <Check className="size-2.5" />}</span>
        <span className="min-w-0"><b className="block text-[11px] font-[600]">{item.label}</b><small className="mt-0.5 block text-[9px] leading-relaxed text-muted-foreground">{item.hint}</small></span>
      </button>)}
    </PopoverContent>
  </Popover>
}

function DirectPermissionModeSelect({ value, nativeTool, nativeFolder, bypassAllowed, cloudModes = false, privateModes, cloudSandbox = false, cloudNetwork = false, readOnly = false, busy = false, onChange, onReauthorize }: { value: PermissionMode; nativeTool?:'codex'|'claude-code'; nativeFolder?:Pick<ReturnType<typeof useNativeDirectory>,'restoring'|'grant'>; bypassAllowed: boolean; cloudModes?: boolean; privateModes?: PrivateLoopPermissionMode[]; cloudSandbox?: boolean; cloudNetwork?: boolean; readOnly?: boolean; busy?: boolean; onChange: (mode: PermissionMode) => void; onReauthorize?: () => void }) {
  const [open,setOpen] = useState(false)
  const nativeChoices:typeof localPermissionModes = [{
    value:'request',label:localText('Request approval','请求批准'),
    hint:nativeTool==='claude-code'?localText('Confirm every workspace tool call. Shell commands are disabled.','每次调用目录工具都需确认，不允许终端命令。'):localText('Ask when Codex requests approval for a command or file change.','Codex 请求执行命令或修改文件时，由你确认。')
  }]
  if(nativeTool==='codex')nativeChoices.push({value:'full',label:localText('Allow within scope','授权范围内放行'),tone:'danger',
    hint:localText('Approve eligible Codex requests in this chat automatically. Folder and sandbox limits still apply.','自动通过本会话内符合权限的 Codex 请求。目录权限和沙箱限制仍然生效。')})
  const unattended=unattendedChoice(!!window.synbeatDesktop,value==='auto',!!nativeFolder?.restoring,nativeFolder?.grant)
  const unavailable=unattended==='restoring'?localText('Restoring the folder. This option will be available once write access is verified.','正在恢复目录，确认可写后即可选择。')
    :unattended==='missing'?localText('Select a writable folder in the execution environment first.','请先在执行环境中选择可写目录。')
    :unattended==='read-only'?localText('This folder is read-only. Select a writable folder first.','当前目录只读，请先选择可写目录。'):''
  if(nativeTool&&unattended!=='hidden')nativeChoices.push({value:'auto',label:localText('Unattended','无人值守'),tone:'danger',
    hint:unavailable||localText('Confirmed on the computer for this chat until sign-out. Commands can run without approval and may have full system account access.','需要在本机确认，仅本会话有效，退出登录后失效。命令免审批，可能拥有当前系统账号的全部权限。')})
  const choices = nativeTool ? nativeChoices : cloudNetwork ? cloudPermissionModes : privateModes ? privateDevicePermissionModes : permissionChoices(cloudModes)
  const mode = [...choices, ...restrictedPermissionModes, ...cloudPermissionModes].find((item) => item.value === value) || choices[0]
  const scopeHint = readOnly ? localText("This workspace is read-only.", "当前工作空间为只读。") : ''
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button type="button" aria-label={localText("Chat permission mode", "当前对话权限模式")} title={localText("Chat permission mode", "当前对话权限模式")} disabled={busy} className="composer-permission flex h-[29px] cursor-pointer items-center gap-1.5 rounded-[7px] bg-transparent px-1.5 text-[10px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground disabled:cursor-wait disabled:opacity-50">
        {busy ? <LoaderCircle className="spin size-3.5" /> : <ShieldAlert className="size-3.5" />}<span>{cloudSandbox && !cloudNetwork ? (readOnly ? localText("Read-only space", "空间只读") : localText("Read-write space", "空间读写")) : mode.label}</span><ChevronDown className="size-3" />
      </button>
    </PopoverTrigger>
    <PopoverContent side="top" align="start" sideOffset={9} className="w-[310px] p-1.5">
      <div className="px-2 py-1.5"><strong className="block text-xs font-semibold">{localText("Chat permissions", "当前对话权限")}</strong>{scopeHint && <p className="m-0 mt-1 text-[10px] leading-relaxed text-muted-foreground">{scopeHint}</p>}</div>
      <div className="my-1 h-px bg-border" />
      {(!cloudSandbox || cloudNetwork) && choices.map((item) => <button type="button" key={item.value} disabled={busy || Boolean(nativeTool && item.value === 'auto' && unavailable) || item.value === 'bypass' && !bypassAllowed || Boolean(privateModes && (readOnly || !privateModes.some(mode => mode === item.value)))} className={cn('flex w-full cursor-pointer items-start gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent disabled:cursor-default disabled:opacity-55', value === item.value && 'bg-primary/[0.07]', item.tone === 'danger' && 'text-destructive')} onClick={() => { setOpen(false); if (value !== item.value) onChange(item.value) }}>
        <span className={cn('mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border', value === item.value ? 'border-primary bg-primary text-primary-foreground' : 'border-input')}>{value === item.value && <Check className="size-2.5" />}</span>
        <span className="min-w-0"><b className="block text-[11px] font-[600]">{item.label}</b><small className="mt-0.5 block text-[9px] leading-relaxed text-muted-foreground">{cloudNetwork && item.value === 'full' ? localText("Allow network access and authorized MCP calls without repeated approval. Sandbox restrictions still apply.", "允许联网和已授权的 MCP 调用，无需逐次批准；仍受沙箱隔离限制。") : cloudNetwork && item.value === 'auto' ? localText("Allow verified low-risk operations automatically. Public network access still needs approval.", "已确认的低风险操作直接处理，公网连接仍须批准。") : item.hint}</small></span>
      </button>)}
      {onReauthorize && <Button variant="ghost" size="sm" className="mt-1 w-full justify-start" onClick={onReauthorize}>{localText("Reauthorize workspace", "重新授权工作空间")}</Button>}
    </PopoverContent>
  </Popover>
}

function avatarText(name: string, agent = false) {
  if (agent && /code|代码/i.test(name)) return '</>'
  return name.trim().slice(0, agent ? 1 : 1).toUpperCase() || (agent ? 'A' : localText("U", "人"))
}
function accentFor(value: string) {
  let hash = 0
  for (const char of value) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0
  return accents[Math.abs(hash) % accents.length]
}
function errorText(error: unknown) {
  return error instanceof ApiError ? error.detail : error instanceof Error ? error.message : localText("Load failed", "加载失败")
}
function personalWorkspaceFor(workspaces: Workspace[], username: string) {
  return workspaces.find((item) => item.relationship === 'personal')
    || workspaces.find((item) => item.kind === 'personal' && item.name.toLowerCase().includes(username.toLowerCase()))
    || workspaces.find((item) => item.kind === 'personal')
}
function agentProjectFor(workspaces: Workspace[], agentId: string): Workspace | undefined {
  if (window.synbeatDesktop?.version === 1) return { id: `local-agent:${agentId}`, slug: `agent-${agentId}`, name: localText("Local direct chat files", "本机私聊文件"), kind: 'project', relationship: 'owned', status: 'active' }
  return workspaces.find((item) => item.slug === `agent-${agentId}`)
}
function AgentOwner({ owner }: { owner?: string }) {
  const tr = useMessages()
  return owner ? <span data-testid="agent-owner" title={`${tr('uiOwner')}${owner}`} className="ml-1 inline-block max-w-[160px] shrink-0 truncate align-bottom text-[10px] font-normal text-muted-foreground/75">（{owner}）</span> : null
}

function Avatar({ subject, small = false }: { subject: Pick<Subject, 'avatar' | 'accent'> & Partial<Pick<Subject, 'id' | 'kind' | 'presence' | 'avatarDataUrl' | 'avatarMembers'>>; small?: boolean }) {
  const size = small ? 'size-[37px] rounded-[10px]' : 'size-[41px] rounded-xl'
  const members = subject.kind === 'team' ? subject.avatarMembers || [] : []
  if (subject.kind === 'team') return <span aria-label={localText("Group member avatars", "群聊成员头像")} className={cn('flex shrink-0 flex-wrap content-center justify-center gap-[2px] overflow-hidden bg-slate-100 p-[3px] ring-1 ring-border/70 dark:bg-slate-800', size)}>
    {(members.length ? members : [{ kind: 'human' as const, id: 'empty', name: '群', avatar_data_url: null }]).slice(0, 4).map((member) => <span key={`${member.kind}:${member.id}`} title={member.name} className={cn('grid min-w-0 place-items-center overflow-hidden rounded-[3px] text-[8px] font-bold text-white', members.length <= 1 ? 'size-[85%]' : 'aspect-square w-[calc(50%-1px)]')}><img src={avatarImage(member.kind, member.id, member.avatar_data_url, member.avatar_asset)} alt="" className="size-full object-cover" /></span>)}
  </span>
  return <span className={cn('relative grid shrink-0 place-items-center overflow-visible [box-shadow:inset_0_0_0_1px_rgba(255,255,255,0.18)]', subject.kind === 'human' ? 'rounded-full' : '', size)}>
    <img src={avatarImage(subject.kind === 'agent' ? 'agent' : 'human', subject.id || subject.avatar, subject.avatarDataUrl)} alt="" className={cn('size-full object-cover', subject.kind === 'human' ? 'rounded-full' : small ? 'rounded-[10px]' : 'rounded-xl')} />
    {subject.kind === 'agent' && <i className="absolute -right-1 -bottom-1 grid size-4 place-items-center rounded-[6px] border-2 border-card bg-foreground text-background [&_svg]:size-[9px]"><Bot /></i>}
    {subject.presence === 'working' && <i className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-card bg-[#e59a47]" />}
  </span>
}

async function avatarFromFile(file: File): Promise<string> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 10_000_000) throw new Error(localText("Choose a PNG, JPEG, or WebP image up to 10 MB.", "请选择 10 MB 以内的 PNG、JPEG 或 WebP 图片。"))
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    if (!context) throw new Error(localText("Your browser cannot process this image.", "浏览器无法处理这张图片。"))
    const edge = Math.min(image.naturalWidth, image.naturalHeight)
    for (const size of [160, 128, 96]) {
      canvas.width = canvas.height = size
      context.drawImage(image, (image.naturalWidth - edge) / 2, (image.naturalHeight - edge) / 2, edge, edge, 0, 0, size, size)
      const result = canvas.toDataURL('image/webp', 0.75)
      if (result.length <= 88_000) return result
    }
    throw new Error(localText("The processed avatar is still too large. Choose another image.", "头像处理后仍过大，请换一张图片。"))
  } finally { URL.revokeObjectURL(url) }
}

async function avatarFromPreset(file: string): Promise<string> {
  const image = new Image()
  image.src = presetAvatar(file)
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 128
  const context = canvas.getContext('2d')
  if (!context) throw new Error(localText("Your browser cannot generate this preset avatar.", "浏览器无法生成预置头像。"))
  context.drawImage(image, 0, 0, 128, 128)
  const result = canvas.toDataURL('image/webp', 0.8)
  if (result.length > 88_000) throw new Error(localText("Generated avatar too large. Try again.", "预置头像生成后过大，请重试。"))
  return result
}

function AvatarEditor({ name, kind, identityId, value, onChange, onError, disabled = false, showPreview = true }: { name: string; kind: 'human' | 'agent'; identityId?: string; value?: string | null; onChange: (value: string | null) => void; onError: (message: string) => void; disabled?: boolean; showPreview?: boolean }) {
  const tr = useMessages()
  return <div className="flex flex-wrap items-center gap-3.5">
    {showPreview && <Avatar subject={{ id: identityId || `${kind}:${name || 'new'}`, kind, avatar: avatarText(name || (kind === 'agent' ? tr('uiAgent') : tr('uiMe')), kind === 'agent'), avatarDataUrl: value, accent: accentFor(name || kind) }} />}
    <div className="min-w-0 flex-1 space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <label className={cn('inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-input bg-card px-3 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-secondary focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring max-[760px]:min-h-11 [&_svg]:size-3.5', disabled && 'pointer-events-none opacity-50')}><Upload />{tr('uiUploadImage')}<input type="file" accept="image/png,image/jpeg,image/webp" disabled={disabled} className="sr-only" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void avatarFromFile(file).then(onChange).catch((reason) => onError(errorText(reason))) }} /></label>
        {value && <Button type="button" variant="ghost" size="sm" disabled={disabled} className="text-muted-foreground hover:text-foreground" onClick={() => onChange(null)}>{tr('uiRestoreDefault')}</Button>}
      </div>
      <p className="m-0 text-xs text-muted-foreground">{tr('uiPNGJPEGAndWebPImagesAreCropped')}</p>
    </div>
  </div>
}
const RailButton = forwardRef<HTMLButtonElement, { icon: React.ReactNode; label: string; active?: boolean; onClick?: () => void }>(({ icon, label, active = false, onClick }, ref) => (
  <button type="button" ref={ref} aria-label={label} aria-current={active ? 'page' : undefined} title={label} onClick={onClick} className={cn('rail-button', active
    ? 'relative grid size-[38px] place-items-center rounded-xl bg-card text-primary shadow-[0_1px_3px_rgb(15_23_42/0.07)] ring-1 ring-border before:absolute before:-left-2 before:h-[19px] before:w-[3px] before:rounded-full before:bg-primary [&_svg]:size-[18px] [&_svg]:stroke-[1.9]'
    : 'relative grid size-[38px] place-items-center rounded-xl text-muted-foreground transition-colors hover:bg-card hover:text-foreground [&_svg]:size-[18px] [&_svg]:stroke-[1.9]')}>{icon}</button>
))
function ActivityCard({ activity, onOpen, unavailable = false }: { activity: NonNullable<UiMessage['activity']>; onOpen: () => void; unavailable?: boolean }) {
  const icon = activity.state === 'done' ? <CheckCircle2 /> : activity.state === 'waiting' ? <Clock3 /> : <Sparkles />
  return <button type="button" disabled={unavailable} title={unavailable ? localText("Switch to the original space to view this work", "切回这项工作所属空间后可查看") : undefined} className={cn('disabled:cursor-default disabled:hover:translate-y-0 flex w-[min(500px,100%)] cursor-pointer items-center gap-[11px] rounded-xl border border-input bg-card px-3 py-3 text-left shadow-panel transition-all duration-150 hover:border-primary/30 hover:-translate-y-px')} onClick={onOpen}><span className={cn('grid size-[33px] shrink-0 place-items-center rounded-[9px] [&_svg]:size-4', activity.state === 'done' ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' : activity.state === 'waiting' ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400' : 'bg-primary/10 text-primary')}>{icon}</span><span className="flex min-w-0 flex-1 flex-col"><strong className="text-xs font-[620] text-foreground">{activity.title}</strong><small className="mt-[3px] truncate text-[11px] text-muted-foreground">{activity.detail}</small></span><span className="flex shrink-0 items-center gap-1 text-[11px] text-primary">{unavailable ? localText("Other spaces", "其他空间") : activity.action}{!unavailable && <span>→</span>}</span></button>
}

function MessageActions({
  mine,
  pinned,
  onReply,
  onPin,
  onRelay,
  onWork,
}: {
  mine: boolean
  pinned: boolean
  onReply: () => void
  onPin?: () => void
  onRelay?: () => void
  onWork: () => void
}) {
  const tr = useMessages()
  const [open, setOpen] = useState(false)
  const run = (action: () => void) => {
    setOpen(false)
    action()
  }
  const itemClass = 'flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-xs text-popover-foreground transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none [&_svg]:size-3.5'

  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button
        type="button"
        data-message-menu-trigger
        className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground opacity-0 transition-[color,background-color,opacity] hover:bg-secondary hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 data-[state=open]:bg-secondary data-[state=open]:text-foreground data-[state=open]:opacity-100 [&_svg]:size-3.5"
        title={tr('moreActions')}
        aria-label={tr('messageActions')}
      >
        <MoreHorizontal />
      </button>
    </PopoverTrigger>
    <PopoverContent side="bottom" align={mine ? 'end' : 'start'} sideOffset={4} className="w-40 p-1" role="menu">
      <button type="button" role="menuitem" data-testid="message-reply" className={itemClass} onClick={() => run(onReply)}><Reply />{tr('reply')}</button>
      {onPin && <button type="button" role="menuitem" data-testid="message-pin" className={itemClass} onClick={() => run(onPin)}>{pinned ? <PinOff /> : <Pin />}{pinned ? tr('unpin') : tr('pin')}</button>}
      {onRelay && <button type="button" role="menuitem" data-testid="message-relay" className={itemClass} onClick={() => run(onRelay)}><ArrowLeftRight />{tr('relay')}</button>}
      <button type="button" role="menuitem" className={itemClass} onClick={() => run(onWork)}><BriefcaseBusiness />{tr('makeTask')}</button>
    </PopoverContent>
  </Popover>
}

function SessionRow({ session, current, busy, readOnly, onOpen, onRename, onDelete }: {
  session: AgentSession
  readOnly?: boolean
  current: boolean
  busy: boolean
  onOpen: () => void
  onRename: (title: string) => Promise<void>
  onDelete: () => Promise<void>
}) {
  const tr = useMessages()
  const [mode, setMode] = useState<'view' | 'rename' | 'delete'>('view')
  const [title, setTitle] = useState('')
  const [working, setWorking] = useState(false)
  const startRename = () => { setTitle(session.title || ''); setMode('rename') }
  const commitRename = async () => {
    const next = title.trim()
    if (!next || next === (session.title || '') || working) { setMode('view'); return }
    setWorking(true)
    try { await onRename(next); setMode('view') } catch { /* Parent displays the error; keep the editor open. */ } finally { setWorking(false) }
  }
  const commitDelete = async () => {
    if (working) return
    setWorking(true)
    try { await onDelete(); setMode('view') } catch { /* Keep confirmation available for retry. */ } finally { setWorking(false) }
  }
  const rowClass = cn('flex w-full items-center justify-between gap-2 rounded-lg p-[9px] text-left transition-colors', current ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground')
  if (mode === 'rename') {
    return <div className={cn(rowClass, 'group/session')}>
      <input className="min-w-0 flex-1 rounded-md border border-input bg-card px-1.5 py-1 text-xs text-foreground outline-none focus:border-ring/40" value={title} autoFocus disabled={working} maxLength={80} placeholder={tr('sessionName')} onChange={(event) => setTitle(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void commitRename() } if (event.key === 'Escape') setMode('view') }} onFocus={(event) => event.target.select()} />
      <span className="flex shrink-0 items-center gap-1">
        <button type="button" aria-label={tr('saveName')} className="grid size-6 cursor-pointer place-items-center rounded-md text-primary hover:bg-primary/10 disabled:opacity-50 [@media(pointer:coarse)]:size-11 [&_svg]:size-3.5" disabled={working || !title.trim()} onClick={() => void commitRename()}>{working ? <LoaderCircle className="spin" /> : <Check />}</button>
        <button type="button" aria-label={tr('cancelRename')} className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-accent [@media(pointer:coarse)]:size-11 [&_svg]:size-3.5" disabled={working} onClick={() => setMode('view')}><X /></button>
      </span>
    </div>
  }
  if (mode === 'delete') {
    return <div className={cn(rowClass, 'border border-destructive/25')}>
      <b className="min-w-0 flex-1 truncate text-xs font-[570]">{tr('deleteQuestion', {name: session.title || tr('untitled')})}</b>
      <span className="flex shrink-0 items-center gap-1">
        <button type="button" className="h-6 cursor-pointer rounded-md bg-destructive px-2 text-[10px] font-medium text-white disabled:opacity-50 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:px-3 [@media(pointer:coarse)]:text-xs" disabled={working} onClick={() => void commitDelete()}>{working ? tr('deleting') : tr('confirmDelete')}</button>
        <button type="button" aria-label={tr('cancelDelete')} className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-accent [@media(pointer:coarse)]:size-11 [&_svg]:size-3.5" disabled={working} onClick={() => setMode('view')}><X /></button>
      </span>
    </div>
  }
  return <div className={cn(rowClass, 'group/session')}>
    <button type="button" className="flex min-w-0 flex-1 cursor-pointer items-center gap-[7px] bg-transparent text-left [&_svg]:size-3.5" onClick={onOpen}>
      <MessageCircleMore className="shrink-0" />
      <b className="min-w-0 line-clamp-2 whitespace-normal text-xs font-[570] [overflow-wrap:anywhere]" title={session.title || undefined}>{session.title || tr('untitled')}</b>
    </button>
    <span className="flex shrink-0 items-center gap-1">
      {readOnly?<small data-testid="history-readonly" title={displayTime(session.created_at)} className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">{localText('Read-only','只读')}</small>
        :<small className="text-[10px] text-muted-foreground">{displayTime(session.created_at)}</small>}
      {!busy && <>
        <button type="button" aria-label={`${tr('rename')} ${session.title || tr('untitled')}`} title={tr('rename')} className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground opacity-100 transition-opacity hover:bg-accent hover:text-foreground [@media(pointer:coarse)]:size-11 [&_svg]:size-3.5" onClick={startRename}><Pencil /></button>
        <button type="button" aria-label={`${tr('delete')} ${session.title || tr('untitled')}`} title={tr('delete')} className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground opacity-100 transition-opacity hover:bg-destructive/10 hover:text-destructive [@media(pointer:coarse)]:size-11 [&_svg]:size-3.5" onClick={() => setMode('delete')}><Trash2 /></button>
      </>}
    </span>
  </div>
}

function AgentJobCard({ job, context, onJumpToMessage, onSelectWork, onChanged, canJumpToMessage, inlineProcess = false, footerOnly = false }: { footerOnly?: boolean; inlineProcess?: boolean; job: RoomAgentJob; context?: RoomJobContext; canJumpToMessage?: (id: string) => boolean; onJumpToMessage?: (id: string) => void; onSelectWork?: () => void; onChanged?: () => void }) {
  const tr = useMessages()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [retryQueued, setRetryQueued] = useState(false)
  const [retryError, setRetryError] = useState('')
  const [stopping, setStopping] = useState(false)
  const [stopRequested, setStopRequested] = useState(false)
  const [stopError, setStopError] = useState('')
  const queueState=roomJobQueueState(job)
  const label = queueState?.label || (job.status === 'queued' ? tr('stateQueued') : job.status === 'retry_wait' ? tr('workspaceRetryingSoon') : job.status === 'running' ? job.progress.startup?.phase === 'device' ? tr('workspaceWaitingForADevice') : job.progress.startup?.phase === 'preparing' ? tr('statePreparing') : job.progress.startup?.phase === 'waiting' ? tr('workspaceWaitingForAResponse') : tr('workspaceProcessing') : job.status === 'cancel_requested' ? tr('stateStopping') : job.status === 'cancelled' ? tr('stateStopped') : job.status === 'interrupted' ? !job.run_id && job.attempt === 0 ? tr('stateBlocked') : tr('followInterrupted') : job.status === 'completed' ? tr('stateDone') : tr('stateFailed'))
  const failed = job.status === 'failed' || job.status === 'interrupted'
  const stopped = job.status === 'failed' || job.status === 'interrupted' || job.status === 'cancelled'
  const waiting = job.status === 'queued' || job.status === 'retry_wait' || job.status === 'running' || job.status === 'cancel_requested'
  const canStop = job.status === 'queued' || job.status === 'retry_wait' || job.status === 'running'
  useEffect(() => {
    if (job.status !== 'cancel_requested') setStopRequested(false)
  }, [job.status])
  useEffect(()=>{setRetryQueued(false)},[job.id,job.status,job.attempt,job.completed_at])
  const retryRequests = useRef(new Map<string, string>())
  const canRetry = stopped && (!job.postgres || job.can_retry === true)
  const retry = async () => {
    if (!canRetry || retrying || retryQueued) return
    setRetrying(true); setRetryError('')
    try {
      if (job.postgres) await retryCloudRoomJob(job.room_id, job.agent_id, job.id, retryRequests.current)
      else await api.retryRoomAgentJob(job.room_id, job.id)
      setRetryQueued(true); onChanged?.()
    } catch (reason) { setRetryError(errorText(reason)) } finally { setRetrying(false) }
  }
  const stop = async () => {
    if (stopping || stopRequested) return
    setStopping(true); setStopError('')
    try {
      const status = await stopRoomTask(job.room_id, job.id, job.postgres === true)
      setStopRequested(status === 'cancel_requested' || status === 'cancelled')
      onChanged?.()
    } catch (reason) { setStopError(errorText(reason)) }
    finally { setStopping(false) }
  }
  const backendLabel = job.progress.execution_backend === 'desktop-sandbox' ? tr('workspaceRunLocally') : job.progress.execution_backend === 'room-hub-loop' ? tr('workspaceCloudSandbox') : job.progress.execution_backend === 'server-sandbox' ? tr('workspaceServerSandbox') : job.progress.execution_backend === 'server-native' ? tr('workspaceServerWithoutIsolation') : job.progress.execution_backend === 'unconfigured' ? tr('workspaceNoExecutionEnvironmentConfigured') : job.progress.execution_target === 'desktop-node' ? tr('workspaceRunLocally') : job.progress.execution_target === 'server' ? tr('workspaceRunOnServer') : ''
  const progressEvents = job.progress.events || []
  const currentEvent = progressEvents.filter(event => event.kind === 'tool' && event.name === job.progress.current_tool).at(-1)
  const currentStep = job.progress.current_tool && roomToolDescription({ name: job.progress.current_tool, input: currentEvent?.kind === 'tool' ? currentEvent.input : '' })
  const recordedAt = job.completed_at || job.started_at || job.created_at
  const recordedDate = new Date(recordedAt)
  const timeLabel = Number.isNaN(recordedDate.getTime()) ? '' : recordedDate.toLocaleString(currentLanguage(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const summaryText = job.status === 'cancel_requested' || stopRequested ? tr('workspaceStoppingTheRunSafely')
    : stopped ? job.error || (job.status === 'cancelled' ? tr('workspaceAMemberStoppedThisRun') : canRetry ? tr('workspaceConfirmToRetry') : tr('workspaceThisRunDidNotFinish'))
    : job.status === 'completed' ? context?.result ? jobTextExcerpt(context.result) : tr('workspaceNoFinalReplyLinkedExpandToSee')
    : job.status === 'retry_wait' ? tr('workspaceSetupFailedTheSystemWillRetryAutomatically')
    : job.status === 'queued' ? queueState?.description
    : currentStep ? tr('workspaceRunning', { action: currentStep.action, target: currentStep.target ? ` · ${currentStep.target}` : '' }) : tr('workspaceYouCanLeaveThisPageTheRun')
  const failedTools = progressEvents.filter((event) => event.kind === 'tool' && event.state === 'failed').length
  const [, setClock] = useState(0)
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => setClock((value) => value + 1), 1000)
    return () => clearInterval(timer)
  }, [waiting])
  // Job-level wall time only: tool events carry no timestamps, so per-tool
  // durations would be invented rather than measured.
  const startedMs = Date.parse(job.created_at || job.started_at || '')
  const endedMs = job.completed_at ? Date.parse(job.completed_at) : null
  const jobDuration = Number.isFinite(startedMs) && (endedMs !== null || isLiveRoomJob(job)) ? Math.max(0, (endedMs ?? Date.now()) - startedMs) : null
  const controls = <>
      <div className="mt-1 flex items-center gap-2">{canStop && <button type="button" disabled={stopping || stopRequested} className="flex items-center gap-1 rounded-md bg-destructive/10 px-2.5 py-1.5 text-[10px] font-medium text-destructive hover:bg-destructive/15 disabled:opacity-50 [&_svg]:size-2.5 [&_svg]:fill-current" onClick={() => void stop()}>{stopping || stopRequested ? <LoaderCircle className="spin fill-none" /> : <Square />}{stopping || stopRequested ? tr('workspaceStopping') : tr('workspaceStop')}</button>}{canRetry && <button type="button" disabled={retrying || retryQueued} className="rounded-md bg-primary px-2.5 py-1.5 text-[10px] font-medium text-primary-foreground disabled:opacity-50" onClick={() => void retry()}>{retrying ? tr('workspaceRequeuing') : retryQueued ? tr('workspaceRequeued') : tr('workspaceConfirmRetry')}</button>}</div>
      {retryError && <span className="text-destructive [overflow-wrap:anywhere]">{retryError}</span>}
      {stopError && <span className="text-destructive [overflow-wrap:anywhere]">{stopError}</span>}
  </>
  if (footerOnly) return canStop || stopped ? <div className="text-[10px] opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100 max-[760px]:opacity-100">{controls}</div> : null
  if (inlineProcess) return <section data-testid="room-job-process" data-status={job.status} className="min-w-0 space-y-2">
    <RoomJobProcess job={job} finalText={context?.result} />
  </section>
  return <details open={detailsOpen} onToggle={event => setDetailsOpen(event.currentTarget.open)} data-testid="agent-job-card" data-status={job.status} data-waiting-reason={job.progress.waiting_reason} className={cn('w-[470px] min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-card shadow-panel', failed && 'border-destructive/25')}>
    <summary className="flex cursor-pointer list-none items-center gap-2.5 px-3 py-2.5 [&::-webkit-details-marker]:hidden">
      <span className={cn('grid size-7 shrink-0 place-items-center rounded-lg [&_svg]:size-4', failed ? 'bg-destructive/10 text-destructive' : job.status === 'cancelled' ? 'bg-muted text-muted-foreground' : 'bg-primary/10 text-primary')}>{waiting ? <LoaderCircle className="spin" /> : failed ? <ShieldAlert /> : job.status === 'cancelled' ? <Square className="fill-current" /> : <CheckCircle2 />}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-1"><strong data-testid="job-task-title" className="line-clamp-2 text-xs font-medium [overflow-wrap:anywhere]" title={context?.title}>{context?.title || `${job.agent_name} · ${label}`}</strong>{context && <small className="text-[10px] text-muted-foreground">{job.agent_name} · {label}{timeLabel && ` · ${timeLabel}`}</small>}<small className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{summaryText}</small></span>
      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground [[open]>&]:rotate-180" />
    </summary>
    <div className="flex min-w-0 max-w-full flex-col gap-1.5 border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
      {context && <RoomJobContextDetails canJumpToMessage={canJumpToMessage} job={job} context={context} onJumpToMessage={onJumpToMessage} onSelectWork={onSelectWork} />}
      <h4 className="mt-1 font-medium text-foreground">{tr('workspaceRunDetails')}</h4>
      {backendLabel && <span data-testid="job-execution-backend">{backendLabel}</span>}
      <span className="[overflow-wrap:anywhere]">{job.attempt>0?tr('workspaceAttempt', { count: job.attempt }):tr('workspaceRunHasNotStarted')} {tr('workspaceToolCalls')} {job.progress.tool_calls || 0} {tr('workspaceCompleted')} {job.progress.tools_completed || 0} {tr('workspaceCalls')}{jobDuration !== null ? tr('workspaceDuration', { time: formatDuration(jobDuration) }) : ''}{failedTools > 0 ? tr('workspaceFailed', { count: failedTools }) : ''}</span>
      <RunUsage runId={job.run_id} running={isLiveRoomJob(job)} enabled={detailsOpen} />
      <RoomJobEvents job={job} />
      {job.status === 'queued' && <span>{tr('workspaceWaitingToBeScheduled')}</span>}
      {job.status === 'retry_wait' && <span>{tr('workspaceAutomaticRetriesAreOnlyAvailableBeforeThe')}</span>}
      {controls}
    </div>
  </details>
}

function RoomExecutionProcess({ execution, onRefresh, open, onOpenChange }: { execution: RoomExecution; onRefresh: () => void; open: boolean; onOpenChange: (open: boolean) => void }) {
  const tr = useMessages()
  const [, tick] = useState(0)
  useEffect(() => {
    if (!execution.live) return
    const timer = setInterval(() => tick(value => value + 1), 1000)
    return () => clearInterval(timer)
  }, [execution.live])
  const [liveExpanded,setLiveExpanded]=useState(true)
  useEffect(()=>{setLiveExpanded(true)},[execution.live])
  const shownOpen=execution.live?liveExpanded:open
  const current = execution.jobs.filter(isLiveRoomJob).at(-1) || execution.jobs.at(-1)!
  const tool = current.progress.events?.filter(event => event.kind === 'tool' && event.name === current.progress.current_tool).at(-1)
  const action = current.progress.current_tool ? roomToolDescription({ name: current.progress.current_tool, input: tool?.kind === 'tool' ? tool.input : '' }) : null
  const queue = roomJobQueueState(current)
  const label = execution.live ? current.status === 'cancel_requested' ? tr('stateStopping') : queue?.label
    || (current.status === 'queued' ? tr('stateQueued') : current.status === 'retry_wait' ? tr('stateRetry') : current.progress.startup?.phase === 'device' ? tr('workspaceWaitingForADevice')
      : action ? `${action.action}${action.target ? ` · ${action.target}` : ''}` : current.progress.startup?.phase === 'preparing' ? tr('statePreparing') : current.progress.startup?.phase === 'waiting' ? tr('workspaceWaitingForAResponse') : tr('workspaceProcessing'))
    : execution.replyId ? tr('workspaceRunDetails') : current.status === 'cancelled' ? tr('stateStopped') : current.status === 'completed' ? tr('workspaceRunEndedNoFinalReplyLinked') : tr('stateBlocked')
  const blocked = !execution.live && !execution.replyId && ['failed', 'interrupted'].includes(current.status)
  const end = execution.live ? Date.now() : Math.max(...execution.jobs.map(job => Date.parse(job.completed_at || job.created_at)))
  const duration = end - Date.parse(execution.ts)
  return <details open={shownOpen} onToggle={event => { if(execution.live)setLiveExpanded(event.currentTarget.open);else onOpenChange(event.currentTarget.open) }} data-testid="room-execution-process" data-live={execution.live} className="mb-2 w-full min-w-0 text-xs">
    <summary title={label} className="flex cursor-pointer list-none items-center gap-2 border-b border-border/80 py-2 text-xs text-muted-foreground [&::-webkit-details-marker]:hidden">
      <span>{Number.isFinite(duration) && duration >= 0 ? tr('workspaceDuration2', { time: formatDuration(duration) }) : tr('workspaceDurationUnavailable')}</span>
      <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', shownOpen && 'rotate-90')} />
      <span className="sr-only">{label}{blocked ? ' ' + tr('workspaceRunBlocked') : ''}</span>
    </summary>
    {shownOpen && <div className="space-y-2 py-2">
      {execution.jobs.map(job => <div key={job.id} className="min-w-0 space-y-2">{execution.jobs.length > 1 && <p className="text-[11px] font-medium text-muted-foreground">{job.agent_name}</p>}<AgentJobCard job={job} context={roomJobContext(job, execution.messages)} inlineProcess onChanged={onRefresh} /></div>)}
    </div>}
    {!execution.live && !execution.replyId && current.error && <p role="status" className="px-3 pb-2 text-destructive">{current.error}</p>}
  </details>
}

function RoomJobActivity({ jobs, works, activities, messages, conversationIds, onSelectWork, onJumpToMessage, onRefresh }: { jobs: RoomAgentJob[]; works: WorkItem[]; activities: RoomWorkActivity[]; messages: TaskMessage[]; conversationIds: ReadonlySet<string>; onSelectWork: (id: string | null) => void; onJumpToMessage: (id: string) => void; onRefresh: () => void }) {
  const tr = useMessages()
  const live = jobs.filter(isLiveRoomJob).sort((a, b) => a.created_at.localeCompare(b.created_at))
  // Keep only the latest failed attempt per task/agent prominent. Older failed
  // retries stay in history once the same task has a newer execution.
  const latest = new Map<string, RoomAgentJob>()
  for (const job of [...jobs].sort((a, b) => a.created_at.localeCompare(b.created_at))) latest.set(`${job.task_id || job.message_id}:${job.agent_id}`, job)
  const blocked = [...latest.values()].filter(job => ['failed', 'interrupted'].includes(job.status))
  const current = [...live, ...blocked]
  const visibleIds = new Set(current.map(job => job.id))
  const history = jobs.filter(job => !visibleIds.has(job.id)).sort((a, b) => (b.completed_at || b.created_at).localeCompare(a.completed_at || a.created_at))
  const renderJob = (job: RoomAgentJob) => {
    const activity = activities.find(item => job.task_id && item.task_ids.includes(job.task_id))
    const work = works.find(item => item.id === activity?.work_item_id)
    return <AgentJobCard canJumpToMessage={id => conversationIds.has(id)} key={job.id} job={job} context={roomJobContext(job, messages, work?.title)} onJumpToMessage={onJumpToMessage} onSelectWork={work ? () => onSelectWork(work.id) : undefined} onChanged={onRefresh} />
  }
  return <section data-testid="workbench-jobs" className="mt-6 border-t border-border pt-4"><div className="mb-3 flex items-center justify-between gap-2"><h3 className="text-xs font-semibold">{tr('workspaceWorkRuns')}</h3><span className="text-[11px] text-muted-foreground">{live.length} {tr('workspaceInProgress')}{blocked.length > 0 && tr('workspaceBlocked', { count: blocked.length })}</span></div><div className="space-y-3">{current.length ? current.map(renderJob) : <p className="py-2 text-[11px] text-muted-foreground">{tr('benchIdleHint')}</p>}</div>{history.length > 0 && <details className="mt-3"><summary className="cursor-pointer py-1 text-[11px] text-muted-foreground">{tr('workspaceRunHistory')} {history.length}</summary><div className="mt-3 space-y-3">{history.map(renderJob)}</div></details>}</section>
}

function RoomRunningJobs({ jobs, messages, agents, onJump }: { jobs: RoomAgentJob[]; messages: UiMessage[]; agents: Subject[]; onJump: (id: string) => void }) {
  const tr = useMessages()
  return <div id="workbench-running-content" className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="workbench-running-jobs">
    {jobs.length ? jobs.map(job => {
      const target = messages.find(message => message.id === `room-stream:${job.id}` || message.execution?.jobs.some(item => item.id === job.id))
        || messages.find(message => message.id === job.message_id)
      const label = roomJobQueueState(job)?.label || (job.status === 'cancel_requested' ? tr('stateStopping') : job.status === 'retry_wait' ? tr('stateRetry') : tr('uiRunningWorkbenchPanel'))
      return <button type="button" key={job.id} disabled={!target} onClick={() => { if (target) onJump(target.id) }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-secondary/60 disabled:cursor-default disabled:opacity-60">
        <Avatar small subject={{ id: job.agent_id, kind: 'agent', avatar: avatarText(job.agent_name, true), avatarDataUrl: findAvatarParticipant(agents, job.agent_id, job.agent_name)?.avatarDataUrl, accent: accentFor(job.agent_id) }} />
        <span className="min-w-0 flex-1"><strong className="block truncate text-xs font-medium">{job.agent_name}</strong><span className="text-[10px] text-muted-foreground">{label}</span></span>
        {target && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
      </button>
    }) : <p className="p-3 text-xs text-muted-foreground">{tr('workspaceNoActiveSessions')}</p>}
  </div>
}


function RichText({text,names,entities}:{text:string;names?:string[];entities?:TaskMessage['mentions']}) {
  if(!names) return <>{text}</>
  const spans=entities??roomMentions(text,names)
  let cursor=0
  return <>{spans.map(({start,end,known})=>{
    const plain=text.slice(cursor,start)
    cursor=end
    return <span key={start}>{plain}<span title={known?undefined:localText("Not recognized as a group member", "未识别为本群成员")} className={known?'mention-token rounded-[4px] bg-primary/10 px-[3px] font-[590] text-primary':'text-muted-foreground'}>{text.slice(start,end)}</span></span>
  })}{text.slice(cursor)}</>
}

const RELAY_INTENT_LABEL: Record<'request' | 'result' | 'fyi', string> = { get request() { return localText("Request", "请求") }, get result() { return localText("Result", "结果") }, get fyi() { return localText("FYI", "知会") } }

function RelayCard({ relay }: { relay: NonNullable<UiMessage['relay']> }) {
  return <div className="flex w-[min(470px,100%)] flex-col gap-1.5 rounded-xl border border-violet-500/25 bg-violet-500/[0.05] px-3 py-2.5 text-left shadow-sm dark:border-violet-400/20 dark:bg-violet-400/[0.06]">
    <div className="flex items-center gap-2"><span className="grid size-6 shrink-0 place-items-center rounded-lg bg-violet-500/10 text-violet-600 dark:text-violet-400 [&_svg]:size-3.5"><ArrowLeftRight /></span><strong className="text-xs font-[620] text-foreground">{relay.fromName || localText("Member", "成员")} → {relay.toName}</strong><span className="rounded-[5px] bg-violet-500/10 px-1.5 py-0.5 text-[9px] font-[600] text-violet-600 dark:text-violet-400">{RELAY_INTENT_LABEL[relay.intent]}</span></div>
    <p className="m-0 line-clamp-6 text-[11px] leading-relaxed text-foreground/85">{relay.content}</p>
    {relay.intent === 'fyi' && <span className="text-[9px] text-muted-foreground">{localText("For information only, ", "仅知会，")}{relay.toName} {localText("will not be activated", "不会被唤醒")}</span>}
  </div>
}

function RelaySuggestionCard({ suggestion, onRelay }: { suggestion: NonNullable<UiMessage['suggestion']>; onRelay: (prefill: { toAgentName: string; content: string; sourceMessageId: string }) => void }) {
  return <div className="flex w-[min(470px,100%)] flex-col gap-1.5 rounded-xl border border-amber-500/25 bg-amber-500/[0.05] px-3 py-2.5 text-left shadow-sm dark:border-amber-400/20 dark:bg-amber-400/[0.06]">
    <div className="flex items-center gap-2"><span className="grid size-6 shrink-0 place-items-center rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-400 [&_svg]:size-3.5"><Lightbulb /></span><strong className="text-xs font-[620] text-foreground">{suggestion.fromName} {localText("mentioned", "提到了")} {suggestion.agentName}{localText(", but no collaboration task was sent", "，但没有实际发送协作任务")}</strong></div>
    <p className="m-0 line-clamp-3 text-[11px] leading-relaxed text-muted-foreground">{suggestion.replyExcerpt}</p>
    <button type="button" data-testid="a2a-suggestion-relay" className="mt-0.5 w-fit cursor-pointer rounded-md bg-primary px-2.5 py-1 text-[11px] text-primary-foreground transition-colors hover:bg-primary/90" onClick={() => onRelay({ toAgentName: suggestion.agentName, content: suggestion.replyExcerpt, sourceMessageId: suggestion.sourceMessageId })}>{localText("Send collaboration task", "发送协作任务")}</button>
  </div>
}

function appendBlock(blocks: AgentBlock[], kind: 'text' | 'thinking', delta: string) {
  if (!delta) return blocks
  const next = [...blocks]
  const last = next[next.length - 1]
  if (last?.kind === kind) next[next.length - 1] = { ...last, text: last.text + delta }
  else next.push({ kind, text: delta })
  return next
}

function withRoomStreams(messages: UiMessage[], jobs: RoomAgentJob[], durable: TaskMessage[], surface: Room['conversation_kind']): UiMessage[] {
  const presentation = roomMessagePresentation(durable, jobs, surface === 'agent_team' ? 'agent_team' : 'group').conversation
  const visibleIds = new Set(presentation.map(message => message.id))
  const durableAgents = new Set(durable.filter(message => message.sender_type === 'agent' || (message.metadata?.event === 'schedule_trigger' && message.metadata?.notification_mode === 'changes')).map(message => message.id))
  const result: UiMessage[] = messages.filter(message => !message.id?.startsWith('room-stream:') && !message.id?.startsWith('room-execution:'))
    .filter(message => !durableAgents.has(message.id) || visibleIds.has(message.id))
    .map(message => ({ ...message, execution: undefined as RoomExecution | undefined }))
  const parentById = new Map(durable.flatMap(message => message.id ? [[message.id, message] as const] : []))
  // Job polling and message delivery are independent. Reconcile an early final
  // reply when the job settles, without briefly displaying two rows.
  for (const reply of presentation.filter(message => message.sender_type === 'agent')) {
    const existing = result.findIndex(message => message.id === reply.id)
    if (existing < 0) result.push(mapTaskMessage(reply, undefined, parentById))
    else if (surface === 'agent_team') {
      const mapped = mapTaskMessage(reply, undefined, parentById)
      result[existing] = { ...result[existing], ...mapped, replyTo: result[existing].replyTo || mapped.replyTo }
    }
  }
  if (surface !== 'agent_team') {
    const visible = new Set(result.map(message => message.id))
    for (const execution of roomExecutions(jobs.filter(job=>job.schedule_notification!=='changes'), durable, visible)) {
      const chatJob=execution.jobs.length===1&&!execution.jobs[0].task_id&&!execution.jobs[0].work_delegation_id?execution.jobs[0]:undefined
      const reply=presentation.find(message=>message.id===execution.replyId)
      const content=chatJob?roomAgentReply(chatJob,reply?.text):{}
      const replyIndex = result.findIndex(message => message.id === execution.replyId)
      if (replyIndex >= 0) {
        const request = execution.request
        result[replyIndex] = { ...result[replyIndex], ...content, execution, replyTo: result[replyIndex].replyTo || (request?.id ? { id: request.id, author: request.user, text: request.text } : undefined) }
        continue
      }
      const root = execution.jobs[0]
      const projection: UiMessage = { ...content,id: `room-execution:${execution.id}`, execution, author: root.agent_name,
        avatar: avatarText(root.agent_name, true), avatarId: root.agent_id, accent: accentFor(root.agent_id),
        time: displayTime(execution.ts), ts: execution.ts, replyTo: execution.request?.id ? { id: execution.request.id, author: execution.request.user, text: execution.request.text } : undefined }
      const position = result.findIndex(message => message.ts && message.ts > execution.ts)
      if (position < 0) result.push(projection)
      else result.splice(position, 0, projection)
    }
    return orderRoomConversation(result,jobs,durable,surface)
  }
  for (const job of jobs) {
    if (job.schedule_notification === 'changes') continue
    if (!roomJobProcessInConversation(job, surface)) continue
    const reply = presentation.find(message => job.published_message_id
      ? message.id === job.published_message_id
      : job.run_id && message.metadata?.runtime_run_id === job.run_id && message.sender_id === job.agent_id)
    const index = result.findIndex(message => message.id === reply?.id)
    const content=roomAgentReply(job,reply?.text)
    if (!content.blocks.length && !content.running && !content.failure) continue
    const request = roomRequest(job.message_id, parentById)
    const execution: RoomExecution = { id: job.id, jobs: [job], messages: [], live: isLiveRoomJob(job), ts: job.created_at, request }
    const handoff = request?.id ? { id: request.id, author: request.user, text: request.text } : undefined
    const projection: UiMessage = { ...content, execution, replyTo: handoff, id: `room-stream:${job.id}`, runId: job.run_id || undefined, author: job.agent_name,
      avatar: avatarText(job.agent_name, true),avatarId:job.agent_id, accent: accentFor(job.agent_id), time: displayTime(job.started_at || job.created_at),ts:job.created_at }
    if (index >= 0) result[index] = { ...result[index], ...content, execution, replyTo: handoff || result[index].replyTo, runId: job.run_id || undefined }
    else {
      const position = result.findIndex(message => message.ts && projection.ts && message.ts > projection.ts)
      if (position < 0) result.push(projection)
      else result.splice(position, 0, projection)
    }
  }
  return orderRoomConversation(result,jobs,durable,surface)
}

function applyAgentEvent(message: UiMessage, eventType: string, data: Record<string, unknown>): UiMessage {
  const blocks = message.blocks || []
  if (eventType === 'stream.reconnecting') return { ...message, connectionStatus: localText("Disconnected. Restoring run status…", "连接中断，正在恢复运行状态…") }
  if (eventType === 'run.snapshot') {
    let next: UiMessage = { ...message, blocks: [], modelRetry:undefined,connectionStatus: localText("Reconnected. Syncing progress", "已恢复，正在同步运行进度"), running: true }
    for (const row of data.messages as AgentMessage[]) {
      if (row.role === 'assistant') next = applyAgentEvent(next, 'text_delta', { delta: row.content })
      else if (row.role === 'finalAnswer') next = { ...next, finalText: row.content }
      else if (row.role === 'reasoning') next = applyAgentEvent(next, 'reasoning_delta', { delta: row.content })
      else if (row.role === 'toolCall') next = applyAgentEvent(next, 'tool_call', { toolCallId: row.tool_call_id, toolName: row.tool_name, arguments: row.content })
      else if (row.role === 'toolResult') next = applyAgentEvent(next, 'tool_result', { toolCallId: row.tool_call_id, toolName: row.tool_name, content: row.content, isError: row.is_error })
    }
    return next
  }
  if (eventType === 'text_delta') return { ...message, modelRetry:undefined,connectionStatus:undefined,blocks: appendBlock(blocks, 'text', String(data.delta || '')) }
  if(eventType==='model_retry')return {...message,blocks:data.state==='retrying'?discardResponseTail(blocks,Number(data.discardTextChars)||0,Number(data.discardReasoningChars)||0):blocks,modelRetry:data.state==='retrying'?{attempt:Math.max(1,Number(data.attempt)||1),maxAttempts:Number(data.maxAttempts)||undefined,status:Number(data.status)||undefined,error:typeof data.error==='string'&&data.error.trim()?data.error.trim():undefined}:undefined}
  if(eventType==='run.progress'||eventType==='run.heartbeat')return {...message,connectionStatus:undefined,progress:advanceAgentProgress(message.progress,eventType,data,Date.now())}
  if(eventType.startsWith('context_compaction.')){
    const current=[...blocks].reverse().find(block=>block.kind==='tool'&&block.name==='context_compaction'&&block.state==='running')
    if(eventType==='context_compaction.started')return {...message,progress:advanceAgentProgress(message.progress,eventType,data,Date.now()),blocks:[...blocks,{kind:'tool',id:`compaction:${blocks.filter(block=>block.kind==='tool'&&block.name==='context_compaction').length}`,name:'context_compaction',input:'',state:'running',startedAt:Date.now()}]}
    const detail=eventType==='context_compaction.retry'?(currentLanguage() === 'en' ? `Retrying compaction (${data.attempt}/${data.maxAttempts})` : `压缩请求正在重试（${data.attempt}/${data.maxAttempts}）`):eventType==='context_compaction.failed'?String(data.message||localText("Context compaction incomplete", "上下文压缩未完成")):(typeof data.tokensBefore==='number'?`${data.tokensBefore.toLocaleString()} → ${Number(data.estimatedTokensAfter||0).toLocaleString()} tokens`:localText("Context compacted", "上下文已压缩"))
    return {...message,progress:advanceAgentProgress(message.progress,eventType,data,Date.now()),blocks:blocks.map(block=>block===current?{...block,result:detail,state:eventType==='context_compaction.retry'?'running':eventType==='context_compaction.failed'?'error':'success',endedAt:eventType==='context_compaction.retry'?undefined:Date.now()}:block)}
  }
  if (eventType === 'reasoning_delta') return { ...message, modelRetry:undefined,connectionStatus:undefined,blocks: appendBlock(blocks, 'thinking', String(data.delta || '')) }
  if (eventType === 'tool_call') return { ...message, modelRetry:undefined,connectionStatus:undefined,blocks: [...blocks, { kind: 'tool', id: String(data.toolCallId || ''), name: String(data.toolName || localText("Tool", "工具")), input: String(data.arguments || ''), state: 'running', startedAt: Date.now() }] }
  if (eventType === 'tool_result') {
    const id = String(data.toolCallId || '')
    let matched = false
    const next = blocks.map((block) => {
      if (matched || block.kind !== 'tool' || block.state !== 'running' || (id && block.id !== id)) return block
      matched = true
      return { ...block, state: toolResultState(data.isError,String(data.content||'')), result: String(data.content || ''), endedAt: Date.now() }
    })
    return { ...message, blocks: matched ? next : [...next, { kind: 'tool', id, name: String(data.toolName || localText("Tool", "工具")), input: '', state: toolResultState(data.isError,String(data.content||'')), result: String(data.content || ''), endedAt: Date.now() }] }
  }
  if (eventType === 'runtime.timing') return {...message,progress:advanceAgentProgress(message.progress,eventType,data,Date.now())}
  if (eventType === 'run.started') return { ...message, startedAt: message.startedAt ?? Date.now(), runId: String(data.run_id || ''), running: true, progress:advanceAgentProgress(message.progress,eventType,data,Date.now()) }
  if (eventType === 'run.completed') return { ...message, modelRetry:undefined, connectionStatus: undefined, runId: String(data.run_id || message.runId || ''), running: false, durationMs: typeof data.duration_ms === 'number' ? data.duration_ms : message.startedAt ? Date.now() - message.startedAt : undefined, finalText: typeof data.finalText === 'string' ? data.finalText : message.finalText }
  if (eventType === 'run.failed') return { ...message, modelRetry:undefined, connectionStatus: undefined, runId: String(data.run_id || message.runId || ''), running: false, failure: String(data.message || localText("Agent run failed", "智能体执行失败")), retryable: data.retryable !== false }
  if (eventType === 'run.cancelled') {
    const priorDetail = message.modelRetry?.error ? (currentLanguage() === 'en' ? `Model requests before stopping: ${message.modelRetry.attempt}. Last failure: ${message.modelRetry.error}` : `停止前已尝试 ${message.modelRetry.attempt} 次模型请求，最近一次失败：${message.modelRetry.error}`) : undefined
    return { ...message, blocks:finishAgentTools(blocks,'cancelled'), modelRetry:undefined, connectionStatus: undefined, runId: String(data.run_id || message.runId || ''), running: false, stopped: { label: localText("Stopped", "已停止"), detail: priorDetail } }
  }
  return message
}

function formatDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
}

const userBubbleClass = 'chat-bubble chat-bubble-own min-w-0 max-w-full [overflow-wrap:anywhere] rounded-2xl rounded-br-[4px] bg-primary px-3.5 py-2 text-[13px] leading-relaxed text-primary-foreground shadow-sm [&_.mention-token]:bg-white/20 [&_.mention-token]:text-white'

function renderProcessBlock(block:AgentBlock,index:number,tr:ReturnType<typeof useMessages>){
    if (block.kind === 'steering') return <div key={index} data-testid="process-steering" className="my-3 -ml-[47px] flex w-[100cqw] min-w-0 flex-row-reverse items-start gap-2.5"><Avatar small subject={{id:block.avatarId,kind:'human',avatar:block.avatar||avatarText(block.author),accent:block.accent||accentFor(block.author),avatarDataUrl:block.avatarDataUrl}} /><div className="relative flex w-fit min-w-0 max-w-[min(620px,85%)] flex-col items-end"><div className="mb-[5px] flex min-h-6 flex-row-reverse items-center gap-[7px]"><strong className="text-[11px] font-[560] text-muted-foreground">{block.author}</strong></div><div className={userBubbleClass}><RichText text={block.text} /></div>{block.delivery && <p role="status" className="mt-1 text-[10px] text-muted-foreground">{block.delivery==='sending'?tr('sending'):tr('waitingDelivery')}</p>}<div data-testid="message-footer" className="message-footer mt-1 flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-muted-foreground"><time className="text-[10px] text-muted-foreground">{block.time}</time></div></div></div>
    if (block.kind === 'text') return <div key={index} className="py-1 text-xs leading-relaxed text-foreground"><ChatMarkdown compact>{block.text}</ChatMarkdown></div>
  return null
}

function ProcessSteps({blocks,running=false,answerStarted=false}:{blocks:AgentBlock[];running?:boolean;answerStarted?:boolean}){
  const tr = useMessages()
  return <SharedProcessSteps blocks={blocks} running={running} answerStarted={answerStarted} renderBlock={(block,index) => renderProcessBlock(block,index,tr)}/>
}

function RoomJobProcess({ job, finalText }: { job: RoomAgentJob; finalText?: string }) {
  const live = isLiveRoomJob(job)
  const blocks=roomJobBlocks(job)
  if (!blocks.length) return <RoomJobEvents job={job} />
  const process = finalText ? splitAgentTurn(blocks, { finalText }).process : blocks
  return <div className="flex min-w-0 flex-col gap-2" data-testid="shared-process-steps"><ProcessSteps blocks={process} running={live} /></div>
}

function AgentPending({ progress, startedAt }: {progress?:AgentProgress;startedAt?:number}) {
  const [now,setNow]=useState(Date.now)
  useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer)},[])
  const since=startedAt??progress?.since
  const elapsed=since?Math.max(0,now-since):0
  return <div data-testid="agent-pending" data-phase={progress?.phase || 'processing'} className="flex min-h-[30px] items-center gap-1 px-1.5 py-1.5 text-[11px] text-muted-foreground"><span className="size-1 animate-[typing_1.3s_infinite_ease-in-out] rounded-full bg-primary" /><span className="size-1 animate-[typing_1.3s_infinite_ease-in-out] rounded-full bg-primary [animation-delay:.16s]" /><span className="mr-[5px] size-1 animate-[typing_1.3s_infinite_ease-in-out] rounded-full bg-primary [animation-delay:.32s]" /><span role="status">{agentProgressLabel(progress)}</span>{elapsed>=1000 && <span aria-hidden="true" className="ml-1 tabular-nums">· {formatDuration(elapsed)}</span>}</div>
}

function AgentMessageBody({ message, autoExpand, mentionNames }: { mentionNames?:string[]; message: UiMessage; onRetry: (message: UiMessage) => void; autoExpand?: boolean }) {
  const tr = useMessages()
  if (!message.blocks) return <>{message.text ? <div className={message.mine ? userBubbleClass : message.markdown ? 'min-w-0 max-w-full [overflow-wrap:anywhere] text-[13px] leading-[1.65] text-foreground' : 'chat-bubble min-w-0 max-w-full [overflow-wrap:anywhere] rounded-[12px] rounded-tl-[4px] border border-border bg-card px-3 py-[9px] text-[13px] leading-[1.65] text-foreground shadow-panel'}>{message.markdown ? <ChatMarkdown compact localOnly={message.localTranscript}>{message.text}</ChatMarkdown> : <RichText text={message.text} names={mentionNames} entities={message.mentions} />}</div> : null}</>
  // Keep earlier text and tools in one disclosure, leaving one answer visible.
  const turn = splitAgentTurn(message.blocks, { finalText: message.finalText, running: message.running })
  return <div className="flex w-full min-w-0 max-w-full flex-col gap-2">
    {(turn.process.length > 0 || message.durationMs !== undefined || (message.running && message.blocks.length > 0)) && <ProcessGroup testId={message.execution?'room-execution-process':undefined} blocks={turn.process} answerStarted={Boolean(turn.answer.trim())} durationMs={message.durationMs} startedAt={message.startedAt} running={message.running} autoExpand={autoExpand} renderBlock={(block,index) => renderProcessBlock(block,index,tr)} />}
    {turn.answer && <div className="min-w-0 max-w-full text-[13px] leading-[1.65]"><ChatMarkdown compact streaming={message.running}>{turn.answer}</ChatMarkdown></div>}
    {message.running && message.blocks.length === 0 && <AgentPending progress={message.progress} startedAt={message.startedAt} />}
    {message.modelRetry && <div role="status" data-testid="model-retry-status" className="my-1 flex items-start gap-1.5 rounded-lg border border-border/80 bg-muted/50 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground"><LoaderCircle className="mt-0.5 size-3 shrink-0 animate-spin text-foreground/70" /><div className="min-w-0 flex-1"><span className="font-medium text-foreground/90">{tr('retryCount', {count: message.modelRetry.maxAttempts ? [message.modelRetry.attempt, message.modelRetry.maxAttempts].join('/') : message.modelRetry.attempt})}</span>{(message.modelRetry.error || message.modelRetry.status) && <span className="mt-0.5 block break-words text-muted-foreground">{tr('latestFailure')}{message.modelRetry.error || `HTTP ${message.modelRetry.status}`}</span>}</div></div>}
    {message.stopped && <div role="status" data-testid="run-stopped-card" className="flex flex-col gap-1 rounded-lg border border-border bg-muted/50 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground"><span className="font-medium text-foreground/85">{message.stopped.label}</span>{message.stopped.detail && <span className="break-words text-destructive/90">{message.stopped.detail}</span>}</div>}
    {message.failure && !(message.stopped && (message.failure === '已停止' || message.failure.startsWith('已停止 · '))) && (message.failure === '已停止' || message.failure.startsWith('已停止 · ')
      ? <div role="status" data-testid="run-stopped-card" className="flex flex-col gap-1 rounded-lg border border-border bg-muted/50 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground"><span className="font-medium text-foreground/85">{tr('stopped')}</span>{message.failure.startsWith('已停止 · ') && <span className="break-words text-destructive/90">{message.failure.slice('已停止 · '.length)}</span>}</div>
      : <div role="alert" data-testid="run-failure-card" className="flex items-center justify-between gap-3.5 rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-[11px] leading-relaxed text-destructive"><span className="break-words">{message.failure}</span></div>)}
  </div>
}

function Login({ onSuccess }: { onSuccess: (identity: Identity) => void }) {
  const tr = useMessages()
  const lang = useLanguage()
  const [registering, setRegistering] = useState(() => Boolean(invitationCode()))
  const [registrationCode, setRegistrationCode] = useState(invitationCode)
  const [registrationMode, setRegistrationMode] = useState<'open' | 'invite-only' | null>(null)
  const invitationRequired = registrationMode === 'invite-only'
  const [confirmation, setConfirmation] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [connection,setConnection]=useState<{origin:string;managed:boolean}|null>(null)
  const [server,setServer]=useState('')
  const [editingServer,setEditingServer]=useState(false)
  const [savingServer,setSavingServer]=useState(false)
  const [connectionNotice,setConnectionNotice]=useState('')
  useEffect(()=>{if(!desktopTransport())return;let active=true;void fetch('synbeat://team/api/desktop/connection').then(r=>r.ok?r.json():null).then(value=>{if(active&&value){setConnection(value);setServer(value.origin)}}).catch(()=>undefined);return()=>{active=false}},[])
  const saveServer=async()=>{
    setSavingServer(true);setError('');setConnectionNotice('')
    try{const r=await fetch('synbeat://team/api/desktop/connection',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({origin:server})});const value=await r.json();if(!r.ok)throw new Error(value.detail||tr('connectionError'));setConnectionNotice(tr('saved'))}
    catch(reason){setError(errorText(reason));setSavingServer(false)}
  }
  useEffect(() => {
    if (!registering) return
    let active = true
    void api.registration().then(policy => { if (active) setRegistrationMode(policy.mode) }).catch(() => {})
    return () => { active = false }
  }, [registering])
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!username.trim() || !password) return
    if (registering && invitationRequired && !registrationCode.trim()) { setError(tr('inviteError')); return }
    if (registering && password !== confirmation) { setError(tr('passwordError')); return }
    setLoading(true); setError('')
    try {
      const account = await (registering ? api.register(username.trim(), password, registrationCode.trim()) : api.login(username.trim(), password))
      if (registering && registrationMode && invitationCode() && registrationCode.trim() === invitationCode())
        history.replaceState(history.state, '', location.pathname + location.search)
      onSuccess(account)
    }
    catch (reason) { setError(errorText(reason)) }
    finally { setLoading(false) }
  }
  return <main className="login-screen relative flex h-full w-full items-center justify-center overflow-hidden bg-canvas px-6">
    <div aria-hidden className="pointer-events-none absolute inset-0"><div className="absolute inset-0" style={{ backgroundImage: 'radial-gradient(600px circle at 50% -8rem, color-mix(in oklab, var(--primary) 18%, transparent), transparent 70%), radial-gradient(480px circle at calc(100% + 6rem) calc(100% + 6rem), oklch(0.585 0.233 277 / 0.15), transparent 70%)' }} /><div className="absolute inset-0 opacity-[0.04] dark:opacity-[0.06]" style={{ backgroundImage: 'linear-gradient(to right, var(--foreground) 1px, transparent 1px), linear-gradient(to bottom, var(--foreground) 1px, transparent 1px)', backgroundSize: '48px 48px' }} /></div>
    <form data-testid="login-form" onSubmit={submit} className="relative z-10 flex w-full max-w-sm flex-col gap-4 rounded-2xl border border-border/60 bg-card/80 p-6 shadow-float backdrop-blur-xl">
      <div className="flex items-center gap-2.5"><img src="./icons/synbeat-mark.png" alt="" className="size-9" /><div className="login-brand flex whitespace-nowrap items-baseline gap-2 text-xl font-semibold tracking-tight">{lang === 'zh-CN' && <span>即应</span>}<span>SynBeat</span></div><LanguagePicker compact /></div>
      <div><h1 className="text-2xl font-semibold tracking-tight">{registering ? tr('create') : tr('welcome')}</h1><p className="mt-1 text-sm text-muted-foreground">{registering ? tr('registerHelp') : tr('welcomeHelp')}</p></div>
      <MobileHubConnection />
      {connection&&<div className="rounded-lg border border-border px-3 py-2 text-xs"><div className="flex items-center justify-between gap-2"><span className="min-w-0 truncate text-muted-foreground" title={connection.origin}>{tr('server')} · {connection.origin}</span>{!connection.managed&&<button type="button" className="shrink-0 text-primary" onClick={()=>setEditingServer(v=>!v)} disabled={loading||savingServer}>{tr('change')}</button>}</div>{editingServer&&<div className="mt-2 flex flex-col gap-2"><Label htmlFor="desktop-server">{tr('address')}</Label><Input id="desktop-server" type="url" value={server} onChange={event=>setServer(event.target.value)} placeholder="https://team.example.com" disabled={savingServer}/><Button type="button" size="sm" disabled={savingServer||!server.trim()} onClick={()=>void saveServer()}>{savingServer?tr('connecting'):tr('connect')}</Button></div>}{connectionNotice&&<p className="mt-2 text-muted-foreground">{connectionNotice}</p>}</div>}
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5"><Label htmlFor="login-username">{tr('username')}</Label><Input id="login-username" className="h-10" autoFocus={!isNativeMobile()} value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" /></div>
        <div className="flex flex-col gap-1.5"><Label htmlFor="login-password">{tr('password')}</Label><Input id="login-password" className="h-10" type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete={registering ? 'new-password' : 'current-password'} /></div>
        {registering && <div className="flex flex-col gap-1.5"><Label htmlFor="registration-code">{invitationRequired ? tr('invite') : tr('optionalInvite')}</Label><Input id="registration-code" className="h-10" value={registrationCode} onChange={event => setRegistrationCode(event.target.value)} maxLength={128} autoComplete="off" /></div>}
        {registering && <div className="flex flex-col gap-1.5"><Label htmlFor="register-confirmation">{tr('confirmation')}</Label><Input id="register-confirmation" className="h-10" type="password" value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="new-password" /></div>}
      </div>
      {error && <Alert variant="destructive"><AlertDescription className="text-[13px]">{error}</AlertDescription></Alert>}
      <Button data-testid="login-submit" type="submit" size="lg" className="w-full" disabled={loading || savingServer || (isNativeMobile() && !mobileHubOrigin()) || !username.trim() || !password}>{loading && <LoaderCircle className="spin" />}{registering ? tr('signup') : tr('signIn')}</Button>
      <p className="m-0 flex items-center justify-center gap-1 text-xs text-muted-foreground"><span>{registering ? tr('existing') : tr('newAccount')}</span><button type="button" className="rounded-sm py-1 font-medium text-blue-600 underline-offset-4 hover:text-blue-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 dark:text-blue-400 dark:hover:text-blue-300" disabled={loading} onClick={() => { setRegistering(value => !value); setError(''); setConfirmation('') }}>{registering ? tr('signIn') : tr('register')}</button></p>
      <MobileAppUpdateEntry compact />
    </form>
  </main>
}

function initialWorkGraph(title: string, username: string): PipelineGraph {
  return {
    stations: [
      { id: 'start', name: localText("Start", "开始"), type: 'start', layout: { x: 280, y: 40 } },
      { id: 'task-1', name: title.trim() || localText("Complete work", "完成工作"), type: 'human_task', actor_user: username, hint: localText("Complete the agreed task and submit the results.", "完成该节点约定的工作并提交结果。"), layout: { x: 250, y: 180 } },
      { id: 'end', name: localText("End", "结束"), type: 'end', layout: { x: 280, y: 340 } },
    ],
    edges: [{ from: 'start', to: 'task-1' }, { from: 'task-1', to: 'end' }],
  }
}

function memorySourceLabel(proposal: RoomMemoryProposal) {
  if (proposal.generation_mode === 'extractive') return (currentLanguage() === 'en' ? `Source: messages #${proposal.source_from_sequence}–#${proposal.source_to_sequence}` : `来源：消息 #${proposal.source_from_sequence}–#${proposal.source_to_sequence}`)
  if (proposal.generation_mode === 'model_summarized') return (currentLanguage() === 'en' ? `Source: model summary${proposal.generator_label ? `（${proposal.generator_label}）` : ''} · Messages #${proposal.source_from_sequence}–#${proposal.source_to_sequence}` : `来源：模型总结${proposal.generator_label ? `（${proposal.generator_label}）` : ''} · 覆盖消息 #${proposal.source_from_sequence}–#${proposal.source_to_sequence}`)
  if (proposal.generation_mode === 'rollback') return localText("Source: restored version", "来源：回滚到历史版本")
  return localText("Source: manual edit", "来源：手动编辑")
}

function memoryDiffLines(base: string, proposed: string): Array<{ kind: 'same' | 'add' | 'remove' | 'skip'; text: string }> {
  const before = base.split('\n')
  const after = proposed.split('\n')
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1
  let suffix = 0
  while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix += 1
  const lines: Array<{ kind: 'same' | 'add' | 'remove' | 'skip'; text: string }> = []
  if (prefix > 2) lines.push({ kind: 'skip', text: (currentLanguage() === 'en' ? `… ${prefix - 2} preceding lines unchanged` : `… 前面 ${prefix - 2} 行未变化`) })
  for (const line of before.slice(Math.max(0, prefix - 2), prefix)) lines.push({ kind: 'same', text: line })
  for (const line of before.slice(prefix, before.length - suffix)) lines.push({ kind: 'remove', text: line })
  for (const line of after.slice(prefix, after.length - suffix)) lines.push({ kind: 'add', text: line })
  for (const line of after.slice(after.length - suffix, Math.min(after.length, after.length - suffix + 2))) lines.push({ kind: 'same', text: line })
  if (suffix > 2) lines.push({ kind: 'skip', text: (currentLanguage() === 'en' ? `… ${suffix - 2} following lines unchanged` : `… 后面 ${suffix - 2} 行未变化`) })
  return lines
}

/** Capabilities of one space: what is installed, which Agents may use it, plus the built-in long-term memory slot. */
function CapabilitiesTab({ workspaceId, title, agents, room, onChanged }: { workspaceId: string; title: string; agents: Subject[]; room?: Room; onChanged: () => void }) {
  const [loading, setLoading] = useState(true)
  const [installs, setInstalls] = useState<CatalogInstall[]>([])
  const [cards, setCards] = useState<Array<CatalogCard & { kind: 'skill' | 'mcp' }>>([])
  const [bindings, setBindings] = useState<Record<string, AgentCatalogBinding[]>>({})
  const [blockedAgents, setBlockedAgents] = useState<Set<string>>(new Set())
  const [expanded, setExpanded] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)
  const [memoryOpen, setMemoryOpen] = useState(false)
  useEffect(() => setMemoryOpen(false), [workspaceId])
  const [memoryContent, setMemoryContent] = useState('')
  const [memoryBase, setMemoryBase] = useState('')
  const [memoryVersion, setMemoryVersion] = useState('')
  const [memoryExists, setMemoryExists] = useState<boolean | null>(null)
  const memoryLoadVersion = useRef(0)
  const [memoryBusy, setMemoryBusy] = useState(false)
  const [memoryGenerating, setMemoryGenerating] = useState(false)
  const [memoryProposals, setMemoryProposals] = useState<RoomMemoryProposal[]>([])
  const [proposalDraft, setProposalDraft] = useState('')
  const roomId = room?.id
  const agentIds = agents.flatMap((subject) => subject.agent ? [subject.agent.id] : []).join(',')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const ids = agentIds ? agentIds.split(',') : []
      const [installData, skillData, mcpData, ...bindingResults] = await Promise.all([
        api.catalogInstalls(), api.catalogSkills().catch(() => ({ items: [] as CatalogCard[] })), api.catalogMcps().catch(() => ({ items: [] as CatalogCard[] })),
        ...ids.map((id) => api.agentCatalogBindings(id, workspaceId).catch(() => null)),
      ])
      setInstalls(installData.items.filter((item) => item.workspaceId === workspaceId))
      setCards([...skillData.items.map((card) => ({ ...card, kind: 'skill' as const })), ...mcpData.items.map((card) => ({ ...card, kind: 'mcp' as const }))])
      const next: Record<string, AgentCatalogBinding[]> = {}
      const blocked = new Set<string>()
      ids.forEach((id, index) => {
        const result = bindingResults[index]
        if (result) next[id] = result.items
        // A null result means this Agent is not usable by the current member;
        // its bindings stay private rather than rendering as "unbound".
        else blocked.add(id)
      })
      setBindings(next)
      setBlockedAgents(blocked)
      setError('')
    } catch (reason) { setError(errorText(reason)) }
    finally { setLoading(false) }
  }, [agentIds, workspaceId])
  useEffect(() => { void load() }, [load])

  const boundAgents = (itemId: string) => agents.filter((subject) => subject.agent && (bindings[subject.agent.id] || []).some((binding) => binding.itemId === itemId && binding.enabled && binding.usable !== false))
  const act = async (run: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try { await run(); await load(); onChanged() }
    catch (reason) { if(reason instanceof ApiError && reason.status === 409) await load(); setError(errorText(reason)) }
    finally { setBusy(false) }
  }
  const toggleBinding = (subject: Subject, itemId: string) => {
    if (!subject.agent) return
    const existing = (bindings[subject.agent.id] || []).find((binding) => binding.itemId === itemId)
    return act(() => existing?.enabled && existing.usable !== false ? api.unbindAgentCatalog(subject.agent!.id, existing.id, existing) : api.bindAgentCatalog(subject.agent!.id, { workspace_id: workspaceId, catalog_item_id: itemId }, existing))
  }
  const activeInstalls = installs.filter(install => install.enabled)
  const installedIds = new Set(activeInstalls.map((install) => install.itemId))
  const available = cards.filter((card) => !installedIds.has(card.id))

  // The room endpoint and the runtime memory tool read the same approved state.
  const loadMemory = useCallback(async () => {
    const version = ++memoryLoadVersion.current
    setMemoryBusy(true)
    setMemoryExists(null);setMemoryContent('');setMemoryBase('');setMemoryVersion('');setMemoryProposals([]);setProposalDraft('')
    const [fileResult, proposalResult] = await Promise.allSettled([
      roomId ? api.roomMemory(roomId) : api.workspaceMemory(workspaceId),
      roomId ? api.roomMemoryProposals(roomId) : Promise.resolve({ items: [] as RoomMemoryProposal[] }),
    ])
    if(version!==memoryLoadVersion.current)return
    if (fileResult.status === 'fulfilled') {
      const file = fileResult.value
      setMemoryContent(file.content); setMemoryBase(file.content)
      setMemoryVersion(file.version)
      setMemoryExists(true)
    } else {
      setMemoryExists(null);setError(errorText(fileResult.reason))
    }
    if (proposalResult.status === 'fulfilled') {
      setMemoryProposals(proposalResult.value.items)
      setProposalDraft(proposalResult.value.items.find((proposal) => proposal.status === 'draft')?.proposed_content || '')
    } else if (roomId) setError(errorText(proposalResult.reason))
    setMemoryBusy(false)
  }, [roomId, workspaceId])
  useEffect(() => { void loadMemory();return()=>{memoryLoadVersion.current++} }, [loadMemory])
  const activeMemoryProposal = memoryProposals.find((proposal) => proposal.status === 'draft')
  const canManageMemory = !room || room.my_role === 'owner' || room.my_role === 'admin' || room.my_role === 'manager'
  const saveMemory = async () => {
    if (memoryBusy || memoryExists === null) return
    setMemoryBusy(true); setError('')
    try {
      if (room) {
        const proposal = await api.createRoomMemoryProposal(room.id, { proposed_content: memoryContent, expected_content: memoryBase })
        await api.applyRoomMemoryProposal(room.id, proposal.id, proposal.version)
        await loadMemory()
        setNotice(localText("Space memory saved", "空间记忆已保存"))
      } else {
        const saved=await api.saveWorkspaceMemory(workspaceId, memoryContent, memoryVersion)
        setMemoryBase(saved.content);setMemoryContent(saved.content);setMemoryVersion(saved.version)
        setMemoryExists(true)
        setNotice(localText("Space memory saved", "空间记忆已保存"))
      }
      onChanged()
    } catch (reason) { setError(errorText(reason)) }
    finally { setMemoryBusy(false) }
  }
  const generateMemoryProposal = async () => {
    if (!room || memoryBusy) return
    setMemoryBusy(true); setMemoryGenerating(true); setError('')
    try {
      const proposal = await api.createRoomMemoryProposal(room.id)
      await loadMemory()
      setProposalDraft(proposal.proposed_content)
      setNotice(proposal.notice || localText("Draft created from group messages since the last confirmation. Review before saving.", "已从上次确认后的群消息生成候选，请检查后再写入"))
    } catch (reason) { setError(errorText(reason)) }
    finally { setMemoryBusy(false); setMemoryGenerating(false) }
  }

  const rollbackMemoryTo = async (proposalId: string) => {
    if (!room || memoryBusy) return
    setMemoryBusy(true); setError('')
    try {
      const proposal = await api.createMemoryRollback(room.id, proposalId)
      await loadMemory()
      setProposalDraft(proposal.proposed_content)
      setNotice(localText("Restore draft created. Review the differences before saving.", "已按该历史版本生成回滚候选，确认差异后写入"))
    } catch (reason) { setError(errorText(reason)) }
    finally { setMemoryBusy(false) }
  }
  const applyMemoryProposal = async () => {
    if (!room || !activeMemoryProposal || memoryBusy) return
    setMemoryBusy(true); setError('')
    try {
      let proposal = activeMemoryProposal
      if (proposalDraft !== activeMemoryProposal.proposed_content) proposal = await api.updateRoomMemoryProposal(room.id, activeMemoryProposal.id, proposalDraft, activeMemoryProposal.version)
      await api.applyRoomMemoryProposal(room.id, proposal.id, proposal.version)
      setNotice(localText("Saved to space memory. Future chats will load it automatically.", "候选已确认并写入空间记忆，后续会话将自动加载"))
      await loadMemory()
      onChanged()
    } catch (reason) { setError(errorText(reason)); setMemoryBusy(false) }
  }
  const rejectMemoryProposal = async () => {
    if (!room || !activeMemoryProposal || memoryBusy) return
    setMemoryBusy(true); setError('')
    try {
      await api.rejectRoomMemoryProposal(room.id, activeMemoryProposal.id, activeMemoryProposal.version)
      await loadMemory()
      setNotice(localText("Draft rejected. Space memory is unchanged.", "候选已拒绝，空间记忆没有变化"))
    } catch (reason) { setError(errorText(reason)) }
    finally { setMemoryBusy(false) }
  }

  return <section className="mt-0">
    <div className="capability-actions flex min-h-8 flex-wrap items-center justify-between gap-2"><div className="flex items-center gap-[7px]"><h3 className="m-0 text-xs font-[630]">{title}</h3><span className="grid size-[19px] place-items-center rounded-[6px] bg-accent text-[10px] text-muted-foreground">{activeInstalls.length}</span></div><div className="flex items-center gap-1.5"><button type="button" className="flex cursor-pointer items-center gap-1 rounded-[7px] bg-primary/10 px-2 py-1.5 text-[10px] text-primary [&_svg]:size-3" onClick={() => setPublishOpen(true)}><Upload />{localText("Publish a capability", "发布能力")}</button><button type="button" className="flex cursor-pointer items-center gap-1 rounded-[7px] bg-secondary px-2 py-1.5 text-[10px] text-secondary-foreground [&_svg]:size-3" onClick={() => setPickerOpen((open) => !open)}><Store />{localText("Add from marketplace", "从市场添加")}</button></div></div>
    {notice && <div className="mt-[7px] flex cursor-pointer items-start justify-between gap-2 rounded-[9px] border border-emerald-500/25 bg-emerald-500/[0.06] px-[11px] py-[9px] text-left text-[10px] leading-relaxed text-emerald-700 dark:text-emerald-400" onClick={() => setNotice('')}>{notice}<X className="mt-px size-3 shrink-0" /></div>}
    {error && <div className="mt-[7px] cursor-pointer rounded-[9px] border border-destructive/20 bg-destructive/5 px-[11px] py-[9px] text-[10px] text-destructive" onClick={() => setError('')}>{error}</div>}
    {pickerOpen && <div className="my-[9px] flex max-h-[240px] flex-col gap-1 overflow-y-auto rounded-xl border border-border bg-secondary/60 p-[7px]">
      {available.length ? available.map((card) => <button type="button" key={card.id} disabled={busy} className="flex w-full cursor-pointer items-center gap-2 rounded-lg bg-transparent px-2 py-[7px] text-left transition-colors hover:bg-accent disabled:opacity-50" onClick={() => void act(() => api.catalogInstall(card.id, workspaceId, undefined, installs.find(row => row.itemId === card.id && row.workspaceId === workspaceId), card.version_id))}><span className="grid size-6 shrink-0 place-items-center rounded-[7px] bg-primary/10 text-primary [&_svg]:size-3.5">{card.kind === 'mcp' ? <Wrench /> : <Sparkles />}</span><span className="flex min-w-0 flex-1 flex-col"><b className="truncate text-[11px] font-[580]">{card.name}</b><small className="truncate text-[9px] text-muted-foreground">v{card.version} · {card.author || localText("Internal", "内部")}</small></span><em className="rounded-md bg-primary/10 px-[7px] py-1 text-[9px] not-italic text-primary">{localText("Install", "安装")}</em></button>) : <div className="px-2 py-5 text-center text-[10px] text-muted-foreground">{localText("No new capabilities available", "市场里没有可新增的能力")}</div>}
    </div>}
    <div className="pt-[3px]">
      {loading ? <div className="flex min-h-[120px] items-center justify-center text-muted-foreground"><LoaderCircle className="spin size-5" /></div>
        : activeInstalls.length ? activeInstalls.map((install) => {
          const card = cards.find((item) => item.id === install.itemId)
          const bound = boundAgents(install.itemId)
          const open = expanded === install.itemId
          return <div className="border-b border-border py-[9px] last:border-b-0" key={install.id}>
            <div className="flex items-center gap-2">
              <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary [&_svg]:size-3.5">{card?.kind === 'mcp' ? <Wrench /> : <Sparkles />}</span>
              <div className="flex min-w-0 flex-1 flex-col"><b className="truncate text-[11px] font-[580]">{card?.name || install.itemId.slice(0, 12)}</b><small className="mt-0.5 truncate text-[9px] text-muted-foreground">v{install.version} · {card?.author || localText("Internal", "内部")} · {install.runtimeReady ? localText("Available", "可用") : localText("Unavailable", "当前不可用")}</small></div>
              <button type="button" className="grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent [&_svg]:size-3.5" title={open ? localText("Collapse", "收起") : localText("Manage bindings", "绑定管理")} onClick={() => setExpanded(open ? '' : install.itemId)}><ChevronDown className={cn('transition-transform duration-150', open && 'rotate-180')} /></button>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-1 pl-9">{bound.length ? bound.map((subject) => <span key={subject.id} className="flex items-center gap-1 rounded-[5px] bg-accent px-1.5 py-[3px] text-[9px] text-muted-foreground [&_svg]:size-2.5"><Bot />{subject.name}</span>) : <span className="text-[9px] text-muted-foreground">{localText("No agents linked", "未绑定智能体")}</span>}</div>
            {open && <div className="mt-2 ml-9 flex flex-col gap-1 rounded-[10px] border border-border bg-secondary/50 p-[7px]">
              <span className="px-1 text-[9px] font-[650] tracking-[0.05em] text-muted-foreground uppercase">{localText("Allowed group agents", "允许使用的群内智能体")}</span>
              {agents.length ? agents.map((subject) => {
                const checked = Boolean(subject.agent && (bindings[subject.agent.id] || []).some((binding) => binding.itemId === install.itemId && binding.enabled && binding.usable !== false))
                const blocked = Boolean(subject.agent && blockedAgents.has(subject.agent.id))
                return <label key={subject.id} className={cn('flex h-[30px] items-center gap-2 rounded-lg px-2 text-[11px]', blocked ? 'opacity-50' : 'cursor-pointer hover:bg-accent')} title={blocked ? localText("Only the agent manager can see these bindings.", "这个智能体不由你管理，绑定关系不可见") : undefined}><Checkbox checked={checked} disabled={busy || blocked || install.runtimeReady === false} onCheckedChange={() => void toggleBinding(subject, install.itemId)} /><span className="truncate">{subject.name}</span>{blocked && <em className="ml-auto text-[9px] not-italic text-muted-foreground">{localText("No management access", "不可管理")}</em>}</label>
              }) : <span className="px-2 py-2 text-center text-[10px] text-muted-foreground">{localText("No agents in this group", "群里还没有智能体")}</span>}
              <button type="button" disabled={busy} className="mt-1 cursor-pointer self-start rounded-md px-1.5 py-1 text-[10px] text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50" onClick={() => void act(() => api.catalogUninstall(install.itemId, workspaceId, install))}>{localText("Uninstall from group", "从本群卸载")}</button>
            </div>}
          </div>
        }) : <div className="px-2 py-3 text-center text-[11px] text-muted-foreground">{localText("No capabilities in this space", "暂无空间能力")}</div>}
    </div>
    {publishOpen && <PublishSkillDialog onClose={() => setPublishOpen(false)} onPublished={async (card) => {
      setPublishOpen(false)
      if (card.review_status !== 'approved') {
        setNotice((currentLanguage() === 'en' ? `“${card.name}” v${card.version} submitted for review. Install it in this space after approval.` : `「${card.name}」v${card.version} 已提交审核，通过后即可安装到本空间`))
      } else try {
        await api.catalogInstall(card.id, workspaceId, undefined, installs.find(row => row.itemId === card.id && row.workspaceId === workspaceId), card.version_id)
        setNotice((currentLanguage() === 'en' ? `“${card.name}” v${card.version} published and installed in this space. Link agents below.` : `「${card.name}」v${card.version} 已发布并安装到本空间，可在下方绑定给智能体`))
      } catch (reason) { setNotice((currentLanguage() === 'en' ? `“${card.name}” v${card.version} published. Installation failed: ${errorText(reason)}` : `「${card.name}」v${card.version} 已发布；安装到本空间未完成：${errorText(reason)}`)) }
      await load()
      onChanged()
    }} />}
    <button type="button" data-testid="manage-space-memory" className="mt-4 flex w-full items-center gap-2.5 border-t border-border py-3 text-left" onClick={() => { setMemoryOpen(true); void loadMemory() }}><FileText className="size-4 text-muted-foreground" /><span className="flex-1 text-xs font-medium">{localText("Space memory", "空间记忆")}</span><span className="text-[10px] text-muted-foreground">{memoryExists === null ? (memoryBusy ? localText("Loading", "读取中") : localText("Load failed", "读取失败")) : (currentLanguage() === 'en' ? `Entries: ${memoryEntries(memoryBase).length}` : `${memoryEntries(memoryBase).length} 条`)}</span><ChevronRight className="size-3 text-muted-foreground" /></button>
    <Dialog open={memoryOpen} onOpenChange={setMemoryOpen}><DialogContent className="flex max-h-[85dvh] flex-col gap-4 sm:max-w-[620px]"><DialogHeader><DialogTitle>{localText("Space memory", "空间记忆")}</DialogTitle><DialogDescription>{localText("Goals, agreements, and confirmed facts for this space.", "这个空间的目标、约定与已确认的事实。")}</DialogDescription></DialogHeader><div className="min-h-0 overflow-y-auto pr-1">      <div className="flex flex-col gap-2">
        {memoryBusy && !memoryContent ? <div className="flex min-h-[80px] items-center justify-center text-muted-foreground"><LoaderCircle className="spin size-4" /></div> : <>
          <MemoryEntries value={memoryContent} onChange={setMemoryContent} readOnly={!canManageMemory} disabled={memoryBusy} />
          <div className="flex flex-wrap items-center justify-between gap-2"><small className="text-[9px] text-muted-foreground">{memoryContent.length} {localText("characters ·", "字符 ·")} {room ? localText("Takes effect after group admin approval", "群管理员确认后生效") : localText("Applies to the next chat after saving", "保存后对下次会话生效")}</small><div className="flex items-center gap-1.5">{room && <Button data-testid="memory-generate" variant="outline" size="sm" disabled={memoryBusy || !canManageMemory} onClick={() => void generateMemoryProposal()}>{memoryGenerating ? <LoaderCircle className="spin" /> : <Sparkles />}{memoryGenerating ? localText("Summarizing group chat…", "正在整理群聊…") : localText("Draft from group chat", "从群聊生成")}</Button>}<Button size="sm" disabled={memoryBusy || memoryExists === null || !canManageMemory || memoryContent === memoryBase} onClick={() => void saveMemory()}>{memoryBusy && <LoaderCircle className="spin" />}{localText("Save memory", "保存记忆")}</Button></div></div>
        </>}
        {room && activeMemoryProposal && <div data-testid="memory-proposal" className="mt-2 rounded-xl border border-primary/20 bg-primary/[0.035] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2"><div><b className="text-[11px] font-[620]">{localText("Pending drafts", "待确认候选")}</b><p className="m-0 mt-0.5 text-[9px] text-muted-foreground">{memorySourceLabel(activeMemoryProposal)} · {activeMemoryProposal.created_by}</p></div><span className="rounded-md bg-amber-500/10 px-2 py-1 text-[9px] text-amber-700 dark:text-amber-400">{localText("Not saved yet", "尚未写入")}</span></div>
          <MemoryEntries value={proposalDraft} onChange={setProposalDraft} readOnly={!canManageMemory} disabled={memoryBusy} />
          <details className="mt-2 rounded-lg border border-border bg-background/60 p-2">
            <summary className="cursor-pointer text-[10px] font-[600] text-muted-foreground">{localText("Preview differences", "差异预览")}</summary>
            <div className="mt-2 max-h-[220px] overflow-auto rounded-md bg-secondary/60 py-1 font-mono text-[10px] leading-[1.55]">{memoryDiffLines(activeMemoryProposal.base_content, proposalDraft).map((line, index) => <div key={`${line.kind}-${index}`} className={cn('whitespace-pre-wrap px-2', line.kind === 'add' && 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300', line.kind === 'remove' && 'bg-destructive/10 text-destructive', line.kind === 'skip' && 'text-muted-foreground/60 italic')}><span className="mr-2 select-none opacity-60">{line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}</span>{line.text || ' '}</div>)}</div>
          </details>
          {activeMemoryProposal.source_messages.length > 0 && <details className="mt-2 rounded-lg border border-border bg-background/60 p-2"><summary className="cursor-pointer text-[10px] font-[600] text-muted-foreground">{localText("View", "查看")} {activeMemoryProposal.source_messages.length} {localText("source messages", "条来源消息")}</summary><div className="mt-2 flex max-h-[180px] flex-col gap-1.5 overflow-auto">{activeMemoryProposal.source_messages.map((message, index) => <div key={message.id || index} className="rounded-md bg-secondary/60 px-2 py-1.5 text-[10px] leading-relaxed"><b className="mr-1 font-[600]">{message.sender_id || message.user}</b>{message.text}</div>)}</div></details>}
          {canManageMemory && <div className="mt-2 flex justify-end gap-1.5"><Button variant="ghost" size="sm" disabled={memoryBusy} onClick={() => void rejectMemoryProposal()}>{localText("Reject", "拒绝")}</Button><Button data-testid="memory-apply" size="sm" disabled={memoryBusy || !proposalDraft.trim()} onClick={() => void applyMemoryProposal()}><Check />{localText("Confirm and save", "确认写入")}</Button></div>}
        </div>}
        {room && memoryProposals.some((proposal) => proposal.status !== 'draft' && proposal.status !== 'superseded') && <details className="mt-1 rounded-lg border border-border px-2.5 py-2"><summary className="cursor-pointer text-[10px] font-[600] text-muted-foreground">{localText("Version and review history", "版本与审核记录")}</summary><div className="mt-2 flex flex-col gap-1.5">{memoryProposals.filter((proposal) => proposal.status !== 'draft' && proposal.status !== 'superseded').slice(0, 8).map((proposal) => <div key={proposal.id} className="flex items-center justify-between gap-2 rounded-md bg-secondary/60 px-2 py-1.5 text-[9px]"><span className="truncate">{proposal.created_by} · {new Date(proposal.created_at).toLocaleString(currentLanguage())}</span><span className="flex shrink-0 items-center gap-1.5"><em className={cn('not-italic', proposal.status === 'applied' ? 'text-emerald-700 dark:text-emerald-400' : 'text-muted-foreground')}>{proposal.status === 'applied' ? localText("Saved", "已写入") : localText("Rejected", "已拒绝")}</em>{proposal.status === 'applied' && canManageMemory && <button type="button" disabled={memoryBusy} className="cursor-pointer rounded-md px-1.5 py-0.5 text-[9px] text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary disabled:opacity-50" onClick={() => void rollbackMemoryTo(proposal.id)}>{localText("Restore this version", "回滚到此版本")}</button>}</span></div>)}</div></details>}
      </div>
</div>{error && <p role="alert" className="text-xs text-destructive">{error}</p>}{notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}</DialogContent></Dialog>
  </section>
}

function WorkDrawer({ selectedWorkId, detailRequest, surface, approvalPanel, expanded, onJumpToMessage, discussionDraft, onDiscussionDraftChange, onReferenceFile, subject, detail, tab, setTab, onClose, people, memberAgents, joinedAgentIds, agentGrants, onToggleMember, onRemoveHuman, onAdjustAssets, onOpenMember, onSelectWork, onCreateWork, username, onRefresh, onAssistantSession, onAssistantTeam, filesRevision = 0 }: { selectedWorkId?: string; detailRequest?: { workId: string; tab: 'progress' | 'discussion' | 'results'; key: string }; surface: 'workbench' | 'sidebar'; approvalPanel: ReactNode; expanded: boolean; onJumpToMessage: (id: string) => void; discussionDraft: string; onDiscussionDraftChange: (value: string) => void; onReferenceFile: (file: ConversationFileReference) => void; subject: Subject; detail: DetailState; tab: string; setTab: (tab: string) => void; onClose: () => void; people: Subject[]; memberAgents: Subject[]; joinedAgentIds: string[]; agentGrants: Record<string, { skills: string[]; memory: string[] }>; onToggleMember: (person: Subject) => void; onRemoveHuman: (userId: string) => void; onAdjustAssets: (person: Subject) => void; onOpenMember: (person: Subject) => void; onSelectWork: (workItemId: string | null) => void; onCreateWork: () => void; username: string; onRefresh: () => void; onAssistantSession: (session: AgentSession, prompt?: string) => void; onAssistantTeam: (link: WorkAssistantDelegation) => Promise<void>; filesRevision?: number }) {
  const tr = useMessages()
  tab = ['capabilities', 'members'].includes(tab) ? 'details' : tab
  if (detail.roomId !== subject.room?.id) detail = { ...emptyDetail, loading: true }
  const [workDetailTab, setWorkDetailTab] = useState<'progress' | 'results' | 'discussion'>('progress')
  useEffect(() => {
    if (detailRequest && detailRequest.workId === subject.workItem?.id) setWorkDetailTab(detailRequest.tab)
  }, [detailRequest, subject.workItem?.id])
  const [memberPickerOpen, setMemberPickerOpen] = useState(false)
  const [memberQuery, setMemberQuery] = useState(''), [memberKind, setMemberKind] = useState<'human' | 'agent'>('human')
  const [selectedMember, setSelectedMember] = useState<{ subject: Pick<Subject, 'id' | 'kind' | 'name' | 'avatar' | 'accent' | 'avatarDataUrl'>; role: string } | null>(null)
  useEffect(() => { setSelectedMember(null); setMemberPickerOpen(false) }, [subject.room?.id])
  const [flowOpen, setFlowOpen] = useState(false)
  const [delivery, setDelivery] = useState<{ taskId: string; stationName: string;version?:number;schema?:import('./api').PipelineFormField[] } | null>(null)
  const [deliveryNote, setDeliveryNote] = useState('')
  const [deliveryFiles, setDeliveryFiles] = useState<File[]>([])
  const [deliveryForm,setDeliveryForm]=useState<Record<string,string>>({}),[deliveryPaths,setDeliveryPaths]=useState<string[]>([])
  const [delivering, setDelivering] = useState(false)
  const [deliveryError, setDeliveryError] = useState('')
  const [confirmingDelivery, setConfirmingDelivery] = useState(false)
  const [revisionTask, setRevisionTask] = useState<string | null>(null)
  const [revisionReason, setRevisionReason] = useState('')
  const requestRevision = async () => {
    if (!revisionTask || !revisionReason.trim() || confirmingDelivery) return
    setConfirmingDelivery(true); setDeliveryError('')
    try { const task=detail.run?.tasks.find(task=>task.id===revisionTask);await api.rejectTask(revisionTask, revisionReason.trim(),task?.storage_backend==='postgres'?task.version:undefined); setRevisionTask(null); setRevisionReason(''); onRefresh() }
    catch (reason) { setDeliveryError(errorText(reason)) }
    finally { setConfirmingDelivery(false) }
  }
  const stations = detail.run?.snapshot.stations.filter((station) => !['start', 'end', 'parallel_gateway', 'exclusive_gateway'].includes(station.type || '')) || []
  const stateFor = (stationId: string) => detail.runtime?.nodes.find((node) => node.station_id === stationId)?.state || 'queued'
  const taskFor = (stationId: string) => [...(detail.run?.tasks || [])].filter((task) => task.station_id === stationId).sort((a, b) => b.round - a.round)[0]
  const confirmDelivery = async (taskId: string) => {
    if (confirmingDelivery) return
    setConfirmingDelivery(true); setDeliveryError('')
    try { const task=detail.run?.tasks.find(task=>task.id===taskId);await api.acknowledgeTask(taskId,task?.storage_backend==='postgres'?task.version:undefined); onRefresh() }
    catch (reason) { setDeliveryError(errorText(reason)) }
    finally { setConfirmingDelivery(false) }
  }
  const deliver = async () => {
    if (!delivery || delivering) return
    setDelivering(true); setDeliveryError('')
    try {
      const result = await submitTaskDelivery(delivery.taskId, { message: deliveryNote, files: deliveryFiles,...(delivery.version!==undefined?{version:delivery.version,form_data:deliveryForm,file_paths:deliveryPaths}:{}) })
      if (result.publication_errors?.length) setDeliveryError(tr('uiSubmittedSomeGroupFilesHaveNotSynced'))
      // Self-created work closes in one step when the creator is delivering;
      // work assigned to someone else waits for the creator's review instead.
      if (delivery.version===undefined&&subject.workItem?.source === 'self_created' && subject.workItem.creator === username) await api.acknowledgeTask(delivery.taskId).catch(() => undefined)
      setDelivery(null); setDeliveryNote(''); setDeliveryFiles([])
      onRefresh()
    } catch (reason) { setDeliveryError(errorText(reason)) }
    finally { setDelivering(false) }
  }
  const workJobs = detail.roomJobs.filter(job => subject.room!.work_items.some(work => jobsForWork(work, detail.workActivity, [job]).length > 0))
  const currentTask = detail.run?.tasks.find(task => task.id === subject.workItem?.active_task_id) || [...(detail.run?.tasks || [])].sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))[0]
  const currentWorkState = currentTask ? roomWorkState(currentTask, workJobs, tr) : null
  const pendingAssignedWork = currentTask?.status === 'pending' && currentTask.to_agent && currentTask.to_user === username && !workJobs.some(job => job.task_id === currentTask.id)
  const [startingWork, setStartingWork] = useState(false)
  const startAssignedWork = async () => {
    if (!subject.room || !subject.workItem || startingWork) return
    setStartingWork(true); setDeliveryError('')
    try { await api.executeRoomWork(subject.room.id, subject.workItem.id); onRefresh() }
    catch (reason) { setDeliveryError(errorText(reason)) }
    finally { setStartingWork(false) }
  }
  const memberSubjectId = (userId: string) => `human:${directoryId(userId, resourceOrganization(subject.room!.id))}`
  const messageTarget = people.find(person => person.id === selectedMember?.subject.id)
  const selectedPerson = memberAgents.find(person => person.id === selectedMember?.subject.id) || messageTarget
  const selectedAgent = selectedPerson?.agent
  const canManageMembers = subject.room?.my_role === 'owner' || subject.room?.my_role === 'admin' || subject.room?.my_role === 'manager'
  const isAgentTeam = subject.room?.conversation_kind === 'agent_team'
  const teamMembership = useAgentTeamMembership(subject.room!, onRefresh)
  const teamSettingsRef = useRef<AgentTeamsHandle>(null)
  const teamRunning = detail.roomJobs.some(isLiveRoomJob)
  const teamMemberHint = teamRunning ? tr('uiWaitForTheTeamToFinishOr') : joinedAgentIds.length >= 8 ? tr('uiATeamCanHaveUpTo8') : ''
  const selectedHuman = selectedMember?.subject.kind === 'human' ? detail.members.find(member => memberSubjectId(member.user_id) === selectedMember.subject.id) : undefined
  const canRemoveSelected = selectedAgent
    ? canManageMembers || (!isAgentTeam && selectedAgent.createdBy === username)
    : !isAgentTeam && canManageMembers && selectedHuman && selectedHuman.role !== 'owner' && selectedHuman.username !== username
  const teamRemoveHint = isAgentTeam ? teamRunning ? tr('uiWaitForTheTeamToFinishOr') : selectedAgent?.id === subject.room?.steward_agent_id ? tr('uiChooseANewCoordinatorInTeamSettings') : joinedAgentIds.length <= 2 ? tr('uiKeepAtLeast2AgentsOnThe') : '' : ''
  const inviteCandidates = people.filter(person => person.kind === memberKind && (person.agent ? !joinedAgentIds.includes(person.agent.id) && !memberAgents.some(m => m.agent?.sourceAgentId === person.agent!.id) : person.member && !detail.members.some(member => member.user_id === directoryEntry(person.member!.user_id).id))).filter(person => !memberQuery.trim() || `${person.name} ${person.mentionName || ''}`.toLocaleLowerCase().includes(memberQuery.trim().toLocaleLowerCase()))
  const completed = stations.filter((station) => ['completed', 'acknowledged'].includes(stateFor(station.id))).length
  const items = workbenchItems(subject.room!.work_items, detail.workActivity, detail.roomJobs, username, tr)
  const selectedSummary = items.find(item => item.work.id === subject.workItem?.id)
  const selectedJobs = subject.workItem ? jobsForWork(subject.workItem, detail.workActivity, detail.roomJobs) : workJobs
  const workDetailLoading = Boolean(subject.workItem && detail.selectedWorkId !== subject.workItem.id)
  useEffect(() => { setWorkDetailTab('progress'); setFlowOpen(false); setDelivery(null); setDeliveryError('') }, [subject.workItem?.id])
  const renderContent = (tab:string) => tab === 'work' && subject.room?.execution_capabilities?.workflows ? <>
    {approvalPanel}<RoomWorkflows key={'workflows:'+subject.room.id} room={subject.room} people={memberAgents} onCreate={onCreateWork} username={username} onAssistant={onAssistantSession} onAssistantTeam={onAssistantTeam} expanded={expanded} selectedWorkId={selectedWorkId} detailRequest={detailRequest} onSelect={onSelectWork} discussionDraft={discussionDraft} onDiscussionDraftChange={onDiscussionDraftChange}/>
  </> : <>
    {approvalPanel}
    <div className={cn('flex min-h-0 flex-1', expanded && tab === 'work' && 'gap-0')}>
      {expanded && tab === 'work' && items.length > 0 && <nav aria-label={tr('uiSwitchTasks')} className="workbench-work-list w-[220px] shrink-0 overflow-y-auto border-r border-border p-4"><RoomWorkOverview compact items={items} selectedId={subject.workItem?.id} onSelect={onSelectWork} onCreate={onCreateWork} /><Button variant="ghost" size="sm" className="mt-4 w-full" onClick={() => onSelectWork(null)}>{tr('uiAllTasks')}</Button></nav>}
    <div className={cn('min-h-0 min-w-0 flex-1 overflow-y-auto p-4', expanded && 'px-6 py-5')}>
      {detail.loadError && <div role="alert" className="mb-3 rounded-lg bg-destructive/10 p-3 text-xs text-destructive">{detail.loadError}<Button size="sm" variant="ghost" onClick={onRefresh}>{tr('uiReload')}</Button></div>}
      {!detail.loadError && (detail.loading || (tab === 'work' && workDetailLoading)) && <div className="flex min-h-[220px] items-center justify-center gap-2 text-[13px] text-muted-foreground"><LoaderCircle className="spin size-[17px]" />{tr('uiSyncingWorkspace')}</div>}
      {!detail.loading && !workDetailLoading && tab === 'work' && (subject.workItem ? <>
        <Button variant="ghost" size="sm" className="mb-3 -ml-2 text-muted-foreground" onClick={() => onSelectWork(null)}><ArrowLeft />{tr('uiAllTasks')}</Button>
        <section className="rounded-xl border border-primary/15 bg-gradient-to-br from-primary/10 to-card/95 p-4 dark:from-primary/15"><div className="flex items-start justify-between"><div className="flex flex-col"><span className="text-[13px] font-[650]">{subject.workItem?.title || subject.name}</span><strong className="mt-[5px] w-max rounded-[5px] bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-400">{selectedSummary?.label || currentWorkState?.label || tr('uiSyncPending')}</strong></div><b className="text-[21px] font-[650] text-primary">{stations.length ? `${completed}/${stations.length}` : '—'}</b></div><div className="mt-3 h-[5px] overflow-hidden rounded-[3px] bg-foreground/10"><span className="block h-full rounded-[inherit] bg-gradient-to-r from-primary/70 to-primary" style={{ width: `${stations.length ? Math.round(completed / stations.length * 100) : 0}%` }} /></div><p className="my-[11px] text-[11px] leading-normal text-muted-foreground">{subject.workItem?.description || tr('uiProgressUpdatesAsTheWorkflowRuns')}</p></section>
        {detail.run?.tasks.some(task => task.status === 'submitted' && (task.can_review ?? subject.workItem?.creator === username)) && !selectedSummary?.finished && subject.workItem?.run_status !== 'paused' && <div className="mt-3 rounded-xl border border-amber-500/20 bg-amber-500/5 p-3"><p className="mb-2 text-xs">{tr('uiDeliveredAndAwaitingYourReview')}</p><div className="flex flex-wrap gap-2"><Button size="sm" variant="secondary" onClick={() => setWorkDetailTab('results')}>{tr('uiPreviewResults')}</Button><Button size="sm" disabled={confirmingDelivery} onClick={() => { const task = detail.run?.tasks.find(task => task.status === 'submitted' && (task.can_review ?? subject.workItem?.creator === username)); if (task) void confirmDelivery(task.id) }}>{tr('uiConfirmCompletion')}</Button><Button size="sm" variant="ghost" onClick={() => { const task = detail.run?.tasks.find(task => task.status === 'submitted' && (task.can_review ?? subject.workItem?.creator === username)); if (task) { setRevisionTask(task.id); setRevisionReason(''); setDeliveryError('') } }}>{tr('uiRequestChanges')}</Button></div></div>}
        {revisionTask && <section aria-label={tr('uiRequestChanges')} className="mt-3 space-y-2 rounded-xl border p-3"><p className="text-xs">{tr('uiDescribeTheChangesTheOriginalAssigneeWill')}</p><textarea aria-label={tr('uiRequestedChanges')} value={revisionReason} onChange={event => setRevisionReason(event.target.value)} className="ui-field w-full" /><Button size="sm" disabled={confirmingDelivery || !revisionReason.trim()} onClick={() => void requestRevision()}>{tr('uiSendBackForRevision')}</Button><Button size="sm" variant="ghost" disabled={confirmingDelivery} onClick={() => setRevisionTask(null)}>{tr('uiCancel')}</Button>{deliveryError && <p role="alert">{deliveryError}</p>}</section>}
        <div className="mt-4 flex gap-4 border-b border-border" role="group" aria-label={tr('uiTaskDetails')}>{([['progress',tr('uiProgressAndAssignments')],['results',tr('uiResults')],['discussion',tr('uiDiscussion')]] as const).map(([id,label]) => <button type="button" key={id} aria-pressed={workDetailTab === id} className={cn('border-b-2 py-2 text-xs', workDetailTab === id ? 'border-primary text-primary' : 'border-transparent text-muted-foreground')} onClick={() => setWorkDetailTab(id)}>{label}{id === 'results' && detail.artifacts.length > 0 && ` · ${detail.artifacts.length}`}</button>)}</div>
        {workDetailTab === 'progress' && <>
        {subject.room && detail.run?.tasks.filter(task => task.storage_backend==='postgres'?task.can_submit&&task.version!==undefined:task.to_user === username && !task.to_agent && ['running', 'claimed'].includes(task.status)).map(task => <WorkAssistantPicker key={task.id} workId={subject.workItem!.id} taskId={task.id} nodeVersion={task.storage_backend==='postgres'?task.version:undefined} roomId={subject.room!.id} workspaceId={subject.room!.workspace_id} username={username} onOpen={onAssistantSession} onOpenTeam={onAssistantTeam} />)}
        {currentWorkState?.description && <p role="status" className="mt-3 text-xs leading-relaxed text-muted-foreground">{currentWorkState.description}</p>}
        {pendingAssignedWork && <Button data-testid="start-room-work" className="mt-3 w-full" size="sm" disabled={startingWork} onClick={() => void startAssignedWork()}>{startingWork && <LoaderCircle className="animate-spin" />}{tr('uiStart')}</Button>}
        <section className="mt-[19px]"><div className="flex h-[29px] items-center justify-between"><h3 className="m-0 text-xs font-[630]">{tr('uiExecutionPath')}</h3><button type="button" className="flex cursor-pointer items-center gap-1 bg-transparent text-[10px] text-primary disabled:cursor-default disabled:opacity-50 [&_svg]:size-3" onClick={() => setFlowOpen(true)} disabled={!detail.run}><Workflow />{tr('uiFullWorkflow')}</button></div><div className="pt-[3px]">{stations.length ? stations.map((station) => { const state = stateFor(station.id); const task = taskFor(station.id); const done = ['completed', 'acknowledged'].includes(state); const running = ['running', 'active', 'claimed'].includes(state); const waiting = ['waiting', 'review', 'submitted'].includes(state); const canDeliver = Boolean(task && (task.storage_backend==='postgres'?task.can_submit:station.type !== 'agent_task' && ['running', 'claimed', 'pending'].includes(task.status) && task.to_user === username)); const canConfirm = Boolean(task && task.status === 'submitted' && !selectedSummary?.finished && subject.workItem?.run_status !== 'paused' && (task.can_review ?? subject.workItem?.creator === username)); return <div className="flow-step flex min-h-[49px] items-start gap-[9px] py-[7px]" key={station.id}><span className={cn('flow-line relative z-[1] grid size-[21px] shrink-0 place-items-center rounded-full [&_svg]:size-[11px]', done ? 'bg-emerald-600 text-white' : running ? 'bg-primary/15 text-primary' : waiting ? 'border border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400' : 'bg-accent text-muted-foreground')}>{done ? <Check /> : running ? <span className="size-[7px] animate-pulse rounded-full bg-primary ring-4 ring-primary/10" /> : <Circle />}</span><div className="flex flex-col pt-px"><strong className="text-[11px] font-[580] text-foreground">{station.name}</strong><small className="mt-[3px] text-[10px] text-muted-foreground">{memberAgents.find(member => member.agent?.id === station.actor_agent)?.name || station.actor_user || tr('uiAgent')} · {task ? roomWorkState(task, workJobs, tr).label : tr('uiWaitingToStart')}</small></div>{(waiting || canDeliver) && <span className="ml-auto flex shrink-0 items-center gap-1.5 pt-[2px]">{waiting && !canConfirm && <span className="rounded-[5px] bg-amber-500/10 px-1.5 py-[3px] text-[9px] text-amber-600 dark:text-amber-400">{tr('uiActionRequired')}</span>}{canDeliver && <button type="button" className="flex cursor-pointer items-center gap-1 rounded-[7px] bg-primary/10 px-2 py-1 text-[10px] text-primary transition-colors hover:bg-primary/15 [&_svg]:size-3" onClick={() => { setDeliveryError(''); setDeliveryNote(''); setDeliveryFiles([]); setDeliveryForm({}); setDeliveryPaths([]); setDelivery({ taskId: task!.id, stationName: station.name,...(task!.storage_backend==='postgres'?{version:task!.version,schema:station.form_schema}: {}) }) }}><Check />{tr('uiCompleteTask')}</button>}{canConfirm && <button type="button" className="flex cursor-pointer items-center gap-1 rounded-[7px] bg-emerald-600/10 px-2 py-1 text-[10px] text-emerald-700 transition-colors hover:bg-emerald-600/15 dark:text-emerald-400 [&_svg]:size-3" disabled={confirmingDelivery} onClick={() => void confirmDelivery(task!.id)}><BadgeCheck />{confirmingDelivery ? tr('uiConfirming') : tr('uiConfirmCompletion')}</button>}</span>}</div> }) : <div className="px-2 py-6 text-center text-[11px] text-muted-foreground">{tr('uiThisTaskHasNoWorkflowStepsYet')}</div>}</div></section>
        </>}
        {workDetailTab === 'results' && (subject.workItem.storage_backend==='postgres'?<section className="space-y-3 py-4" aria-label={tr('uiTaskResults')}>
          {detail.run?.tasks.filter(task=>task.message||task.files?.length).map(task=><article key={task.id} className="space-y-2 rounded border border-border p-3 text-xs">
            <strong>{task.station_name} · {tr('uiRoundNumber', {round: task.round})}</strong><p className="whitespace-pre-wrap break-words">{task.message}</p>
            <WorkflowDeliveryLinks work={subject.workItem!.id} files={task.files??[]}/></article>)}
          <WorkChangeSets key={subject.workItem.id} work={subject.workItem.id} run={subject.workItem.process_run_id} files={detail.run?.tasks.flatMap(task=>(task.files??[]).map(file=>({...file,source:`${task.station_name} · ${tr('uiRoundNumber', {round: task.round})}`})))??[]}/>
        </section>:<WorkArtifacts key={subject.workItem.id} items={detail.artifacts} roomId={subject.room!.id} onChanged={onRefresh} />)}
        {workDetailTab === 'discussion' && subject.workItem.process_run_id && <WorkDiscussion key={subject.workItem.process_run_id} runId={subject.workItem.process_run_id} title={subject.workItem.title} revision={String(detail.refreshedAt || 0)} draft={discussionDraft} onDraftChange={onDiscussionDraftChange} />}
        {deliveryError && <p role="alert" className="mt-3 text-xs text-destructive">{deliveryError}</p>}
      </> : <RoomWorkOverview items={items} onSelect={onSelectWork} onCreate={onCreateWork} />)}
      {!detail.loading && !workDetailLoading && tab === 'work' && subject.workItem && <RoomJobActivity conversationIds={new Set(detail.messages.flatMap(message => message.id ? [message.id] : []))} jobs={selectedJobs} works={subject.room!.work_items} activities={detail.workActivity} messages={detail.roomMessages} onSelectWork={onSelectWork} onJumpToMessage={onJumpToMessage} onRefresh={onRefresh} />}
      {!detail.loading && tab === 'files' && subject.room && <RoomWorkspaceFiles onReferenceFile={onReferenceFile} subject={subject} agents={memberAgents.filter((agent) => agent.agent && joinedAgentIds.includes(agent.agent.id))} artifacts={detail.artifacts} onChanged={onRefresh} revision={filesRevision} />}
      {!detail.loading && tab === 'details' && <section data-testid="room-members" className="mb-4">
        <div className="flex min-h-8 items-center justify-between"><div className="flex items-center gap-[7px]"><h3 className="m-0 text-xs font-[630]">{isAgentTeam ? tr('uiTeamMembers') : tr('uiGroupMembers')}</h3><span className="grid size-[19px] place-items-center rounded-[6px] bg-accent text-[10px] text-muted-foreground">{isAgentTeam ? joinedAgentIds.length : detail.members.length + joinedAgentIds.length}</span></div>{isAgentTeam && canManageMembers && <Button size="sm" variant="ghost" disabled={teamRunning || teamMembership.busy} onClick={() => teamSettingsRef.current?.edit(subject.room!)}>{tr('uiTeamSettings')}</Button>}</div>

        <div className="grid max-h-[244px] grid-cols-4 gap-1.5 overflow-y-auto pt-2">
          {detail.members.map(member => <button type="button" key={member.user_id} aria-label={`${tr('uiViewMember')}${member.username}`} className="flex min-w-0 flex-col items-center gap-1.5 rounded-xl px-1 py-2 text-center transition-colors hover:bg-secondary/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setSelectedMember({ subject: { id: memberSubjectId(member.user_id), kind: 'human', name: member.username, avatar: avatarText(member.username), avatarDataUrl: member.avatar_data_url, accent: accentFor(member.user_id) }, role: member.role === 'owner' ? tr('uiGroupOwner') : ['admin','manager'].includes(member.role) ? tr('uiAdmin') : member.role === 'viewer' ? tr('uiReadOnlyMember') : tr('uiGroupMembers') })}><Avatar small subject={{ id: member.user_id, kind: 'human', avatar: avatarText(member.username), avatarDataUrl: member.avatar_data_url, accent: accentFor(member.user_id) }} /><span className="w-full truncate text-[11px]" title={member.username}>{member.username}</span></button>)}
          {memberAgents.filter(agent => agent.agent && joinedAgentIds.includes(agent.agent.id)).map(agent => <button type="button" key={agent.id} aria-label={`${tr('uiViewMember')}${agent.name}`} className="flex min-w-0 flex-col items-center gap-1.5 rounded-xl px-1 py-2 text-center transition-colors hover:bg-secondary/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setSelectedMember({ subject: agent, role: localText("Agent", "智能体") })}><Avatar small subject={agent} /><span className="w-full truncate text-[11px]" title={agent.name}>{agent.name}</span></button>)}
          {(!isAgentTeam || canManageMembers) && <button type="button" aria-label={isAgentTeam ? tr('uiAddTeamMembers') : tr('uiAddGroupMembers')} title={isAgentTeam ? teamMemberHint || tr('uiAddTeamMembers') : tr('uiAddGroupMembers')} disabled={isAgentTeam && (Boolean(teamMemberHint) || teamMembership.busy)} className="flex min-w-0 flex-col items-center gap-1.5 rounded-xl px-1 py-2 text-muted-foreground transition-colors hover:bg-secondary/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50" onClick={() => { setMemberQuery(''); setMemberKind(isAgentTeam ? 'agent' : 'human'); setMemberPickerOpen(true) }}><span className="grid size-[37px] place-items-center rounded-[10px] border border-dashed border-border"><Plus className="size-5" /></span><span className="text-[11px]">{tr('uiAdd')}</span></button>}
        </div>
        {isAgentTeam && teamMemberHint && <p className="mt-2 text-[11px] text-muted-foreground">{teamMemberHint}</p>}
        {isAgentTeam && teamMembership.error && <p role="alert" className="mt-2 text-xs text-destructive">{teamMembership.error}</p>}
      </section>}
      {!detail.loading && tab === 'details' && !isAgentTeam && subject.room?.space_mode === 'dedicated' && <div className="mb-4"><RoomInvitationPanel key={subject.room.id} roomId={subject.room.id} /></div>}
      {!detail.loading && tab === 'details' && deliveryError && <p role="alert" className="mb-3 text-xs text-destructive">{deliveryError}</p>}
      {!detail.loading && tab === 'details' && subject.room && <div className="mb-4 rounded-xl border border-border px-3 py-2">{subject.room.execution_capabilities?.cloud_tasks ? <span className="flex items-center gap-2 text-sm"><FolderOpen className="size-4 text-muted-foreground" />{subject.room.workspace_name || subject.name}</span> : <RoomWorkspaceSwitcher id={subject.room.id} workspaceId={subject.room.workspace_id} fallback={`${subject.name}${tr('uiDefaultWorkspace')}`} busy={detail.roomJobs.some(isLiveRoomJob)} onChanged={onRefresh} />}</div>}
      {!detail.loading && tab === 'details' && subject.room && <details className="mb-3 rounded-xl border border-border px-3 py-2" open><summary className="cursor-pointer py-1 text-xs font-medium">{tr('uiWorkspaceSettings')}</summary><div className="pt-2"><CapabilitiesTab key={subject.room.workspace_id} workspaceId={subject.room.workspace_id} title={tr('uiGroupCapabilities')} agents={memberAgents.filter((agent) => agent.agent && joinedAgentIds.includes(agent.agent.id))} room={subject.room} onChanged={onRefresh} /></div></details>}
    </div></div>{flowOpen && detail.run && <TeamFlowModal run={detail.run} runtime={detail.runtime} agents={memberAgents} onClose={() => setFlowOpen(false)} />}
    {!detail.loading && tab === 'details' && subject.room?.my_role === 'owner' && <div className="shrink-0 border-t border-border px-3.5 py-2"><Button variant="ghost" size="sm" className="w-full text-muted-foreground hover:bg-destructive/10 hover:text-destructive" onClick={() => void (async () => { try { await api.archiveRoom(subject.room!.id,subject.room!.version); onClose(); onRefresh() } catch (reason) { setDeliveryError(errorText(reason)) } })()}><Archive />{tr('uiArchiveGroup')}</Button></div>}
  </>
  return <aside data-testid={surface === 'workbench' ? 'room-workbench' : 'conversation-sidebar'} data-expanded={expanded} aria-label={surface === 'workbench' ? tr('uiGroupWorkbench') : tr('uiConversationDetails')} className={cn('room-workbench flex min-h-0 flex-col bg-card', surface === 'workbench' ? 'min-w-0 flex-1' : 'conversation-sidebar w-[560px] shrink-0 border-l border-border')}>
    {surface === 'sidebar' && <>
      <header className="flex h-[54px] shrink-0 items-center justify-between gap-2 border-b border-border px-4"><h2 className="truncate text-sm font-semibold">{subject.name}</h2><Button variant="ghost" size="icon-sm" onClick={onClose} data-close-details aria-label={tr('uiCloseDetails')}><X /></Button></header>

    </>}
    {surface === 'sidebar' ? <SidePanelWorkspace renderBuiltin={kind => renderContent(kind)} /> : renderContent(tab)}
    {isAgentTeam && <><AgentTeamMemberPicker open={memberPickerOpen} onOpenChange={setMemberPickerOpen} agents={people.flatMap(person => person.agent ? [person.agent] : [])} memberIds={joinedAgentIds} busy={teamMembership.busy} disabled={teamRunning} error={teamMembership.error} cloud={Boolean(subject.room?.execution_capabilities?.cloud_tasks)} onAdd={(id,authorize)=>teamMembership.change(id, 'add',authorize)} /><AgentTeams createRef={teamSettingsRef} agents={people.flatMap(person => person.agent ? [person.agent] : [])} rooms={[]} onChanged={async () => { onRefresh() }} onOpen={() => onRefresh()} /></>}
    <Dialog open={memberPickerOpen && !isAgentTeam} onOpenChange={setMemberPickerOpen}><DialogContent className="gap-4 sm:max-w-[420px]"><DialogHeader><DialogTitle>{tr('uiAddGroupMembers')}</DialogTitle><DialogDescription>{tr('uiChoosePeopleOrAgentsToAdd')}</DialogDescription></DialogHeader>
      <div className="relative"><Search className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" /><Input autoFocus aria-label={tr('uiSearchGroupMembers')} className="pl-9" placeholder={tr('uiSearchByName')} value={memberQuery} onChange={event => setMemberQuery(event.target.value)} /></div>
      <div className="grid grid-cols-2 gap-1 rounded-lg bg-secondary p-1" role="group" aria-label={tr('uiMemberType')}>{([['human',tr('uiColleague')],['agent',tr('uiAgent')]] as const).map(([kind,label]) => <button type="button" key={kind} aria-pressed={memberKind === kind} className={cn('rounded-md py-1.5 text-xs transition-colors',memberKind === kind ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')} onClick={() => setMemberKind(kind)}>{label}</button>)}</div>
      <div className="h-[min(320px,45dvh)] overflow-y-auto" data-testid="invite-member-list">{inviteCandidates.length ? inviteCandidates.map(person => <button type="button" key={person.id} className="flex w-full items-center gap-3 rounded-lg p-2.5 text-left transition-colors hover:bg-secondary" onClick={() => { setMemberPickerOpen(false); onToggleMember(person) }}><Avatar subject={person} small /><span className="min-w-0 flex-1"><strong className="block truncate text-xs font-medium">{person.name}</strong><small className="mt-0.5 block truncate text-[10px] text-muted-foreground">{person.agent ? tr('uiAgent') : tr('uiColleague')}</small></span><Plus className="size-4 shrink-0 text-muted-foreground" /></button>) : <div className="grid h-full place-items-center text-xs text-muted-foreground">{memberQuery.trim() ? tr('uiNoMatchingMembers') : memberKind === 'human' ? tr('uiNoColleaguesAvailableToAdd') : tr('uiNoAgentsAvailableToAdd')}</div>}</div>
    </DialogContent></Dialog>
    <Dialog open={Boolean(selectedMember)} onOpenChange={open => { if (!open) setSelectedMember(null) }}><DialogContent className={selectedAgent ? 'max-h-[85dvh] overflow-y-auto sm:max-w-[520px]' : 'sm:max-w-[420px]'}>
      {selectedMember && <><DialogHeader><DialogTitle>{tr('uiMemberProfile')}</DialogTitle><DialogDescription>{selectedMember.subject.kind === 'agent' ? tr('agent') : selectedMember.role}</DialogDescription></DialogHeader>
      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex min-w-0 items-center gap-3"><Avatar subject={selectedMember.subject} /><div className="min-w-0"><strong className="block truncate text-sm font-semibold text-foreground">{selectedMember.subject.name}</strong>{selectedMember.subject.name === username && selectedMember.subject.kind === 'human' ? <span className="text-xs text-muted-foreground">{tr('uiThisIsYou')}</span> : !messageTarget ? <span className="text-xs text-muted-foreground">{selectedMember.subject.kind === 'human' ? tr('uiThisColleagueIsNotInYourContacts') : tr('uiThisAgentWorksOnlyInTheGroup')}</span> : null}</div></div>
        {messageTarget && !(selectedMember.subject.name === username && selectedMember.subject.kind === 'human') && <Button size="sm" className="shrink-0" onClick={() => { setSelectedMember(null); onOpenMember(messageTarget) }}><MessageCircleMore />{tr('uiMessage')}</Button>}
      </div>
      {selectedAgent && <div className="space-y-3 border-t border-border pt-3.5">
        <div className="divide-y divide-border/70 rounded-xl border border-border bg-muted/25 text-xs">
          <div className="flex items-center justify-between gap-3 px-3.5 py-2.5"><span className="text-muted-foreground">{tr('uiOwnerWorkDrawer')}</span><span className="font-medium text-foreground">{selectedAgent.createdBy ? `${selectedAgent.createdBy}${selectedAgent.createdBy === username ? tr('uiYou') : ''}` : tr('uiNotSet')}</span></div>
          {!subject.room?.execution_capabilities?.cloud_tasks && <>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5"><span className="text-muted-foreground">{tr('uiExecutionEnvironment')}</span><span className="text-right font-medium text-foreground">{selectedAgent.roomExecution?.location || tr('uiLoading')}</span></div>
            {selectedAgent.roomExecution && <div className="flex items-center justify-between gap-3 px-3.5 py-2.5"><span className="text-muted-foreground">{tr('uiStatus')}</span><span className="font-medium text-foreground">{{online:tr('uiOnline'),offline:tr('uiDeviceOffline'),working:tr('uiWorking'),unavailable:tr('uiOwnerMustRenewAccess'),configured:tr('uiCloudConfigured'),unconfigured:tr('uiAskTheOwnerToConfigureExecution')}[selectedAgent.roomExecution.state]}</span></div>}
          </>}
          <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
            <div className="min-w-0"><span className="text-muted-foreground">{tr('uiSharedCapabilities')}</span><span className="ml-2 font-medium text-foreground">{agentGrants[selectedAgent.id]?.skills.length || 0} {tr('uiSkillsMemory')}{agentGrants[selectedAgent.id]?.memory ? tr('uiOn') : tr('uiOff')}</span></div>
            {selectedAgent.createdBy === username && !selectedAgent.sourceAgentId && (canManageMembers || subject.room?.my_role === 'member') && <Button size="sm" variant="outline" className="h-7 shrink-0 px-2.5 text-xs" onClick={() => { if (selectedPerson) { setSelectedMember(null); onAdjustAssets(selectedPerson) } }}>{tr('uiEditSharedCapabilities')}</Button>}
          </div>
        </div>
        {subject.room?.execution_capabilities?.cloud_tasks && <RoomAgentExecutionSettings key={selectedAgent.id} roomId={subject.room.id} agentId={selectedAgent.id} onChanged={onRefresh} />}
        {!subject.room?.execution_capabilities?.cloud_tasks && window.synbeatDesktop && selectedAgent.createdBy === username && isTeamRuntime(selectedAgent.harnessKind) && <GroupExecutionControl roomId={subject.room!.id} agentId={selectedAgent.id} name={`${subject.name} · ${selectedAgent.name}`} execution={selectedAgent.roomExecution} onChanged={onRefresh} />}
      </div>}
      {canRemoveSelected && <div className="flex items-center justify-between gap-3 border-t border-border/70 pt-2">
        <span className="text-[11px] text-muted-foreground">{isAgentTeam && teamRemoveHint ? teamRemoveHint : ''}</span>
        <button type="button" disabled={isAgentTeam && (Boolean(teamRemoveHint) || teamMembership.busy)} className="shrink-0 rounded-lg px-3 py-1.5 text-xs text-destructive hover:bg-destructive/10 disabled:cursor-default disabled:opacity-50" onClick={() => { if (selectedHuman) { setSelectedMember(null); onRemoveHuman(selectedHuman.user_id) } else if (isAgentTeam && selectedAgent) { void teamMembership.change(selectedAgent.id, 'remove').then(saved => { if (saved) setSelectedMember(null) }) } else if (selectedPerson) { setSelectedMember(null); onToggleMember(selectedPerson) } }}>{isAgentTeam ? tr('uiRemoveFromTeam') : tr('uiRemoveFromGroup')}</button>
      </div>}{isAgentTeam && teamMembership.error && <p role="alert" className="text-xs text-destructive">{teamMembership.error}</p>}</>}
    </DialogContent></Dialog>
    {delivery && <Dialog open onOpenChange={(open) => { if (!open && !delivering) setDelivery(null) }}>
      <DialogContent className="flex max-h-[85dvh] flex-col gap-4 overflow-y-auto sm:max-w-[520px]" onOpenAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader><DialogTitle>{tr('uiCompleteDelivery', {name: delivery.stationName})}</DialogTitle><DialogDescription>{delivery.version!==undefined?tr('uiFillOutTheFormAndDescribeYour'):tr('uiDescribeYourWorkAndAttachFilesOr')}</DialogDescription></DialogHeader>
        <div className="flex flex-col gap-1.5"><Label htmlFor="delivery-note">{tr('uiDeliveryNotes')}</Label><Textarea id="delivery-note" className="min-h-[88px] text-xs" value={deliveryNote} onChange={(event) => setDeliveryNote(event.target.value)} placeholder={tr('uiWorkCompletedFindingsOrOpenQuestions')} rows={3} /></div>
        {delivery.version!==undefined&&<WorkflowFormFields schema={delivery.schema??[]} value={deliveryForm} onChange={setDeliveryForm} disabled={delivering}/>}
        <div className="flex flex-col gap-1.5"><Label>{tr('uiFilesOptional')}</Label>{delivery.version!==undefined?<WorkflowDeliverySelection key={delivery.taskId} workspace={subject.room!.workspace_id} files={deliveryFiles} onFiles={setDeliveryFiles} selected={deliveryPaths} onSelected={setDeliveryPaths} disabled={delivering}/>:<DeliveryFiles files={deliveryFiles} onChange={setDeliveryFiles} disabled={delivering}/>}</div>
        {deliveryError && <span className="text-[11px] text-destructive">{deliveryError}</span>}
        <DialogFooter className="flex-row gap-2"><Button variant="secondary" disabled={delivering} onClick={() => setDelivery(null)}>{tr('uiCancel')}</Button><Button disabled={delivering} onClick={() => void deliver()}>{delivering && <LoaderCircle className="spin" />}{tr('uiSubmitResults')}</Button></DialogFooter>
      </DialogContent>
    </Dialog>}
  </aside>
}

function AgentRoomAssetsDialog({ roomId, agent, joined, initialSkills, initialMemory, defaultAll = false, cloud = false, assetsAvailable = true, onClose, onDone }: { roomId: string; agent: Agent; joined: boolean; cloud?:boolean; assetsAvailable?:boolean; initialSkills: string[]; initialMemory: string[]; defaultAll?: boolean; onClose: () => void; onDone: () => void }) {
  const tr = useMessages()
  const [loading, setLoading] = useState(true)
  const [ready, setReady] = useState(false)
  const [skillsSupported, setSkillsSupported] = useState(true)
  const [skillRevision, setSkillRevision] = useState(false)
  const [skillGrants, setSkillGrants] = useState<Map<string,NonNullable<AgentPortableSkillBinding['room_grant']>>>(new Map())
  const [sharedSkills, setSharedSkills] = useState<Map<string,{name:string;version:string}>>(new Map())
  const [revision, setRevision] = useState<{version?:number;grant_id?:string}>({})
  const [bindings, setBindings] = useState<AgentPortableSkillBinding[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [memory, setMemory] = useState<string[]>(initialMemory)
  const [memoryOptions, setMemoryOptions] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if(!assetsAvailable){setLoading(false);setReady(true);return}
    let disposed = false
    void (async () => {
      try {
        const [room, memoryData] = await Promise.all([api.room(roomId), api.agentMemory(agent.id)])
        const supportsSkills=room.asset_capabilities?.portable_skills!==false
        const versionedSkills=room.asset_capabilities?.skill_revision===true
        const [data,shared]=await Promise.all([supportsSkills?api.agentGroupSkills(agent.id):Promise.resolve({items:[] as AgentPortableSkillBinding[]}),joined?api.roomAgentMemory(roomId,agent.id):Promise.resolve(null)])
        if (disposed) return
        if(joined&&room.asset_capabilities?.memory_revision&&(!shared?.member_version||!shared.grant_id))throw new Error(tr('uiCouldNotLoadTheSharingPermissionsReopen'))
        setSkillsSupported(supportsSkills)
        setSkillRevision(versionedSkills)
        setRevision({version:shared?.member_version,grant_id:shared?.grant_id})
        const oldSkills=new Map((shared?.skills??[]).map(s=>[s.item_id,{name:s.name,version:s.version}]))
        setSharedSkills(oldSkills)
        const available=data.items.filter(b=>b.enabled&&b.usable!==false)
        const selectedIds=!supportsSkills?[]:joined&&versionedSkills?shared?.portable_skill_ids??[]:!joined||defaultAll?available.map(b=>b.itemId):initialSkills
        const rows=[...data.items]
        for(const itemId of selectedIds)if(!rows.some(b=>b.itemId===itemId)) {
          const previous=oldSkills.get(itemId)
          rows.push({id:'removed:'+itemId,itemId,agentId:agent.id,organizationId:'',enabled:false,usable:false,version:previous?.version??'',boundBy:'',boundAt:'',updatedAt:'',revokedAt:null,
            catalog_item:{id:itemId,name:previous?.name??itemId,version:previous?.version??'',kind:'skill'}})
        }
        setBindings(rows)
        setSelected(new Set(selectedIds))
        setSkillGrants(new Map((joined&&versionedSkills?shared?.portable_skill_grants??[]:available.flatMap(b=>b.room_grant?[b.room_grant]:[])).map(g=>[g.item_id,g])))
        const entries = memoryEntries(memoryData.content)
        const granted=shared?.memory_entries??(shared?memoryEntries(shared.content):initialMemory)
        setMemoryOptions([...new Set([...granted, ...entries])])
        setMemory(joined ? granted : [])
        setReady(true)
      } catch (reason) { if (!disposed) setError(errorText(reason)) }
      finally { if (!disposed) setLoading(false) }
    })()
    return () => { disposed = true }
    // The dialog remounts per open; initial values are captured once on mount,
    // so the dependency list intentionally stays [agent.id, roomId].
  }, [agent.id, roomId])
  const toggle = (itemId: string, checked: boolean) => {
    setSkillGrants(current=>{
      const next=new Map(current),grant=bindings.find(b=>b.itemId===itemId)?.room_grant
      if(checked&&grant)next.set(itemId,grant)
      else next.delete(itemId)
      return next
    })
    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(itemId)
      else next.delete(itemId)
      return next
    })
  }
  const selectAll = () => {
    if(selected.size) {setSelected(new Set());setSkillGrants(new Map());return}
    const available=bindings.filter(b=>b.enabled&&b.usable!==false)
    setSelected(new Set(available.map(b=>b.itemId)))
    setSkillGrants(new Map(available.flatMap(b=>b.room_grant?[[b.itemId,b.room_grant] as const]:[])))
  }
  const skillChanged=(binding:AgentPortableSkillBinding)=>{
    const current=skillGrants.get(binding.itemId),available=binding.room_grant
    return !current||!available||current.binding_id!==available.binding_id||current.version_id!==available.version_id||current.grant_id!==available.grant_id||current.revision!==available.revision
  }
  const save = async () => {
    if (busy || !ready) return
    setBusy(true); setError('')
    try {
      const portable_skill_ids = [...selected]
      if(skillRevision&&portable_skill_ids.length>64)throw new Error(tr('uiEachAgentCanShareUpTo64'))
      const grants=portable_skill_ids.map(id=>skillGrants.get(id))
      if(skillRevision&&grants.some(g=>!g))throw new Error(tr('uiSomePermissionsChangedClearTheAffectedSelections'))
      const assets={portable_skill_ids,memory_entries:memory,...(skillRevision?{portable_skill_grants:grants.filter((g):g is NonNullable<typeof g>=>!!g)}:{})}
      if (joined) await api.updateRoomAgentAssets(roomId, agent.id, {...assets,...revision})
      else await api.addRoomMember(roomId, 'agent', agent.id, {...(assetsAvailable?assets:{}),...(cloud?{authorize_execution:true}:{})})
      onDone()
    } catch (reason) { setError(errorText(reason)) }
    finally { setBusy(false) }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose() }}>
    <DialogContent className="flex flex-col gap-4 sm:max-w-[520px]" onOpenAutoFocus={(event) => event.preventDefault()}>
      <DialogHeader><DialogTitle>{joined && !defaultAll ? tr('uiEditSharedCapabilities') : `${tr('uiInvite')}${agent.name}${tr('uiToTheGroup')}`}</DialogTitle><DialogDescription>{assetsAvailable ? tr('uiChooseTheSkillsAndMemoriesThisAgent') : tr('uiInviteThisAgentToTheGroup')}</DialogDescription></DialogHeader>
      {assetsAvailable && <div className="flex max-h-[300px] flex-col gap-1.5 overflow-y-auto">
        {loading && <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground"><LoaderCircle className="spin size-4" />{tr('uiLoadingAgentDetails')}</div>}
        {!loading && !bindings.length && <div className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-[11px] text-muted-foreground">{!skillsSupported?tr('uiSkillSharingIsUnavailableOnThisServer'):window.synbeatDesktop ? tr('uiNoSkillsAvailableAddSkillsInThe') : tr('uiThisAgentHasNoSkillsYetAdd')}</div>}
        {!loading && bindings.length > 0 && <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between px-0.5"><strong className="text-[11px]">Agent Skills</strong><button type="button" className="cursor-pointer bg-transparent text-[10px] text-primary" onClick={selectAll}>{selected.size ? tr('uiClearAll') : tr('uiSelectAll')}</button></div>
          {bindings.map((binding) => <label key={binding.id} className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-border bg-card px-2.5 py-2 transition-colors hover:bg-secondary/60">
            <Checkbox checked={selected.has(binding.itemId)} disabled={!selected.has(binding.itemId)&&(!binding.enabled||binding.usable===false)} onCheckedChange={(checked) => toggle(binding.itemId, checked === true)} />
            <span className="min-w-0 flex-1"><strong className="block truncate text-[11px]">{binding.catalog_item?.name || binding.itemId}</strong><small className="text-[9px] text-muted-foreground">{binding.version}{!binding.enabled||binding.usable===false?tr('uiUnavailableClearThisSelection'):skillRevision&&selected.has(binding.itemId)&&skillChanged(binding)?`${tr('uiGroupVersion')}${sharedSkills.get(binding.itemId)?.version??tr('uiPreviousVersion')}${tr('uiReselectToRefreshAccess')}`:''}</small></span>
          </label>)}
        </div>}
        {!loading && <div className="mt-2 space-y-1.5"><strong className="text-[11px]">{tr('uiAgentMemoriesSharedWithTheGroup')}</strong>
          {memoryOptions.length ? memoryOptions.map(entry => <label key={entry} className="flex cursor-pointer items-start gap-2 rounded-lg border border-border px-2.5 py-2 text-xs">
            <Checkbox checked={memory.includes(entry)} onCheckedChange={checked => setMemory(current => checked ? [...current, entry] : current.filter(value => value !== entry))} />
            <span className="whitespace-pre-wrap">{entry}</span>
          </label>) : <p className="text-xs text-muted-foreground">{tr('uiNoMemoriesYet')}</p>}
          <p className="text-[10px] text-muted-foreground">{tr('uiOnlySelectedEntriesAreSharedReturnHere')}</p>
        </div>}

      </div>}
      {error && <span className="text-[11px] text-destructive">{error}</span>}
      <DialogFooter className="flex-row gap-2"><Button variant="secondary" disabled={busy} onClick={onClose}>{joined && !defaultAll ? tr('uiCancel') : tr('uiNotNow')}</Button><Button data-testid="confirm-agent-assets" disabled={loading || busy || !ready} onClick={() => void save()}>{busy && <LoaderCircle className="spin" />}{joined && !defaultAll ? tr('uiSaveChanges') : tr('uiConfirmInvitation')}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}

function AgentDrawer({ directory, chatSelection, onReselectProject, restoringDirectory, executionControl, onOpenEnvironment, onOpenUsage, onReferenceFile, subject, detail, workspace, tab, setTab, onClose, onChanged, filesRevision = 0 }: { directory?:Partial<NonNullable<ReturnType<typeof useNativeDirectory>['grant']>> & {id:string;workspace_id:string;workspace_name:string}; onReselectProject?:()=>void; chatSelection?:import('@synbeat/types').NativeRuntimeSelection; restoringDirectory?:boolean; executionControl:Control; onOpenEnvironment?:()=>void; onOpenUsage: () => void; onReferenceFile: (file: ConversationFileReference) => void; subject: Subject; detail: DetailState; workspace: Workspace | undefined; tab: string; setTab: (tab: string) => void; onClose: () => void; onChanged: () => void; filesRevision?: number }) {
  const tr = useMessages()
  const loading = detail.loading || detail.subjectId !== subject.id
  const binding = executionControl.view?.binding
  const executionWorkspace = executionControl.executionWorkspace
  const deviceWorkspace = binding?.enabled && binding.execution_target !== 'cloud_sandbox' ? binding : undefined
  const webDeviceSession = !window.synbeatDesktop && detail.activeSession?.execution_kind === 'hub-device'
  const native = Boolean(subject.agent?.nativeRuntimeConnectionId)
  const fileGrant = native ? directory : executionControl.view?.device_workspaces?.find(grant => grant.id === bindingWorkspaceGrantId(deviceWorkspace))
  const remoteFileWorkspace = native&&directory?.fileGrantId ? `device-files:${directory.fileGrantId}` : fileGrant?.file_access ? `device-files:${fileGrant.id}` : undefined
  // Keep any existing folder permissions. Tool-only projects can also be browsed
  // directly, without creating a shared directory for unrelated agents.
  const linkedFiles = window.synbeatDesktop && directory?.fileWorkspaceId ? directory.fileWorkspaceId
    : window.synbeatDesktop && directory?.workspace_id.match(/^local-(space|agent):/) ? directory.workspace_id : remoteFileWorkspace
  const project = native && !linkedFiles && directory?.workspace_id.startsWith('native-project:') ? chatSelection : undefined
  const workspaceId = native ? linkedFiles ?? (project ? directory?.workspace_id : undefined) : executionWorkspace?.id || remoteFileWorkspace || (executionControl.hubManaged || webDeviceSession ? undefined
    : detail.activeSession?.workspace_id || detail.workspaceId || workspace?.id)
  const localWorkspace = Boolean(window.synbeatDesktop && workspaceId && /^local-(agent|space):/.test(workspaceId))
  return <aside data-testid="conversation-sidebar" className="conversation-sidebar flex min-h-0 w-[560px] shrink-0 flex-col border-l border-border bg-card shadow-[-12px_0_34px_-28px_rgb(15_23_42/0.35)] max-[1180px]:absolute max-[1180px]:top-0 max-[1180px]:right-0 max-[1180px]:bottom-0 max-[1180px]:z-[8] max-[1180px]:shadow-[-18px_0_48px_-20px_rgb(15_23_42/0.36)]">
    <div className="flex h-[48px] shrink-0 items-center justify-between gap-2 border-b border-border px-3"><PrivateEnvironmentTrigger control={executionControl} loading={loading} native={native?{restoring:restoringDirectory,name:directory?.workspace_name,title:directory?.location||directory?.workspace_name}:undefined} onOpen={onOpenEnvironment} /><button type="button" className="grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-secondary/70 [&_svg]:size-4" onClick={onClose} data-close-details aria-label={tr('uiCloseDetails')}><X /></button></div>
    <SidePanelWorkspace renderBuiltin={activeTab => <div className="min-h-0 flex-1 overflow-y-auto p-3.5">

      {loading && <div className="flex min-h-[180px] items-center justify-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />{tr('uiLoadingAgentDrawer')}</div>}
      {!loading && activeTab === 'files' && workspaceId && <WorkspaceFilesTab key={workspaceId} project={project} onReselectProject={onReselectProject} locationLabel={native ? directory?.workspace_name : workspaceId.startsWith('device-files:') ? `${fileGrant?.device_name} · ${fileGrant?.workspace_name} · ${fileGrant?.read_only ? tr('uiReadOnly') : tr('uiReadAndWrite')}` : executionWorkspace?.name || binding?.workspace_name || workspace?.name} workspaceId={workspaceId} readOnly={native ? directory?.read_only : workspaceId.startsWith('device-files:') ? fileGrant?.read_only !== false : undefined} sessionId={native && localWorkspace ? undefined : detail.activeSession?.id} title={tr('uiFiles')} onChanged={onChanged} revision={filesRevision} onReferenceFile={native || workspaceId.startsWith('device-files:') ? undefined : onReferenceFile} />}
      {!loading && activeTab === 'files' && !native && !remoteFileWorkspace && detail.activeSession?.device_files_available === false && <p className="mb-2 text-xs text-muted-foreground">{tr('uiThisIsTheLocalWorkspaceFilesOn')}</p>}
      {!loading && activeTab === 'files' && !workspaceId && !restoringDirectory && (native || executionControl.hubManaged || webDeviceSession) && <p className="text-xs text-muted-foreground">{native ? (window.synbeatDesktop?localText("Choose a folder above.","请在上方选择工作目录。"):(directory&&!directory.workspace_id.startsWith('native-project:')?localText('To browse files, enable file access for this folder on the computer.','如需浏览文件，请在电脑上为此目录开启文件访问。'):tr('uiChooseAnExecutionEnvironmentFirst'))) : executionControl.folderIssue ? executionControl.folderIssue.hint : deviceWorkspace ? `${tr('uiFilesAreOn')}${deviceWorkspace.device_name}${tr('uiOnThatComputerOpenAgentDetailsExecution')}` : webDeviceSession ? tr('uiOpenTheAppOnTheExecutionDevice') : tr('uiChooseAnExecutionEnvironmentFirst')}</p>}
      {!loading && activeTab === 'details' && subject.agent && (() => {
        const activeModel = subject.agent.nativeRuntimeConnectionId ? runtimeName(subject.agent) : executionControl.view?.cloud_config?.model || subject.agent.llmModel || tr('uiDefaultModel')
        const overridden = Boolean(executionControl.view?.cloud_config_overridden)
        const agentModel = executionControl.view?.agent_model?.model || subject.agent.llmModel || ''
        const differs = overridden && (executionControl.view?.cloud_config?.provider_id !== (executionControl.view?.agent_model?.provider_id ?? subject.agent.llmProvider) || executionControl.view?.cloud_config?.model !== agentModel)
        return <div className="space-y-4">
          <div className="flex items-center gap-2.5 pb-2">
            <Avatar subject={subject} small />
            <div className="min-w-0 flex-1">
              <strong className="block truncate text-xs font-medium">{subject.name}</strong>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                <span className="truncate">{activeModel}</span>
                {overridden && <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium', differs ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400' : 'bg-secondary text-muted-foreground')}>{tr('uiConversationOverride')}</span>}
              </div>
              {differs && <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-amber-700 dark:text-amber-400">
                <span>{tr('uiMismatch', {model: agentModel ? ' “' + agentModel + '”' : ''})}</span>
                <button type="button" disabled={executionControl.busy || executionControl.active} className="cursor-pointer font-medium underline underline-offset-2 disabled:opacity-50" onClick={() => void executionControl.followAgentModel().catch(() => undefined)}>{tr('uiUseTheAgentSCurrentModel')}</button>
              </div>}
            </div>
          </div>
          {!subject.agent.nativeRuntimeConnectionId && <AgentUsageSummary agent={subject.agent} onOpen={onOpenUsage} />}
          {!subject.agent.nativeRuntimeConnectionId && <AgentAssets key={subject.agent.id} agentId={subject.agent.id} onChanged={onChanged} />}
          {workspaceId && (!native || localWorkspace) && !workspaceId.startsWith('device-files:') && (localWorkspace ? <DeferredDetails key={workspaceId} summary={tr('uiWorkspaceCapabilitiesAndMemory')}><LocalWorkspaceMemory workspaceId={workspaceId} onChanged={onChanged} /></DeferredDetails> : <DeferredDetails className="rounded-xl border border-border px-3 py-2" summary={tr('uiWorkspaceCapabilitiesAndMemory')}><div className="pt-2"><CapabilitiesTab key={workspaceId} workspaceId={workspaceId} title={tr('uiWorkspaceCapabilities')} agents={[subject]} onChanged={onChanged} /></div></DeferredDetails>)}
        </div>
      })()}
    </div>} />
  </aside>
}

function HumanDrawer({ onReferenceFile, subject, tab, setTab, onClose, onChanged, postgresHub, filesRevision = 0 }: { postgresHub: boolean; onReferenceFile: (file: ConversationFileReference) => void; subject: Subject; tab: string; setTab: (tab: string) => void; onClose: () => void; onChanged: () => void; filesRevision?: number }) {
  const tr = useMessages()
  return <aside data-testid="conversation-sidebar" className="conversation-sidebar flex min-h-0 w-[560px] shrink-0 flex-col border-l border-border bg-card shadow-[-12px_0_34px_-28px_rgb(15_23_42/0.35)] max-[1180px]:absolute max-[1180px]:top-0 max-[1180px]:right-0 max-[1180px]:bottom-0 max-[1180px]:z-[8] max-[1180px]:shadow-[-18px_0_48px_-20px_rgb(15_23_42/0.36)]">
    <div className="flex h-[54px] shrink-0 items-center justify-between gap-2 border-b border-border pr-3.5 pl-[18px]"><h2 className="m-0 truncate text-[15px] font-[650]">{subject.name} {tr('uiPrivateWorkspace')}</h2><button type="button" className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground [&_svg]:size-4" onClick={onClose} data-close-details aria-label={tr('uiCloseDetails')}><X /></button></div>
    <SidePanelWorkspace renderBuiltin={tab => <div className="min-h-0 flex-1 overflow-y-auto p-3.5">{tab === 'details' ? <div className="flex items-center gap-3"><Avatar subject={subject} small /><div><strong className="block text-sm">{subject.name}</strong><span className="text-xs text-muted-foreground">{tr('uiColleagueDirectMessage')}</span></div></div> : <WorkspaceFilesTab workspaceId={`direct:${subject.member?.user_id || subject.id.slice(6)}`} title={tr('uiFiles')} readOnly={postgresHub} onChanged={onChanged} revision={filesRevision} onReferenceFile={postgresHub ? undefined : onReferenceFile} />}</div>} />
  </aside>
}

function FileRow({ name, meta, folder = false }: { name: string; meta: string; folder?: boolean }) {
  return <div className="flex items-center gap-[9px] border-b border-border px-0.5 py-2"><span className="grid size-[29px] place-items-center rounded-lg bg-primary/10 text-primary [&_svg]:size-3.5">{folder ? <FolderOpen /> : <FileText />}</span><div className="flex min-w-0 flex-1 flex-col"><strong className="truncate text-[11px] font-[570] text-foreground">{name}</strong><small className="mt-0.5 text-[10px] text-muted-foreground">{meta}</small></div><MoreHorizontal className="size-4 shrink-0 text-muted-foreground" /></div>
}

type FileLocation = 'cloud' | 'device'
type WorkspaceFilesProps = { onReselectProject?:()=>void; project?:import('@synbeat/types').NativeRuntimeSelection; postgresHub?: boolean; readOnly?: boolean; locationLabel?:string; workspaceId: string; title: string; onChanged: () => void; revision?: number; roomId?: string; sessionId?: string | null; artifacts?: Artifact[]; wide?: boolean; onReferenceFile?: (file: ConversationFileReference) => void; fileLocation?: { value: FileLocation; onChange: (value: FileLocation) => void } }
function WorkspaceFilesTab(props: WorkspaceFilesProps) {
  return props.wide && !props.workspaceId.startsWith('device-files:') ? <WorkspaceFilesCenter {...props} /> : <ConversationFiles key={JSON.stringify([props.workspaceId, props.sessionId || ''])} {...props} />
}

function WorkspaceFilesCenter({ workspaceId, title, onChanged, revision = 0, roomId, sessionId, artifacts = [], wide = false, fileLocation, postgresHub }: WorkspaceFilesProps) {
  const tr = useMessages()
  const [path, setPath] = useState('')
  const [openedGroup, setOpenedGroup] = useState<{ id: string; name: string } | null>(null)
  const [rootFolderName, setRootFolderName] = useState('')
  const isUserRoot = workspaceId === 'user-root' || workspaceId === 'hub:user-root'
  const fileWorkspaceId = openedGroup?.id || workspaceId
  const readOnly = fileWorkspaceId.startsWith('local-group:') || fileWorkspaceId.startsWith('device-files:') || (postgresHub && fileWorkspaceId.startsWith('direct:'))
  const [entries, setEntries] = useState<WorkspaceFile[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [fileError, setFileError] = useState('')
  const [fileNotice, setFileNotice] = useState('')
  const [fileAction, setFileAction] = useState<{ kind: 'create' | 'create-file' | 'rename' | 'move' | 'remove'; value: string; content?: string; entry?: WorkspaceFile } | null>(null)
  const [actionError, setActionError] = useState('')
  const [preview, setPreview] = useState<{ name: string; path: string; url?: string; text?: string; loading?: boolean; loaded?: number; total?: number; error?: string } | null>(null)
  const [downloadProgress, setDownloadProgress] = useState<{ name: string; loaded: number; total?: number } | null>(null)
  const previewAbortRef = useRef<{ path: string; controller: AbortController } | null>(null)
  const downloadAbortRef = useRef<AbortController | null>(null)
  useEffect(() => () => { if (preview?.url) URL.revokeObjectURL(preview.url) }, [preview?.url])
  const [fileQuery, setFileQuery] = useState('')
  const [newMenuOpen, setNewMenuOpen] = useState(false), [entryMenu, setEntryMenu] = useState('')
  const [fileGroupsExpanded, setFileGroupsExpanded] = useState({ colleague: true, group: true, agent: true, agent_team: true, personal: true })
  const uploadRef = useRef<HTMLInputElement>(null)
  const fileRequestRef = useRef(0)
  const previewRequestRef = useRef(0)
  useEffect(() => {
    setPath('')
    setRootFolderName('')
    setFileAction(null); setActionError('')
    setFileQuery('')
    setOpenedGroup(null)
    setPreview(null)
  }, [sessionId, workspaceId])
  useEffect(() => { setFileQuery('') }, [path, openedGroup?.id])
  useEffect(() => {
    setPreview(null)
    setDownloadProgress(null)
    return () => {
      previewRequestRef.current += 1
      previewAbortRef.current?.controller.abort(); previewAbortRef.current = null
      downloadAbortRef.current?.abort(); downloadAbortRef.current = null
    }
  }, [path, fileWorkspaceId, sessionId])
  const load = useCallback(async (silent = false) => {
    const request = ++fileRequestRef.current
    if (!silent) {
      const cached = peekWorkspaceDirectory(fileWorkspaceId, path, sessionId)
      setEntries(cached?.entries || []); setFileNotice(cached?.notice || '')
      setLoading(!cached); setFileError('')
    }
    try { const result = await api.workspaceDirectory(fileWorkspaceId, path, sessionId); if (request === fileRequestRef.current) { setEntries(result.entries || []); setFileNotice(result.notice || '') } }
    catch (reason) { if (request === fileRequestRef.current) { if (reason instanceof ApiError && [401,403,404].includes(reason.status)) setEntries([]); if (!silent) setFileError(errorText(reason)) } }
    finally { if (request === fileRequestRef.current) setLoading(false) }
  }, [path, revision, sessionId, fileWorkspaceId])
  useEffect(()=>watchWorkspaceFiles(fileWorkspaceId,()=>{void load(true)}),[fileWorkspaceId,load])
  useEffect(() => {
    void load()
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible' && !busy) void load(true) }, 4000)
    return () => { window.clearInterval(timer); fileRequestRef.current += 1 }
  }, [load, busy])
  const download = async (entry: WorkspaceFile) => {
    if (downloadAbortRef.current) return
    const controller = new AbortController(); downloadAbortRef.current = controller
    const name = (entry.name || entry.path.split('/').pop() || 'download') + (entry.is_dir ? '.zip' : '')
    setDownloadProgress({ name, loaded: 0 }); setFileError('')
    try {
      const blob = await downloadWorkspaceFile(fileWorkspaceId, entry.path, sessionId, {
        signal: controller.signal,
        onProgress: (loaded, total) => { if (!controller.signal.aborted) setDownloadProgress({ name, loaded, total }) },
      })
      if (controller.signal.aborted) return
      const url = URL.createObjectURL(blob); const link = document.createElement('a')
      link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
      setFileNotice(tr('workspaceCheckYourBrowserSDownloadsListFor'))
    } catch (reason) { if (!controller.signal.aborted) setFileError(errorText(reason)) }
    finally { if (downloadAbortRef.current === controller) { downloadAbortRef.current = null; setDownloadProgress(null) } }
  }
  const open = async (entry: WorkspaceFile) => {
    if (entry.workspace_id && isUserRoot) { setOpenedGroup({ id: entry.workspace_id, name: entry.name || tr('uiGroupFiles') }); setPath(''); return }
    if (entry.is_dir) { if (wide && !path && !openedGroup) setRootFolderName(entry.name || entry.path); setPath(entry.path); return }
    if (previewAbortRef.current?.path === entry.path) return
    previewAbortRef.current?.controller.abort(); previewAbortRef.current = null
    const request = ++previewRequestRef.current
    const text = /\.(md|txt|json|csv|log|ya?ml|tsx?|jsx?|py|css|html)$/i.test(entry.path) && entry.size <= 256 * 1024
    const image = /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(entry.path)
    if (!text && !image) { setPreview(null); await download(entry); return }
    const controller = new AbortController(); previewAbortRef.current = { path: entry.path, controller }
    const info = { name: entry.name || entry.path, path: entry.path }
    setFileError(''); setPreview({ ...info, loading: true, loaded: 0 })
    try {
      if (text) {
        const file = await api.readWorkspaceFile(fileWorkspaceId, entry.path, sessionId, controller.signal)
        if (request === previewRequestRef.current) setPreview({ ...info, text: file.content })
      } else {
        const blob = await downloadWorkspaceFile(fileWorkspaceId, entry.path, sessionId, {
          signal: controller.signal,
          onProgress: (loaded, total) => { if (request === previewRequestRef.current) setPreview(current => current ? { ...current, loaded, total } : current) },
        })
        if (request === previewRequestRef.current) setPreview({ ...info, url: URL.createObjectURL(blob) })
      }
    } catch (reason) { if (!controller.signal.aborted && request === previewRequestRef.current) setPreview({ ...info, error: errorText(reason) }) }
    finally { if (previewAbortRef.current?.controller === controller) previewAbortRef.current = null }
  }
  const upload = async (list: FileList | null) => {
    const files = Array.from(list || [])
    if (!files.length) return
    setBusy(true); setFileError('')
    try { for (const file of files) await api.uploadWorkspaceFile(fileWorkspaceId, file, path, sessionId); await load(); onChanged() }
    catch (reason) { setFileError(errorText(reason)) }
    finally { setBusy(false); if (uploadRef.current) uploadRef.current.value = '' }
  }
  const createFolder = () => { setNewMenuOpen(false); setFileAction({ kind: 'create', value: '' }); setActionError('') }
  const createFile = () => { setNewMenuOpen(false); setFileAction({ kind: 'create-file', value: '', content: '' }); setActionError('') }
  const rename = (entry: WorkspaceFile) => { setEntryMenu(''); setFileAction({ kind: 'rename', value: entry.path.split('/').pop() || '', entry }); setActionError('') }
  const move = (entry: WorkspaceFile) => { setEntryMenu(''); setFileAction({ kind: 'move', value: entry.path, entry }); setActionError('') }
  const remove = (entry: WorkspaceFile) => { setEntryMenu(''); setFileAction({ kind: 'remove', value: entry.path, entry }); setActionError('') }
  const confirmFileAction = async () => {
    if (!fileAction || busy || readOnly) return
    const value = fileAction.value.trim()
    if (!value) return
    setBusy(true); setActionError('')
    try {
      if (['create','create-file'].includes(fileAction.kind) && (/[\\/]/.test(value) || value.startsWith('.'))) throw new Error(tr('workspaceEnterANameWithoutAPathFor'))
      if (fileAction.kind === 'create') await api.createWorkspaceDirectory(fileWorkspaceId, [path, value].filter(Boolean).join('/'), sessionId)
      else if (fileAction.kind === 'create-file') await api.createWorkspaceFile(fileWorkspaceId, [path, value].filter(Boolean).join('/'), fileAction.content || '', sessionId)
      else if (fileAction.kind === 'rename') { if (/[\\/]/.test(value) || value === '.' || value === '..') throw new Error(tr('workspaceEnterANameOnlyToMoveThe')); const parent = fileAction.entry!.path.split('/').slice(0, -1).join('/'); await api.moveWorkspaceFile(fileWorkspaceId, fileAction.entry!.path, [parent, value].filter(Boolean).join('/'), sessionId) }
      else if (fileAction.kind === 'move') await api.moveWorkspaceFile(fileWorkspaceId, fileAction.entry!.path, value, sessionId)
      else await api.removeWorkspaceFile(fileWorkspaceId, fileAction.entry!.path, sessionId)
      setFileAction(null); await load(); onChanged()
    } catch (reason) { setActionError(errorText(reason)) }
    finally { setBusy(false) }
  }
  const closePreview = () => { previewRequestRef.current += 1; previewAbortRef.current?.controller.abort(); previewAbortRef.current = null; setPreview(null) }
  const previewStatus = preview?.loading ? <div role="status" className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin" /><span>{tr('workspaceReadingFile')} {fileTransferProgress(preview.loaded || 0, preview.total)}</span><Button variant="ghost" size="sm" onClick={closePreview}>{tr('uiCancel')}</Button></div> : preview?.error ? <p role="alert" className="py-4 text-sm text-destructive">{preview.error}</p> : null
  const shownEntries = fileQuery.trim() ? entries.filter((entry) => `${entry.name || ''} ${entry.path}`.toLowerCase().includes(fileQuery.trim().toLowerCase())) : entries
  const fileGroups: Array<{ key: keyof typeof fileGroupsExpanded; label: string; entries: WorkspaceFile[] }> = [
    { key: 'colleague', label: tr('workspaceDirectMessagesWithColleagues'), entries: shownEntries.filter((entry) => entry.space_kind === 'colleague') },
    { key: 'group', label: tr('uiGroupChat'), entries: shownEntries.filter((entry) => entry.space_kind === 'group' || entry.space_kind === 'group-draft') },
    { key: 'agent', label: tr('workspaceDirectMessagesWithAgents'), entries: shownEntries.filter((entry) => entry.space_kind === 'agent') },
    { key: 'agent_team', label: tr('uiAgentTeam'), entries: shownEntries.filter((entry) => entry.space_kind === 'agent_team') },
    { key: 'personal', label: tr('workspaceMyFiles'), entries: shownEntries.filter((entry) => !entry.space_kind || entry.space_kind === 'project') },
  ]
  const pathParts = path.split('/').filter(Boolean)
  const goUp = () => {
    if (path) { setPath(pathParts.slice(0, -1).join('/')); if (pathParts.length === 1) setRootFolderName('') }
    else setOpenedGroup(null)
  }
  const breadcrumbs = [
    { label: wide ? tr('files') : title, path: '', root: true },
    ...(openedGroup ? [{ label: openedGroup.name, path: '', root: false }] : []),
    ...pathParts.map((part, index) => ({ label: wide && !openedGroup && index === 0 ? rootFolderName || part : part, path: pathParts.slice(0, index + 1).join('/'), root: false })),
  ]
  const renderEntry = (entry: WorkspaceFile) => {
    const protectedFolder = readOnly || Boolean(entry.workspace_id || entry.protected)
    return <div key={entry.path} className="group/file flex items-center gap-2 py-2"><button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => void open(entry)}><span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary [&_svg]:size-3.5">{entry.is_dir ? <FolderOpen /> : <FileText />}</span><span className="min-w-0 flex-1"><b className="block truncate text-[11px] font-[570]">{entry.name || entry.path}</b><small className="text-[9px] text-muted-foreground">{entry.is_dir ? tr('workspaceFolder') : `${Math.max(1, Math.round(entry.size / 1024))} KB`}</small></span></button>{!entry.workspace_id && <Popover open={entryMenu === entry.path} onOpenChange={open => setEntryMenu(open ? entry.path : '')}><PopoverTrigger asChild><button type="button" aria-label={tr('workspaceActionsFor', { name: entry.name || entry.path })} className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-secondary" disabled={busy}><MoreHorizontal className="size-4" /></button></PopoverTrigger><PopoverContent align="end" className="w-36 p-1"><button type="button" className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-xs hover:bg-secondary" onClick={() => { setEntryMenu(''); void download(entry).catch(reason => setFileError(errorText(reason))) }}><Download className="size-3.5" />{entry.is_dir ? tr('workspaceDownloadZIP') : tr('workspaceDownload')}</button>{!protectedFolder && <><button type="button" className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-xs hover:bg-secondary" onClick={() => rename(entry)}><Pencil className="size-3.5" />{tr('rename')}</button><button type="button" className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-xs hover:bg-secondary" onClick={() => move(entry)}><FolderUp className="size-3.5" />{tr('workspaceMoveTo')}</button><button type="button" className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-xs text-destructive hover:bg-destructive/10" onClick={() => remove(entry)}><Trash2 className="size-3.5" />{tr('uiDeleteWorkbenchSchedules')}</button></>}</PopoverContent></Popover>}</div>
  }
  return <section data-preview={Boolean(preview)} className={cn('mt-0', wide && 'workspace-files grid h-full min-h-0 grid-cols-[minmax(280px,320px)_minmax(0,1fr)] bg-card')}>
    <Dialog open={Boolean(fileAction)} onOpenChange={(open) => { if (!open && !busy) setFileAction(null) }}>
      <DialogContent className="max-w-[420px]">
        <DialogHeader><DialogTitle>{fileAction?.kind === 'create' ? tr('workspaceNewFolder') : fileAction?.kind === 'create-file' ? tr('workspaceNewFile') : fileAction?.kind === 'rename' ? tr('rename') : fileAction?.kind === 'move' ? tr('workspaceMoveTo2') : tr('workspaceDeleteFile')}</DialogTitle><DialogDescription>{fileAction?.kind === 'remove' ? tr('workspaceDeleteThisWillDeleteTheOriginalFile', { name: fileAction.entry?.name || fileAction.entry?.path || '' }) : fileAction?.kind === 'move' ? tr('workspaceEnterADestinationPathRelativeToThe') : tr('workspaceEnterANameToSaveTheItem')}</DialogDescription></DialogHeader>
        {fileAction?.kind !== 'remove' && <Input aria-label={tr('workspaceFileNameOrPath')} value={fileAction?.value || ''} disabled={busy} onChange={(event) => setFileAction(current => current ? { ...current, value: event.target.value } : current)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void confirmFileAction() } }} />}
        {fileAction?.kind === 'create-file' && <Textarea aria-label={tr('workspaceFileContents')} className="min-h-[140px] font-mono text-xs" placeholder={tr('workspaceFileContentsOptional')} value={fileAction.content || ''} maxLength={256 * 1024} disabled={busy} onChange={event => setFileAction(current => current ? { ...current, content: event.target.value } : current)} />}
        {actionError && <p role="alert" className="text-xs text-destructive">{actionError}</p>}
        <DialogFooter><Button variant="secondary" disabled={busy} onClick={() => setFileAction(null)}>{tr('uiCancel')}</Button><Button variant={fileAction?.kind === 'remove' ? 'destructive' : 'default'} disabled={busy || !fileAction?.value.trim()} onClick={() => void confirmFileAction()}>{busy ? tr('workspaceProcessing2') : fileAction?.kind === 'remove' ? tr('workspaceDeleteFile') : fileAction?.kind === 'move' ? tr('workspaceMove') : fileAction?.kind === 'rename' ? tr('saveName') : tr('uiCreate')}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
    <div className={cn(wide && 'min-h-0 overflow-y-auto border-r border-border px-3 pb-3')}>
    {wide && <header className="-mx-3 flex h-12 items-center gap-2.5 border-b border-border px-4"><span className="grid size-8 shrink-0 place-items-center rounded-lg bg-secondary text-foreground/80 [&_svg]:size-4"><FolderOpen /></span><h1 className="m-0 min-w-0 flex-1 truncate text-base font-semibold leading-tight">{tr('files')}</h1>{fileLocation && <div role="group" aria-label={tr('workspaceFileLocation')} className="flex shrink-0 gap-0.5 rounded-lg bg-secondary p-0.5">{(['cloud', 'device'] as const).map((value) => <Button key={value} type="button" size="sm" variant="ghost" aria-pressed={fileLocation.value === value} className="h-7 px-2 text-xs aria-pressed:bg-card aria-pressed:shadow-sm" disabled={busy || Boolean(fileAction)} onClick={() => fileLocation.onChange(value)}>{value === 'cloud' ? tr('workspaceCloud') : tr('workspaceLocal')}</Button>)}</div>}</header>}
    <div className={cn('flex min-h-8 items-center justify-between gap-2', wide && 'h-12 border-b border-border')}>
      {wide ? <label className="flex h-[36px] min-w-0 flex-1 items-center gap-2 rounded-[9px] border border-border bg-secondary px-2.5 text-muted-foreground focus-within:border-ring/40 focus-within:bg-card [&_svg]:size-4"><Search /><input className="min-w-0 flex-1 border-0 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground" aria-label={tr('workspaceSearchThisFolder')} value={fileQuery} onChange={(event) => setFileQuery(event.target.value)} placeholder={tr('workspaceSearchThisFolder')} /></label> : <div className="min-w-0"><h3 className="m-0 truncate text-xs font-[630]">{openedGroup?.name || title}</h3><p className="m-0 mt-0.5 truncate text-[9px] text-muted-foreground">/{path}</p></div>}
      <div className="flex shrink-0 gap-1">{!wide && (path || openedGroup) && <Button variant="ghost" size="icon-sm" aria-label={tr('workspaceGoUpOneLevel')} title={tr('workspaceGoUpOneLevel')} onClick={goUp}><ArrowLeft /></Button>}<Button variant="ghost" size="icon-sm" aria-label={tr('workspaceRefreshFiles')} title={tr('workspaceRefreshFiles')} disabled={busy || loading} onClick={() => void load()}><RefreshCw className={cn(loading && 'animate-spin')} /></Button><Popover open={newMenuOpen} onOpenChange={setNewMenuOpen}><PopoverTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={tr('uiNew')} title={tr('uiNew')} disabled={busy || readOnly}><Plus /></Button></PopoverTrigger><PopoverContent align="end" className="w-40 p-1"><button type="button" className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-xs hover:bg-secondary" onClick={createFile}><FileText className="size-3.5" />{tr('workspaceNewFile')}</button><button type="button" className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-xs hover:bg-secondary" onClick={createFolder}><FolderPlus className="size-3.5" />{tr('workspaceNewFolder')}</button></PopoverContent></Popover><Button variant="ghost" size="icon-sm" aria-label={tr('workspaceUploadFiles')} title={tr('workspaceUploadFiles')} disabled={busy || readOnly} onClick={() => uploadRef.current?.click()}><Upload /></Button><input ref={uploadRef} type="file" multiple className="hidden" onChange={(event) => void upload(event.target.files)} /></div>
    </div>
    {downloadProgress && <div role="status" className="mt-2 flex items-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-3.5 animate-spin" /><span className="min-w-0 flex-1 truncate">{tr('workspaceDownloading')} {downloadProgress.name} · {fileTransferProgress(downloadProgress.loaded, downloadProgress.total)}</span><Button variant="ghost" size="sm" onClick={() => { downloadAbortRef.current?.abort(); downloadAbortRef.current = null; setDownloadProgress(null) }}>{tr('uiCancel')}</Button></div>}
    {fileNotice && <p role="status" className="mt-2 text-[11px] text-muted-foreground">{fileNotice}</p>}
    {fileError && <button type="button" className="mt-2 flex w-full items-center justify-between rounded-lg bg-destructive/10 px-2.5 py-2 text-left text-[10px] text-destructive" onClick={() => setFileError('')}>{fileError}<X className="size-3" /></button>}
    <div className="mt-2">{loading ? <div role="status" className="flex min-h-28 items-center justify-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-4 motion-safe:animate-spin" />{tr('workspaceReadingFiles')}</div> : shownEntries.length ? wide && isUserRoot && !path && !openedGroup ? <>
      {fileGroups.filter((group) => !fileQuery.trim() || group.entries.length > 0).map((group) => <div key={group.key}>
        <CollapsibleGroupHeader label={group.label} count={group.entries.length} expanded={fileGroupsExpanded[group.key]} onToggle={() => setFileGroupsExpanded((current) => ({ ...current, [group.key]: !current[group.key] }))} />
        {fileGroupsExpanded[group.key] && <div className="pl-2">{group.entries.length ? group.entries.map(renderEntry) : <div className="px-2 py-2 text-[11px] text-muted-foreground">{tr('workspaceNoFilesYet')}</div>}</div>}
      </div>)}
    </> : shownEntries.map(renderEntry) : <div className="px-2 py-8 text-center text-[11px] text-muted-foreground">{fileQuery ? tr('workspaceNoMatchingFiles') : tr('workspaceThisFolderIsEmpty')}</div>}</div>
    {roomId && artifacts.length > 0 && <div className="mt-5 border-t border-border pt-3"><div className="mb-1 flex items-center justify-between"><h3 className="m-0 text-xs font-[630]">{tr('workspaceWorkOutputs')}</h3><span className="text-[9px] text-muted-foreground">{tr('workspaceSavedToShared')}</span></div>{artifacts.slice(0, 6).map((artifact) => <div key={artifact.id} className="flex items-center gap-2 border-b border-border py-2"><FileText className="size-3.5 text-primary" /><span className="min-w-0 flex-1 truncate text-[11px]">{artifact.name}</span><Button variant="ghost" size="sm" className="h-7 px-2 text-[10px]" disabled={busy} onClick={() => void (async () => { setBusy(true); try { await api.saveRoomArtifact(roomId, artifact.id); await load(); onChanged() } catch (reason) { setFileError(errorText(reason)) } finally { setBusy(false) } })()}>{tr('workspaceSaveToGroupFiles')}</Button></div>)}</div>}
    </div>
    {wide && <div className="flex min-h-0 min-w-0 flex-col"><div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">{(path || openedGroup) && <Button variant="ghost" size="icon-sm" className="shrink-0" aria-label={tr('workspaceGoUpOneLevel')} title={tr('workspaceGoUpOneLevel')} onClick={goUp}><ArrowLeft /></Button>}<nav aria-label={tr('workspaceCurrentLocation')} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap text-[13px]">{breadcrumbs.map((crumb, index) => <Fragment key={`${crumb.path}:${index}`}>{index > 0 && <span className="shrink-0 text-muted-foreground/50">/</span>}<button type="button" className={cn('shrink-0 rounded px-1 py-0.5 hover:bg-secondary', index === breadcrumbs.length - 1 ? 'font-[650] text-foreground' : 'text-muted-foreground')} title={crumb.label} onClick={() => { if (crumb.root) { setOpenedGroup(null); setRootFolderName('') } setPath(crumb.path) }}>{crumb.label}</button></Fragment>)}</nav>{preview && <Button variant="ghost" size="icon-sm" className="shrink-0" aria-label={tr('workspaceClosePreview')} onClick={closePreview}><X /></Button>}</div>{preview ? <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-5"><h2 data-testid="workspace-preview-title" className="m-0 shrink-0 text-sm font-medium [overflow-wrap:anywhere]">{preview.name}</h2>{previewStatus || (preview.url ? <img src={preview.url} alt={preview.name} className="max-h-[calc(100vh-190px)] max-w-full self-center object-contain" /> : <pre className="overflow-auto whitespace-pre-wrap rounded-lg bg-secondary p-4 text-xs leading-relaxed">{preview.text}</pre>)}<Button variant="secondary" size="sm" className="self-start" disabled={preview.loading || Boolean(downloadProgress)} onClick={() => void download({ path: preview.path, name: preview.name, size: 0, mtime: 0, is_dir: false })}><Download />{tr('workspaceDownload')}</Button></div> : <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-xs text-muted-foreground"><FileText className="size-8 opacity-40" /><span>{tr('workspaceSelectAFileOnTheLeftTo')}</span></div>}</div>}
    {!wide && preview && <Dialog open onOpenChange={(openValue) => { if (!openValue) closePreview() }}><DialogContent className="max-h-[85vh] max-w-[760px] overflow-auto"><DialogHeader><DialogTitle className="pr-6 [overflow-wrap:anywhere]">{preview.name}</DialogTitle><DialogDescription className="[overflow-wrap:anywhere]">{preview.path}</DialogDescription></DialogHeader>{previewStatus || (preview.url ? <img src={preview.url} alt={preview.name} className="max-h-[62vh] max-w-full self-center object-contain" /> : <pre className="max-h-[62vh] overflow-auto whitespace-pre-wrap rounded-lg bg-secondary p-3 text-xs leading-relaxed">{preview.text}</pre>)}<DialogFooter><Button variant="secondary" disabled={preview.loading || Boolean(downloadProgress)} onClick={() => void download({ path: preview.path, name: preview.name, size: 0, mtime: 0, is_dir: false })}><Download />{tr('workspaceDownload')}</Button><Button onClick={closePreview}>{tr('uiOffAgentCenter')}</Button></DialogFooter></DialogContent></Dialog>}
  </section>
}

function RoomWorkspaceFiles({ onReferenceFile, subject, artifacts, onChanged, revision }: { onReferenceFile?: (file: ConversationFileReference) => void; subject: Subject; agents: Subject[]; artifacts: Artifact[]; onChanged: () => void; revision: number }) {
  return <RoomFiles key={`${subject.room!.id}:${subject.room!.workspace_id}`} workspaceId={subject.room!.workspace_id} roomId={subject.room!.id} artifacts={artifacts} onChanged={onChanged} revision={revision} onReferenceFile={onReferenceFile} />
}

/** An untitled session takes its title from its first user text, shown as agentHistory shows it. */
function historyLeadText(lead: string | undefined, work?: AgentSession['work_delegation']) {
  return lead === undefined ? undefined : work && lead === work.prompt ? workAssistantMessage(work) : lead
}
function workAssistantMessage(link: NonNullable<AgentSession['work_delegation']>) {
  return (currentLanguage() === 'en' ? `Please handle “${link.title}”. I attached the work requirements${link.files.length ? (currentLanguage() === 'en' ? ` and supporting files (${link.files.length})` : `和 ${link.files.length} 份资料`) : ''}.` : `请帮我处理「${link.title}」。已附上工作要求${link.files.length ? `和 ${link.files.length} 份资料` : ''}。`)
}

async function readPrivateSessions(agentId: string, signal?: AbortSignal) {
  const request = createRequestSignal(signal ? undefined : 10000, signal)
  try {
    const { items } = await api.sessions(agentId, request.signal)
    return items.filter(session => session.scope !== 'group').sort((a, b) => b.created_at.localeCompare(a.created_at))
  } finally { request.dispose() }
}

function agentHistory(messages: AgentMessage[], subject: Subject, username: string, work?: AgentSession['work_delegation'],liveRunId?:string): UiMessage[] {
  const result: UiMessage[] = []
  const consumedRequests=new Set(messages.filter(row=>row.role==='segmentBoundary').flatMap(row=>{try{return [JSON.parse(row.content).request_id]}catch{return []}}))
  const pendingRows=messages.filter(row=>row.role==='userQueued').flatMap(row=>{try{const queued=JSON.parse(row.content);return consumedRequests.has(queued.request_id)?[]:[{row,queued}]}catch{return []}})
  const submittedTimes=new Map(messages.filter(row=>row.role==='userQueued').flatMap(row=>{try{return [[JSON.parse(row.content).request_id,row.created_at] as const]}catch{return []}}))
  let submittedAt:string|undefined
  let steeringRequestId:string|undefined
  let segmentStart:number|undefined
  for (const row of messages) {
    if(row.role==='segmentBoundary'){
      try{const boundary=JSON.parse(row.content),last=result.at(-1);steeringRequestId=boundary.request_id;submittedAt=submittedTimes.get(boundary.request_id);if(last?.blocks&&last.runId===row.run_id){last.durationMs=boundary.duration_ms;last.retryable=false}segmentStart=Date.parse(boundary.at)}catch{}
      continue
    }
    if (row.role === 'user') {
      segmentStart=steeringRequestId?segmentStart:historyTurnStartedAt(row)
      result.push({ id: String(row.id), steeringRequestId, author: username, avatar: avatarText(username), accent: accentFor(username), text: work && row.content === work.prompt ? workAssistantMessage(work) : row.content, time: displayTime(submittedAt||row.created_at), mine: true, runId: row.run_id })
      submittedAt=undefined
      steeringRequestId=undefined
      continue
    }
    if(row.role==='runtime.compaction'){try{let last=result.at(-1);if(!last?.blocks){last={id:`agent:${row.id}`,author:subject.name,avatar:subject.avatar,accent:subject.accent,time:displayTime(row.created_at),blocks:[],runId:row.run_id};result.push(last)}const event=JSON.parse(row.content),updated=applyAgentEvent(last,event.type,event);Object.assign(last,updated)}catch{}continue}
    if (!['assistant', 'reasoning', 'toolCall', 'toolResult', 'finalAnswer'].includes(row.role)) continue
    const toolOwner=row.role==='toolResult'?[...result].reverse().find(candidate=>candidate.runId===row.run_id&&candidate.blocks?.some(block=>block.kind==='tool'&&block.id===row.tool_call_id)):undefined
    let message = toolOwner||result[result.length - 1]
    if (!message || message.mine || !message.blocks) {
      message = { id: `agent:${row.id}`, author: subject.name, avatar: subject.avatar, accent: subject.accent, time: displayTime(row.created_at), blocks: [], runId: row.run_id }
      result.push(message)
    }
    if(!toolOwner&&(segmentStart||row.run_started_at))message.startedAt=segmentStart||Date.parse(row.run_started_at!)
    if (!toolOwner&&row.run_started_at && row.run_ended_at) { const duration = Date.parse(row.run_ended_at) - (message.startedAt||Date.parse(row.run_started_at)); if (Number.isFinite(duration) && duration >= 0) message.durationMs = duration }
    if (row.role === 'finalAnswer') message.finalText = row.content
    if (row.role === 'assistant' && row.content) message.blocks = appendBlock(message.blocks!, 'text', row.content)
    if (row.role === 'reasoning' && row.content) message.blocks = appendBlock(message.blocks!, 'thinking', row.content)
    if (row.role === 'toolCall') message.blocks!.push({ kind: 'tool', id: row.tool_call_id || String(row.id), name: row.tool_name || localText("Tool", "工具"), input: row.content, state: 'running', startedAt: Date.parse(row.created_at) || undefined })
    if (row.role === 'toolResult') {
      const owner=[...result].reverse().find(candidate=>candidate.runId===row.run_id&&candidate.blocks?.some(block=>block.kind==='tool'&&block.id===row.tool_call_id))||message
      const pending = [...owner.blocks!].reverse().find((block): block is Extract<AgentBlock, { kind: 'tool' }> => block.kind === 'tool' && block.state === 'running' && (!row.tool_call_id || block.id === row.tool_call_id))
      if (pending) { pending.state = toolResultState(row.is_error,row.content); pending.result = row.content; pending.endedAt = Date.parse(row.created_at) || undefined }
      else message.blocks!.push({ kind: 'tool', id: row.tool_call_id || String(row.id), name: row.tool_name || localText("Tool", "工具"), input: '', state: toolResultState(row.is_error,row.content), result: row.content, endedAt: Date.parse(row.created_at) || undefined })
    }
  }
  const runStates=new Map(messages.map(row=>[row.run_id,row.run_state]))
  const runOutcomes=new Map<string,{state:string;failureCode?:string|null;failureMessage?:string|null;createdAt:string}>()
  for (const row of messages) {
    if (!row.run_state) continue
    const prev = runOutcomes.get(row.run_id)
    runOutcomes.set(row.run_id, {
      state: row.run_state,
      failureCode: row.failure_code ?? prev?.failureCode,
      failureMessage: row.failure_message ?? prev?.failureMessage,
      createdAt: prev?.createdAt ?? row.created_at,
    })
  }
  for (const message of result) if (message.blocks&&message.runId!==liveRunId) message.blocks = finishAgentTools(message.blocks,runStates.get(message.runId!)||'completed')
  for (const [runId, outcome] of runOutcomes) {
    if (runId === liveRunId) continue
    if (outcome.state === 'failed' || outcome.state === 'interrupted') {
      const failure = outcome.failureMessage || (outcome.state === 'interrupted' ? localText("Run interrupted.", "执行已中断。") : outcome.failureCode ? (currentLanguage() === 'en' ? `Run incomplete (${outcome.failureCode}).` : `执行未完成（${outcome.failureCode}）。`) : localText("Run incomplete.", "执行未完成。"))
      const existing = [...result].reverse().find(message => message.runId === runId && !message.mine && message.blocks)
      if (existing) {
        if (!existing.failure) { existing.failure = failure; existing.retryable = false }
      } else {
        const after = result.findLastIndex(message => message.runId === runId)
        if (after >= 0) result.splice(after + 1, 0, { id: `failed:${runId}`, author: subject.name, avatar: subject.avatar, accent: subject.accent, time: displayTime(outcome.createdAt), blocks: [], runId, failure, retryable: false })
      }
    } else if (outcome.state === 'cancelled') {
      const stopped = { label: localText("Stopped", "已停止"), detail: outcome.failureMessage || undefined }
      const existing = [...result].reverse().find(message => message.runId === runId && !message.mine && message.blocks)
      if (existing) {
        if (!existing.stopped) existing.stopped = stopped
      } else {
        const after = result.findLastIndex(message => message.runId === runId)
        if (after >= 0) result.splice(after + 1, 0, { id: `stopped:${runId}`, author: subject.name, avatar: subject.avatar, accent: subject.accent, time: displayTime(outcome.createdAt), blocks: [], runId, stopped, retryable: false })
      }
    }
  }
  for(const {row,queued} of pendingRows){
    const after=result.findLastIndex(message=>message.runId===row.run_id)
    result.splice(after+1,0,{id:`queued:${queued.request_id}`,author:username,avatar:avatarText(username),accent:accentFor(username),text:queued.message,time:displayTime(row.created_at),mine:true,runId:row.run_id,delivery:row.run_state==='running'?'steer_pending':'undelivered'})
  }
  return result
}

function agentSubtitle(agent: Agent) {
  if (agent.nativeRuntimeConnectionId) return runtimeName(agent) + localText(' · Connected tool',' · 本机原生')
  const harness = runtimeCatalogEntry(agent.harnessKind)?.name || agent.harnessKind
  return [agent.llmModel, harness].filter(Boolean).join(' · ') || localText("Ready to chat", "可以开始对话")
}

function agentHarnessConfig(agent: Agent | null): Record<string, unknown> {
  if (!agent?.harnessConfigJson) return {}
  try { return JSON.parse(agent.harnessConfigJson) as Record<string, unknown> }
  catch { return {} }
}
function agentSystemPrompt(agent: Agent): string {
  const value = agentHarnessConfig(agent).systemPrompt
  return typeof value === 'string' ? value : ''
}

function AgentCenter({ agents, username, postgresHub, onChat, onChanged, onOpenTeam, embedded = false, requestedSelectionId, createRequest, onCreated, onCancelCreate }: { agents: Agent[]; username?: string; postgresHub?:boolean; onChat: (agent: Agent) => void; onChanged: () => Promise<void>; onOpenTeam: (room: Room) => void; embedded?: boolean; requestedSelectionId?: string; createRequest?: number; onCreated?: (id: string) => void; onCancelCreate?: () => void }) {
  const tr = useMessages()
  const teamCreationRef = useRef<AgentTeamsHandle>(null)
  const [createMenuOpen, setCreateMenuOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [mode, setMode] = useState<'view' | 'edit' | 'create'>('view')
  const [providers, setProviders] = useState<LlmProvider[]>([])
  const connections = useConnections()
  const [nativeId,setNativeId] = useState('')
  const [originalRuntime,setOriginalRuntime] = useState({id:'',revision:0})
  const [form, setForm] = useState({ name: '', harnessKind: 'pi', llmProvider: '', llmModel: '', reasoningEffort: 'off', systemPrompt: '', avatarDataUrl: null as string | null })
  const [saving, setSaving] = useState(false)
  const [removing, setRemoving] = useState<Agent | null>(null)
  const [agentError, setAgentError] = useState('')
  const [schedules, setSchedules] = useState<Schedule[]>([])
  const [rooms, setRooms] = useState<Room[]>([])
  const [scheduleEditing, setScheduleEditing] = useState<Schedule | 'new' | null>(null)
  useEffect(() => { if (requestedSelectionId) { setSelectedId(requestedSelectionId); setMode('view') } }, [requestedSelectionId])
  useEffect(() => {
    api.llmProviders().then((result) => setProviders(result.items || [])).catch(() => undefined)
    api.schedules().then((result) => setSchedules(result.items || [])).catch(() => undefined)
    api.rooms().then((result) => setRooms(result.items || [])).catch(() => undefined)
  }, [])
  const needle = query.trim().toLowerCase()
  const filtered = agents.filter((agent) => !needle || `${agent.name} ${runtimeName(agent)} ${agent.nativeRuntimeConnectionId?'':agent.llmModel || ''}`.toLowerCase().includes(needle))
  const selectedRow = agents.find((agent) => agent.id === selectedId) || null
  const [agentDetails, setAgentDetails] = useState<Record<string, { source: Agent; value: Agent }>>({})
  const agentDetail = selectedRow && agentDetails[selectedRow.id]
  const selected = selectedRow?.summary ? (agentDetail?.source.id === selectedRow.id && agentDetail.source.revision === selectedRow.revision ? agentDetail.value : null) : selectedRow
  useEffect(() => {
    if (!selectedRow?.summary) return
    setAgentError('')
    if (selectedRow.revision != null && agentDetail?.source.revision === selectedRow.revision) return
    const controller = new AbortController()
    void api.agent(selectedRow.id, controller.signal).then(value => {
      if (!controller.signal.aborted) setAgentDetails(previous => ({ ...previous, [selectedRow.id]: { source: selectedRow, value } }))
    }).catch(error => { if (!controller.signal.aborted) setAgentError(errorText(error)) })
    return () => controller.abort()
  }, [selectedRow?.id, selectedRow?.revision, selectedRow?.summary])
  const selectAgent = (agent: Agent) => {
    if (saving) return
    setSelectedId(agent.id)
    setMode('view')
  }
  const startEdit = (agent: Agent) => {
    if (saving) return
    setSelectedId(agent.id)
    setNativeId(agent.nativeRuntimeConnectionId || '')
    setOriginalRuntime({id:agent.nativeRuntimeConnectionId || '',revision:agent.nativeRuntimeRevision || 0})
    connections.refresh()
    setForm({ name: agent.name, harnessKind: agent.harnessKind || 'pi', llmProvider: agent.llmProvider || '', llmModel: agent.llmModel || '', reasoningEffort: String(agentHarnessConfig(agent).reasoningEffort || 'off'), systemPrompt: agentSystemPrompt(agent), avatarDataUrl: agent.avatarDataUrl || null })
    setMode('edit')
  }
  const startCreate = () => {
    if (saving) return
    const fallback = providers.find((provider) => provider.enabled && !provider.shared && selectableProviderModels(provider).length > 0)
    setNativeId('')
    setOriginalRuntime({id:'',revision:0})
    connections.refresh()
    setForm({ name: '', harnessKind: 'pi', llmProvider: fallback?.id || '', llmModel: defaultModelForProvider(fallback), reasoningEffort: 'off', systemPrompt: '', avatarDataUrl: null })
    setMode('create')
  }
  useEffect(() => { if (createRequest) startCreate() }, [createRequest])
  const save = async () => {
    if (!form.name.trim() || saving) return
    setSaving(true); setAgentError('')
    const config = mode === 'edit' && selected ? agentHarnessConfig(selected) : {}
    const prompt = form.systemPrompt.trim()
    if (prompt) config.systemPrompt = prompt
    else delete config.systemPrompt
    if (!nativeId && form.harnessKind === 'pi') {
      if (showReasoning && form.reasoningEffort !== 'off' && (!glmReasoning || ['low','high','max'].includes(form.reasoningEffort))) config.reasoningEffort = form.reasoningEffort
      else if (showReasoning || selected?.llmProvider !== form.llmProvider || selected?.llmModel !== form.llmModel) delete config.reasoningEffort
    } else if (!nativeId && selected?.harnessKind === 'pi') delete config.reasoningEffort
    try {
      let createdId = ''
      const identity = { name:form.name.trim(), avatar_data_url:form.avatarDataUrl }
      const managed = {harness_kind:form.harnessKind,harness_config:config,llm_provider:form.llmProvider,llm_model:form.llmModel.trim()}
      const changed = nativeId !== originalRuntime.id
      const id = mode==='edit' ? selected?.id : undefined
      if(mode==='edit'&&!id)return
      const binding = {connection_id:nativeId||null,expected_revision:originalRuntime.revision}
      const fields = {...identity,...(nativeId?{}:managed)}
      if(postgresHub && (nativeId || changed)) {
        const body={...fields,...(id?{expected_revision:selected?.revision}:{}),runtime_binding:binding}
        const saved=id&&window.synbeatDesktop?await api.updateAgent(id,body):await api.saveHubRuntime(id,body)
        if(!id)createdId=saved.id
      } else {
        const observed = changed && id ? await api.agentRuntimeBinding(id) : null
        if(observed && (observed.access?.connectionId||'')!==originalRuntime.id) throw Error(localText('Runtime changed. Reopen the editor.','运行方式已变化，请重新打开编辑页。'))
        if(id) await api.updateAgent(id,{...fields,expected_revision:selected?.revision})
        else createdId=(await api.createAgent(fields)).id
        if(changed){
          try {await api.setAgentRuntimeBinding(id||createdId,nativeId||null,observed?.revision||0)}
          catch(reason){
            await onChanged()
            if(createdId){setSelectedId(createdId);onCreated?.(createdId)}
            setMode('view')
            throw Error(localText('Profile saved, but runtime unchanged. ','资料已保存，运行方式未切换。')+errorText(reason))
          }
        }
      }
      if(createdId)setSelectedId(createdId)
      await onChanged()
      if (createdId) onCreated?.(createdId)
      setMode('view')
    } catch (reason) { setAgentError(errorText(reason)) }
    finally { setSaving(false) }
  }
  const remove = async () => {
    if (!removing) return
    try {
      await api.removeAgent(removing.id)
      if (selectedId === removing.id) { setSelectedId(''); setMode('view') }
      setRemoving(null)
      await onChanged()
    } catch (reason) { setAgentError(errorText(reason)); setRemoving(null) }
  }
  const agentAvatar = (agent: Agent) => ({ id: agent.id, kind: 'agent' as const, avatar: avatarText(agent.name, true), avatarDataUrl: agent.avatarDataUrl, accent: accentFor(agent.id), presence: 'online' as const })
  const providerName = (id?: string) => providers.find((provider) => provider.id === id)?.name || id || ''
  const providerOptions = providers.filter((provider) => provider.enabled || provider.id === form.llmProvider)
  const formProvider = providers.find((provider) => provider.id === form.llmProvider)
  const glmReasoning = form.harnessKind === 'pi' && formProvider && formProvider.kind !== 'anthropic'
    && knownModelCapability(form.llmModel).thinkingRequired && /^glm-5\.3$/i.test(form.llmModel)
  const showReasoning = glmReasoning || (form.harnessKind === 'pi' && formProvider?.kind === 'deepseek')
  const providerModels = selectableProviderModels(formProvider)
  const staleOfficialEdit = !nativeId && isUnregisteredOfficialModel(formProvider, form.llmModel)
  const modelOptions = form.llmModel && !providerModels.includes(form.llmModel) ? [form.llmModel, ...providerModels] : providerModels
  const selectedProviderObj = selected ? providers.find((provider) => provider.id === selected.llmProvider) : undefined
  const staleOfficialView = Boolean(selected && !selected.nativeRuntimeConnectionId && isUnregisteredOfficialModel(selectedProviderObj, selected.llmModel))
  const reloadSchedules = useCallback(() => api.schedules().then((result) => setSchedules(result.items || [])).catch(() => undefined), [])
  const agentSchedules = selected ? schedules.filter((schedule) => schedule.agent_id === selected.id) : []
  const toggleScheduleRow = async (schedule: Schedule) => {
    try { await api.toggleSchedule(schedule.id, schedule.version); await reloadSchedules() }
    catch (reason) { setAgentError(errorText(reason)) }
  }
  const removeScheduleRow = async (schedule: Schedule) => {
    try { await api.removeSchedule(schedule.id); await reloadSchedules() }
    catch (reason) { setAgentError(errorText(reason)) }
  }
  return <main className="flex min-w-0 flex-1 overflow-hidden bg-detail-canvas">
    <aside className={cn('flex min-h-0 w-[320px] shrink-0 flex-col border-r border-border bg-card max-[900px]:w-[285px] app-nav-pane', embedded && 'hidden')}>
      <header className="flex h-[54px] shrink-0 items-center justify-between border-b border-border px-4"><div className="flex items-center gap-2.5"><span className="grid size-8 place-items-center rounded-lg bg-secondary text-foreground/80 [&_svg]:size-4"><Bot /></span><div><h1 className="m-0 text-base font-semibold leading-tight">{tr('uiAgent')}</h1><p className="mt-0.5 text-[11px] text-muted-foreground">{agents.length} {tr('uiManageOrStartAChat')}</p></div></div></header>
      <div className="flex items-center gap-2 px-3.5 pt-2.5">
        <label className="conversation-search flex h-9 min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-border bg-secondary px-2.5 text-muted-foreground transition-[border-color,box-shadow] focus-within:border-ring/40 focus-within:bg-card focus-within:ring-[3px] focus-within:ring-primary/10 [&_svg]:size-4"><Search /><input className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={tr('uiSearchByNameFrameworkOrModel')} /></label>
        <Popover open={createMenuOpen} onOpenChange={setCreateMenuOpen}><PopoverTrigger asChild><button type="button" className="grid size-9 shrink-0 cursor-pointer place-items-center rounded-[10px] bg-primary text-primary-foreground shadow-xs transition-colors hover:bg-primary/90 [&_svg]:size-4" aria-label={tr('uiNewAgentOrTeam')} title={tr('uiNew')}><Plus /></button></PopoverTrigger><PopoverContent align="end" className="w-48 p-1.5"><button type="button" className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs hover:bg-accent" onClick={() => { setCreateMenuOpen(false); startCreate() }}><Bot className="size-4" />{tr('uiNewAgent')}</button><button type="button" className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs hover:bg-accent disabled:opacity-50" disabled={saving || agents.filter((agent) => isTeamRuntime(agent.harnessKind)).length < 2} title={agents.filter((agent) => isTeamRuntime(agent.harnessKind)).length < 2 ? tr('uiCreateAtLeastTwoAgentsFirst') : undefined} onClick={() => { setCreateMenuOpen(false); teamCreationRef.current?.create() }}><Users className="size-4" />{tr('uiNewAgentTeam')}</button></PopoverContent></Popover>
      </div>
      <div className="px-4 pt-3 pb-1.5 text-xs font-medium text-muted-foreground">{tr('uiAgentsAndTeams')}</div>
      {!embedded && <AgentTeams renderAvatar={room => <Avatar subject={{ id: `room:${room.id}`, kind: 'team', avatar: '群', avatarMembers: room.avatar_members, accent: accentFor(room.id) }} />} createRef={teamCreationRef} postgresHub={postgresHub} agents={agents} rooms={rooms} onChanged={async () => { await onChanged(); setRooms((await api.rooms()).items || []) }} onOpen={onOpenTeam} />}
      <div className="flex items-center justify-between px-4 pt-3 pb-1.5 text-xs font-medium text-muted-foreground"><span>{tr('uiAgent')}</span><span className="tabular-nums">{filtered.length}</span></div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2.5">{filtered.length ? filtered.map((agent) => <button type="button" key={agent.id} className={cn('flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] p-2.5 text-left transition-colors', selected?.id === agent.id && mode !== 'create' ? 'bg-[var(--row-active)]' : 'hover:bg-[var(--row-hover)]')} onClick={() => selectAgent(agent)}><Avatar subject={agentAvatar(agent)} /><span className="block min-w-0 flex-1"><span className="flex min-w-0 items-center justify-between gap-2"><strong className="truncate text-sm font-medium text-foreground">{agent.name}</strong></span><span className="mt-0.5 flex items-center justify-between gap-2 text-xs text-muted-foreground"><span className="truncate">{agentSubtitle(agent)}</span></span></span></button>) : <div className="flex h-[180px] flex-col items-center justify-center gap-2 text-xs text-muted-foreground">{agents.length ? <><Search className="size-5" /><span>{tr('uiNoMatchingAgents')}</span></> : <><Bot className="size-5" /><span>{tr('uiNoAgentsYet')}</span></>}</div>}</div>
    </aside>
    <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-detail-canvas">
      <DetailHeader
        leading={selected && mode !== 'create'
          ? <Avatar subject={mode === 'edit' ? { ...agentAvatar(selected), avatar: avatarText(form.name.trim() || selected.name, true), avatarDataUrl: form.avatarDataUrl } : agentAvatar(selected)} />
          : <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-secondary text-foreground/80 [&_svg]:size-5">{mode === 'create' ? <Plus /> : <Bot />}</span>}
        title={selected && mode !== 'create'
          ? (mode === 'edit' ? (form.name.trim() || selected.name) : selected.name)
          : (mode === 'create' ? tr('uiNewAgent') : tr('uiAgent'))}
        subtitle={selected && mode !== 'create'
          ? (mode === 'edit' ? tr('uiEditingProfileAndModelSettings') : `${tr('uiAgentAgentCenter')}${runtimeName(selected) || 'Agent'}`)
          : (mode === 'create' ? tr('uiEnterANameAndRoleYouCan') : tr('uiSelectAnAgentOnTheLeft'))}
        actions={<>
          {mode === 'view' && selected && <>
            <Button variant="outline" size="sm" onClick={() => startEdit(selected)}><Pencil className="size-3.5" />{tr('uiEdit')}</Button>
            <Button size="sm" onClick={() => onChat(selected)}><MessageCircleMore />{tr('uiMessage')}</Button>
          </>}
          {mode !== 'view' && <>
            <Button variant="outline" size="sm" disabled={saving} onClick={() => { if (mode === 'create') onCancelCreate?.(); setMode('view') }}>{tr('uiCancel')}</Button>
            <Button size="sm" disabled={!form.name.trim() || saving || staleOfficialEdit} onClick={() => void save()}>{saving && <LoaderCircle className="spin" />}{mode === 'create' ? tr('uiCreate') : tr('uiSave')}</Button>
          </>}
        </>}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {mode === 'view' && !selected && !(selectedRow?.summary && !agentError) ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-muted-foreground">
            <span className="grid size-12 place-items-center rounded-2xl bg-secondary text-foreground/70"><Bot className="size-6" /></span>
            <h2 className="mt-2 mb-0 text-base font-semibold text-foreground">{agents.length ? tr('uiSelectAnAgent') : tr('uiNoAgentsYet')}</h2>
            <p className="m-0 max-w-xs text-xs leading-relaxed">{agents.length ? tr('uiChooseAnAgentToReviewSettingsMake') : tr('uiStartByGivingYourAssistantAName')}</p>
            <Button className="mt-3" size="sm" onClick={startCreate}><Plus className="size-4" />{tr('uiCreateAgent')}</Button>
          </div>
        ) : (
          <DetailPage>
            {agentError && (
              <Alert variant="destructive" className="pr-10">
                <AlertIcon variant="destructive" />
                <AlertDescription className="text-xs">{agentError}</AlertDescription>
                <button type="button" aria-label={tr('uiDismissError')} className="absolute right-3 top-3 rounded-md p-1 text-current/70 hover:text-current" onClick={() => setAgentError('')}><X className="size-3.5" /></button>
              </Alert>
            )}
            {mode === 'view' && selectedRow?.summary && !selected && !agentError && (
              <InsetGroup padded>
                <div aria-busy="true" className="flex items-center gap-2.5 py-2 text-sm text-muted-foreground">
                  <LoaderCircle className="spin size-4" />
                  <span role="status">{tr('uiLoadingAgentSettings', {name: selectedRow.name})}</span>
                </div>
              </InsetGroup>
            )}
            {mode === 'view' && staleOfficialView && selected && (
              <Alert variant="warning">
                <AlertIcon variant="warning" />
                <AlertDescription className="text-xs">
                  {tr('uiTheSelectedModel')}{selected.llmModel}{tr('uiIsMissingFromThePreviewQuotaPool')}{providerName(selected.llmProvider)}{tr('uiTasksWillBeRejectedSelectEditAnd')}
                </AlertDescription>
              </Alert>
            )}
            {(selected || mode === 'create') && (
              <Section title={tr('uiProfile')}>
                {mode === 'view' && selected ? (
                  <InsetGroup as="dl">
                    <PropertyRow label={tr('uiRuntime')} value={selected.nativeRuntimeConnectionId ? runtimeName(selected) : runtimeCatalogEntry(selected.harnessKind)?.name || selected.harnessKind} />
                    {selected.nativeRuntimeConnectionId ? <>
                      <PropertyRow label={localText('Computer','运行设备')} value={connections.items.find(row=>row.id===selected.nativeRuntimeConnectionId)?.host.name || localText('Check Connectors','请检查连接器')} />
                      <PropertyRow label={tr('uiModel')} value={localText('Uses the tool’s account and settings','跟随原生工具的账号和设置')} />
                    </> : <>
                      <PropertyRow label={tr('uiModelProvider')} value={providerName(selected.llmProvider) || tr('uiUnassigned')} />
                      <PropertyRow label={tr('uiModel')} value={selected.llmModel || tr('uiDefaultModel')} />
                    </>}
                    {!selected.nativeRuntimeConnectionId && (
                      <PropertyRow label={tr('uiThinkingMode')} value={selected.harnessKind === 'pi' && selectedProviderObj?.kind !== 'anthropic' && /^glm-5\.3$/i.test(selected.llmModel || '') ? ({low:tr('uiFast'),high:tr('uiDeep'),max:tr('uiMaximum')} as Record<string,string>)[String(agentHarnessConfig(selected).reasoningEffort)] || tr('uiModelDefault') : selected.harnessKind === 'pi' && selectedProviderObj?.kind === 'deepseek' ? (agentHarnessConfig(selected).reasoningEffort && agentHarnessConfig(selected).reasoningEffort !== 'off' ? tr('uiOnAgentCenter') : tr('uiOffAgentCenter')) : tr('uiSetByTheRuntimeOrModel')} />
                    )}
                    {selected.createdAt && <PropertyRow label={tr('uiCreated')} value={new Date(selected.createdAt).toLocaleDateString(currentLanguage())} />}
                    {!selected.nativeRuntimeConnectionId && <PropertyRow label={tr('uiSystemPrompt')} multiline value={<div className="max-h-[240px] overflow-y-auto whitespace-pre-wrap">{agentSystemPrompt(selected).trim() ? agentSystemPrompt(selected) : tr('uiUsingTheDefaultSystemPrompt')}</div>} />}
                  </InsetGroup>
                ) : (
                  <InsetGroup>
                    <div className="px-4 py-4">
                      <AvatarEditor name={form.name} kind="agent" identityId={mode === 'edit' ? selected?.id : undefined} value={form.avatarDataUrl} disabled={saving} onChange={(value) => setForm((current) => ({ ...current, avatarDataUrl: value }))} onError={setAgentError} />
                    </div>
                    <div className="space-y-4 px-4 py-4">
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor="agent-name">{tr('uiName')}</Label>
                        <Input id="agent-name" autoFocus value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} placeholder={tr('uiExampleResearchAssistant')} />
                      </div>
                      {!nativeId && <div className="flex flex-col gap-1.5">
                        <Label htmlFor="agent-system-prompt">{tr('uiSystemPrompt')}</Label>
                        <Textarea id="agent-system-prompt" className="min-h-[152px] leading-relaxed" rows={6} value={form.systemPrompt} onChange={(event) => setForm((current) => ({ ...current, systemPrompt: event.target.value }))} placeholder={tr('uiDescribeTheAgentSRoleDutiesOutput')} />
                        <p className="m-0 text-xs text-muted-foreground">{tr('uiLeaveBlankToUseTheDefaultPrompt')}</p>
                      </div>}
                    </div>
                    <div className="space-y-4 px-4 py-4">

                      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                        <div className="flex flex-col gap-1.5">
                          <Label htmlFor="agent-harness">{tr('uiRuntime')}</Label>
                          <NativeSelect id="agent-harness" className="w-full" value={nativeId?'native:'+nativeId:form.harnessKind} onChange={event=>{
                            const value=event.target.value
                            setNativeId(value.startsWith('native:')?value.slice(7):'')
                            if(!value.startsWith('native:'))setForm(current=>({...current,harnessKind:value}))
                          }}>
                            <optgroup label={localText('SynBeat managed','SynBeat 托管')}>{BUILTIN_RUNTIME_CATALOG.map(runtime=><option key={runtime.id} value={runtime.id}>{runtime.name}</option>)}</optgroup>
                            <optgroup label={localText('Connected tools','本机原生')}>
                              {nativeId&&!connections.items.some(row=>row.id===nativeId)&&<option disabled value={'native:'+nativeId}>{toolName(selected?.nativeHarness)} · {localText('Unavailable','不可用')}</option>}
                              {connections.items.filter(row=>!row.revokedAt||row.id===nativeId).map(row=><option key={row.id} disabled={!!row.revokedAt||!row.host.online} value={'native:'+row.id}>{toolName(row.harnessKind)} · {row.host.name}{row.revokedAt?localText(' (disconnected)','（已断开）'):!row.host.online?localText(' (offline)','（离线）'):''}</option>)}
                            </optgroup>
                          </NativeSelect>
                          <p className="text-xs text-muted-foreground">{connections.error || localText('Add Codex or Claude Code in Connectors.','在「连接器」中添加 Codex 或 Claude Code。')}</p>
                        </div>
                        {nativeId ? <p className="self-center text-xs text-muted-foreground">{localText('Model, reasoning and billing follow the connected tool. Private chats only.','模型、思考模式和计费跟随原生工具。仅支持本人私聊。')}</p> : <>
                        <div className="flex flex-col gap-1.5">
                          <Label htmlFor="agent-provider">{tr('uiModelProvider')}</Label>
                          <NativeSelect id="agent-provider" className="w-full" value={form.llmProvider} onChange={(event) => { const id = event.target.value; const nextProvider = providers.find((provider) => provider.id === id); const models = selectableProviderModels(nextProvider); setForm((current) => ({ ...current, reasoningEffort: 'off', llmProvider: id, llmModel: current.llmModel && models.includes(current.llmModel) ? current.llmModel : defaultModelForProvider(nextProvider) })) }}><option value="">{tr('uiUnassigned')}</option>{providerOptions.map((provider) => <option key={provider.id} value={provider.id}>{provider.name}{provider.official_pool ? tr('uiPreviewQuota') : ''}</option>)}</NativeSelect>
                        </div>
                        <div className={cn('flex flex-col gap-1.5', !showReasoning && 'sm:col-span-2')}>
                          <Label htmlFor="agent-model">{tr('uiModel')}</Label>
                          {modelOptions.length || formProvider?.official_pool ? <NativeSelect id="agent-model" className="w-full" value={form.llmModel} onChange={(event) => setForm((current) => ({ ...current, reasoningEffort: 'off', llmModel: event.target.value }))}><option value="">{formProvider?.official_pool ? tr('uiChooseARegisteredPreviewModel') : tr('uiUnspecified')}</option>{modelOptions.map((model) => <option key={model} value={model}>{model}{isUnregisteredOfficialModel(formProvider, model) ? tr('uiUnregisteredAndUnavailable') : formProvider?.modelCapabilities?.[model]?.imageInput ? tr('uiSupportsImages') : ''}</option>)}</NativeSelect> : <Input id="agent-model" value={form.llmModel} onChange={(event) => setForm((current) => ({ ...current, reasoningEffort: 'off', llmModel: event.target.value }))} placeholder={tr('uiExampleDeepseekChat')} />}
                        </div>
                        {showReasoning && (
                          <div className="flex flex-col gap-1.5">
                            <Label htmlFor="agent-reasoning">{glmReasoning ? tr('uiReasoningEffort') : tr('uiThinkingMode')}</Label>
                            <NativeSelect id="agent-reasoning" className="w-full" value={form.reasoningEffort} onChange={event => setForm(current => ({ ...current, reasoningEffort: event.target.value }))}>
                              {glmReasoning ? <><option value="off">{tr('uiModelDefault')}</option><option value="low">{tr('uiFast')}</option><option value="high">{tr('uiDeep')}</option><option value="max">{tr('uiMaximum')}</option></> :
                                <><option value="off">{tr('uiOffAgentCenter')}</option><option value="high">{tr('uiOnAgentCenter')}</option></>}
                            </NativeSelect>
                          </div>
                        )}
                        </>}
                      </div>
                      {!nativeId && <>
                      {staleOfficialEdit && (
                        <Alert variant="warning">
                          <AlertIcon variant="warning" />
                          <AlertDescription className="text-xs">{tr('uiQuotaError', {model: form.llmModel})}</AlertDescription>
                        </Alert>
                      )}
                      {formProvider?.official_pool && !providerModels.length && (
                        <p className="m-0 text-xs text-destructive">{tr('uiNoRegisteredModelsAreAvailableAskYour')}</p>
                      )}
                      <p className="m-0 text-xs text-muted-foreground">{[formProvider?.official_pool ? tr('uiThisOrganizationPreviewPoolSupportsRegisteredModels') : formProvider?.shared ? tr('uiYourOrganizationProvidesThisServiceRequestsCount') : tr('uiPlatformDefaultsApplyWhenNoProviderOr'), mode === 'edit' ? tr('uiChangesApplyImmediatelyToConversationsWithoutA') : '', form.harnessKind === 'pi' && formProvider?.kind === 'deepseek' ? tr('uiThinkingModeMayTakeLongerReasoningAppears') : ''].filter(Boolean).join(currentLanguage() === 'en' ? ' ' : '')}</p>
                      </>}
                    </div>
                  </InsetGroup>
                )}
              </Section>
            )}
            {selected && mode !== 'create' && (
              <div className={cn('space-y-7 transition-opacity', mode === 'edit' && 'pointer-events-none select-none opacity-50')} aria-disabled={mode === 'edit' || undefined}>
                {selected.createdBy === username && <AgentFollowupSettings key={`followups:${selected.id}`} agentId={selected.id} />}
                <Section
                  title={tr('uiScheduledTasks')}
                  count={agentSchedules.length}
                  action={<Button variant="outline" size="sm" onClick={() => setScheduleEditing('new')}><Plus className="size-3.5" />{tr('uiNew')}</Button>}
                >
                  {agentSchedules.length ? (
                    <InsetGroup>
                      {agentSchedules.map((schedule) => (
                        <div className="flex items-center gap-3 px-4 py-3" key={schedule.id}>
                          <span className={cn('size-2 shrink-0 rounded-full', schedule.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/40')} />
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 items-center gap-2">
                              <strong className="truncate text-sm font-medium text-foreground">{schedule.name}</strong>
                              <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">{rooms.find((room) => room.id === schedule.room_id)?.name || tr('uiDirectMessage')}</span>
                            </div>
                            <p className="m-0 mt-0.5 truncate font-mono text-xs text-muted-foreground">{schedule.cron_expression} · {schedule.timezone}{schedule.last_run_at ? `${tr('uiLastRun')}${displayTime(schedule.last_run_at)}` : ''}</p>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" aria-label={tr('uiEditScheduledTask')} onClick={() => setScheduleEditing(schedule)}><Pencil className="size-3.5" /></Button>
                            <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" aria-label={schedule.enabled ? tr('uiDisable') : tr('uiEnable')} title={schedule.enabled ? tr('uiDisable') : tr('uiEnable')} onClick={() => void toggleScheduleRow(schedule)}>{schedule.enabled ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}</Button>
                            <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive" aria-label={tr('uiDeleteScheduledTask')} onClick={() => void removeScheduleRow(schedule)}><Trash2 className="size-3.5" /></Button>
                          </div>
                        </div>
                      ))}
                    </InsetGroup>
                  ) : (
                    <EmptyCard description={`${tr('uiCreateAScheduleFor')}${selected.name}${tr('uiToRunRegularlyAndReportInA')}`} />
                  )}
                </Section>
                <DangerZone items={[{ label: tr('uiDeleteAgent'), description: tr('uiPastWorkWillRemainButYouWill'), actionLabel: tr('uiDeleteAgent'), ariaLabel: `${tr('uiDelete')}${selected.name}`, icon: <Trash2 className="size-3.5" />, onAction: () => setRemoving(selected) }]} />
              </div>
            )}
          </DetailPage>
        )}
      </div>
    </section>
    {removing && <Dialog open onOpenChange={(open) => { if (!open) setRemoving(null) }}>
      <DialogContent className="max-w-[390px]" role="alertdialog" hideClose><DialogHeader><DialogTitle>{tr('uiRemoveAgentQuestion', {name: removing.name})}</DialogTitle><DialogDescription>{tr('uiPastWorkWillRemainButYouWill')}</DialogDescription></DialogHeader><DialogFooter className="mt-4 flex-row gap-2"><Button variant="secondary" onClick={() => setRemoving(null)}>{tr('uiCancel')}</Button><Button variant="destructive" onClick={() => void remove()}>{tr('uiConfirmDeletion')}</Button></DialogFooter></DialogContent>
    </Dialog>}
    {scheduleEditing && selected && <ScheduleDialog agent={selected} rooms={rooms} editing={scheduleEditing} onClose={() => setScheduleEditing(null)} onSaved={reloadSchedules} />}
  </main>
}


type MarketCard = CatalogCard & { kind: 'skill' | 'mcp' | 'agent' | 'agent_team'; example?: string; roles?: string[]; members?: import('./api').OfficialTemplateCard['members']; installation?: import('./api').OfficialInstallation; avatar_data_url?: string | null; avatar_members?: Room['avatar_members'] }

const isAgentTemplate = (card: MarketCard) => card.kind === 'agent' || card.kind === 'agent_team'
const marketIcon = (card: MarketCard) => card.kind === 'skill' ? <Sparkles /> : card.kind === 'mcp' ? <Wrench /> : card.kind === 'agent' ? <Bot /> : <Users />

type MarketView = 'browse' | 'mine' | 'admin'

function ContactsCenter({ identity, members, contacts, onChat, onChanged, embedded = false, requestedSelectionId, onRemoved }: {
  identity: Identity
  members: OrganizationMember[]
  contacts: OrganizationMember[]
  onChat: (member: OrganizationMember) => void
  onChanged: () => Promise<void>
  embedded?: boolean
  requestedSelectionId?: string
  onRemoved?: () => void
}) {
  const tr = useMessages()
  const orgRoleLabel: Record<string, string> = { owner: tr('orgOwner'), admin: tr('orgAdmin'), member: tr('orgMember'), viewer: tr('orgViewer') }
  const [query, setQuery] = useState('')
  const [adding, setAdding] = useState(false)
  const [selectedId, setSelectedId] = useState('')
  const [busyId, setBusyId] = useState('')
  const [contactError, setContactError] = useState('')
  useEffect(() => { if (requestedSelectionId) setSelectedId(requestedSelectionId) }, [requestedSelectionId])
  const contactIds = useMemo(() => new Set(contacts.map((member) => member.user_id)), [contacts])
  const needle = query.trim().toLowerCase()
  const shownContacts = contacts.filter((member) => !needle || `${member.username} ${member.email || ''}`.toLowerCase().includes(needle))
  const candidates = members.filter((member) => member.username !== identity.username && !contactIds.has(member.user_id) && (!needle || `${member.username} ${member.email || ''}`.toLowerCase().includes(needle)))
  const selected = contacts.find((member) => member.user_id === selectedId) || contacts[0] || null
  const avatarSubject = (member: OrganizationMember): Subject => ({
    id: `human:${member.user_id}`, kind: 'human', name: member.username, avatar: avatarText(member.username), avatarDataUrl: member.avatar_data_url, accent: accentFor(member.user_id),
    preview: member.membership_role || tr('uiUser'), time: '', unread: 0, meta: member.membership_role || tr('uiUser'), presence: 'online', member,
  })
  const add = async (member: OrganizationMember) => {
    setBusyId(member.user_id); setContactError('')
    try { await api.addContact(member.user_id); await onChanged(); setSelectedId(member.user_id); setAdding(false); setQuery('') }
    catch (reason) { setContactError(errorText(reason)) }
    finally { setBusyId('') }
  }
  const remove = async (member: OrganizationMember) => {
    setBusyId(member.user_id); setContactError('')
    try { await api.removeContact(member.user_id); setSelectedId(''); onRemoved?.(); await onChanged() }
    catch (reason) { setContactError(errorText(reason)) }
    finally { setBusyId('') }
  }
  return <main className="flex min-w-0 flex-1 overflow-hidden bg-canvas">
    <aside className={cn('flex min-h-0 w-[320px] shrink-0 flex-col border-r border-border bg-card max-[900px]:w-[285px] app-nav-pane', embedded && 'hidden')}>
      <header className="flex h-[54px] shrink-0 items-center justify-between border-b border-border px-4 pl-[19px]"><div className="flex items-center gap-[11px]"><span className="grid size-9 place-items-center rounded-[10px] bg-primary/10 text-primary [&_svg]:size-[17px]"><Users /></span><div><h1 className="m-0 text-base font-[670]">{tr('uiContacts')}</h1><p className="mt-0.5 text-[11px] text-muted-foreground">{contacts.length} {tr('uiContactsContactsCenter')}</p></div></div></header>
      <div className="flex items-center gap-2 px-3.5 pt-2.5">
        <label className="conversation-search flex h-[38px] min-w-0 flex-1 items-center gap-2 rounded-[9px] border border-border bg-secondary px-2.5 text-muted-foreground focus-within:border-ring/40 focus-within:bg-card focus-within:ring-[3px] focus-within:ring-primary/10 [&_svg]:size-4"><Search /><input className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={adding ? tr('uiSearchUsers') : tr('uiSearchContacts')} /></label>
        <button type="button" className={cn('grid size-[38px] shrink-0 place-items-center rounded-[9px] transition-colors [&_svg]:size-[17px]', adding ? 'bg-primary/10 text-primary hover:bg-primary/15' : 'bg-primary text-primary-foreground hover:bg-primary/90')} aria-label={adding ? tr('uiBackToContacts') : tr('uiAddContact')} title={adding ? tr('uiBackToContacts') : tr('uiAddContact')} onClick={() => { setAdding((value) => !value); setQuery(''); setContactError('') }}>{adding ? <Users /> : <UserPlus />}</button>
      </div>
      <div className="flex items-center justify-between px-[18px] pt-[11px] pb-1.5 text-[11px] font-[650] tracking-[0.04em] text-muted-foreground"><span>{adding ? tr('uiAddContact') : tr('uiMyContacts')}</span><span>{adding ? candidates.length : shownContacts.length}</span></div>
      {contactError && <button type="button" className="mx-2 mb-1 rounded-lg bg-destructive/10 px-2.5 py-2 text-left text-[11px] text-destructive" onClick={() => setContactError('')}>{contactError}</button>}
      <div className="min-h-0 flex-1 overflow-y-auto px-[7px] pb-2.5">{adding
        ? candidates.length ? candidates.map((member) => <div key={member.user_id} className="flex items-center gap-2.5 rounded-xl p-2.5 hover:bg-secondary/70"><Avatar subject={avatarSubject(member)} /><span className="min-w-0 flex-1"><strong className="block truncate text-[13px] font-[620]">{member.username}</strong><small className="mt-1 block truncate text-[11px] text-muted-foreground">{member.email || member.membership_role || tr('uiUser')}</small></span><Button size="sm" variant="secondary" disabled={Boolean(busyId)} onClick={() => void add(member)}>{busyId === member.user_id ? <LoaderCircle className="spin" /> : <UserPlus />}{tr('uiAdd')}</Button></div>) : <div className="flex h-[180px] flex-col items-center justify-center gap-2 text-xs text-muted-foreground"><UserPlus className="size-[19px]" /><span>{tr('uiNoMembersAvailableToAdd')}</span></div>
        : shownContacts.length ? shownContacts.map((member) => <button type="button" key={member.user_id} className={cn('flex w-full items-center gap-2.5 rounded-xl p-2.5 text-left', selected?.user_id === member.user_id ? 'bg-primary/10' : 'hover:bg-secondary/70')} onClick={() => setSelectedId(member.user_id)}><Avatar subject={avatarSubject(member)} /><span className="min-w-0 flex-1"><strong className="block truncate text-[13px] font-[620]">{member.username}</strong><small className="mt-1 block truncate text-[11px] text-muted-foreground">{member.membership_role || tr('uiUser')}</small></span></button>) : <div className="flex h-[180px] flex-col items-center justify-center gap-2 text-xs text-muted-foreground"><Users className="size-[19px]" /><span>{contacts.length ? tr('uiNoMatchingContacts') : tr('uiNoContactsYet')}</span><button type="button" className="text-primary" onClick={() => setAdding(true)}>{tr('uiAddContact')}</button></div>}
      </div>
    </aside>
    <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-detail-canvas">
      {selected && !adding ? <>
        <DetailHeader
          leading={<Avatar subject={avatarSubject(selected)} />}
          title={selected.username}
          subtitle={`${orgRoleLabel[selected.membership_role || ''] || selected.membership_role || tr('uiContact')}${selected.organization_name ? ` · ${selected.organization_name}` : ''}`}
          actions={<>
            <Button variant="outline" size="sm" className="border-destructive/25 text-destructive hover:bg-destructive/10 hover:text-destructive" disabled={busyId === selected.user_id} onClick={() => void remove(selected)}><Trash2 className="size-3.5" />{tr('uiRemove')}</Button>
            <Button size="sm" onClick={() => onChat(selected)}><MessageCircleMore />{tr('uiMessage')}</Button>
          </>}
        />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <DetailPage>
            {contactError && <Alert variant="destructive"><AlertIcon variant="destructive" /><AlertDescription className="text-xs">{contactError}</AlertDescription></Alert>}
            <Section title={tr('uiProfile')}>
              <InsetGroup as="dl">
                <PropertyRow label={tr('uiUsername')} value={selected.username} />
                <PropertyRow label={tr('uiEmail')} value={selected.email || tr('uiNotProvided')} />
                <PropertyRow label={tr('uiOrganization')} value={selected.organization_name || tr('uiCurrentOrganization')} />
                <PropertyRow label={tr('uiOrganizationRole')} value={orgRoleLabel[selected.membership_role || ''] || selected.membership_role || tr('uiMember')} />
              </InsetGroup>
            </Section>
          </DetailPage>
        </div>
      </> : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-muted-foreground">
          <span className="grid size-12 place-items-center rounded-2xl bg-secondary text-foreground/70"><Users className="size-6" /></span>
          <h2 className="mt-2 mb-0 text-base font-semibold text-foreground">{adding ? tr('uiAddContact') : tr('uiChooseAContact')}</h2>
          <p className="m-0 max-w-xs text-xs leading-relaxed">{tr('uiAddContactsToFindColleaguesQuicklyRecent')}</p>
        </div>
      )}
    </section>
  </main>
}

function CollapsibleGroupHeader({ label, count, expanded, onToggle }: { label: string; count: number; expanded: boolean; onToggle: () => void }) {
  return <button type="button" className="flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground max-[760px]:min-h-11" onClick={onToggle} aria-expanded={expanded}><ChevronDown className={cn('size-3.5 transition-transform', !expanded && '-rotate-90')} /><span>{label}</span><span className="ml-auto tabular-nums">{count}</span></button>
}

function PeopleCenter({ identity, members, contacts, agents, rooms, onChatMember, onChatAgent, onOpenTeam, onChanged, requestedAction, onActionHandled, onCreateRoom, loadStatus }: {
  loadStatus?: ReactNode
  identity: Identity
  members: OrganizationMember[]
  contacts: OrganizationMember[]
  agents: Agent[]
  rooms: Room[]
  onChatMember: (member: OrganizationMember) => void
  onChatAgent: (agent: Agent) => void
  onOpenTeam: (room: Room) => void
  onChanged: () => Promise<void>
  requestedAction?: 'add-contact' | 'create-agent' | null
  onCreateRoom: () => void
  onActionHandled?: () => void
}) {
  const mobile = useMobileViewport()
  const tr = useMessages()
  const [query, setQuery] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const [mobileDetails, setMobileDetails] = useState(false)
  const [adding, setAdding] = useState(false)
  const [selection, setSelection] = useState<{ kind: 'human' | 'agent' | 'team'; id: string } | null>(null)
  const [createRequest, setCreateRequest] = useState(0)
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')
  const [expandedGroups, setExpandedGroups] = useState({ human: true, agent: true, teams: true })
  useEffect(() => {
    if (requestedAction === 'add-contact') { setAdding(true); setQuery(''); setCreateRequest(0); onActionHandled?.() }
    if (requestedAction === 'create-agent') { setMobileDetails(true); setAdding(false); setSelection({ kind: 'agent', id: '' }); setCreateRequest(value => value + 1); onActionHandled?.() }
  }, [requestedAction, onActionHandled])
  const toggleGroup = (group: 'human' | 'agent' | 'teams') => setExpandedGroups((current) => ({ ...current, [group]: !current[group] }))
  const teamCreationRef = useRef<AgentTeamsHandle>(null)
  const needle = query.trim().toLowerCase()
  const shownContacts = contacts.filter((member) => !needle || `${member.username} ${member.email || ''}`.toLowerCase().includes(needle))
  const shownAgents = agents.filter((agent) => !needle || `${agent.name} ${runtimeName(agent)} ${agent.nativeRuntimeConnectionId?'':agent.llmModel || ''}`.toLowerCase().includes(needle))
  const shownTeams = rooms.filter((room) => room.status === 'active' && room.conversation_kind === 'agent_team' && (!needle || `${room.name} ${room.description || ''}`.toLowerCase().includes(needle)))
  const contactIds = new Set(contacts.map((member) => member.user_id))
  const candidates = members.filter((member) => member.username !== identity.username && !contactIds.has(member.user_id) && (!needle || `${member.username} ${member.email || ''}`.toLowerCase().includes(needle)))
  const activeSelection = selection && (selection.kind === 'team' ? rooms.some(room => room.id === selection.id && room.conversation_kind === 'agent_team' && room.status === 'active') : selection.kind === 'human' ? contacts.some((member) => member.user_id === selection.id) : agents.some((agent) => agent.id === selection.id) || selection.id === '')
    ? selection : contacts[0] ? { kind: 'human' as const, id: contacts[0].user_id } : agents[0] ? { kind: 'agent' as const, id: agents[0].id } : null
  const selectTeam = (room: Room) => { setMobileDetails(true); setAdding(false); setCreateRequest(0); setSelection({ kind: 'team', id: room.id }) }
  const selectedTeam = activeSelection?.kind === 'team' ? rooms.find(room => room.id === activeSelection.id) : null
  const avatarSubject = (member: OrganizationMember): Subject => ({ id: `human:${member.user_id}`, kind: 'human', name: member.username, avatar: avatarText(member.username), avatarDataUrl: member.avatar_data_url, accent: accentFor(member.user_id), preview: '', time: '', unread: 0, meta: '', presence: 'online', member })
  const addContact = async (member: OrganizationMember) => {
    setBusyId(member.user_id); setError('')
    try { await api.addContact(member.user_id); await onChanged(); setSelection({ kind: 'human', id: member.user_id }); setAdding(false); setQuery('') }
    catch (reason) { setError(errorText(reason)) }
    finally { setBusyId('') }
  }
  return <main data-mobile-detail={mobileDetails} className="people-center flex min-w-0 flex-1 overflow-hidden bg-detail-canvas">
    <aside className="flex min-h-0 w-[320px] shrink-0 flex-col border-r border-border bg-card max-[900px]:w-[285px] app-nav-pane">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4"><div className="flex shrink-0 items-center gap-2.5"><span className="grid size-8 place-items-center rounded-lg bg-secondary text-foreground/80 [&_svg]:size-4"><Users /></span><h1 className="m-0 text-base font-semibold leading-tight">{tr('uiContacts')}</h1></div><OrganizationDirectory compact onChanged={onChanged} /></header>
      {loadStatus}
      <div className="flex items-center gap-2 px-3.5 pt-2.5"><div className="conversation-search flex h-9 min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-border bg-secondary px-2.5 text-muted-foreground focus-within:border-ring/40 focus-within:bg-card focus-within:ring-[3px] focus-within:ring-primary/10 [&_svg]:size-4"><Search /><input className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground" ref={searchRef} aria-label={adding ? tr('uiSearchColleaguesToAdd') : tr('uiSearchContactsPeopleCenter')} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={adding ? tr('uiSearchUsers') : mobile ? tr('uiSearchContactsPeopleCenter') : tr('uiSearchColleaguesAgentsOrTeams')} />{query && <button type="button" aria-label={tr('uiClearSearch')} className="grid size-8 shrink-0 place-items-center rounded-md hover:text-foreground focus-visible:outline-ring" onClick={() => { setQuery(''); searchRef.current?.focus() }}><X aria-hidden="true" /></button>}</div><ConversationCreateMenu label={tr('uiAddToContacts')} agents={agents} onAddContact={() => { setCreateRequest(0); setAdding(true); setQuery('') }} onCreateRoom={onCreateRoom} onCreateAgent={() => { setMobileDetails(true); setAdding(false); setSelection({ kind: 'agent', id: '' }); setCreateRequest(value => value + 1) }} onCreateTeam={() => { setCreateRequest(0); teamCreationRef.current?.create() }} /></div>
      {error && <button type="button" className="mx-3 mt-2 rounded-lg bg-destructive/10 px-2.5 py-2 text-left text-xs text-destructive" onClick={() => setError('')}>{error}</button>}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2.5">
        {adding ? <>
          <div className="flex items-center justify-between px-2.5 pt-3 pb-1.5 text-xs font-medium text-muted-foreground"><span>{tr('uiAddColleague')}</span><button type="button" className="text-primary hover:underline" onClick={() => { setAdding(false); setQuery('') }}>{tr('uiDone')}</button></div>
          {candidates.length ? candidates.map((member) => <div key={member.user_id} className="flex items-center gap-2.5 rounded-[10px] p-2.5 transition-colors hover:bg-[var(--row-hover)]"><Avatar subject={avatarSubject(member)} /><span className="min-w-0 flex-1 truncate text-sm font-medium">{member.username}{member.organization_name && <small className="ml-1.5 text-xs font-normal text-muted-foreground">{member.organization_name}</small>}</span><Button size="sm" variant="outline" disabled={Boolean(busyId)} onClick={() => void addContact(member)}>{busyId === member.user_id ? <LoaderCircle className="spin" /> : <UserPlus />}{tr('uiAdd')}</Button></div>) : <div className="px-3 py-8 text-center text-xs text-muted-foreground">{identity.organization_id.startsWith('personal-') && !members.some(m => m.organization_name) ? tr('uiJoinAnOrganizationToFindColleaguesHere') : tr('uiNoMembersAvailableToAdd')}</div>}
          <div className="hidden"><AgentTeams renderAvatar={room => <Avatar subject={{ id: `room:${room.id}`, kind: 'team', avatar: '群', avatarMembers: room.avatar_members, accent: accentFor(room.id) }} />} createRef={teamCreationRef} postgresHub={isPostgresHub(identity.hub_capabilities)} agents={agents} rooms={rooms} onChanged={onChanged} onOpen={onOpenTeam} onSelect={selectTeam} selectedId={selectedTeam?.id} /></div>
        </> : <>
          <CollapsibleGroupHeader label={tr('colleagues')} count={shownContacts.length} expanded={expandedGroups.human} onToggle={() => toggleGroup('human')} />
          {expandedGroups.human && <div className="space-y-0.5 pl-1">{shownContacts.length ? shownContacts.map((member) => <ContactRow key={member.user_id} name={member.username} organization={member.organization_name}
            avatar={<Avatar subject={avatarSubject(member)} />} selected={activeSelection?.kind === 'human' && activeSelection.id === member.user_id}
            onClick={() => { setMobileDetails(true); setCreateRequest(0); setSelection({ kind: 'human', id: member.user_id }) }} />) : <div className="px-2.5 py-2.5 text-xs text-muted-foreground">{tr('uiNoMatchingColleagues')}</div>}</div>}
          <CollapsibleGroupHeader label={tr('agents')} count={shownAgents.length} expanded={expandedGroups.agent} onToggle={() => toggleGroup('agent')} />
          {expandedGroups.agent && <div className="space-y-0.5 pl-1">{shownAgents.length ? shownAgents.map((agent) => <ContactRow key={agent.id} name={agent.name}
            avatar={<Avatar subject={{ id: agent.id, kind: 'agent', avatar: avatarText(agent.name, true), avatarDataUrl: agent.avatarDataUrl, accent: accentFor(agent.id), presence: 'online' }} />}
            selected={activeSelection?.kind === 'agent' && activeSelection.id === agent.id}
            onClick={() => { setMobileDetails(true); setCreateRequest(0); setSelection({ kind: 'agent', id: agent.id }) }} />) : <div className="px-2.5 py-2.5 text-xs text-muted-foreground">{tr('uiNoMatchingAgentsPeopleCenter')}</div>}</div>}
          <CollapsibleGroupHeader label={tr('agentTeams')} count={shownTeams.length} expanded={expandedGroups.teams} onToggle={() => toggleGroup('teams')} />
          <div className={expandedGroups.teams ? 'space-y-0.5 pl-1' : 'hidden'}><AgentTeams renderAvatar={room => <Avatar subject={{ id: `room:${room.id}`, kind: 'team', avatar: '群', avatarMembers: room.avatar_members, accent: accentFor(room.id) }} />} createRef={teamCreationRef} postgresHub={isPostgresHub(identity.hub_capabilities)} agents={agents} rooms={shownTeams} onChanged={onChanged} onOpen={onOpenTeam} onSelect={selectTeam} selectedId={selectedTeam?.id} />{shownTeams.length === 0 && <div className="px-2.5 py-2.5 text-xs text-muted-foreground">{tr('uiNoMatchingTeams')}</div>}</div>
        </>}
      </div>
    </aside>
    <div className="contact-detail-pane flex min-h-0 min-w-0 flex-1 flex-col bg-detail-canvas"><button type="button" className="hidden min-h-12 shrink-0 items-center gap-2 border-b border-border bg-card px-4 text-sm font-medium max-[760px]:flex" onClick={() => setMobileDetails(false)}><ArrowLeft className="size-4" />{tr('uiBackToContactsPeopleCenter')}</button>
    {adding ? <section className="flex min-w-0 flex-1 items-center justify-center text-xs text-muted-foreground">{tr('uiSelectAColleagueOnTheLeftTo')}</section> : selectedTeam ? <AgentTeamDetails key={selectedTeam.id} room={selectedTeam} taskBackend={roomTaskBackend(selectedTeam, identity.hub_capabilities)} agents={agents} onChat={() => onOpenTeam(selectedTeam)} onChanged={onChanged} onRemoved={() => setSelection(null)} /> : activeSelection?.kind === 'human' ? <ContactsCenter embedded identity={identity} members={members} contacts={contacts} requestedSelectionId={activeSelection.id} onChanged={onChanged} onRemoved={() => setSelection(null)} onChat={onChatMember} /> : activeSelection?.kind === 'agent' ? <AgentCenter embedded agents={agents} postgresHub={isPostgresHub(identity.hub_capabilities)} username={identity.username} requestedSelectionId={activeSelection.id} createRequest={createRequest} onCreated={(id) => { setCreateRequest(0); setSelection({ kind: 'agent', id }) }} onCancelCreate={() => { setCreateRequest(0); setSelection(null) }} onChanged={onChanged} onOpenTeam={onOpenTeam} onChat={onChatAgent} /> : <section className="flex min-w-0 flex-1 items-center justify-center text-xs text-muted-foreground">{tr('uiAddAColleagueOrCreateAnAgent')}</section>}
    </div>
  </main>
}

function MarketCenter({ rooms, agents, identity, onChanged, onOpen }: { rooms: Room[]; agents: Agent[]; identity: Identity; onChanged: () => Promise<void>; onOpen: (id: string) => void }) {
  const mobile = useMobileViewport()
  const tr = useMessages()
  const marketKindLabel = { skill: 'Skill', mcp: 'MCP', agent: tr('agent'), agent_team: tr('workAgentTeam') }
  const canReview = identity.role === 'admin' || ['owner', 'admin'].includes(identity.membership_role)
  const [view, setView] = useState<MarketView>('browse')
  const [status, setStatus] = useState<CatalogStatus | null>(null)
  const [cards, setCards] = useState<MarketCard[]>([])
  const [nextPages,setNextPages] = useState<{skill:number|null;mcp:number|null}>({skill:null,mcp:null})
  const [moreLoading,setMoreLoading] = useState(false)
  const catalogGeneration = useRef(0)
  const [installs, setInstalls] = useState<CatalogInstall[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [marketGroupsExpanded, setMarketGroupsExpanded] = useState({ skill: true, mcp: true, agent: true, agent_team: true })
  const [officialModel, setOfficialModel] = useState<import('./api').OfficialModel | null>(null)
  const [selectedId, setSelectedId] = useState('')
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false)
  const [workspaceId, setWorkspaceId] = useState('')
  const [mutating, setMutating] = useState(false)
  const [marketError, setMarketError] = useState('')
  const [publishOpen, setPublishOpen] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [published, setPublished] = useState<{ name: string; version: string; approved: boolean } | null>(null)

  const load = useCallback(async () => {
    catalogGeneration.current++; setLoading(true); setMarketError('')
    const failures = await Promise.allSettled([
      (async () => {
        const official = await api.officialTemplates()
        setOfficialModel(official.model)
        setCards(current => [...current.filter(card => card.kind === 'skill' || card.kind === 'mcp'), ...official.items])
        setLoading(false)
      })(),
      (async () => {
        const catalogStatus = await api.catalogStatus()
        setStatus(catalogStatus)
        if (!catalogStatus.configured) { setInstalls([]); setCards(current => current.filter(card => card.kind !== 'skill' && card.kind !== 'mcp')); return }
        const [skillResult, mcpResult, installResult] = await Promise.all([api.catalogSkills(), api.catalogMcps(), api.catalogInstalls()])
        setInstalls(installResult.items || [])
        setNextPages({skill:skillResult.next_offset??null,mcp:mcpResult.next_offset??null})
        setCards(current => [...(skillResult.items || []).map(card => ({ ...card, kind: 'skill' as const })), ...(mcpResult.items || []).map(card => ({ ...card, kind: 'mcp' as const })), ...current.filter(card => card.kind !== 'skill' && card.kind !== 'mcp')])
        setLoading(false)
      })(),
    ])
    setMarketError(failures.flatMap(result => result.status === 'rejected' ? [errorText(result.reason)] : []).join('；'))
    setLoading(false)
  }, [])
  useEffect(() => { void load() }, [load])
  useEffect(() => { if (!workspaceId) setWorkspaceId(rooms[0]?.workspace_id || '') }, [workspaceId, rooms])

  const loadMore = async (kind:'skill'|'mcp') => {
    const offset=nextPages[kind],generation=catalogGeneration.current
    if(offset===null||moreLoading)return
    setMoreLoading(true)
    try {
      const result=await (kind==='skill'?api.catalogSkills(offset):api.catalogMcps(offset))
      if(generation!==catalogGeneration.current)return
      if(result.next_offset!=null&&result.next_offset<=offset)throw new Error(tr('workspaceInvalidPageRefreshTheCatalog'))
      setCards(current=>[...current.filter(card=>card.kind!==kind||!result.items.some(row=>row.id===card.id)),...result.items.map(card=>({...card,kind}))])
      setNextPages(current=>({...current,[kind]:result.next_offset??null}))
    } catch(error) { if(generation===catalogGeneration.current)setMarketError(errorText(error)) }
    finally { setMoreLoading(false) }
  }
  const needle = query.trim().toLowerCase()
  const visibleCards = cards.filter((card) => !needle || `${card.name} ${card.description} ${card.author || ''}`.toLowerCase().includes(needle))
  const marketGroups = ([['skill', 'Skill'], ['mcp', 'MCP'], ['agent', tr('uiAgent')], ['agent_team', tr('uiAgentTeam')]] as const).map(([kind, label]) => ({ kind, label, items: visibleCards.filter((card) => card.kind === kind) }))
  const selected = cards.find((card) => card.id === selectedId) || null
  const targetRoom = rooms.find((room) => room.workspace_id === workspaceId)
  const targetName = targetRoom?.name || ''
  const selectedInstall = selected ? installs.find((entry) => entry.enabled && entry.workspaceId === workspaceId && entry.itemId === selected.id) : undefined
  const installCount = (id: string) => installs.filter((entry) => entry.enabled && entry.itemId === id).length
  const marketPortrait = (card: MarketCard, small = false) => {
    if (!isAgentTemplate(card)) return marketIcon(card)
    if (card.kind === 'agent') {
      const installed = card.installation?.available ? agents.find(a => a.id === card.installation?.agent_id) : undefined
      return <Avatar small={small} subject={{ kind: 'agent', id: `agent:${installed?.id || card.id}`, avatar: avatarText(card.name, true), accent: accentFor(card.id), avatarDataUrl: installed ? installed.avatarDataUrl : card.avatar_data_url }} />
    }
    return <Avatar small={small} subject={{ kind: 'team', id: `template:${card.id}`, avatar: '群', accent: accentFor(card.id), avatarMembers: templateMembers(card) }} />
  }
  const renderMarketCard = (card: MarketCard) => <button type="button" key={card.id} className={cn('flex w-full cursor-pointer items-start gap-2.5 rounded-[10px] p-2.5 text-left transition-colors', selected?.id === card.id ? 'bg-[var(--row-active)]' : 'hover:bg-[var(--row-hover)]')} onClick={() => { setSelectedId(card.id); setMobileDetailOpen(true) }}><span className={cn('grid size-10 shrink-0 place-items-center rounded-xl [&>svg]:size-4', selected?.id === card.id ? 'bg-card text-foreground shadow-xs' : 'bg-secondary text-muted-foreground')}>{marketPortrait(card)}</span><span className="block min-w-0 flex-1"><span className="flex min-w-0 items-center justify-between gap-2"><strong className="truncate text-sm font-medium text-foreground">{card.name}</strong><small className="shrink-0 text-[11px] text-muted-foreground">{marketKindLabel[card.kind]}</small></span><span className="mt-0.5 block truncate text-xs text-muted-foreground">{card.description || tr('workspaceNoDescription')}</span><span className="mt-1.5 flex flex-wrap items-center gap-1.5">{card.version && <em className="rounded-md bg-secondary px-1.5 py-0.5 text-[11px] font-medium not-italic text-muted-foreground">v{card.version}</em>}{card.installation?.available && <em className="rounded-md bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium not-italic text-emerald-700 dark:text-emerald-400">{tr('workspaceAdded')}</em>}{installCount(card.id) > 0 && <em className="rounded-md bg-secondary px-1.5 py-0.5 text-[11px] font-medium not-italic text-foreground/80">{installCount(card.id)} {tr('workspaceSpacesInstalled')}</em>}</span></span></button>

  const mutateInstall = async (remove: boolean) => {
    if (!selected || !workspaceId || !targetRoom || mutating) return
    setMutating(true); setMarketError('')
    try {
      if (remove) {
        if(selectedInstall?.revision !== undefined) await api.catalogUninstall(selected.id, workspaceId, selectedInstall)
        else await api.catalogUninstallFromRoom(selected.id, targetRoom.id)
      } else if(selected.version_id) await api.catalogInstall(selected.id, workspaceId, undefined, installs.find(row => row.itemId === selected.id && row.workspaceId === workspaceId), selected.version_id)
      else await api.catalogInstallToRoom(selected.id, targetRoom.id, selected.version)
      const next = await api.catalogInstalls()
      setInstalls(next.items || [])
    } catch (reason) { setMarketError(errorText(reason)) }
    finally { setMutating(false) }
  }

  const addTemplate = async () => {
    if (!selected || mutating) return
    setMutating(true); setMarketError('')
    try {
      const installed = await api.installOfficialTemplate(selected.id)
      await onChanged(); await load()
      onOpen(installed.room_id ? `room:${installed.room_id}` : `agent:${installed.agent_id}`)
    } catch (reason) { setMarketError(errorText(reason)) }
    finally { setMutating(false) }
  }
  const download = async () => {
    if (!selected || downloading) return
    setDownloading(true); setMarketError('')
    try {
      const blob = await downloadSkillArchive(selected.id)
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${selected.id}-v${selected.version || ''}.zip`
      link.click()
      URL.revokeObjectURL(url)
    } catch (reason) { setMarketError(errorText(reason)) }
    finally { setDownloading(false) }
  }

  if (view !== 'browse') return <ManagedMarketCenter view={view} setView={setView} identity={identity} canReview={canReview} />



  return <div data-market-view="browse" data-mobile-detail={Boolean(selected && mobileDetailOpen)} className="market-center flex min-h-0 min-w-0 flex-1 overflow-hidden bg-detail-canvas">
    <aside className="flex min-h-0 w-[320px] shrink-0 flex-col border-r border-border bg-card max-[900px]:w-[285px] app-nav-pane">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4"><div className="flex items-center gap-2.5"><span className="grid size-8 place-items-center rounded-lg bg-secondary text-foreground/80 [&>svg]:size-4"><Store /></span><h1 className="m-0 text-base font-semibold leading-tight">{tr('market')}</h1></div></header>
      <MarketViewTabs view={view} setView={setView} canReview={canReview} />
      <div className="flex items-center gap-2 px-3.5 pt-2.5">
        <label className="conversation-search flex h-9 min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-border bg-secondary px-2.5 text-muted-foreground transition-[border-color,box-shadow] focus-within:border-ring/40 focus-within:bg-card focus-within:ring-[3px] focus-within:ring-primary/10 [&>svg]:size-4"><Search /><input className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground" value={query} onChange={(event) => setQuery(event.target.value)} aria-label={tr('workspaceSearchByNameDescriptionOrAuthor')} placeholder={mobile ? tr('workspaceSearchListings') : tr('workspaceSearchByNameDescriptionOrAuthor')} /></label>
        <button type="button" className="grid size-9 shrink-0 cursor-pointer place-items-center rounded-[10px] bg-primary text-primary-foreground shadow-xs transition-colors hover:bg-primary/90 max-[760px]:size-11 [&>svg]:size-4" aria-label={tr('workspacePublishACapability')} title={tr('workspacePublishACapability')} onClick={() => setPublishOpen(true)}><Upload /></button>
      </div>
      {marketError && <button type="button" className="mx-3.5 mt-2 hidden min-h-11 shrink-0 items-center gap-2 rounded-lg bg-destructive/5 px-3 py-2 text-left text-xs text-destructive max-[760px]:flex" onClick={() => setMarketError('')}>{marketError}<X className="ml-auto size-4 shrink-0" /></button>}
      {published && <button type="button" className="mx-3.5 mt-2 flex cursor-pointer items-center justify-between gap-2 rounded-[10px] border border-emerald-500/25 bg-emerald-500/[0.06] px-3 py-2 text-left text-xs text-emerald-700 dark:text-emerald-400 [&_svg]:size-3.5" onClick={() => setPublished(null)}>「{published.name}」v{published.version} {published.approved ? tr('workspacePublished') : tr('workspaceSubmittedForReview')}<X /></button>}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-2.5">{loading ? <div className="flex h-[180px] flex-col items-center justify-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="spin size-5" /><span>{tr('workspaceLoadingMarketplace')}</span></div>
        : cards.length === 0 ? <div className="flex h-[180px] flex-col items-center justify-center gap-2 text-xs text-muted-foreground"><Store className="size-5" /><span>{tr('workspaceTheMarketplaceIsEmpty')}</span></div>
        : visibleCards.length ? marketGroups.filter((group) => !needle || group.items.length > 0).map((group) => <div key={group.kind}><CollapsibleGroupHeader label={group.label} count={group.items.length} expanded={marketGroupsExpanded[group.kind]} onToggle={() => setMarketGroupsExpanded((current) => ({ ...current, [group.kind]: !current[group.kind] }))} />{marketGroupsExpanded[group.kind] && <div className="space-y-0.5 pl-1">{group.items.map(renderMarketCard)}</div>}</div>)
        : <div className="flex h-[180px] flex-col items-center justify-center gap-2 text-xs text-muted-foreground"><Search className="size-5" /><span>{tr('workspaceNoMatchingCapabilities')}</span></div>}</div>
      <div className="flex gap-2 px-3.5 pb-2">{(['skill','mcp'] as const).map(kind=>nextPages[kind]!==null&&<Button key={kind} variant="ghost" size="sm" disabled={loading||moreLoading} onClick={()=>void loadMore(kind)}>{tr('workspaceLoadMore')} {kind==='skill'?tr('workspaceSkill'):'MCP'}</Button>)}</div>
    </aside>
    <section className="market-detail-pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-detail-canvas">
      <DetailHeader
        measure="market"
        backAction={<button type="button" className="market-detail-back hidden min-h-11 w-full items-center gap-2 text-xs font-medium text-muted-foreground hover:text-foreground max-[760px]:flex" onClick={() => setMobileDetailOpen(false)}><ArrowLeft className="size-4" />{tr('workspaceBackToMarketplace')}</button>}
        leading={selected
          ? <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-secondary text-foreground/80 [&>svg]:size-5">{marketPortrait(selected, true)}</span>
          : <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-secondary text-foreground/80 [&>svg]:size-5"><Store /></span>}
        title={selected ? selected.name : tr('market')}
        subtitle={selected ? `${marketKindLabel[selected.kind]}${selected.version ? ` · v${selected.version}` : ''}${selected.author ? ` · ${selected.author}` : ''}` : tr('workspaceSelectACapabilityOnTheLeft')}
        actionsClassName="market-detail-actions"
        actions={selected && <>
          {selected.kind === 'skill' && <Button variant="outline" size="sm" disabled={downloading} onClick={() => void download()}><Download className="size-3.5" />{downloading ? tr('workspaceDownloading2') : tr('workspaceDownload')}</Button>}
          {isAgentTemplate(selected) && <Button size="sm" disabled={mutating} onClick={() => void addTemplate()}>{mutating && <LoaderCircle className="spin" />}{selected.installation?.available ? tr('workspaceOpenChat') : tr('workspaceAddToMyAssistants')}</Button>}
        </>}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {selected ? (
          <DetailPage measure="market" className="market-overview">
            {status && !status.configured && (
              <Alert variant="info">
                <AlertIcon variant="info" />
                <AlertDescription className="text-xs">{tr('workspaceTheSkillMCPMarketplaceIsNotConfigured')}</AlertDescription>
              </Alert>
            )}
            {marketError && (
              <Alert variant="destructive" className="pr-10">
                <AlertIcon variant="destructive" />
                <AlertDescription className="text-xs">{marketError}</AlertDescription>
                <button type="button" aria-label={tr('uiDismissError')} className="absolute right-3 top-3 rounded-md p-1 text-current/70 hover:text-current" onClick={() => setMarketError('')}><X className="size-3.5" /></button>
              </Alert>
            )}
            {(selected.description || selected.url) && (
              <InsetGroup padded className="space-y-2">
                {selected.description && <p className="m-0 text-sm leading-relaxed text-foreground/90">{selected.description}</p>}
                {selected.url && <a className="inline-block break-all text-xs font-medium text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground" href={selected.url} target="_blank" rel="noreferrer">{selected.url}</a>}
              </InsetGroup>
            )}
            {isAgentTemplate(selected) && (
              <>
                {selected.kind === 'agent_team' && (
                  <Section title={tr('workspaceMembersAndRoles')} description={tr('workspaceAddingThisTeamCreatesAGroupChat')}>
                    <InsetGroup>
                      <div data-testid="market-team-members" className="grid grid-cols-1 divide-y divide-border/70 min-[740px]:grid-cols-2 min-[740px]:divide-y-0">
                        {templateMembers(selected).map((member, index) => (
                          <div key={`${selected.id}:${index}`} className="flex items-start gap-3 px-4 py-3.5 min-[740px]:border-b min-[740px]:border-border/70 min-[740px]:odd:border-r">
                            <Avatar subject={{ kind: 'agent', id: member.id, avatar: avatarText(member.name, true), accent: accentFor(member.id), avatarDataUrl: member.avatar_data_url }} />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <strong className="text-sm font-medium text-foreground">{member.name}</strong>
                                {member.role === 'steward' && <span className="rounded-md bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">{tr('workspaceTeamCoordinator')}</span>}
                              </div>
                              {member.description && <p className="m-0 mt-1 text-xs leading-relaxed text-muted-foreground">{member.description}</p>}
                            </div>
                          </div>
                        ))}
                      </div>
                    </InsetGroup>
                  </Section>
                )}
                {selected.example && (
                  <Section title={tr('workspaceExampleTasks')}>
                    <InsetGroup padded className="space-y-3">
                      <p className="m-0 whitespace-pre-wrap text-sm leading-relaxed text-foreground">{selected.example}</p>
                      <div className="space-y-1 border-t border-border/70 pt-3 text-xs leading-relaxed text-muted-foreground">
                        <p className="m-0">{officialModel?.configured ? tr('workspaceUsesASynBeatBetaModelByDefault', { count: officialModel.remaining_requests }) : officialModel?.reason || tr('workspaceCheckingModelSettings')}</p>
                        <p className="m-0">{tr('workspaceYourCopyHasItsOwnMemoryFiles')}</p>
                      </div>
                    </InsetGroup>
                  </Section>
                )}
              </>
            )}
            {Boolean(selected.dependencies?.length) && (
              <Section title={tr('workspaceDependencies')}>
                <InsetGroup padded>
                  <p className="m-0 text-xs leading-relaxed text-muted-foreground">{selected.dependencies!.map((dependency) => typeof dependency === 'string' ? dependency : `${dependency.id}${dependency.version ? `@${dependency.version}` : ''}`).join('、')}</p>
                </InsetGroup>
              </Section>
            )}
            <Section title={tr('workspaceInstallationInstructions')}>
              <InsetGroup>
                <SettingRow
                  label={isAgentTemplate(selected) ? tr('workspaceAddToMyList') : tr('workspaceInstallInAGroupSpace')}
                  description={isAgentTemplate(selected) ? tr('workspaceAddToYourListToStartChatting') : selected.kind === 'mcp' ? (selectedInstall ? tr('workspaceRegisteredInAndPinnedToVersionCompatible', { space: targetName || tr('workspaceCurrentSpace'), version: selectedInstall.version }) : tr('workspaceInstallationRegistersThisServiceInRuntimesThat', { space: targetName || tr('workspaceSelectedSpace') })) : (selectedInstall ? (selectedInstall.runtimeReady === false ? tr('workspaceAnOlderInstallationExistsInButIts', { space: targetName || tr('workspaceCurrentSpace') }) : tr('workspaceInstalledInAndPinnedToVersionAgents', { space: targetName || tr('workspaceCurrentSpace'), version: selectedInstall.version })) : tr('workspaceAgentsInCanShareThisSkillAfter', { space: targetName || tr('workspaceSelectedSpace') }))}
                  control={!isAgentTemplate(selected) && (
                    <div className="market-detail-actions flex flex-wrap items-center gap-2">
                      <NativeSelect className="detail-action-select w-[160px] max-w-full" innerClassName="text-xs" value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)} aria-label={tr('workspaceInstallInGroupChat')} title={tr('workspaceInstallInGroupChat')}>{rooms.map((room) => <option key={room.id} value={room.workspace_id}>{room.name}</option>)}</NativeSelect>
                      {selectedInstall
                        ? <>{selectedInstall.runtimeReady === false && <Button size="sm" disabled={mutating} onClick={() => void mutateInstall(false)}>{mutating && <LoaderCircle className="spin" />}{tr('workspaceRepairInstallation')}</Button>}<Button variant="outline" size="sm" className="border-destructive/25 text-destructive hover:bg-destructive/10 hover:text-destructive" disabled={mutating} onClick={() => void mutateInstall(true)}><Trash2 className="size-3.5" />{tr('workspaceUninstall')}</Button></>
                        : <Button size="sm" disabled={mutating || !workspaceId} onClick={() => void mutateInstall(false)}>{mutating && <LoaderCircle className="spin" />}{tr('workspaceInstall')}</Button>}
                    </div>
                  )}
                />
              </InsetGroup>
            </Section>
          </DetailPage>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-muted-foreground">
            <span className="grid size-12 place-items-center rounded-2xl bg-secondary text-foreground/70"><Store className="size-6" /></span>
            <h2 className="mt-2 mb-0 text-base font-semibold text-foreground">{cards.length ? tr('workspaceSelectACapability') : tr('workspaceTheMarketplaceIsEmpty')}</h2>
            <p className="m-0 max-w-xs text-xs leading-relaxed">{cards.length ? tr('workspaceViewDetailsAddAnAssistantOrTeam') : tr('workspaceApprovedSkillsAndMCPServicesAppearHere')}</p>
          </div>
        )}
      </div>
    </section>
    {publishOpen && <PublishSkillDialog onClose={() => setPublishOpen(false)} onPublished={async (card) => { setPublished({ name: card.name, version: card.version, approved: card.review_status === 'approved' }); await load() }} />}
  </div>
}


function MarketViewTabs({ view, setView, canReview }: { view: MarketView; setView: (view: MarketView) => void; canReview: boolean }) {
  const tr = useMessages()
  const items: Array<[MarketView, string]> = [['browse', tr('workspaceBrowse')], ['mine', tr('workspaceMyListings')], ...(canReview ? [['admin', tr('workspaceReview')] as [MarketView, string]] : [])]
  return <div role="tablist" aria-label={tr('workspaceMarketplaceView')} className={cn('mx-3.5 mt-1 grid gap-0.5 rounded-[10px] bg-secondary p-1 dark:bg-detail-canvas/90 dark:ring-1 dark:ring-inset dark:ring-border', canReview ? 'grid-cols-3' : 'grid-cols-2')}>
    {items.map(([id, label]) => <button type="button" key={id} role="tab" aria-selected={view === id} className={cn('cursor-pointer rounded-[7px] px-1.5 py-1.5 text-xs transition-colors', view === id ? 'bg-card font-medium text-foreground shadow-xs dark:bg-accent' : 'text-muted-foreground hover:text-foreground')} onClick={() => setView(id)}>{label}</button>)}
  </div>
}

const reviewText = { get pending() { return localText("Pending review", "待审核") }, get approved() { return localText("Approved", "已通过") }, get rejected() { return localText("Rejected", "已驳回") }, get revoked() { return localText("Revoked", "已撤销") } } as const
const lifecycleText = { get active() { return localText("Listed", "已上架") }, get unlisted() { return localText("Unlisted", "已下架") }, get suspended() { return localText("Disabled", "已停用") } } as const

function ManagedMarketCenter({ view, setView, identity, canReview }: { view: Exclude<MarketView, 'browse'>; setView: (view: MarketView) => void; identity: Identity; canReview: boolean }) {
  const tr = useMessages()
  const [publicReview,setPublicReview] = useState(false)
  const listGeneration = useRef(0)
  const [items, setItems] = useState<ManagedCatalogItem[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [versionPage, setVersionPage] = useState<{id:string; revision:number; items: ManagedCatalogItem['versions']; next:number|null} | null>(null)
  const [versionsLoading, setVersionsLoading] = useState(false)
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [publishedGroupsExpanded, setPublishedGroupsExpanded] = useState({ skill: true, mcp: true })
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [reason, setReason] = useState('')
  const [marketError, setMarketError] = useState('')
  const [publishOpen, setPublishOpen] = useState(false)
  const [publishTarget, setPublishTarget] = useState<ManagedCatalogItem | undefined>()
  const [published, setPublished] = useState<{ name: string; version: string; approved: boolean } | null>(null)

  const load = useCallback(async (offset = 0) => {
    const generation=++listGeneration.current
    setLoading(true); setMarketError('')
    try {
      const result = view === 'mine' ? await api.catalogMyItems(offset) : await api.catalogAdminItems(offset,publicReview)
      if(generation!==listGeneration.current)return
      const next = (result.items || []).map(item => ({...item, versions: item.versions || []}))
      setNextOffset(result.next_offset ?? null)
      if(!offset)setVersionPage(null)
      next.sort((a, b) => Number(b.has_pending_version || b.versions.some((version) => version.review_status === 'pending')) - Number(a.has_pending_version || a.versions.some((version) => version.review_status === 'pending')) || b.updated_at.localeCompare(a.updated_at))
      setItems(current => offset ? [...current.filter(item => !next.some(row => row.id === item.id)), ...next] : next)
      setSelectedId((current) => offset ? current : next.some((item) => item.id === current) ? current : (next[0]?.id || ''))
    } catch (error) { if(generation===listGeneration.current)setMarketError(errorText(error)) }
    finally { if(generation===listGeneration.current)setLoading(false) }
  }, [view,publicReview])
  useEffect(() => { void load() }, [load])

  const needle = query.trim().toLowerCase()
  const visible = items.filter((item) => !needle || `${item.name} ${item.description} ${item.published_by} ${item.id}`.toLowerCase().includes(needle))
  const publishedGroups = ([['skill', 'Skill'], ['mcp', 'MCP']] as const).map(([kind, label]) => ({ kind, label, items: visible.filter((item) => item.kind === kind) }))
  const selectedItem = items.find((item) => item.id === selectedId) || null
  const selected = selectedItem ? {...selectedItem, versions: versionPage?.id === selectedItem.id && versionPage.revision === selectedItem.revision ? versionPage.items : selectedItem.versions} : null
  useEffect(() => {
    if (!selectedItem || selectedItem.revision === undefined) return
    let active = true
    setVersionsLoading(true)
    api.catalogVersions(selectedItem.id).then(result => { if(active) setVersionPage({id:selectedItem.id,revision:selectedItem.revision!,items:result.items,next:result.next_offset}) })
      .catch(error => { if(active) setMarketError(errorText(error)) }).finally(() => { if(active) setVersionsLoading(false) })
    return () => { active = false }
  }, [selectedItem])
  const moreVersions = async () => {
    if (!selected || !versionPage || versionPage.next === null || versionsLoading) return
    const page = versionPage
    setVersionsLoading(true)
    try { const result = await api.catalogVersions(page.id,page.next!); setVersionPage(current => current === page ? {...page,items:[...page.items,...result.items],next:result.next_offset} : current) }
    catch(error) { setMarketError(errorText(error)) }
    finally { setVersionsLoading(false) }
  }
  const pendingVersion = selected?.versions.find((version) => version.review_status === 'pending')
  const renderManagedItem = (item: ManagedCatalogItem) => {
    const pending = item.has_pending_version || item.versions.some((version) => version.review_status === 'pending')
    return <button type="button" key={item.id} className={cn('flex w-full cursor-pointer items-start gap-2.5 rounded-[10px] p-2.5 text-left transition-colors', selected?.id === item.id ? 'bg-[var(--row-active)]' : 'hover:bg-[var(--row-hover)]')} onClick={() => { setSelectedId(item.id); setMobileDetailOpen(true) }}><span className={cn('grid size-10 shrink-0 place-items-center rounded-xl [&_svg]:size-4', selected?.id === item.id ? 'bg-card text-foreground shadow-xs' : 'bg-secondary text-muted-foreground')}>{item.kind === 'skill' ? <Sparkles /> : <Wrench />}</span><span className="min-w-0 flex-1"><span className="flex items-center justify-between gap-2"><strong className="truncate text-sm font-medium">{item.name}</strong><small className="text-[11px] text-muted-foreground">{item.kind === 'skill' ? 'Skill' : 'MCP'}</small></span><span className="mt-0.5 block truncate text-xs text-muted-foreground">{item.description || item.id}</span><span className="mt-1.5 flex gap-1.5">{pending && <em className="rounded-md bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium not-italic text-amber-700 dark:text-amber-400">{tr('workspacePendingReview')}</em>}<em className={cn('rounded-md px-1.5 py-0.5 text-[11px] font-medium not-italic', item.lifecycle_status === 'active' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' : 'bg-secondary text-muted-foreground')}>{lifecycleText[item.lifecycle_status]}</em></span></span></button>
  }

  const act = async (action: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true); setMarketError('')
    try { await action(); setReason(''); await load() }
    catch (error) { if(error instanceof ApiError && error.status === 409) await load(); setMarketError(errorText(error)) }
    finally { setBusy(false) }
  }

  return <div data-market-view={view} data-mobile-detail={Boolean(selected && mobileDetailOpen)} className="market-center flex min-h-0 min-w-0 flex-1 overflow-hidden bg-detail-canvas">
    <aside className="flex min-h-0 w-[320px] shrink-0 flex-col border-r border-border bg-card max-[900px]:w-[285px] app-nav-pane">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4"><div className="flex items-center gap-2.5"><span className="grid size-8 place-items-center rounded-lg bg-secondary text-foreground/80 [&_svg]:size-4"><Store /></span><h1 className="m-0 text-base font-semibold leading-tight">{tr('workspaceManageMarketplace')}</h1></div></header>
      <MarketViewTabs view={view} setView={next => { setMobileDetailOpen(false); setView(next) }} canReview={canReview} />
      {view==='admin' && identity.role==='admin' && <div className="flex gap-2 px-3.5 pt-2"><Button size="sm" variant={publicReview?'ghost':'secondary'} disabled={busy || !publicReview} onClick={()=>{listGeneration.current++;setItems([]);setSelectedId('');setPublicReview(false)}}>{tr('workspaceThisOrganization')}</Button><Button size="sm" variant={publicReview?'secondary':'ghost'} disabled={busy || publicReview} onClick={()=>{listGeneration.current++;setItems([]);setSelectedId('');setPublicReview(true)}}>{tr('workspacePublicCatalog')}</Button></div>}
      <div className="flex items-center gap-2 px-3.5 pt-2.5"><label className="conversation-search flex h-9 min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-border bg-secondary px-2.5 text-muted-foreground focus-within:border-ring/40 focus-within:bg-card focus-within:ring-[3px] focus-within:ring-primary/10 [&_svg]:size-4"><Search /><input className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={tr('workspaceSearchListings')} /></label><button type="button" className="grid size-9 shrink-0 cursor-pointer place-items-center rounded-[10px] bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 max-[760px]:size-11 [&_svg]:size-4" aria-label={tr('workspacePublishACapability')} title={tr('workspacePublishACapability')} onClick={() => {setPublishTarget(undefined);setPublishOpen(true)}}><Upload /></button></div>
      {marketError && <button type="button" className="mx-3.5 mt-2 hidden min-h-11 shrink-0 items-center gap-2 rounded-lg bg-destructive/5 px-3 py-2 text-left text-xs text-destructive max-[760px]:flex" onClick={() => setMarketError('')}>{marketError}<X className="ml-auto size-4 shrink-0" /></button>}
      {published && <button type="button" className="mx-3.5 mt-2 flex cursor-pointer items-center justify-between gap-2 rounded-[10px] border border-emerald-500/25 bg-emerald-500/[0.06] px-3 py-2 text-left text-xs text-emerald-700 dark:text-emerald-400 [&_svg]:size-3.5" onClick={() => setPublished(null)}>「{published.name}」v{published.version} {published.approved ? tr('workspacePublished') : tr('workspaceSubmittedForReview')}<X /></button>}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-2.5 pb-2.5">{loading ? <div className="flex h-[180px] items-center justify-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="spin size-4" />{tr('workspaceLoading')}</div> : visible.length ? view === 'mine' ? publishedGroups.filter((group) => !needle || group.items.length > 0).map((group) => <div key={group.kind}><CollapsibleGroupHeader label={group.label} count={group.items.length} expanded={publishedGroupsExpanded[group.kind]} onToggle={() => setPublishedGroupsExpanded((current) => ({ ...current, [group.kind]: !current[group.kind] }))} />{publishedGroupsExpanded[group.kind] && <div className="space-y-0.5 pl-1">{group.items.map(renderManagedItem)}</div>}</div>) : visible.map(renderManagedItem) : <div className="flex h-[180px] flex-col items-center justify-center gap-2 text-xs text-muted-foreground"><Store className="size-5" /><span>{query ? tr('workspaceNoMatchingListings') : view === 'mine' ? tr('workspaceNoListingsYet') : tr('workspaceNoListingsToManage')}</span></div>}</div>
      {nextOffset !== null && <Button variant="ghost" disabled={loading} onClick={() => void load(nextOffset)}>{tr('workspaceLoadMore')}</Button>}
    </aside>
    <section className="market-detail-pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-detail-canvas">
      <DetailHeader
        measure="market"
        backAction={<button type="button" className="market-detail-back hidden min-h-11 w-full items-center gap-2 text-xs font-medium text-muted-foreground hover:text-foreground max-[760px]:flex" onClick={() => setMobileDetailOpen(false)}><ArrowLeft className="size-4" />{view === 'mine' ? tr('workspaceBackToMyListings') : tr('workspaceBackToReviews')}</button>}
        leading={selected ? <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-secondary text-foreground/80 [&_svg]:size-5">{selected.kind === 'skill' ? <Sparkles /> : <Wrench />}</span> : undefined}
        title={selected ? selected.name : (view === 'mine' ? tr('workspaceMyListings') : tr('workspaceReview'))}
        subtitle={selected ? `${selected.kind === 'skill' ? 'Skill' : 'MCP'} · ${selected.id} · ${selected.published_by}` : undefined}
        actionsClassName="market-detail-actions"
        actions={selected && <>
          {view === 'mine' && <Button size="sm" disabled={busy} onClick={() => {setPublishTarget(selected);setPublishOpen(true)}}>{tr('workspacePublishNewVersion')}</Button>}
          {view === 'mine' ? (selected.lifecycle_status === 'active' ? <Button variant="outline" size="sm" disabled={busy} onClick={() => void act(() => api.catalogLifecycle(selected, 'unlisted'))}>{tr('workspaceUnlist')}</Button> : selected.lifecycle_status === 'unlisted' ? <Button size="sm" disabled={busy} onClick={() => void act(() => api.catalogLifecycle(selected, 'active'))}>{tr('workspaceRelist')}</Button> : null) : (selected.lifecycle_status === 'suspended' ? <Button size="sm" disabled={busy} onClick={() => void act(() => api.catalogLifecycle(selected, 'active', undefined, true))}>{tr('workspaceRestore')}</Button> : <Button variant="outline" size="sm" className="border-destructive/25 text-destructive hover:bg-destructive/10 hover:text-destructive" disabled={busy} onClick={() => void act(() => api.catalogLifecycle(selected, 'suspended', reason.trim(), true))}>{tr('uiDisable')}</Button>)}
        </>}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {selected ? (
          <DetailPage measure="market">
            {marketError && (
              <Alert variant="destructive" className="pr-10">
                <AlertIcon variant="destructive" />
                <AlertDescription className="text-xs">{marketError}</AlertDescription>
                <button type="button" aria-label={tr('uiDismissError')} className="absolute right-3 top-3 rounded-md p-1 text-current/70 hover:text-current" onClick={() => setMarketError('')}><X className="size-3.5" /></button>
              </Alert>
            )}
            <Section title={tr('workspacePublicationStatus')}>
              <InsetGroup padded>
                <div className="grid grid-cols-3 gap-4 text-xs">
                  <div><span className="text-muted-foreground">{tr('workspaceCurrentVersion')}</span><b className="mt-1 block text-sm font-semibold text-foreground">{selected.version || tr('workspaceAwaitingApproval')}</b></div>
                  <div><span className="text-muted-foreground">{tr('workspaceResourceStatus')}</span><b className="mt-1 block text-sm font-semibold text-foreground">{lifecycleText[selected.lifecycle_status]}</b></div>
                  <div><span className="text-muted-foreground">{tr('workspaceVersions')}</span><b className="mt-1 block text-sm font-semibold tabular-nums text-foreground">{selected.versions.length}{versionPage?.next != null ? '+' : ''}</b></div>
                </div>
                {selected.description && <p className="m-0 border-t border-border/70 pt-3 text-sm leading-relaxed text-foreground/90">{selected.description}</p>}
              </InsetGroup>
            </Section>
            {view === 'admin' && pendingVersion && (
              <Section title={tr('workspaceReviewV', { version: pendingVersion.version })}>
                <InsetGroup padded className="border-amber-500/25 bg-amber-500/[0.04]">
                  <Textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={1000} placeholder={tr('workspaceReviewCommentsRequiredForRejection')} className="min-h-20 text-xs" />
                  <div className="flex justify-end gap-2">
                    <Button variant="outline" size="sm" disabled={busy || !reason.trim()} onClick={() => void act(() => api.catalogReviewVersion(selected!, pendingVersion, 'rejected', reason.trim()))}>{tr('workspaceReject')}</Button>
                    <Button size="sm" disabled={busy} onClick={() => void act(() => api.catalogReviewVersion(selected!, pendingVersion, 'approved', reason.trim()))}>{busy && <LoaderCircle className="spin" />}{tr('workspaceApprove')}</Button>
                  </div>
                </InsetGroup>
              </Section>
            )}
            {view === 'admin' && selected.lifecycle_status !== 'suspended' && (
              <Section title={tr('workspaceAdminNotes')}>
                <InsetGroup padded>
                  <Textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={1000} placeholder={tr('workspaceReasonForDisablingOptional')} className="min-h-16 text-xs" />
                </InsetGroup>
              </Section>
            )}
            <Section title={tr('workspaceVersionHistory')} count={selected.versions.length}>
              <InsetGroup>
                {selected.versions.map((version) => (
                  <div key={version.id} className="flex items-start justify-between gap-4 px-4 py-3.5">
                    <div className="min-w-0 flex-1">
                      <strong className="block text-sm font-medium text-foreground">v{version.version}</strong>
                      <p className="m-0 mt-0.5 text-xs text-muted-foreground">{version.published_by} · {new Date(version.submitted_at || version.created_at).toLocaleString()}</p>
                      {version.review_reason && <p className="m-0 mt-1.5 text-xs text-foreground/85">{version.review_reason}</p>}
                    </div>
                    <span className={cn('shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium', version.review_status === 'approved' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' : version.review_status === 'pending' ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400' : 'bg-secondary text-muted-foreground')}>{reviewText[version.review_status]}</span>
                  </div>
                ))}
              </InsetGroup>
              {versionsLoading && <p className="m-0 text-xs text-muted-foreground">{tr('workspaceLoadingVersionHistory')}</p>}
              {versionPage?.id === selected.id && versionPage.next !== null && <Button variant="outline" size="sm" disabled={versionsLoading} onClick={() => void moreVersions()}>{tr('workspaceLoadMoreVersions')}</Button>}
            </Section>
          </DetailPage>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground"><Store className="size-6" />{tr('workspaceSelectAnItemOnTheLeft')}</div>
        )}
      </div>
    </section>
    {publishOpen && <PublishSkillDialog target={publishTarget} onClose={() => setPublishOpen(false)} onPublished={async (card) => { setPublished({ name: card.name, version: card.version, approved: card.review_status === 'approved' }); await load() }} />}
  </div>
}

function PublishSkillDialog({ onClose, onPublished, target }: { target?: ManagedCatalogItem; onClose: () => void; onPublished: (card: CatalogCard) => void | Promise<void> }) {
  const tr = useMessages()
  const [kind, setKind] = useState<'skill' | 'mcp'>(target?.kind ?? 'skill')
  const [mode, setMode] = useState<'zip' | 'folder'>('zip')
  const [archive, setArchive] = useState<File | null>(null)
  const [files, setFiles] = useState<Array<{ path: string; file: File }>>([])
  const [mcp, setMcp] = useState({ id: target?.id ?? '', name: target?.name ?? '', version: target ? '' : '1.0.0', url: target?.metadata?.url ?? '', transport: target?.metadata?.transport ?? 'http', description: target?.description ?? '', readme: target?.metadata?.readme ?? '' })
  const [busy, setBusy] = useState(false)
  const [publishError, setPublishError] = useState('')
  const submit = async () => {
    if (busy) return
    if (kind === 'skill' && mode === 'zip' && !archive) { setPublishError(tr('workspaceSelectAZIPFile')); return }
    if (kind === 'skill' && mode === 'folder' && !files.length) { setPublishError(tr('workspaceSelectASkillFolder')); return }
    if (kind === 'mcp' && (!mcp.id.trim() || !mcp.name.trim() || !mcp.version.trim() || !mcp.url.trim())) { setPublishError(tr('workspaceEnterTheMCPIDNameVersionAnd')); return }
    setBusy(true); setPublishError('')
    try {
      const card = kind === 'skill'
        ? await publishSkillArchive(mode, mode === 'zip' ? { archive: archive || undefined, target } : { files, target })
        : await api.catalogPublishMcp({ ...mcp, id: mcp.id.trim(), name: mcp.name.trim(), version: mcp.version.trim(), url: mcp.url.trim(), description: mcp.description.trim(), readme: mcp.readme.trim() }, target)
      onClose()
      await onPublished(card)
    } catch (reason) { setPublishError(errorText(reason)) }
    finally { setBusy(false) }
  }
  const pickFolder = (list: FileList | null) => setFiles(Array.from(list || []).map((file) => ({ path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name, file })))
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose() }}>
    <DialogContent className="max-w-[460px]" onOpenAutoFocus={(event) => event.preventDefault()}>
      <DialogHeader><DialogTitle>{target ? tr('workspaceUpdate', { name: target.name }) : tr('workspacePublishACapability')}</DialogTitle><DialogDescription>{tr('workspacePublishedVersionsCannotBeOverwrittenIncreaseThe')}</DialogDescription></DialogHeader>
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-[3px] rounded-[9px] bg-muted p-[3px]">{([['skill', 'Skill'], ['mcp', 'MCP']] as const).map(([id, label]) => <button type="button" key={id} className={cn('cursor-pointer rounded-[7px] px-1 py-1.5 text-xs transition-colors', kind === id ? 'bg-card text-foreground shadow-[0_1px_3px_rgb(15_23_42/0.08)]' : 'text-muted-foreground hover:text-foreground')} disabled={Boolean(target)} onClick={() => setKind(id)}>{label}</button>)}</div>
        {kind === 'skill' ? <>
          <div className="grid grid-cols-2 gap-[3px] rounded-[9px] bg-muted p-[3px]">{([['zip', tr('workspaceUploadZIP')], ['folder', tr('workspaceChooseFolder')]] as const).map(([id, label]) => <button type="button" key={id} className={cn('cursor-pointer rounded-[7px] px-1 py-1.5 text-xs transition-colors', mode === id ? 'bg-card text-foreground shadow-[0_1px_3px_rgb(15_23_42/0.08)]' : 'text-muted-foreground hover:text-foreground')} onClick={() => setMode(id)}>{label}</button>)}</div>
          {mode === 'zip'
            ? <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-dashed border-border p-4 transition-colors hover:border-primary/40 hover:bg-secondary/50"><span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-accent [&_svg]:size-4"><FileArchive /></span><span className="min-w-0 flex-1"><b className="block truncate text-xs font-[620]">{archive ? archive.name : tr('workspaceSelectASkillZIPFile')}</b><small className="mt-[3px] block text-[10px] text-muted-foreground">{archive ? `${Math.max(1, Math.round(archive.size / 1024))} KB` : tr('workspaceIncludeSKILLMdAtTheRoot')}</small></span><input type="file" accept=".zip,application/zip" className="hidden" onChange={(event) => setArchive(event.target.files?.[0] || null)} /></label>
            : <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-dashed border-border p-4 transition-colors hover:border-primary/40 hover:bg-secondary/50"><span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-accent [&_svg]:size-4"><FolderUp /></span><span className="min-w-0 flex-1"><b className="block truncate text-xs font-[620]">{files.length ? tr('workspaceFilesSelected', { count: files.length }) : tr('workspaceChooseSkillFolder')}</b><small className="mt-[3px] block text-[10px] text-muted-foreground">{tr('workspaceTheFolderMustContainSKILLMd')}</small></span><input type="file" multiple className="hidden" {...{ webkitdirectory: 'true', directory: 'true' } as React.InputHTMLAttributes<HTMLInputElement>} onChange={(event) => pickFolder(event.target.files)} /></label>}
          <p className="m-0 text-[11px] leading-[1.55] text-muted-foreground">{tr('workspaceUpTo50MBPerZIPOr')}</p>
        </> : <>
          <div className="grid grid-cols-2 gap-3"><div className="flex flex-col gap-1.5"><Label htmlFor="mcp-id">MCP ID</Label><Input id="mcp-id" disabled={Boolean(target)} value={mcp.id} onChange={(event) => setMcp((current) => ({ ...current, id: event.target.value }))} placeholder={tr('workspaceEGCompanyDocs')} /></div><div className="flex flex-col gap-1.5"><Label htmlFor="mcp-version">{tr('workspaceVersion')}</Label><Input id="mcp-version" value={mcp.version} onChange={(event) => setMcp((current) => ({ ...current, version: event.target.value }))} placeholder="1.0.0" /></div></div>
          <div className="flex flex-col gap-1.5"><Label htmlFor="mcp-name">{tr('uiName')}</Label><Input id="mcp-name" value={mcp.name} onChange={(event) => setMcp((current) => ({ ...current, name: event.target.value }))} placeholder={tr('workspaceCompanyDocsMCP')} /></div>
          <div className="flex flex-col gap-1.5"><Label htmlFor="mcp-url">{tr('workspaceServiceURL')}</Label><Input id="mcp-url" type="url" value={mcp.url} onChange={(event) => setMcp((current) => ({ ...current, url: event.target.value }))} placeholder="https://mcp.example.com" /></div>
          <div className="flex flex-col gap-1.5"><Label htmlFor="mcp-transport">{tr('workspaceTransport')}</Label><NativeSelect id="mcp-transport" className="w-full" value={mcp.transport} onChange={event => setMcp(current => ({...current, transport:event.target.value as 'http'|'sse'}))}><option value="http">HTTP</option><option value="sse">SSE</option></NativeSelect></div>
          <div className="flex flex-col gap-1.5"><Label htmlFor="mcp-description">{tr('workspaceSummary')}</Label><Textarea id="mcp-description" className="min-h-16" value={mcp.description} onChange={(event) => setMcp((current) => ({ ...current, description: event.target.value }))} placeholder={tr('workspaceDescribeWhatThisMCPServiceDoes')} /></div>
          <p className="m-0 text-[11px] leading-[1.55] text-muted-foreground">{tr('workspaceThisRegistersAnMCPServiceAfterInstallation')}</p>
        </>}
        {publishError && <Alert variant="destructive"><AlertDescription className="text-[13px]">{publishError}</AlertDescription></Alert>}
      </div>
      <DialogFooter className="flex-row gap-2"><Button variant="secondary" disabled={busy} onClick={onClose}>{tr('uiCancel')}</Button><Button disabled={busy} onClick={() => void submit()}>{busy && <LoaderCircle className="spin" />}{busy ? tr('workspacePublishing') : tr('workspacePublish')}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}

const SETTINGS_SECTIONS: Array<{ id: SettingsSection; icon: React.ReactNode }> = [
  { id: 'account', icon: <User /> },
  { id: 'organization', icon: <Users /> },
  { id: 'llm', icon: <KeyRound /> },
  { id: 'devices', icon: <Monitor /> },
  { id: 'usage', icon: <BarChart3 /> },
  { id: 'runtime', icon: <Activity /> },
  { id: 'appearance', icon: <Palette /> },
  { id: 'archive', icon: <History /> },
]


function ModelTags({ value, onChange }: { value: string[]; onChange: (next: string[]) => void }) {
  const tr = useMessages()
  const [input, setInput] = useState('')
  const add = () => {
    const trimmed = input.trim()
    if (trimmed && !value.includes(trimmed)) onChange([...value, trimmed])
    setInput('')
  }
  return <div className="flex min-h-9 flex-wrap items-center gap-1.5 rounded-[var(--radius-field)] border border-input bg-card px-2.5 py-1.5 transition-[border-color,box-shadow] focus-within:border-ring/60 focus-within:ring-2 focus-within:ring-ring/15">
    {value.map((model) => <span className="inline-flex items-center gap-1 rounded-md bg-secondary px-2 py-0.5 text-xs font-medium text-foreground" key={model}>{model}<button type="button" className="text-muted-foreground hover:text-foreground" aria-label={tr('workspaceRemove', { model: model })} onClick={() => onChange(value.filter((item) => item !== model))}><X className="size-3" /></button></span>)}
    <input className="min-w-[110px] flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground" value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ',') { event.preventDefault(); add() } }} onBlur={add} placeholder={value.length ? tr('workspaceAddAnother') : tr('workspaceEnterAModelNameAndPressEnter')} />
  </div>
}

function ProviderDialog({ editing, canShare, organization, onClose, onSaved }: { organization?: string; editing: LlmProvider | 'new'; canShare: boolean; onClose: () => void; onSaved: () => void | Promise<void> }) {
  const tr = useMessages()
  const [form, setForm] = useState(() => editing === 'new'
    ? { name: '', kind: 'openai', api_key: '', base_url: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], model_capabilities: {} as import('@synbeat/types').ModelCapabilities, shared: Boolean(organization && canShare) }
    : { name: editing.name, kind: editing.kind, api_key: '', base_url: editing.baseUrl, models: editing.models, model_capabilities: editing.modelCapabilities||{}, shared: editing.shared })
  const [saving, setSaving] = useState(false)
  const [providerFormError, setProviderFormError] = useState('')
  const save = async () => {
    if (!form.name.trim() || saving) return
    setSaving(true); setProviderFormError('')
    try {
      if (editing === 'new') await api.createLlmProvider({ name: form.name.trim(), kind: form.kind, api_key: form.api_key.trim(), base_url: form.base_url.trim(), models: form.models, model_capabilities: form.model_capabilities, shared: canShare && form.shared }, form.shared ? organization : undefined)
      else await api.updateLlmProvider(editing.id, { version:editing.version,name: form.name.trim(), kind: form.kind, ...(form.api_key.trim() ? { api_key: form.api_key.trim() } : {}), base_url: form.base_url.trim(), models: form.models, model_capabilities: form.model_capabilities }, organization)
      onClose()
      await onSaved()
    } catch (reason) { setProviderFormError(errorText(reason)) }
    finally { setSaving(false) }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose() }}>
    <DialogContent className="max-h-[calc(100dvh-48px)] max-w-[460px] overflow-y-auto">
      <DialogHeader><DialogTitle>{editing === 'new' ? tr('workspaceNewModelProvider') : tr('workspaceEditModelProvider')}</DialogTitle><DialogDescription>{tr('workspaceTheAPIKeyIsStoredOnThe')}</DialogDescription></DialogHeader>
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5"><Label htmlFor="provider-name">{tr('uiName')}</Label><Input id="provider-name" autoFocus value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} placeholder={tr('workspaceEGDeepSeekOfficial')} /></div>
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5"><Label htmlFor="provider-kind">{tr('workspaceType')}</Label><NativeSelect id="provider-kind" className="w-full" value={form.kind} onChange={(event) => setForm((current) => ({ ...current, kind: event.target.value }))}><option value="openai">OpenAI</option><option value="deepseek">DeepSeek</option><option value="anthropic">Anthropic</option><option value="custom">Custom</option></NativeSelect></div>
          <div className="flex flex-col gap-1.5"><Label htmlFor="provider-shared">{tr('workspaceShareWithOrganization')}</Label><NativeSelect id="provider-shared" className="w-full" disabled={editing !== 'new' || !canShare} value={form.shared ? '1' : '0'} onChange={(event) => setForm((current) => ({ ...current, shared: event.target.value === '1' }))}><option value="0">{tr('workspacePrivate')}</option><option value="1">{tr('workspaceShared')}</option></NativeSelect></div>
        </div>
        <div className="flex flex-col gap-1.5"><Label htmlFor="provider-key">API Key</Label><Input id="provider-key" type="password" autoComplete="new-password" value={form.api_key} onChange={(event) => setForm((current) => ({ ...current, api_key: event.target.value }))} placeholder={editing !== 'new' && editing.api_key_set ? tr('workspaceAlreadySetLeaveBlankToKeepIt') : tr('workspaceEnterAPIKey')} /></div>
        <div className="flex flex-col gap-1.5"><Label htmlFor="provider-url">Base URL</Label><Input id="provider-url" value={form.base_url} onChange={(event) => setForm((current) => ({ ...current, base_url: event.target.value }))} placeholder="https://api.deepseek.com/v1" /></div>
        <div className="flex flex-col gap-1.5"><Label>{tr('uiModel')}</Label><ModelTags value={form.models} onChange={(models) => setForm((current) => ({ ...current, models }))} /></div>
        {!!form.models.length&&<div className="space-y-2"><Label>{tr('workspaceModelInputSupport')}</Label>{form.models.map(model=>{const officialPool=editing!=='new'&&editing.official_pool;const registered=officialPool&&Boolean(editing.official_models?.includes(model));return <div key={model} className="flex items-center justify-between gap-3"><span className="flex min-w-0 items-center gap-1.5"><span className="min-w-0 truncate text-xs" title={model}>{model}</span>{officialPool&&<span className={cn('shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium',registered?'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400':'bg-amber-500/10 text-amber-700 dark:text-amber-400')}>{registered?tr('workspaceEnrolledInBeta'):tr('workspaceNotEnrolledInBeta')}</span>}</span><NativeSelect aria-label={tr('workspaceInputSupportFor', { model: model })} className="h-8 min-h-8 w-[140px] shrink-0 text-xs" innerClassName="text-xs" value={form.model_capabilities[model]?.imageInput===true?'image':form.model_capabilities[model]?.imageInput===false?'text':'unknown'} onChange={event=>setForm(current=>{const capabilities={...current.model_capabilities};if(event.target.value==='unknown'){const {imageInput:_image,...rest}=capabilities[model]||{};if(Object.keys(rest).length)capabilities[model]=rest;else delete capabilities[model]}else capabilities[model]={...capabilities[model],imageInput:event.target.value==='image'};return {...current,model_capabilities:capabilities}})}><option value="unknown">{tr('workspaceUnspecified')}</option><option value="text">{tr('workspaceTextOnly')}</option><option value="image">{tr('workspaceTextAndImages')}</option></NativeSelect></div>})}<p className="text-xs leading-relaxed text-muted-foreground">{tr('workspaceMatchTheProviderSSupportedInputsEnabling')}</p></div>}
        {!!form.models.length&&<details className="text-xs"><summary className="cursor-pointer text-muted-foreground">{tr('workspaceModelLimitsRecognizedModelsUseNativeLimits')}</summary><div className="mt-3 space-y-3">{form.models.map(model=><div key={model} className="space-y-2"><p className="font-medium">{model}</p><div className="grid grid-cols-2 gap-2">{(['contextWindow','maxOutputTokens'] as const).map(field=><label key={field} className="space-y-1 text-xs text-muted-foreground">{field==='contextWindow'?tr('workspaceContextWindow'):tr('workspaceMaximumOutputTokens')}<Input aria-label={`${model} ${field==='contextWindow'?tr('workspaceContextWindow'):tr('workspaceMaximumOutputTokens')}`} type="number" min="1" step="1" placeholder={tr('workspaceUseNativeLimit')} value={form.model_capabilities[model]?.[field]||''} onChange={event=>{const value=Number(event.target.value);setForm(current=>{const entry={...current.model_capabilities[model]};if(Number.isSafeInteger(value)&&value>0)entry[field]=value;else delete entry[field];return {...current,model_capabilities:{...current.model_capabilities,[model]:entry}}})}}/></label>)}</div></div>)}<p className="text-xs leading-relaxed text-muted-foreground">{tr('workspaceEnterTheProviderSLimitsByDefault')}</p></div></details>}
        {editing !== 'new' && editing.shared && <p className="m-0 text-xs text-muted-foreground">{tr('workspaceOnlyOrganizationAdminsCanEditSharedProviders')}</p>}
        {editing !== 'new' && editing.official_pool && (
          <Alert variant="info">
            <AlertIcon variant="info" />
            <AlertDescription className="text-xs">
              {tr('workspaceThisProviderSuppliesTheOrganizationSBeta')}{editing.official_models?.length ? editing.official_models.join('、') : tr('workspaceNone')}{tr('workspaceAfterSavingNewModelsSelectThemUnder')}
            </AlertDescription>
          </Alert>
        )}
        {providerFormError && <Alert variant="destructive"><AlertIcon variant="destructive" /><AlertDescription className="text-xs">{providerFormError}</AlertDescription></Alert>}
      </div>
      <DialogFooter className="flex-row gap-2"><Button variant="secondary" disabled={saving} onClick={onClose}>{tr('uiCancel')}</Button><Button disabled={!form.name.trim() || saving} onClick={() => void save()}>{saving && <LoaderCircle className="spin" />}{editing === 'new' ? tr('uiCreate') : tr('uiSave')}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}

function SettingsCenter({ navigateRun, onArchiveChanged, identity, onIdentityChange, theme, setTheme, onLogout, section: selectedSection, setSection, usageAgentId, mobileActions, devices }: { navigateRun: RunNavigation; onArchiveChanged: () => Promise<void>; mobileActions?: ReactNode; devices: ReactNode; usageAgentId?: string | null; identity: Identity; onIdentityChange: (identity: Identity) => void; theme: 'light' | 'dark' | 'system'; setTheme: (theme: 'light' | 'dark' | 'system') => void; onLogout: () => void; section: SettingsSection | null; setSection: (section: SettingsSection | null) => void }) {
  const tr = useMessages()
  const mobile = useMobileViewport()
  const canManageRuntime = identity.hub_capabilities?.runtime_administration && ['owner','admin'].includes(identity.membership_role)
  const section = selectedSection || (mobile ? null : 'account')
  const detailHeading = useRef<HTMLHeadingElement>(null)
  const settingsNavigation = useRef<HTMLElement>(null)
  const previousSection = useRef<SettingsSection | null>(null)
  useEffect(() => {
    if (mobile) {
      if (section) detailHeading.current?.focus()
      else if (previousSection.current) settingsNavigation.current?.querySelector<HTMLButtonElement>(`[data-settings-section="${previousSection.current}"]`)?.focus()
    }
    previousSection.current = section
  }, [mobile, section])
  const [organizationVisited, setOrganizationVisited] = useState(section === 'organization')
  useEffect(() => { if (section === 'organization') setOrganizationVisited(true) }, [section])
  const [organizations, setOrganizations] = useState<OrganizationInfo[]>([])
  const [modelOrganization, setModelOrganization] = useState('')
  const [providers, setProviders] = useState<LlmProvider[]>([])
  const [loading, setLoading] = useState(true)
  const [settingsError, setSettingsError] = useState('')
  const [providerEditing, setProviderEditing] = useState<LlmProvider | 'new' | null>(null)
  const [removingProvider, setRemovingProvider] = useState<LlmProvider | null>(null)
  const [passwordForm, setPasswordForm] = useState({ old_password: '', new_password: '', confirm: '' })
  const [changingPassword, setChangingPassword] = useState(false)
  const [passwordSaved, setPasswordSaved] = useState(false)
  const [avatarSaving, setAvatarSaving] = useState(false)
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false)
  const [presetPreparing, setPresetPreparing] = useState<string | null>(null)
  const [selectedPreset, setSelectedPreset] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    void api.organizations().then(orgResult => {
      if (alive) setOrganizations(orgResult.items)
    }).catch(() => undefined)
    return () => { alive = false }
  }, [identity.organization_id])

  const changeAvatar = async (value: string | null) => {
    setAvatarSaving(true); setSettingsError('')
    try { onIdentityChange(await api.updateMyAvatar(value)); return true }
    catch (reason) { setSettingsError(errorText(reason)); return false }
    finally { setAvatarSaving(false) }
  }
  const selectPresetAvatar = async (file: string) => {
    if (presetPreparing !== null || avatarSaving) return
    setPresetPreparing(file)
    setSettingsError('')
    try {
      const value = await avatarFromPreset(file)
      if (await changeAvatar(value)) setSelectedPreset(file)
    } catch (reason) { setSettingsError(errorText(reason)) }
    finally { setPresetPreparing(null) }
  }

  const selectedModelOrg = organizations.find(o => o.id === (modelOrganization || identity.organization_id))
  const canShareProvider = Boolean(selectedModelOrg && ['owner','admin'].includes(selectedModelOrg.role))

  const settingsRequest = useRef(0)
  const load = useCallback(async (background = false) => {
    const requestId = ++settingsRequest.current
    if (section !== 'llm') { setLoading(false); return }
    if (!background) setLoading(true)
    setSettingsError('')
    try {
      const [orgResult, result] = await Promise.all([api.organizations(), api.llmProviders(undefined, modelOrganization || undefined)])
      if (requestId === settingsRequest.current) { setOrganizations(orgResult.items); setProviders(result.items.filter(p => !modelOrganization || p.organizationId === modelOrganization)) }
    } catch (reason) { if (requestId === settingsRequest.current) setSettingsError(errorText(reason)) }
    finally { if (requestId === settingsRequest.current) setLoading(false) }
  }, [section, modelOrganization])
  useEffect(() => { void load() }, [load])

  const changePassword = async () => {
    if (!passwordForm.old_password || passwordForm.new_password.length < 6 || passwordForm.new_password !== passwordForm.confirm || changingPassword) return
    setChangingPassword(true); setSettingsError(''); setPasswordSaved(false)
    try {
      await api.changePassword(passwordForm.old_password, passwordForm.new_password)
      setPasswordForm({ old_password: '', new_password: '', confirm: '' })
      setPasswordSaved(true)
    } catch (reason) { setSettingsError(errorText(reason)) }
    finally { setChangingPassword(false) }
  }

  const passwordMismatch = Boolean(passwordForm.confirm && passwordForm.new_password !== passwordForm.confirm)
  const passwordReady = Boolean(passwordForm.old_password && passwordForm.new_password.length >= 6 && passwordForm.new_password === passwordForm.confirm)

  return <main data-mobile-detail={selectedSection !== null} className="settings-center flex min-w-0 flex-1 overflow-hidden bg-detail-canvas max-[760px]:flex-col">
    <aside className="flex min-h-0 w-[248px] shrink-0 flex-col app-nav-pane border-r border-border bg-card max-[900px]:w-[210px] max-[760px]:w-full max-[760px]:border-r-0">
      <header className="flex h-12 shrink-0 items-center border-b border-border px-4"><div className="flex min-w-0 items-center gap-2.5"><span className="grid size-8 shrink-0 place-items-center rounded-lg bg-secondary text-foreground/80 [&_svg]:size-4"><Settings /></span><h1 className="m-0 text-base font-semibold leading-tight">{tr('settings')}</h1></div></header>
      <nav ref={settingsNavigation} aria-label={tr('settingsNav')} className="flex flex-col gap-0.5 p-2.5">{SETTINGS_SECTIONS.filter(item => (item.id !== 'archive' || isPostgresHub(identity.hub_capabilities) || identity.hub_capabilities?.legacy_context_history) && (item.id !== 'runtime' || canManageRuntime)).map((item) => <button type="button" key={item.id} className={cn('flex h-9 shrink-0 cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 text-[13px] transition-colors [&_svg]:size-4', section === item.id ? 'bg-[var(--row-active)] font-medium text-foreground' : 'text-muted-foreground hover:bg-[var(--row-hover)] hover:text-foreground')} data-settings-section={item.id} aria-current={section === item.id ? 'page' : undefined} onClick={() => setSection(item.id)}>{item.icon}<span className="flex-1 text-left">{tr(item.id)}</span><ChevronRight className="hidden text-muted-foreground max-[760px]:block" /></button>)}</nav>
      {mobileActions && <div className="settings-mobile-actions hidden shrink-0 max-[760px]:flex">{mobileActions}</div>}
    </aside>
    <section className="settings-detail-pane flex min-w-0 flex-1 flex-col overflow-hidden bg-detail-canvas">
      <header className="hidden min-h-[54px] shrink-0 items-center gap-2 border-b border-border bg-card px-3 max-[760px]:flex"><Button variant="ghost" size="icon" className="min-h-11 min-w-11" aria-label={tr('backSettings')} onClick={() => setSection(null)}><ArrowLeft /></Button><h2 ref={detailHeading} tabIndex={-1} className="m-0 text-base font-semibold outline-none">{section && tr(section)}</h2></header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <DetailPage measure={section === 'usage' || section === 'runtime' ? 'wide' : 'default'} className="settings-content" data-section={section || undefined}>
          {section === 'runtime' && canManageRuntime && <RuntimeAdministration navigate={navigateRun} organization={identity.organization_id} key={`runtime:${identity.organization_id}`} />}
          {section === 'archive' && !identity.hub_capabilities?.legacy_context_history && isPostgresHub(identity.hub_capabilities) && <ArchivedRooms key={`archived-rooms:${identity.organization_id}`} organization={identity.organization_id} onChanged={onArchiveChanged} />}
          {section === 'archive' && identity.hub_capabilities?.legacy_context_history && <ArchiveCenter onChanged={onArchiveChanged} key={`legacy-history:${identity.organization_id}`} organization={identity.organization_id} />}
          {organizationVisited && <div hidden={section !== 'organization'}><OrganizationDirectory active={section === 'organization'} onChanged={async () => { await load(true); void api.organizations().then(orgResult => setOrganizations(orgResult.items)).catch(() => undefined) }}
            loginOrganization={identity.hub_capabilities?.postgres_identity_preview && !desktopTransport() ? {
              currentId: identity.organization_id, personalId: `personal-${identity.user_id}`,
              onSwitch: async id => {
                const updated = await api.switchOrganization(id)
                onIdentityChange({ ...updated, hub_capabilities: identity.hub_capabilities })
              },
            } : undefined} /></div>}
            {settingsError && (
              <Alert variant="destructive" className="pr-10">
                <AlertIcon variant="destructive" />
                <AlertDescription className="text-xs">{settingsError}</AlertDescription>
                <button type="button" aria-label={tr('uiDismissError')} className="absolute right-3 top-3 rounded-md p-1 text-current/70 hover:text-current" onClick={() => setSettingsError('')}><X className="size-3.5" /></button>
              </Alert>
            )}

            {section === 'llm' && (
              <div className="space-y-7">
                <PageHeader
                  title={tr('llm')}
                  description={tr('workspaceConfigureBetaModelsAndCustomModelProviders')}
                  actions={organizations.length > 0 && (
                    <NativeSelect aria-label={tr('workspaceManageModelServices')} className="detail-action-select w-[188px] max-w-full" innerClassName="text-xs" value={modelOrganization} onChange={e => setModelOrganization(e.target.value)}>
                      <option value="">{tr('workspaceMyModelServices')}</option>
                      {organizations.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
                    </NativeSelect>
                  )}
                />
                {selectedModelOrg && <OfficialModelSettings key={selectedModelOrg.id} providers={providers} canManage={canShareProvider} organization={selectedModelOrg.id} onSaved={() => void load(true)} />}
                <Section
                  title={tr('uiModelProvider')}
                  count={loading ? undefined : providers.length}
                  description={tr('workspaceAPIKeysAreStoredOnTheServer')}
                  action={<Button variant="outline" size="sm" onClick={() => setProviderEditing('new')}><Plus className="size-3.5" />{tr('workspaceNewProvider')}</Button>}
                >
                  {loading ? (
                    <InsetGroup padded>
                      <div role="status" className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                        <LoaderCircle className="spin size-4" />
                        <span>{tr('workspaceLoadingModelProviders')}</span>
                      </div>
                    </InsetGroup>
                  ) : providers.length ? (
                    <InsetGroup>
                      {providers.map((provider) => {
                        const unregistered = unregisteredOfficialModels(provider)
                        return (
                        <div className="flex items-center gap-3 px-4 py-3.5" key={provider.id}>
                          <span className={cn('grid size-9 shrink-0 place-items-center rounded-lg [&_svg]:size-4', provider.enabled ? 'bg-secondary text-foreground/80' : 'bg-muted text-muted-foreground')}><KeyRound /></span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <strong className="truncate text-sm font-medium text-foreground">{provider.name}</strong>
                              <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-[11px] font-medium uppercase text-muted-foreground">{provider.kind}</span>
                              {provider.shared && <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-foreground/80">{tr('workspaceShared')}</span>}
                              {provider.official_pool && <span className="shrink-0 rounded-md bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">{tr('workspaceBetaQuotaPool')}</span>}
                              {unregistered.length > 0 && <span className="shrink-0 rounded-md bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-400" title={tr('workspaceModelsOutsideTheBetaQuota', { models: unregistered.join('、') })}>{tr('workspaceIncludes')} {unregistered.length} {tr('workspaceUnenrolledModels')}</span>}
                              {!provider.enabled && <span className="shrink-0 rounded-md bg-destructive/10 px-1.5 py-0.5 text-[11px] font-medium text-destructive">{tr('uiDisable')}</span>}
                            </div>
                            <p className="m-0 mt-0.5 truncate text-xs text-muted-foreground">{provider.models.length ? provider.models.join('、') : tr('workspaceNoModelsConfigured')}</p>
                          </div>
                          {(provider.can_manage ?? (!provider.shared || canShareProvider)) ? (
                            <div className="flex shrink-0 items-center gap-1">
                              <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" aria-label={tr('workspaceEdit', { name: provider.name })} onClick={() => setProviderEditing(provider)}><Pencil className="size-3.5" /></Button>
                              <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive" aria-label={tr('workspaceDelete', { name: provider.name })} onClick={() => setRemovingProvider(provider)}><Trash2 className="size-3.5" /></Button>
                            </div>
                          ) : <span className="shrink-0 text-xs text-muted-foreground">{tr('workspaceManagedByAnAdmin')}</span>}
                        </div>
                        )
                      })}
                    </InsetGroup>
                  ) : (
                    <EmptyCard
                      icon={<KeyRound />}
                      description={tr('workspaceCreateAProviderToMakeItsModels')}
                      action={<Button variant="outline" size="sm" onClick={() => setProviderEditing('new')}><Plus className="size-3.5" />{tr('workspaceNewProvider')}</Button>}
                    />
                  )}
                </Section>
              </div>
            )}

            {section === 'devices' && devices}

            {section === 'usage' && <UsageDashboard identity={identity} initialAgentId={usageAgentId} />}

            {section === 'appearance' && (
              <div className="space-y-7">
                <PageHeader title={tr('appearance')} description={tr('customize')} />
                <Section title={tr('preferences')}>
                  <InsetGroup>
                    <SettingRow label={tr('language')} control={<LanguagePicker />} />
                    <SettingRow
                      label={tr('theme')}
                      labelId="appearance-theme-title"
                      description={tr('themeHelp')}
                      control={
                        <SegmentedControl
                          ariaLabelledBy="appearance-theme-title"
                          value={theme}
                          onChange={setTheme}
                          options={[
                            { value: 'light', label: tr('light'), icon: <Sun /> },
                            { value: 'dark', label: tr('dark'), icon: <Moon /> },
                            { value: 'system', label: tr('system'), icon: <Monitor /> },
                          ]}
                        />
                      }
                    />
                    <TextSizeRow />
                  </InsetGroup>
                </Section>
                <TextSizePreview />
              </div>
            )}

            {section === 'account' && (
              <div className="space-y-7">
                <PageHeader title={tr('account')} description={tr('workspaceManageYourProfilePasswordAndCurrentSession')} />
                <Section title={tr('workspaceProfile')}>
                  <InsetGroup divided={false}>
                    <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
                      <div className="flex min-w-0 flex-1 items-center gap-3.5">
                        <Avatar subject={{ id: identity.user_id, kind: 'human', avatar: avatarText(identity.username), avatarDataUrl: identity.avatar_data_url, accent: accentFor(identity.user_id), presence: 'online' }} />
                        <div className="min-w-0">
                          <strong className="block truncate text-base font-semibold text-foreground">{identity.username}</strong>
                          <p className="m-0 mt-0.5 text-xs text-muted-foreground">{identity.email || '—'} · {identity.role === 'admin' ? tr('admin') : tr('user')} · {organizations.find(org => org.id === identity.organization_id)?.name || tr('workspacePersonalAccount')}</p>
                        </div>
                      </div>
                      <Button type="button" variant="outline" size="sm" aria-expanded={avatarPickerOpen} aria-controls="account-avatar-picker" onClick={() => setAvatarPickerOpen(open => !open)}>
                        {avatarPickerOpen ? tr('workspaceHideAvatarOptions') : tr('workspaceChangeAvatar')}
                      </Button>
                    </div>
                    <div id="account-avatar-picker" hidden={!avatarPickerOpen} className="space-y-4 border-t border-border/70 bg-muted/25 px-4 py-4">
                      <AvatarEditor showPreview={false} name={identity.username} kind="human" identityId={identity.user_id} value={identity.avatar_data_url} disabled={avatarSaving || presetPreparing !== null} onChange={(value) => { setSelectedPreset(null); void changeAvatar(value) }} onError={setSettingsError} />
                      <div className="space-y-2.5 border-t border-border/70 pt-4">
                        <div className="flex items-center justify-between gap-2">
                          <strong className="text-xs font-medium text-foreground">{tr('workspaceChooseAPresetAvatar')}</strong>
                          <span className="text-xs text-muted-foreground">{tr('workspaceClickToApply')}</span>
                        </div>
                        <div className="flex flex-wrap gap-2.5">
                          {avatarPresets.map(([file, name]) => (
                            <button key={file} type="button" aria-label={tr('workspaceUseTheAvatar', { name: name })} title={name} aria-pressed={selectedPreset === file} disabled={avatarSaving || presetPreparing !== null} className={cn('relative size-12 shrink-0 cursor-pointer overflow-hidden rounded-full border-2 bg-card transition-colors hover:border-foreground/50 disabled:cursor-wait disabled:opacity-50', selectedPreset === file ? 'border-primary ring-[3px] ring-primary/15' : 'border-transparent')} onClick={() => void selectPresetAvatar(file)}>
                              <img src={presetAvatar(file)} alt="" className="size-full object-contain" />
                              {presetPreparing === file && <span className="absolute inset-0 grid place-items-center bg-background/60 text-primary"><LoaderCircle className="size-4 animate-spin" /></span>}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </InsetGroup>
                </Section>

                <Section title={tr('workspaceChangePassword')}>
                  <InsetGroup padded>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="pw-old">{tr('workspaceCurrentPassword')}</Label>
                      <Input id="pw-old" type="password" autoComplete="current-password" value={passwordForm.old_password} onChange={(event) => { setPasswordSaved(false); setPasswordForm((current) => ({ ...current, old_password: event.target.value })) }} />
                    </div>
                    <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor="pw-new">{tr('workspaceNewPassword')}</Label>
                        <Input id="pw-new" type="password" autoComplete="new-password" value={passwordForm.new_password} onChange={(event) => { setPasswordSaved(false); setPasswordForm((current) => ({ ...current, new_password: event.target.value })) }} placeholder={tr('workspaceAtLeast6Characters')} />
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor="pw-confirm">{tr('workspaceConfirmNewPassword')}</Label>
                        <Input id="pw-confirm" type="password" autoComplete="new-password" value={passwordForm.confirm} onChange={(event) => { setPasswordSaved(false); setPasswordForm((current) => ({ ...current, confirm: event.target.value })) }} placeholder={tr('workspaceEnterTheNewPasswordAgain')} />
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                      <span className={cn('text-xs', passwordMismatch ? 'text-destructive' : passwordSaved ? 'text-emerald-700 dark:text-emerald-400' : 'text-muted-foreground')}>
                        {passwordMismatch ? tr('workspaceNewPasswordsDoNotMatch') : passwordSaved ? tr('workspacePasswordUpdated') : tr('workspaceUseAtLeast6CharactersTheNew')}
                      </span>
                      <Button size="sm" disabled={!passwordReady || changingPassword} onClick={() => void changePassword()}>
                        {changingPassword && <LoaderCircle className="spin" />}
                        {tr('workspaceSaveNewPassword')}
                      </Button>
                    </div>
                  </InsetGroup>
                </Section>

                <MobileAppUpdateEntry />

                <DangerZone
                  title={tr('workspaceAccountSession')}
                  items={[{
                    label: tr('logout'),
                    description: tr('workspaceSignOutOnThisDeviceLocalDrafts'),
                    actionLabel: tr('logout'),
                    icon: <LogOut className="size-3.5" />,
                    onAction: onLogout,
                  }]}
                />
              </div>
            )}
        </DetailPage>
      </div>
    </section>

    {providerEditing && <ProviderDialog editing={providerEditing} canShare={canShareProvider} organization={modelOrganization || undefined} onClose={() => setProviderEditing(null)} onSaved={load} />}
    {removingProvider && <Dialog open onOpenChange={(open) => { if (!open) setRemovingProvider(null) }}>
      <DialogContent className="max-w-[390px]" role="alertdialog" hideClose><DialogHeader><DialogTitle>{tr('workspaceDelete2', { name: removingProvider.name })}</DialogTitle><DialogDescription>{tr('workspaceAgentsUsingThisProviderWillRevertTo')}</DialogDescription></DialogHeader><DialogFooter className="mt-4 flex-row gap-2"><Button variant="secondary" onClick={() => setRemovingProvider(null)}>{tr('uiCancel')}</Button><Button variant="destructive" onClick={async () => { try { await api.removeLlmProvider(removingProvider.id,removingProvider.version); setRemovingProvider(null); await load() } catch (reason) { setSettingsError(errorText(reason)); setRemovingProvider(null) } }}>{tr('uiConfirmDeletion')}</Button></DialogFooter></DialogContent>
    </Dialog>}
  </main>
}

function roomConversationMessages(subject: Subject, messages: TaskMessage[], jobs: RoomAgentJob[], workActivity: RoomWorkActivity[], roomMembers: Awaited<ReturnType<typeof api.roomMembers>>['items'], identity: Identity): UiMessage[] {
  if (!subject.room) return []
  const parentById = new Map(messages.filter((message) => message.id).map((message) => [message.id as string, message]))
  const presentation = roomMessagePresentation(messages, jobs, subject.room.conversation_kind === 'agent_team' ? 'agent_team' : 'group')
  const uiMessages: UiMessage[] = presentation.conversation.map(message => mapTaskMessage(message, identity, parentById))
  // Status cards belong to the moment they describe. Inserting them at
  // their own timestamp keeps them from reading like a fresh reply to
  // whichever message was sent last.
  const insertByTime = (card: UiMessage) => {
    if (!card.ts) { uiMessages.push(card); return }
    let index = uiMessages.length
    for (let position = uiMessages.length - 1; position >= 0; position -= 1) {
      const marker = uiMessages[position].ts
      if (marker && marker <= card.ts) { index = position + 1; break }
      if (position === 0) index = 0
    }
    uiMessages.splice(index, 0, card)
  }
  for (const work of workActivity) {
    const task = work.task, activity = roomWorkState(task, jobs)
    if (task.status === 'submitted' && messages.some(message => message.metadata?.event === 'work_delivered' && message.metadata.task_id === task.id)) continue
    // Frequent execution progress lives in the workbench. Keep delivery
    // and important blocked states in the room, with a link to the work.
    if (!(task.status === 'submitted' && (subject.room.work_items.find(item => item.id === work.work_item_id)?.my_action === 'review')) && !['failed', 'timed_out'].includes(task.status)) continue
    const responsible = roomMembers.find(member => member.agent?.id === task.to_agent)?.agent?.name || task.to_user || localText("System", "系统")
    const entry = { id: `task:${task.id}`, author: localText("System", "系统"), system: true, avatar: '↗', accent: '#6577d8', time: displayTime(task.updated_at), ts: task.updated_at || undefined }
    const detail = `${responsible} · ${activity.label}`
    insertByTime(task.status === 'submitted'
      ? { ...entry, activity: { title: work.work_title, detail, state: activity.state, action: localText("View result", "查看结果"), target: 'work', workItemId: work.work_item_id } }
      : { ...entry, notice: true, text: `「${work.work_title}」 ${detail}`, noticeWorkId: work.work_item_id })
  }
  for (const job of blockedRoomJobs(jobs).filter(job => subject.room!.conversation_kind === 'agent_team' || job.task_id || job.work_delegation_id)) {
    const work = workActivity.find(item => job.task_id && item.task_ids.includes(job.task_id))
    if (work && ['failed', 'timed_out'].includes(work.task.status)) continue
    insertByTime({ id: `job-alert:${job.id}`, author: localText("System", "系统"), system: true, avatar: '', accent: '', time: displayTime(job.completed_at || job.created_at), ts: job.completed_at || job.created_at, notice: true, text: (currentLanguage() === 'en' ? `${job.agent_name} · Run blocked` : `${job.agent_name} · 执行受阻`), noticeWorkId: work?.work_item_id })
  }
  return withRoomStreams(uiMessages, jobs, messages, subject.room.conversation_kind)
}

const noSubjects: Subject[] = []
/** Rows of an Agent chat that are mounted at once. The rest are already in memory and mount when
 *  the reader comes near the top, so opening a long chat costs what its newest rows cost. */
const TRANSCRIPT_WINDOW = 40
/** Revealing starts when the first mounted row is this many viewport heights above the reader. */
const TRANSCRIPT_REVEAL_SCREENS = 1.5
/** Chats that remember where their mounted rows begin. */
const TRANSCRIPT_CHAT_MEMORY = 50
type Kept = { reads: unknown[]; element: ReactNode }
/** The same element for an item whose row reads nothing new. React leaves a subtree alone when its
 *  element is the same object, so a draft keystroke no longer renders every row. A reused element keeps
 *  the closures it was built with: an action a row hands out must read the present through a ref. */
function kept<K extends object>(cache: WeakMap<K, Kept>, item: K, reads: unknown[], render: () => ReactNode) {
  const cached = cache.get(item)
  if (cached && cached.reads.length === reads.length && reads.every((value, index) => value === cached.reads[index])) return cached.element
  const element = render()
  cache.set(item, { reads, element })
  return element
}
const transcriptCache = new WeakMap<UiMessage, Kept>()
const transcriptRow = (message: UiMessage, reads: unknown[], render: () => ReactNode) => kept(transcriptCache, message, reads, render)
const sidebarCache = new WeakMap<Subject, Kept>()
const sidebarRow = (subject: Subject, reads: unknown[], render: () => ReactNode) => kept(sidebarCache, subject, reads, render)

type ComposerView = {
  draft: string
  mentionIndex: number
  composingMention: boolean
  mentionsOpen: boolean
  showMentions: boolean
  mentionCandidates: Subject[]
  setMentionIndex: (index: number) => void
  setMentionCaret: (caret: number) => void
  setMentionsOpen: (open: boolean) => void
  setComposingMention: (composing: boolean) => void
  updateDraft: (value: string, caret: number) => void
  openMentions: () => void
  insertMention: (subject: Subject) => void
  focusComposer: (value: string, caret: number) => void
}

/** Everything that follows the draft while it is typed, and the only part of the chat that renders
 *  on a keystroke. The footer comes from the chat's latest render, so it shows everything else as of
 *  then; the draft and the mention picker arrive through the argument. */
function ComposerDraft({ composerKey, mentionable, inRoom, pickedMembers, composerRef, closeRef, resizeKey, awayFromBottom, scrollToBottom, children }: {
  composerKey: string
  /** Who can be picked, before the query narrows it. */
  mentionable: Subject[]
  inRoom: boolean
  pickedMembers: { current: Map<string, PickedMember[]> }
  composerRef: React.RefObject<HTMLTextAreaElement | null>
  closeRef: { current: () => void }
  /** Changes when something above the field changes its room, as an approval panel does. */
  resizeKey: string
  awayFromBottom: boolean
  scrollToBottom: () => void
  children: (view: ComposerView) => ReactNode
}) {
  const draft = useComposerDraft(composerKey)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [composingMention, setComposingMention] = useState(false)
  const [mentionCaret, setMentionCaret] = useState(0)
  const [mentionsOpen, setMentionsOpen] = useState(false)
  const mentionRange = mentionAt(draft, mentionCaret)
  const mentionQuery = mentionRange?.query ?? ''
  const mentionCandidates = useMemo(() => mentionable.filter((subject) => !mentionQuery || subject.name.toLowerCase().includes(mentionQuery) || subject.mentionName?.toLowerCase().includes(mentionQuery) || subject.agent?.createdBy?.toLowerCase().includes(mentionQuery)).slice(0, 8), [mentionable, mentionQuery])
  const showMentions = Boolean(inRoom && mentionsOpen && !composingMention && mentionRange)
  useLayoutEffect(() => {
    if (showMentions) document.getElementById('room-mention-' + mentionIndex)?.scrollIntoView({ block: 'nearest' })
  }, [showMentions, mentionIndex, mentionQuery])
  useEffect(() => { setMentionsOpen(false) }, [composerKey])
  closeRef.current = () => setMentionsOpen(false)
  const updateDraft = (value: string, caret: number) => {
    setMentionIndex(0)
    if (!composerKey) return
    pickedMembers.current.set(composerKey, rebasePicks(draft, value, pickedMembers.current.get(composerKey) ?? []))
    writeComposerDraft(composerKey, value)
    setMentionCaret(caret)
    setMentionsOpen(Boolean(inRoom && mentionAt(value, caret)))
  }
  const pendingCaret = useRef<{ value: string; caret: number; key: string } | null>(null)
  const focusComposer = (value: string, caret: number) => {
    pendingCaret.current = { value, caret, key: composerKey }
  }
  useLayoutEffect(() => {
    const pending = pendingCaret.current
    pendingCaret.current = null
    if (pending && pending.key === composerKey) {
      const { value, caret } = pending
      const field = composerRef.current
      if (field && field === composerRef.current && field.value === value) {
        field.focus()
        field.setSelectionRange(caret, caret)
      }
    }
  })
  const openMentions = () => {
    if (!inRoom || !composerKey) return
    const start = composerRef.current?.selectionStart ?? draft.length
    const end = composerRef.current?.selectionEnd ?? start
    const value = draft.slice(0, start) + '@' + draft.slice(end)
    updateDraft(value, start + 1)
    focusComposer(value, start + 1)
  }
  const insertMention = (subject: Subject) => {
    if (!inRoom || !composerKey || !mentionRange) return
    const name = subject.mentionName || subject.name
    const { value, start, caret } = replaceMention(draft, mentionRange.start, mentionRange.end, name)
    updateDraft(value, caret)
    const id = subject.agent?.id ?? subject.member?.user_id
    if (id) pickedMembers.current.get(composerKey)?.push({ start, name, kind: subject.agent ? 'agent' : 'user', id })
    setMentionsOpen(false)
    focusComposer(value, caret)
  }
  const previousComposerDraft = useRef({ key: composerKey, draft })
  useLayoutEffect(() => {
    const changedDraft = previousComposerDraft.current.key === composerKey && previousComposerDraft.current.draft !== draft
    previousComposerDraft.current = { key: composerKey, draft }
    const composer = composerRef.current
    if (!composer) return
    composer.style.overflowY = 'hidden'
    composer.style.height = '0px'
    composer.style.height = `${Math.min(160, Math.max(48, composer.scrollHeight))}px`
    composer.style.overflowY = composer.scrollHeight > 160 ? 'auto' : 'hidden'
    // Keep the latest message pinned in the same paint as composer growth.
    if (changedDraft && !awayFromBottom) scrollToBottom()
  }, [draft, composerKey, resizeKey])
  return <>{children({ draft, mentionIndex, composingMention, mentionsOpen, showMentions, mentionCandidates, setMentionIndex, setMentionCaret, setMentionsOpen, setComposingMention, updateDraft, openMentions, insertMention, focusComposer })}</>
}

function TeamApp({ identity, onIdentityChange, onLogout }: { identity: Identity; onIdentityChange: (identity: Identity) => void; onLogout: () => void }) {
  const tr = useMessages()
  const language = useLanguage()
  const deliveryText = (value?: string) => {
    switch (value) {
      case '发送中…': return tr('sending')
      case '待接收': return tr('waitingDelivery')
      case '本轮未接收': return tr('undelivered')
      case '连接中断，正在恢复运行状态…': return tr('reconnecting')
      case '已恢复，正在同步运行进度': return tr('restored')
      default: return value
    }
  }
  const navigationAccount = JSON.stringify([identity.organization_id, identity.user_id, window.__SYNBEAT_HUB_URL__ || localStorage.getItem('synbeat_hub_url') || import.meta.env.VITE_SYNBEAT_HUB_URL || location.origin])
  useMobileDevicePresence(navigationAccount)
  const initialNavigation = useRef(readPhoneRoute(navigationAccount)).current
  const installation = useInstallTeam()
  const logout = () => { clearPhoneRoute(navigationAccount); onLogout() }
  const [openRoomExecutions, setOpenRoomExecutions] = useState<Record<string, boolean>>({})
  const [subjects, setSubjects] = useState<Subject[]>([])
  const subjectsRef=useRef(subjects);subjectsRef.current=subjects
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [organizationMembers, setOrganizationMembers] = useState<OrganizationMember[]>([])
  const [contacts, setContacts] = useState<OrganizationMember[]>([])
  const subjectSources = useRef(emptySubjectSources())
  const [subjectLoadErrors, setSubjectLoadErrors] = useState<string[]>([])
  const [subjectsRefreshing, setSubjectsRefreshing] = useState(false)
  const [messageGroupsExpanded, setMessageGroupsExpanded] = useState({ rooms: true, teams: true, agents: true, humans: true })
  const { notifications, setNotifications, clearing: clearingNotifications, clearError: notificationClearError, clearNotifications } = useNotificationInbox()
  const [notificationOpen, setNotificationOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeId, setActiveId] = useState(initialNavigation?.subjectId || '')
  const [detail, setDetail] = useState<DetailState>(emptyDetail)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [workbenchSubjectId, setWorkbenchSubjectId] = useState<string | null>(null)
  const [workbenchPinned, setWorkbenchPinned] = useState(() => { try { return localStorage.getItem('team_workbench_pinned') === 'true' } catch { return false } })
  const workbenchTriggerRef = useRef<HTMLButtonElement>(null)
  const detailsTriggerRef = useRef<HTMLButtonElement>(null)
  const [workbenchPage, setWorkbenchPage] = useState<WorkbenchPage>('progress')
  const [workDetailRequest, setWorkDetailRequest] = useState<{ roomId: string; workId: string; tab: 'progress' | 'discussion' | 'results'; key: string }>()
  const [workbenchFocusOnOpen, setWorkbenchFocusOnOpen] = useState(true)
  const workbenchDismissals = useRef(new Map<string, number>())
  const workbenchViewGeneration = useRef(0)
  const workbenchSubjectRef = useRef(workbenchSubjectId)
  workbenchSubjectRef.current = workbenchSubjectId
  const mobile = useMobileViewport()
  const [mobileListOpen, setMobileListOpen] = useState(() => initialNavigation ? initialNavigation.page === 'list' : window.matchMedia('(max-width: 760px)').matches)
  const previousActiveSubject = useRef('')
  const [chatVisible,setChatVisible]=useState(isAppVisible)
  useEffect(()=>{const update=()=>setChatVisible(isAppVisible());document.addEventListener('visibilitychange',update);window.addEventListener('synbeat:visibility',update);return()=>{document.removeEventListener('visibilitychange',update);window.removeEventListener('synbeat:visibility',update)}},[])
  const [workbenchExpanded, setWorkbenchExpanded] = useState(false)
  const [teamWorkSelection, setTeamWorkSelection] = useState<Record<string, WorkAssistantDelegation | null>>({})
  const [avatarOpen, setAvatarOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(initialNavigation?.settingsSection || null)
  const [usageAgentId, setUsageAgentId] = useState<string | null>(null)
  const openUsage = (agentId?: string) => { setUsageAgentId(agentId || null); setSettingsSection('usage'); setShellView('settings'); setAvatarOpen(false) }
  const [panelRequest, setPanelRequest] = useState({kind:'new',sequence:0})
  const drawerTab=panelRequest.kind
  const setDrawerTab=(kind:string)=>setPanelRequest(current=>({kind,sequence:current.sequence+1}))
  const [groupAgents, setGroupAgents] = useState<Record<string, string[]>>({})
  const [groupAgentSubjects, setGroupAgentSubjects] = useState<Record<string, Subject[]>>({})
  const [groupAgentGrants, setGroupAgentGrants] = useState<Record<string, Record<string, { skills: string[]; memory: string[];version?:number;grant_id?:string }>>>({})
  const [assetDialog, setAssetDialog] = useState<{ roomId: string; agent: Agent; joined: boolean; skills: string[]; memory: string[]; defaultAll?: boolean } | null>(null)
  const [pendingGrants, setPendingGrants] = useState<{ roomId: string; agents: Agent[] } | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyAgent,setHistoryAgent]=useState('')
  // Work-discussion drafts only. A conversation composer keeps its draft outside this render tree
  // (composerDraft.ts), so typing renders the composer and nothing else.
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  // The rest of the chat closes the mention picker through this; its state is the composer's.
  const closeMentions = useRef(() => {})
  useEffect(() => { clearComposerDrafts() }, [])
  const [attachmentsBySubject, setAttachmentsBySubject] = useState<Record<string, File[]>>({})
  const [workspaceFilesRevision, setWorkspaceFilesRevision] = useState(0)
  const [fileLocation, setFileLocation] = useState<FileLocation>('cloud')
  const mySpaceRoot = window.synbeatDesktop && fileLocation === 'cloud' ? 'hub:user-root' : 'user-root'
  const [loading, setLoading] = useState(true)
  const [streamingAgents, setStreamingAgents] = useState<string[]>([])
  const [postingSubjects, setPostingSubjects] = useState<string[]>([])
  const [stoppingAgents, setStoppingAgents] = useState<string[]>([])
  const [approval, setApproval] = useState<ToolApproval | null>(null)
  const [dismissedApprovalNotices,setDismissedApprovalNotices]=useState<string[]>([])
  const [agentUnread,setAgentUnread]=useState<Record<string,number>>(()=>{
    try{const saved=JSON.parse(localStorage.getItem(`synbeat-agent-unread:${identity.user_id}`)||'{}');return Object.fromEntries(Object.entries(saved).filter(([key,count])=>key.startsWith('agent:')&&Number.isSafeInteger(count)&&Number(count)>0)) as Record<string,number>}catch{return {}}
  })
  useEffect(()=>{localStorage.setItem(`synbeat-agent-unread:${identity.user_id}`,JSON.stringify(agentUnread))},[agentUnread,identity.user_id])
  const [roomApproval, setRoomApproval] = useState<RoomApproval | null>(null)
  const [decidingApproval, setDecidingApproval] = useState(false)
  const [updatingRoomPermission, setUpdatingRoomPermission] = useState(false)
  const [directPermissionModes, setDirectPermissionModes] = useState<Record<string, PermissionMode>>({})
  const [localRoomPermissionModes,setLocalRoomPermissionModes] = useState<Record<string,PermissionMode>>({})
  const [queuedAgentMessages, setQueuedAgentMessages] = useState<QueuedAgentMessage[]>([])
  const [queueCollapsed, setQueueCollapsed] = useState(false)
  const [deliveringQueuedByAgent, setDeliveringQueuedByAgent] = useState<Record<string, string>>({})
  const steeringSubmissions = useRef(new Map<string, SendingSteering>())
  const [sendingSteering, setSendingSteering] = useState<SendingSteering[]>([])
  const acknowledgeSteering = (requestId: string) => {
    const submitted = steeringSubmissions.current.get(requestId)
    if (!submitted) return
    submitted.acknowledged = true
    steeringSubmissions.current.delete(requestId)
    setSendingSteering([...steeringSubmissions.current.values()])
  }
  const [replyTo, setReplyTo] = useState<{ id: string; author: string; text: string } | null>(null)
  const [highlightedId, setHighlightedId] = useState('')
  const [messageContext, setMessageContext] = useState<{roomId:string;messageId:string} | null>(null)
  useEffect(() => setMessageContext(null), [activeId])
  const [relayDraft, setRelayDraft] = useState<{ sourceMessageId: string; toAgentRef: string; content: string } | null>(null)
  const [relayIntent, setRelayIntent] = useState<'request' | 'result' | 'fyi'>('request')
  const [relaying, setRelaying] = useState(false)
  const relayRequest = useRef({key:'',id:''})
  const [error, setError] = useState('')
  useEffect(() => {
    const showExecutionSetupError = (event: Event) => setError(String((event as CustomEvent).detail))
    window.addEventListener('synbeat:execution-setup-error', showExecutionSetupError)
    return () => window.removeEventListener('synbeat:execution-setup-error', showExecutionSetupError)
  }, [])
  const [shellView, setShellView] = useState<PhoneView>(invitationCode() ? 'contacts' : initialNavigation?.view || 'messages')
  const conversationVisible=isConversationVisible({foreground:chatVisible,messagesPage:shellView==='messages',mobile,listOpen:mobileListOpen,detailsOpen:drawerOpen,workbenchOpen:workbenchSubjectId===activeId})
  const conversationVisibleRef=useRef(conversationVisible);conversationVisibleRef.current=conversationVisible
  const [roomJoinOpen, setRoomJoinOpen] = useState(() => Boolean(roomInvitationCode()))
  useEffect(() => {
    const open = () => setRoomJoinOpen(true)
    const changed = () => { if (roomInvitationCode()) setRoomJoinOpen(true) }
    window.addEventListener('synbeat:join-room', open); window.addEventListener('hashchange', changed)
    return () => { window.removeEventListener('synbeat:join-room', open); window.removeEventListener('hashchange', changed) }
  }, [])
  const [permissionsAgentId, setPermissionsAgentId] = useState<string>()
  useEffect(()=>{if(shellView!=='connectors')setPermissionsAgentId(undefined)},[shellView])
  const openAgentPermissions = (id: string) => {
    setPermissionsAgentId(id)
    setShellView('connectors')
  }
  const requestedPrivateSessionRef = useRef(new Map<string, string>(initialNavigation?.sessionId && initialNavigation.subjectId.startsWith('agent:') ? [[initialNavigation.subjectId.slice(6), initialNavigation.sessionId]] : []))
  // Ignore late responses for sessions deleted during this signed-in view.
  const deletedSessionsRef = useRef<DeletedSessions>(new Map())
  // The draft is a navigation selection too. Closing Details must not bring back the previous chat.
  const phoneSession=activeId===`agent:${detail.activeSession?.agent_id}`?detail.activeSession?.id:
    activeId.startsWith('agent:')&&requestedPrivateSessionRef.current.get(activeId.slice(6))===NATIVE_DRAFT_SESSION_ID?NATIVE_DRAFT_SESSION_ID:undefined
  usePhoneNavigation(mobile && !window.synbeatDesktop, navigationAccount, {
    view: shellView, subjectId: activeId, settingsSection: settingsSection || undefined,
    sessionId: phoneSession,
    page: mobileListOpen ? 'list' : drawerOpen ? 'details' : workbenchSubjectId === activeId && Boolean(activeId) ? 'workbench' : 'chat',
  }, route => {
    if (route.sessionId && route.subjectId.startsWith('agent:')) {
      requestedPrivateSessionRef.current.set(route.subjectId.slice(6), route.sessionId)
      if (activeRef.current?.id === route.subjectId && phoneSession !== route.sessionId) void loadDetailRef.current(activeRef.current, true)
    }
    setSettingsSection(route.settingsSection || null)
    setShellView(route.view); setActiveId(route.subjectId); setMobileListOpen(route.page === 'list')
    setDrawerOpen(route.page === 'details'); setWorkbenchSubjectId(route.page === 'workbench' ? route.subjectId : null)
    setHistoryOpen(false); setAvatarOpen(false);setHistoryAgent('')
  })
  const [newRoomOpen, setNewRoomOpen] = useState(false)
  const [contactAction, setContactAction] = useState<'add-contact' | 'create-agent' | null>(null)
  const messageTeamCreationRef = useRef<AgentTeamsHandle>(null)
  const [creatingRoom, setCreatingRoom] = useState(false)
  const [newRoom, setNewRoom] = useState({ name: '', organization: '', userIds: [] as string[], agentIds: [] as string[] })
  const [workLinkOpen, setWorkLinkOpen] = useState(false)
  const [workLinkMode, setWorkLinkMode] = useState<'existing' | 'new'>('existing')
  const [availableWorkItems, setAvailableWorkItems] = useState<WorkItem[]>([])
  const [selectedWorkItemId, setSelectedWorkItemId] = useState('')
  const [newWorkTitle, setNewWorkTitle] = useState('')
  const [newWorkDescription, setNewWorkDescription] = useState('')
  const [newWorkKind, setNewWorkKind] = useState<'simple' | 'workflow'>('simple')
  const [newWorkAssignee, setNewWorkAssignee] = useState<{ actor_user?: string; actor_agent?: string }>({})
  const [newWorkGraph, setNewWorkGraph] = useState<PipelineGraph>(() => initialWorkGraph('', identity.username))
  const [graphEditorOpen, setGraphEditorOpen] = useState(false)
  const workRequestId = useRef(privateRequestId())
  const [workLinkError, setWorkLinkError] = useState('')
  useEffect(() => { if (workLinkOpen) { setWorkLinkError(''); workRequestId.current = privateRequestId() } }, [workLinkOpen])
  const [linkingWork, setLinkingWork] = useState(false)
  const [loadingWorkItems, setLoadingWorkItems] = useState(false)
  const [selectedRoomWorkIds, setSelectedRoomWorkIds] = useState<Record<string, string | null>>({})
  const [messageWorkSource, setMessageWorkSource] = useState<UiMessage | null>(null)
  const [theme, setTheme] = useState<'light' | 'dark' | 'system'>(() => (localStorage.getItem('team_theme') as 'light' | 'dark' | 'system' | null) || 'system')
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const attachmentInputRef = useRef<HTMLInputElement>(null)
  // One live stream per Agent, keyed by agent id, so switching conversations
  // never carries another Agent's run state into the composer.
  const liveRunsRef = useRef(new Map<string, LiveAgentRun>())
  // Stream events update their run at once but reach React once per frame.
  const streamFrames = useRef(new Map<string, { run: LiveAgentRun; entries: StreamFrameEntry[]; cancel?: () => void }>())
  const [pendingDirect,setPendingDirect]=useState<Record<string,UiMessage>>({})
  const directRequests=useRef(new Map<string,{text:string;id:string;mentionKey?:string;files?:File[];replyId?:string;workDelegationId?:string}>())
  const confirmedDirect=useRef(new Set<string>())
  const receivedDirect=useRef(new Map<string,TaskMessage[]>())
  const postingSubjectsRef = useRef(new Set<string>())
  // Server ids of messages this client just sent; their WS echo must not
  // trigger a full detail reload on top of the local optimistic append.
  const queuedDispatchingAgentsRef = useRef(new Set<string>())
  const dispatchQueuedRef = useRef<(message: QueuedAgentMessage) => void>(() => undefined)
  const activeIdRef = useRef(activeId)
  const detailRequestRef = useRef(0)
  const roomAccessRevisionRef = useRef(0)
  const detailReadAbortRef = useRef<AbortController | null>(null)
  useEffect(() => () => { detailRequestRef.current++; detailReadAbortRef.current?.abort() }, [])
  const detailSubjectRef = useRef('')
  // SQL history is append-only, and a completed turn raises the session
  // revision in the same transaction. One row is enough to know whether a poll
  // must read the history again.
  const historyRevisionRef = useRef(new Map<string, string>())
  const rememberHistoryRevision = (agentId: string, sessionId: string, revision: unknown) => {
    if (typeof revision !== 'string' || !revision) return
    const all = historyRevisionRef.current, key = agentId + ':' + sessionId
    all.delete(key); all.set(key, revision)
    if (all.size > 100) all.delete(all.keys().next().value!)
  }
  // Session-only, bounded history: never persist chat contents in localStorage.
  const conversationCacheRef = useRef(new Map<string, DetailState>())
  const detailCacheKeyRef = useRef('')
  useLayoutEffect(() => {
    if (!detailCacheKeyRef.current || detail.loading || !detail.refreshedAt || detail.subjectId !== detailSubjectRef.current) return
    const cache = conversationCacheRef.current
    cache.delete(detailCacheKeyRef.current)
    cache.set(detailCacheKeyRef.current, detail)
    if (cache.size > 20) cache.delete(cache.keys().next().value!)
  }, [detail])
  const pendingWorkSessionRef = useRef<{ session: AgentSession; prompt?: string } | null>(null)
  activeIdRef.current = activeId
  const baseActive = subjects.find((subject) => subject.id === activeId) || subjects[0] || null
  const active = useMemo(() => {
    if (!baseActive?.room) return baseActive
    const selectedId = selectedRoomWorkIds[baseActive.room.id]
    const selectedWork = baseActive.room.work_items.find((item) => item.id === selectedId)
    return { ...baseActive, workItem: selectedWork || undefined }
  }, [baseActive, selectedRoomWorkIds])
  // Durations only, never contents: selecting a conversation to its first
  // commit, and, when cached rows were shown at once, to the read behind them.
  const conversationTiming = useRef({ subject: '', loading: false, start: 0, wall: 0, opened: true, fresh: true })
  useLayoutEffect(() => {
    const timing = conversationTiming.current
    if (!active) { timing.subject = ''; timing.opened = true; return }
    if (timing.subject !== active.id || (!timing.loading && detail.loading)) {
      Object.assign(timing, { subject: active.id, start: performance.now(), wall: Date.now(), opened: false, fresh: false })
    }
    timing.loading = detail.loading
  }, [active?.id, detail.loading])
  useLayoutEffect(() => {
    const timing = conversationTiming.current
    if (!active || detail.loading || detail.subjectId !== active.id) return
    const refreshed = (detail.refreshedAt ?? 0) >= timing.wall
    if (!timing.opened) { timing.opened = true; timing.fresh = refreshed; measureSince('conversation.open', timing.start); return }
    if (!timing.fresh && refreshed) { timing.fresh = true; measureSince('conversation.fresh', timing.start) }
  }, [active?.id, detail.loading, detail.subjectId, detail.refreshedAt])
  // The WebSocket subscription is long-lived. Read the current subject from a
  // ref so ordinary sidebar refreshes do not tear down and recreate the socket.
  const activeRef = useRef<Subject | null>(active)
  activeRef.current = active
  const shellViewRef = useRef(shellView)
  shellViewRef.current = shellView
  // The conversation list and transcript outlive a visit to another module; what sits around
  // them is shown only while the Messages module is.
  const messagesShown = shellView === 'messages'
  const autoOpenWorkbench = useCallback((subjectId: string) => {
    if (activeIdRef.current !== subjectId || shellViewRef.current !== 'messages' || window.matchMedia('(max-width: 760px)').matches || workbenchSubjectRef.current === subjectId) return
    setWorkbenchFocusOnOpen(false); setWorkbenchPage('progress'); setWorkbenchExpanded(false); setWorkbenchSubjectId(subjectId)
  }, [])
  const postgresHub=isPostgresHub(identity.hub_capabilities)
  // Only a Hub that says so answers `latest=1`; older ones would ignore it.
  const newestHistory=Boolean(identity.hub_capabilities?.newest_private_history)
  const privateSessionOnHub=postgresHub&&(!window.synbeatDesktop||detail.activeSession?.storage==='hub'||detail.activeSession?.execution_kind==='hub-loop')
  const activeRoomBackend=roomTaskBackend(active?.room, identity.hub_capabilities)
  const roomCloudTasks = useRoomCloudTasks(activeRoomBackend === 'cloud' ? active?.room?.id : undefined, () => { if(active?.room) void loadDetail(active,true) })
  const {activity:agentActivity,unreads:privateUnreads,resolveApproval}=useAgentActivity({
    visibleSession: conversationVisible && active?.agent && detail.subjectId===active.id && !detail.loading && detail.activeSession?.agent_id===active.agent.id
      ? {agentId:active.agent.id,sessionId:detail.activeSession.id,storage:privateSessionOnHub?'hub':'local'} : undefined,
    hubPrivate: Boolean(identity.hub_capabilities?.private_execution_control),
    foregroundRoom: roomCloudTasks.available && active?.room ? {id: active.room.id, tasks: roomCloudTasks.tasks} : undefined,
    agents:subjects.flatMap(subject=>subject.agent?[{id:subject.agent.id,name:subject.name}]:[]),
    rooms:subjects.flatMap(subject=>subject.room?[{id:subject.room.id,name:subject.name,workspaceId:subject.room.workspace_id,taskBackend:roomTaskBackend(subject.room, identity.hub_capabilities)}]:[]),
    live:()=>[...liveRunsRef.current.values()].map(run=>({agentId:run.agentId,sessionId:run.sessionId})),
    roomActivity:Boolean(identity.hub_capabilities?.room_activity),
    // A Hub that pushes session, job and approval events is read when they arrive, with a slow poll behind.
    pushedEvents:Boolean(identity.hub_capabilities?.durable_events),
  })
  const activeSessionId = active?.agent && detail.activeSession?.agent_id === active.agent.id ? detail.activeSession.id : ''
  const currentPrivateSessionRef=useRef(activeSessionId);currentPrivateSessionRef.current=activeSessionId
  const directPermissionKey = active?.agent ? (activeSessionId || active.agent.id) : ''
  const cloudModes = !window.synbeatDesktop && Boolean(identity?.hub_capabilities?.cloud_permission_modes)
  const configuredAgentPermission = active?.agent ? agentHarnessConfig(active.agent).permissionMode : undefined
  const defaultPermissionMode: PermissionMode = cloudModes && (configuredAgentPermission === 'explore' || configuredAgentPermission === 'dont_ask')
    ? configuredAgentPermission : window.synbeatDesktop || cloudModes ? 'request' : 'default'
  const directPermissionMode = directPermissionKey ? directPermissionModes[directPermissionKey] || defaultPermissionMode : defaultPermissionMode
  const composerKey = active ? (active.agent ? `${active.id}:${activeSessionId || 'new'}` : active.id) : ''
  const { scrollRef, contentRef, awayFromBottom, scrollToBottom, scrollToMessage, preserveReadingPosition } = useConversationScroll(
    composerKey, !detail.loading && detail.subjectId === active?.id, shellView === 'messages',
  )
  const referenceConversationFile = (file: ConversationFileReference) => {
    if (!active || activeIdRef.current !== active.id) return
    const agentWorkspace = privateControl.executionWorkspace?.id || (!privateControl.hubManaged ? detail.activeSession?.workspace_id || detail.workspaceId || agentProjectFor(workspaces, active.agent?.id || '')?.id : undefined)
    const expectedWorkspace = active.room?.workspace_id || (active.member ? `direct:${active.member.user_id}` : agentWorkspace)
    if (!(file.workspaceId === expectedWorkspace || (active.room && file.roomId === active.room.id && file.parentWorkspaceId === expectedWorkspace)) || (active.agent && (file.sessionId || '') !== (detail.activeSession?.id || ''))) return
    const reference = fileReferenceText(file)
    if (mobile) setDrawerOpen(false)
    writeComposerDraft(composerKey, [readComposerDraft(composerKey), reference].filter(Boolean).join('\n\n'))
    closeWorkbench()
    requestAnimationFrame(() => composerRef.current?.focus())
  }
  const activeQueuedMessages = active?.agent && activeSessionId
    ? queuedAgentMessages.filter((message) => message.agentId === active.agent!.id && message.sessionId === activeSessionId)
    : []
  // Typing in the composer is followed for as long as it takes to start, not per keystroke. It is
  // state set from the store, not a subscription the chat renders through: a subscription renders
  // the chat at once, in the middle of whatever else is being updated. A new chat takes its draft
  // over before its folder is chosen, and the first message waits for both.
  const [typingInComposer, setTypingInComposer] = useState(false)
  const typingKey = useRef(composerKey)
  useEffect(() => {
    typingKey.current = composerKey
    setTypingInComposer(readComposerDraft(composerKey).trim() !== '')
    return subscribeComposerDrafts(() => setTypingInComposer(readComposerDraft(typingKey.current).trim() !== ''))
  }, [composerKey])
  // A new chat takes over the draft typed for the agent. The key it was typed under is emptied
  // after the render that moves the composer to the chat's own key, so the field never shows an
  // empty draft between the two.
  const draftTakenFrom = useRef('')
  useEffect(() => {
    if (!draftTakenFrom.current) return
    writeComposerDraft(draftTakenFrom.current, '')
    draftTakenFrom.current = ''
  })
  const attachments = composerKey ? attachmentsBySubject[composerKey] || [] : []
  const privateAttachmentUploads = useRef(new Map<string, { consentId: string; files: File[]; batch: string; paths: string[] }>())
  const activeStreaming = Boolean(active?.agent && streamingAgents.includes(active.agent.id))
  const posting = Boolean(active && postingSubjects.includes(active.id))
  const stopping = Boolean(active?.agent && stoppingAgents.includes(active.agent.id))
  const deliveringQueuedId = active?.agent ? deliveringQueuedByAgent[active.agent.id] || '' : ''

  const beginPosting = (subjectId: string) => {
    if (postingSubjectsRef.current.has(subjectId)) return false
    postingSubjectsRef.current.add(subjectId)
    setPostingSubjects((current) => current.includes(subjectId) ? current : [...current, subjectId])
    return true
  }

  const finishPosting = (subjectId: string) => {
    postingSubjectsRef.current.delete(subjectId)
    setPostingSubjects((current) => current.filter((id) => id !== subjectId))
  }

  const setSubjectAttachments = (subjectId: string, update: File[] | ((current: File[]) => File[])) => {
    setAttachmentsBySubject((current) => {
      const next = typeof update === 'function' ? update(current[subjectId] || []) : update
      return { ...current, [subjectId]: next }
    })
  }

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => document.documentElement.classList.toggle('dark', theme === 'dark' || (theme === 'system' && media.matches))
    apply(); localStorage.setItem('team_theme', theme)
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme])

  const subjectsLoadingRef = useRef(false)
  const subjectsReloadRef = useRef(false)
  const loadSubjects = useCallback(async () => {
    if (subjectsLoadingRef.current) { subjectsReloadRef.current = true; return }
    subjectsLoadingRef.current = true
    setSubjectsRefreshing(true)
    const startedAt = performance.now()
    let rendered = false
    try {
      await loadSubjectSources(subjectSources.current, (data, failures, settled) => {
        // Conversation sources can render while ancillary services are still loading.
        if (!['agents', 'rooms', 'members'].some(key => settled.has(key as 'agents' | 'rooms' | 'members'))) return
        if (!rendered) { rendered = true; measureSince('roster.first', startedAt) }
        const rosterSettled = ['agents', 'rooms', 'members'].every(key => settled.has(key as 'agents' | 'rooms' | 'members'))
        subjectSources.current = data
        setSubjectLoadErrors(failures)
        const { agents: agentData, workspaces: workspaceData, rooms: roomData, members: memberData, notifications: notificationData, directUnreads: directUnreadData, contacts: contactData, directConversations: conversationData } = data
        setNotifications(notificationData.items)
        const workspaceMap = new Map(workspaceData.items.map((item) => [item.id, item.name]))
        const agentNameCounts = agentData.items.reduce((counts, item) => counts.set(item.name.toLowerCase(), (counts.get(item.name.toLowerCase()) || 0) + 1), new Map<string, number>())
        setWorkspaces(workspaceData.items.filter((item) => item.status === 'active'))
        setOrganizationMembers(memberData.items)
        setContacts(contactData.items)
        const roomSubjects: Subject[] = roomData.items.slice().sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map((room) => ({
          id: `room:${room.id}`, kind: 'team', name: room.name, avatar: '群', avatarMembers: room.avatar_members, accent: accentFor(room.id),
          preview: room.latest_message?.text || room.description || (room.active_work_item ? `${room.active_work_item.state} · ${tr('linked')}` : tr('roomStart')), time: displayTime(room.updated_at),
          unread: room.unread_count || 0, meta: `${workspaceMap.get(room.workspace_id) || room.workspace_id} · ${room.conversation_kind === 'agent_team' ? tr('agentTeam') : tr('agentTeamRoom')}`, presence: room.active_work_item?.run_status === 'running' ? 'working' : 'online', room, workItem: room.active_work_item || undefined,
        }))
        const agentSubjects: Subject[] = agentData.items.map((item) => ({
          id: `agent:${item.id}`, kind: 'agent', name: agentNameCounts.get(item.name.toLowerCase())! > 1 ? `${item.name}-${item.harnessKind.toLowerCase()}` : item.name, mentionName: item.name, avatar: avatarText(item.name, true), avatarDataUrl: item.avatarDataUrl, accent: accentFor(item.id),
          preview: agentSubtitle(item), time: '', unread: 0, meta: (currentLanguage() === 'en' ? `Agent · ${runtimeName(item) || 'Agent'}` : `智能体 · ${runtimeName(item) || 'Agent'}`), presence: 'online', agent: item,
        }))
        const directUnreads = new Map(directUnreadData.items.map((item) => [item.sender_user_id, item.count]))
        const conversations = new Map(conversationData.items.map((item) => [item.peer_user_id, item.latest_message]))
        const humanSubjects: Subject[] = memberData.items.filter((item) => item.username !== identity.username).map((item) => ({
          id: `human:${item.user_id}`, kind: 'human', name: item.username, avatar: avatarText(item.username), avatarDataUrl: item.avatar_data_url, accent: accentFor(item.user_id),
          preview: conversations.get(item.user_id)?.text || (conversations.get(item.user_id)?.metadata?.attachments ? tr('attachmentSent') : item.membership_role || localText("User", "用户")),
          time: conversations.get(item.user_id)?.ts ? displayTime(conversations.get(item.user_id)!.ts) : '', unread: directUnreads.get(item.user_id) || 0,
          meta: item.membership_role || localText("User", "用户"), presence: 'online', member: item, recent: conversations.has(item.user_id),
        }))
        const next = [...roomSubjects, ...agentSubjects, ...humanSubjects]
        setSubjects(next)
        setActiveId((current) => next.some((item) => item.id === current) || (current && !rosterSettled) ? current : next[0]?.id || '')
        setError('')
        setLoading(false)
      }, identity.organization_id)
    } catch (reason) { setSubjectLoadErrors([errorText(reason)]) }
    finally {
      measureSince('roster.refresh', startedAt)
      setLoading(false); setSubjectsRefreshing(false); subjectsLoadingRef.current = false
      if (subjectsReloadRef.current) { subjectsReloadRef.current = false; void loadSubjects() }
    }
  }, [identity.username, identity.organization_id, setNotifications])

  const markDirectSubjectRead = useCallback((subject: Subject, latest?: TaskMessage) => {
    if(!subject.member)return
    if(latest?.id)void api.markDirectMessageRead(subject.member.user_id,latest.id).catch(()=>undefined)
    // Reading one conversation does not require fetching the entire organization.
    setSubjects(current => current.map(item => item.id !== subject.id ? item : {
      ...item, unread: 0,
      ...(latest ? { preview: latest.text || tr('attachmentSent'), time: displayTime(latest.ts), ...(item.member ? { recent: true } : {}) } : {}),
    }))
  }, [])

  // A device being offline and a deleted chat can both produce a relay 409.
  // Only an authoritative list may discard the open chat. Never guess which
  // other project the user wants, or create a replacement chat on a read.
  const sessionChecks=useRef(new Map<string,Promise<boolean>>())
  const reconcileNativeSession=useCallback((subject:Subject,sessionId:string)=>{
    const agent=subject.agent
    if(!agent?.nativeRuntimeConnectionId||activeIdRef.current!==subject.id)return Promise.resolve(false)
    const request=detailRequestRef.current
    const key=JSON.stringify([subject.id,sessionId,request])
    const existing=sessionChecks.current.get(key)
    if(existing)return existing
    const check=readPrivateSessions(agent.id).then(sessions=>{
      if(activeIdRef.current!==subject.id||request!==detailRequestRef.current)return false
      if(sessions.some(row=>row.id===sessionId))return false
      const selected=currentPrivateSessionRef.current
      if(selected!==sessionId&&requestedPrivateSessionRef.current.get(agent.id)!==sessionId)return false
      detailRequestRef.current++
      detailReadAbortRef.current?.abort()
      for(const [cacheKey,view] of conversationCacheRef.current)
        if(view.subjectId===subject.id)conversationCacheRef.current.delete(cacheKey)
      requestedPrivateSessionRef.current.set(agent.id,NATIVE_DRAFT_SESSION_ID)
      detailCacheKeyRef.current=JSON.stringify([subject.id,null,NATIVE_DRAFT_SESSION_ID])
      setDetail({...emptyDetail,subjectId:subject.id,sessions,loading:false,refreshedAt:Date.now()})
      setError('')
      return true
    }).catch(()=>false).finally(()=>sessionChecks.current.delete(key))
    sessionChecks.current.set(key,check)
    return check
  },[])
  const loadDetail = useCallback(async (subject: Subject, silent = false) => {
    if (activeIdRef.current !== subject.id) return
    const requestId = ++detailRequestRef.current
    detailReadAbortRef.current?.abort()
    const controller = new AbortController()
    detailReadAbortRef.current = controller
    const signal = controller.signal
    const ownsView = () => !signal.aborted && activeIdRef.current === subject.id && detailRequestRef.current === requestId
    const commitDetail = (next: DetailState | ((current: DetailState) => DetailState)) => {
      if (ownsView()) setDetail(current => {
        if (!ownsView()) return current
        const value = typeof next === 'function' ? next(current) : next
        // Keep the previous array whenever it still holds the same rows, so a
        // metadata-only commit does not re-render the whole transcript.
        const sameMessages = current.messages === value.messages || (current.messages.length === value.messages.length && current.messages.every((message, index) => message === value.messages[index]))
        return { ...value, subjectId: subject.id, messages: subject.room && sameMessages ? current.messages : value.messages }
      })
    }
    // A session that was deleted in the meantime is not asked for again. A retry of a read that
    // failed because of the deletion would otherwise ask for the same session, and fail the same way.
    if (subject.agent && isSessionDeleted(deletedSessionsRef.current, subject.agent.id, requestedPrivateSessionRef.current.get(subject.agent.id))) requestedPrivateSessionRef.current.delete(subject.agent.id)
    const requested = subject.agent ? requestedPrivateSessionRef.current.get(subject.agent.id) : undefined
    const drafting = requested===NATIVE_DRAFT_SESSION_ID&&!!subject.agent?.nativeRuntimeConnectionId
    const selectedSessionId = requested===NATIVE_DRAFT_SESSION_ID?undefined:requested
    const cacheKey = conversationCacheKey(subject.id, subject.room?.workspace_id, drafting?NATIVE_DRAFT_SESSION_ID:selectedSessionId || '')
    const showingSelectedSession = Boolean(selectedSessionId && detailRef.current.subjectId === subject.id && detailRef.current.activeSession?.id === selectedSessionId)
    const switching = detailSubjectRef.current !== subject.id || (detailCacheKeyRef.current !== cacheKey && !showingSelectedSession)
    const cached = cacheKey ? conversationCacheRef.current.get(cacheKey) : undefined
    detailSubjectRef.current = subject.id
    detailCacheKeyRef.current = cacheKey
    if (switching) {
      setError('')
      commitDetail({ ...(cached || emptyDetail), ...(subject.room ? { roomId: subject.room.id, workspaceId: subject.room.workspace_id } : {}), loading: !cached, loadError: undefined })
    } else {
      if (detailRef.current.loadError) commitDetail(current => ({ ...current, loadError: undefined }))
    }
    let messagesLoaded = false
    try {
      if (subject.room) {
        const workItem = subject.workItem
        const runId = workItem?.process_run_id
        // Start work status before waiting for message history or secondary files.
        // Runtime state and artifacts are legacy routes; the PostgreSQL Hub only serves the run.
        const legacy = Boolean(runId) && !postgresHub
        if (silent) void Promise.all([runId ? api.run(runId, signal) : Promise.resolve(null), legacy ? api.runtime(runId!, signal).catch(() => null) : Promise.resolve(null), legacy ? api.artifacts(runId!, signal).catch(() => ({ items: [] })) : Promise.resolve({ items: [] })]).then(([run, runtime, artifacts]) => {
          if (ownsView() && activeRef.current?.workItem?.id === workItem?.id) commitDetail(current => ({ ...current, run, runtime, artifacts: artifacts.items, selectedWorkId: workItem?.id || null }))
        }).catch(() => undefined)
        // History is the critical path. Workbench/files must not hold the chat hostage.
        const messages = await api.roomMessages(subject.room.id, signal, {limit:100})
        if (!ownsView()) return
        messagesLoaded = true
        // Rows that the live stream appended after this read started are newer
        // than the page. A refresh must never drop them.
        const newest = Math.max(0, ...messages.items.map(row => row.sequence || 0))
        const mergedRows = (current: DetailState) => {
          const rows = new Map(messages.items.map(row => [row.id, row]))
          if (current.roomId === subject.room!.id) for (const row of current.roomMessages) if ((row.sequence || 0) > newest) rows.set(row.id, row)
          return [...rows.values()].sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
        }
        commitDetail(current => {
          const base = current.roomId === subject.room!.id && current.workspaceId === subject.room!.workspace_id ? current : emptyDetail
          const roomMessages = mergedRows(current)
          return { ...base, loading: false, loadError: undefined, refreshedAt: Date.now(), roomId: subject.room!.id, workspaceId: subject.room!.workspace_id, roomHasOlder: messages.has_more, roomMessages, roomPinned: messages.pinned, messages: roomConversationMessages(subject, roomMessages, base.roomJobs, base.workActivity, [], identity) }
        })
        const [files, roomMembers, workActivity] = await Promise.all([
          api.workspaceFiles(subject.room.workspace_id, undefined, signal).catch(() => ({ files: [] })), api.roomMembers(subject.room.id, signal),
          postgresHub||subject.room.execution_capabilities?.cloud_tasks?Promise.resolve({items:[] as RoomWorkActivity[]}):api.roomWorkActivity(subject.room.id, signal),
        ])
        if (!ownsView()) return
        const agentMembers = roomMembers.items.filter((membership) => membership.subject_type === 'agent' && membership.agent)
        const roomAgentSubjects = agentMembers.map((membership) => ({
          id: `agent:${membership.agent!.id}`, kind: 'agent' as const,
          name: membership.agent!.name, avatar: avatarText(membership.agent!.name, true), avatarDataUrl: membership.agent!.avatarDataUrl, accent: accentFor(membership.agent!.id),
          preview: agentSubtitle(membership.agent!), time: '', unread: 0,
          meta: (currentLanguage() === 'en' ? `Group member · ${membership.agent!.harnessKind || 'Agent'}` : `群成员 · ${membership.agent!.harnessKind || 'Agent'}`), presence: 'online' as const, agent: membership.agent!,
        }))
        const humanMembers: WorkspaceMember[] = roomMembers.items.filter((membership) => membership.subject_type === 'user' && membership.user).map((membership) => ({ user_id: membership.user!.user_id, username: membership.user!.username, avatar_data_url: membership.user!.avatar_data_url, workspace_id: subject.room!.workspace_id, role: membership.role, status: 'active',version:membership.version }))
        setGroupAgents((current) => ({ ...current, [subject.room!.id]: agentMembers.map((membership) => membership.subject_id) }))
        setGroupAgentSubjects((current) => ({ ...current, [subject.room!.id]: roomAgentSubjects }))
        setGroupAgentGrants((current) => ({ ...current, [subject.room!.id]: Object.fromEntries(agentMembers.map((membership) => {
          let granted: string[] = []
          try { granted = Array.isArray(JSON.parse(membership.skillGrantsJson || '[]')) ? JSON.parse(membership.skillGrantsJson || '[]').map((item: unknown) => String(item)) : [] } catch { granted = [] }
          return [membership.subject_id, { skills: granted, memory: JSON.parse(membership.memoryGrantsJson || '[]') as string[],version:membership.version,grant_id:membership.grant_id }]
        })) }))
        commitDetail(current => {
          const roomMessages = mergedRows(current)
          return { ...current, loading: false, refreshedAt: Date.now(), roomId: subject.room!.id, workspaceId: subject.room!.workspace_id, roomHasOlder: messages.has_more, roomMessages, roomPinned: messages.pinned, workActivity: workActivity.items, messages: roomConversationMessages(subject, roomMessages, current.roomJobs, workActivity.items, roomMembers.items, identity), files: files.files, members: humanMembers, sessions: [], activeSession: null }
        })
      } else if (subject.agent) {
        const project = agentProjectFor(workspaces, subject.agent.id)
        const loaded = window.synbeatDesktop ? await loadSelectedConversation(
          cached?.activeSession?.id,
          () => readPrivateSessions(subject.agent!.id, signal).then(sessions => withoutDeletedSessions(deletedSessionsRef.current, subject.agent!.id, sessions)),
          sessions => sessions.find(session => session.id === requestedPrivateSessionRef.current.get(subject.agent!.id)) || sessions[0] || null,
          id => api.sessionHistory(subject.agent!.id, id, signal, newestHistory),
        ) : await api.conversation(subject.agent.id, selectedSessionId, signal, newestHistory).then(value => ({ sessions: value.items, current: value.current, messages: value.messages }))
        // This read may have started before another device deleted a session of this agent. What it
        // brings of that session is left out; the conversation on screen is chosen again from what is left.
        const sessions = subject.agent ? withoutDeletedSessions(deletedSessionsRef.current, subject.agent.id, loaded.sessions) : loaded.sessions
        const current=drafting||isSessionDeleted(deletedSessionsRef.current, subject.agent!.id, loaded.current?.id)?null:loaded.current
        const fileWorkspaceId = current?.workspace_id || project?.id
        const messages = drafting||!current?[]:loaded.messages?.items || []
        if (!ownsView()) return
        if (current) rememberHistoryRevision(subject.agent.id, current.id, loaded.messages?.revision)
        messagesLoaded = true
        // Re-attach the in-flight streaming bubble when returning to an Agent
        // whose run is still going (loadDetail replaced the whole message list).
        const live = liveRunsRef.current.get(subject.agent.id)
        const liveBelongsHere = live && current && live.sessionId === current.id
        // The server may already have persisted pre-tool output for this run.
        // Keep its user row, but let the cumulative live bubble own all Agent
        // rows so returning to the conversation never duplicates the prefix.
        const durableMessages = liveBelongsHere && live.runId
          ? messages.filter((message) => message.run_id !== live.runId || message===messages.find(row=>row.run_id===live.runId&&row.role==='user'))
          : messages
        commitDetail({ ...emptyDetail, refreshedAt: Date.now(), workspaceId: fileWorkspaceId || null, sessions, activeSession: current, privateReadCursor: current ? {sessionId:current.id,throughId:Math.max(0,...durableMessages.map(row=>Number(row.id)||0))} : undefined, historyOlder: drafting ? null : loaded.messages?.older ?? null, historyLead: historyLeadText(drafting ? undefined : loaded.messages?.lead, current?.work_delegation), messages: [...agentHistory(durableMessages, subject, identity.username, current?.work_delegation), ...(liveBelongsHere ? [...(live.segments||[]),live.message,...(live.pendingMessages||[])] : [])], files: [] })
        // Files are secondary: never delay conversation history for a file listing.
        void (async () => {
          const selected = fileWorkspaceId ? null : await api.conversationWorkspaces('agent', subject.agent!.id).catch(() => null)
          if (!ownsView()) return
          const workspaceId = fileWorkspaceId || selected?.current_id
          if (!workspaceId) return
          const data = await api.workspaceFiles(workspaceId, current?.id, signal).catch(() => null)
          if (data && ownsView()) commitDetail(value => ({ ...value, workspaceId, files: data.files }))
        })()
      } else {
        const conversation = await api.directMessages(subject.member!.user_id, signal)
        commitDetail(current=>{
          const old=current.subjectId===subject.id?current.directRows||[]:[]
          const overlaps=old.some(row=>conversation.items.some(item=>item.id===row.id))
          const rows=mergeConversationRows(overlaps?old:[],mergeConversationRows(conversation.items,receivedDirect.current.get(subject.id)||[]))
          return {...emptyDetail,refreshedAt:Date.now(),workspaceId:conversation.workspace_id,directRows:rows,directHasOlder:overlaps?current.directHasOlder:conversation.has_more,messages:rows.map(message=>mapTaskMessage(message,identity))}
        })
        if (ownsView()) markDirectSubjectRead(subject, conversation.items.at(-1))
      }
      if (ownsView()) setError('')
    } catch (reason) {
      if(ownsView()&&subject.agent?.nativeRuntimeConnectionId&&selectedSessionId&&reason instanceof ApiError&&
        [404,409,410].includes(reason.status)&&await reconcileNativeSession(subject,selectedSessionId))return
      // A web/phone client can miss a deletion while asleep. Discard only its stale selection
      // and let the server return the current conversation once, without resending any message.
      if(ownsView() && subject.agent && !subject.agent.nativeRuntimeConnectionId && selectedSessionId &&
        requestedPrivateSessionRef.current.get(subject.agent.id)===selectedSessionId &&
        reason instanceof ApiError && [404,410].includes(reason.status)){
        requestedPrivateSessionRef.current.delete(subject.agent.id)
        conversationCacheRef.current.delete(cacheKey)
        void loadDetailRef.current(subject, true)
        return
      }
      if (ownsView()) {
        const denied = reason instanceof ApiError && [401, 403, 404].includes(reason.status)
        if (denied) conversationCacheRef.current.delete(cacheKey)
        const message = messagesLoaded ? (currentLanguage() === 'en' ? `Messages loaded, but group details could not sync: ${errorText(reason)}` : `消息已加载，群聊资料同步失败：${errorText(reason)}`) : errorText(reason)
        setError(message)
        // Network failures leave cached history readable. Revoked access clears it.
        commitDetail(current => ({ ...(denied ? emptyDetail : current), loading: false, roomId: subject.room?.id || null, loadError: message }))
      }
    }
  }, [identity, markDirectSubjectRead, workspaces, postgresHub, newestHistory, reconcileNativeSession])

  /**
   * A direct-message push only changes the conversation rows (and possibly its
   * first-message workspace id). Keep every other detail field intact so the
   * chat and open workspace drawer never fall back to their loading states.
   */
  const refreshDirectConversation = useCallback(async (subject: Subject) => {
    if (subject.member) await loadDetail(subject, true)
  }, [loadDetail])

  /**
   * The Hub said a session of the open agent changed elsewhere: it was created,
   * renamed or closed, or it received a message or was read on another device.
   * Only the list of sessions is read again. The conversation on screen keeps
   * its own refresh, so nothing here touches the transcript.
   */
  const listRefresh = useRef<{subjectId:string; requestId:number; pending:boolean} | null>(null)
  const refreshSessionList = useCallback(async (subject: Subject) => {
    if (!subject.agent || activeIdRef.current !== subject.id) return
    const agentId = subject.agent.id
    const requestId = detailRequestRef.current
    const running = listRefresh.current
    if (running?.subjectId === subject.id && running.requestId === requestId) {
      running.pending = true
      return
    }
    const read = {subjectId:subject.id, requestId, pending:false}
    listRefresh.current = read
    const ownsList = () => listRefresh.current === read && activeIdRef.current === subject.id && detailRequestRef.current === requestId
    try {
      // One list read per event page, with a single follow-up for events arriving during I/O.
      await Promise.resolve()
      do {
        if (!ownsList()) return
        read.pending = false
        const sessions = await readPrivateSessions(agentId).catch(() => undefined)
        if (!ownsList()) return
        if (sessions) setDetail(current => current.subjectId === subject.id
          ? { ...current, sessions: withoutDeletedSessions(deletedSessionsRef.current, agentId, sessions) } : current)
      } while (read.pending)
    } finally {
      if (listRefresh.current === read) listRefresh.current = null
    }
  }, [])
  const refreshSessionListRef = useRef(refreshSessionList); refreshSessionListRef.current = refreshSessionList

  const refreshAgentHistoryRef = useRef<() => void>(() => {})
  useEffect(() => {
    if(shellView!=='messages'||!active?.agent||!detail.activeSession||activeStreaming)return
    if(!(identity.hub_capabilities?.shared_private_conversations||detail.activeSession.execution_kind==='hub-device'))return
    const agent=active.agent,session=detail.activeSession,subject=active
    const controller = new AbortController()
    let disposed=false,fetching=false,pending=false,revision=historyRevisionRef.current.get(agent.id+':'+session.id)
    const refresh = async () => {
      if(!isAppVisible()||disposed)return
      if(fetching){pending=true;return}
      fetching=true
      const requestId=detailRequestRef.current
      try {
        // One row carries the revision. The history is read again only after a
        // completed turn raised it, so an idle poll costs a single small request.
        const current=await api.sessionRevision(agent.id,session.id,controller.signal,revision)
        if(disposed||activeIdRef.current!==subject.id||currentPrivateSessionRef.current!==session.id)return
        // A newer view refresh takes precedence over this background snapshot.
        if(detailRequestRef.current!==requestId){revision=undefined;return}
        if(current!==undefined&&current===revision)return
        if(newestHistory){
          const newest=await api.sessionNewest(agent.id,session.id,controller.signal)
          if(disposed||detailRequestRef.current!==requestId)return
          const displayed=new Set(detailRef.current.messages.flatMap(message=>message.runId?[message.runId]:[]))
          const page=displayed.size ? await catchUpTurns(newest,displayed,after=>api.sessionNewest(agent.id,session.id,controller.signal,after)) : newest
          if(disposed||activeIdRef.current!==subject.id||currentPrivateSessionRef.current!==session.id)return
          if(detailRequestRef.current!==requestId){revision=undefined;return}
          revision=page.revision
          const shown=new Set(page.items.map(row=>row.run_id)),fresh=agentHistory(page.items,subject,identity.username,session.work_delegation)
          setDetail(current=>current.subjectId!==subject.id||current.activeSession?.id!==session.id?current:{...current,
            historyOlder: displayed.size ? current.historyOlder : page.next_cursor ?? null,
            privateReadCursor:{sessionId:session.id,throughId:Math.max(0,...page.items.map(row=>Number(row.id)||0))},
            messages:[...current.messages.filter(message=>!(message.runId&&shown.has(message.runId))),...fresh]})
          return
        }
        const value=await api.sessionMessages(agent.id,session.id,controller.signal,revision)
        if(disposed||activeIdRef.current!==subject.id||currentPrivateSessionRef.current!==session.id)return
        if(detailRequestRef.current!==requestId){revision=undefined;return}
        revision=value.revision
        if(!value.unchanged)setDetail(current=>({...current,privateReadCursor:{sessionId:session.id,throughId:Math.max(0,...value.items.map(row=>Number(row.id)||0))},messages:agentHistory(value.items,subject,identity.username,session.work_delegation)}))
      } catch (reason) {
        if(!disposed&&reason instanceof ApiError&&[404,410].includes(reason.status)&&agent.nativeRuntimeConnectionId)
          await reconcileNativeSession(subject,session.id)
      }
      finally { fetching=false;if(pending&&!disposed){pending=false;void refresh()} }
    }
    const resume=()=>{void refresh()}
    refreshAgentHistoryRef.current=resume
    const timer=setInterval(resume,5000)
    document.addEventListener('visibilitychange',resume)
    window.addEventListener('synbeat:resume',resume)
    return()=>{disposed=true;controller.abort();clearInterval(timer);document.removeEventListener('visibilitychange',resume);window.removeEventListener('synbeat:resume',resume);refreshAgentHistoryRef.current=()=>{}}
  },[active?.id,detail.activeSession?.id,activeStreaming,identity.hub_capabilities?.shared_private_conversations,newestHistory,shellView])

  const creatingEnvironmentSession=useRef(false)
  const [environmentSessionToOpen,setEnvironmentSessionToOpen]=useState<string|null>(null)
  const pendingHubConversation=useRef(new Map<string,string>())
  const firstHubMessage=useRef<{subjectId:string;sessionId:string;text:string;nativeTarget?:string}|null>(null)
  const nativeAgent=active?.agent?.nativeRuntimeConnectionId ? active.agent : undefined
  const nativeOwner=JSON.stringify([identity.organization_id,identity.user_id])
  const nativeWorking=useNativeWorking(nativeOwner)
  const remoteAgent=!window.synbeatDesktop&&nativeAgent&&!detail.activeSession?.has_managed_history&&
    (!detail.activeSession?.native_connection_id||detail.activeSession.native_connection_id===nativeAgent.nativeRuntimeConnectionId)?nativeAgent:undefined
  const checkSelectedChat=()=>active&&detail.activeSession&&remoteAgent
    ?reconcileNativeSession(active,detail.activeSession.id):Promise.resolve(false)
  const nativeActivity=useNativeActivity(
    (window.synbeatDesktop||remoteAgent)&&active?.agent&&detail.activeSession?.agent_id===active.agent.id?active.agent.id:'',
    detail.activeSession?.id||'',remoteAgent,checkSelectedChat,
  )
  const nativeActivityRef=useRef(nativeActivity);nativeActivityRef.current=nativeActivity
  // While the chat list is loading there is no draft to restore. In particular
  // the phone must not queue a second computer request for a placeholder chat.
  const nativeSession=nativeAgent&&detail.subjectId===active?.id
    ?activeSessionId||(!detail.loading&&!detail.loadError?NATIVE_DRAFT_SESSION_ID:undefined):undefined
  const nativeDirectory=useNativeDirectory(nativeAgent,nativeSession,typingInComposer,nativeOwner,!!detail.activeSession?.native_connection_id,
    nativeSession===detail.activeSession?.id&&nativeActivity.remoteReady)
  // A project tree refreshes once the task settles, not on every stream frame.
  const previousNativeTask=useRef<string | undefined>(undefined)
  useEffect(()=>{
    const previous=previousNativeTask.current
    previousNativeTask.current=nativeActivity.active?.task.id
    if(previous && !nativeActivity.active && nativeActivity.items.some(row=>row.task.id===previous))
      setWorkspaceFilesRevision(value=>value+1)
  },[nativeActivity.active?.task.id,nativeActivity.items])
  const nativeTarget=nativeAgent&&nativeDirectory.grant?JSON.stringify([nativeAgent.id,nativeAgent.nativeRuntimeConnectionId,
    nativeAgent.nativeRuntimeRevision,nativeDirectory.grant.device_id,nativeDirectory.grant.id]):undefined
  const draftTargetRef=useRef<string|undefined>(undefined)
  draftTargetRef.current=nativeSession===NATIVE_DRAFT_SESSION_ID?nativeTarget:undefined
  const [draftPermission,setDraftPermission]=useState<'request'|'full'|'auto'>('request')
  const [permissionSaving,setPermissionSaving]=useState(false)
  useEffect(()=>setDraftPermission('request'),[nativeDirectory.key,nativeDirectory.grant?.id])
  const changeNativePermission=async(mode:PermissionMode)=>{
    if(!nativeAgent||!nativeSession||permissionSaving||(mode!=='request'&&mode!=='full'&&mode!=='auto'))return
    if(mode==='full'&&nativeAgent.nativeHarness==='claude-code')return
    if(mode==='auto'&&(!window.synbeatDesktop||!nativeDirectory.grant||nativeDirectory.grant.read_only))return
    if(nativeSession===NATIVE_DRAFT_SESSION_ID){setDraftPermission(mode);return}
    setPermissionSaving(true)
    try{
      const result=await api.setNativePermission(nativeAgent,nativeSession,mode,nativeDirectory.grant?.id)
      if(activeIdRef.current===active?.id&&detailRef.current.activeSession?.id===nativeSession)nativeActivity.permissionSaved(result.mode)
    }catch(reason){setError(errorText(reason))}
    finally{setPermissionSaving(false)}
  }
  const [nativePending,setNativePending]=useState<{key:string;message:UiMessage;taskId?:string;known:string[]}>()
  const chatOrigin=activeSessionId?(detail.activeSession?.native_connection_id??nativeActivity.items.at(-1)?.task.connectionId):undefined
  const otherRuntime=activeSessionId?otherChatRuntime(nativeAgent?.nativeRuntimeConnectionId,chatOrigin,
    !!detail.activeSession?.has_managed_history||detail.messages.length>0):undefined
  const privateControl=usePrivateExecutionControl(nativeAgent||otherRuntime?undefined:active?.agent?.id,detail.activeSession,Boolean(identity.hub_capabilities?.private_execution_control),()=>{const current=activeRef.current;if(current?.agent){setWorkspaceFilesRevision(value=>value+1);void loadDetail(current,true)}},active?.agent?`${active.agent.llmProvider||''}:${active.agent.llmModel||''}:${active.agent.revision??''}`:'',Boolean(identity.hub_capabilities?.durable_events))
  useEffect(() => {
    if (environmentSessionToOpen && (privateControl.eligible || nativeAgent) && (nativeAgent?nativeSession:detail.activeSession?.id) === environmentSessionToOpen) {
      if(nativeAgent)nativeDirectory.setOpen(true)
      else privateControl.setEnvironmentOpen(true)
      setEnvironmentSessionToOpen(null)
    }
  }, [environmentSessionToOpen, privateControl.eligible, detail.activeSession?.id])
  const privateBinding = privateControl.view?.binding
  const privateLoop = privateBinding?.execution_mode === 'cloud_loop'
  const advertisedPrivateModes = privateControl.view?.permission_modes
  const privateModes = privateBinding?.enabled && Array.isArray(advertisedPrivateModes) ? advertisedPrivateModes : undefined
  const privatePermissionMode = privateModes && (privateBinding?.read_only ? 'request' : privateModes.find(mode => mode === privateControl.view?.permission_mode) || 'request')
  const privateCloudNetwork = privateBinding?.execution_target === 'cloud_sandbox' && !privateBinding.read_only && Boolean(privateControl.view?.cloud_sandbox?.public_network)
  const privateAttachmentWorkspace = (privateLoop || privateControl.hubDevice) && privateBinding?.online && !privateBinding.read_only ? privateControl.executionWorkspace : undefined
  const reauthorizePrivateWorkspace = privateBinding?.read_only && privateControl.executionWorkspace && !privateControl.active
    ? privateControl.reauthorizeWorkspace : undefined
  const acceptPrivateTask = useRef(privateControl.acceptTask)
  acceptPrivateTask.current = privateControl.acceptTask
  const loadDetailRef = useRef(loadDetail)
  const acknowledgedPrivate=useRef(new Map<string,number>())
  useEffect(()=>{
    const current=activeRef.current,session=detail.activeSession
    if(!current?.agent||!conversationVisible||detail.loading||detail.subjectId!==current.id||!isAppVisible())return
    setAgentUnread(counts=>counts[current.id]?{...counts,[current.id]:0}:counts)
    if(!session||detail.privateReadCursor?.sessionId!==session.id||!detail.privateReadCursor.throughId)return
    const hub=privateSessionOnHub
    if(!hub&&!window.synbeatDesktop)return
    const key=`${hub?'hub':'local'}:${current.agent.id}:${session.id}`,through=detail.privateReadCursor.throughId
    if((acknowledgedPrivate.current.get(key)||0)>=through)return
    // Confirm only the committed message snapshot, never a fresh unseen fetch.
    const mark=hub?api.markHubPrivateRead:api.markPrivateRead
    void mark(current.agent.id,session.id,through).then(()=>{
      acknowledgedPrivate.current.set(key,Math.max(acknowledgedPrivate.current.get(key)||0,through))
      window.dispatchEvent(new Event('synbeat:private-read'))
    }).catch(()=>undefined)
  },[active?.id,detail.activeSession?.id,detail.privateReadCursor,detail.loading,conversationVisible,streamingAgents.join(','),privateUnreads,chatVisible,privateSessionOnHub])

  const acknowledgedRooms=useRef(new Map<string,number>())
  const roomReadSequence=visibleRoomReadSequence({visible:conversationVisible,loading:detail.loading,roomId:active?.room?.id,loadedRoomId:detail.roomId,subjectId:active?.id,loadedSubjectId:detail.subjectId,messages:detail.roomMessages})
  useEffect(()=>{
    const roomId=active?.room?.id
    if(!roomId||!roomReadSequence||(acknowledgedRooms.current.get(roomId)||0)>=roomReadSequence)return
    let disposed=false,timer:ReturnType<typeof setTimeout>|undefined
    const acknowledge=async()=>{
      if(disposed||!isAppVisible())return
      try{
        await api.markRoomRead(roomId,roomReadSequence)
        // Reuse the canonical room summary, including unread replies that
        // arrived after this snapshot. An old receipt must never zero them.
        const room=await api.room(roomId)
        if(disposed)return
        if (room.status === 'archived') { void loadSubjects(); return }
        acknowledgedRooms.current.set(roomId,Math.max(acknowledgedRooms.current.get(roomId)||0,roomReadSequence))
        subjectSources.current.rooms={...subjectSources.current.rooms,items:subjectSources.current.rooms.items.map(item=>item.id===roomId?{...item,...room}:item)}
        setSubjects(items=>items.map(item=>item.room?.id!==roomId?item:{...item,room:{...item.room,...room},unread:room.unread_count,preview:room.latest_message?.text||item.preview,time:displayTime(room.updated_at)}))
      }catch(reason){if(!disposed&&!(reason instanceof ApiError&&[401,403,404].includes(reason.status)))timer=setTimeout(()=>void acknowledge(),2500)}
    }
    void acknowledge()
    return()=>{disposed=true;clearTimeout(timer)}
  },[active?.room?.id,roomReadSequence])

  const detailRef = useRef(detail); detailRef.current = detail
  const historyAgentId = active?.agent?.id
  useEffect(() => {
    if (!historyOpen || !historyAgentId) return
    const subjectId = `agent:${historyAgentId}`
    const controller = new AbortController()
    const previousSessions = detailRef.current.sessions
    void readPrivateSessions(historyAgentId, controller.signal).then(sessions => {
      setDetail(current => {
        if (controller.signal.aborted || activeIdRef.current !== subjectId || current.subjectId !== subjectId || current.sessions !== previousSessions) return current
        return { ...current, sessions: withoutDeletedSessions(deletedSessionsRef.current, historyAgentId, sessions) }
      })
    }).catch(() => { /* Keep the displayed history when the refresh fails. */ })
    return () => controller.abort()
  }, [historyOpen, historyAgentId])

  const [loadingOlder, setLoadingOlder] = useState(false)
  const loadOlderMessages = async () => {
    if(active?.member&&!loadingOlder){
      const subject=active,before=detail.directRows?.[0]?.sequence,revision=detailRequestRef.current
      if(!before)return
      setLoadingOlder(true)
      try{
        const page=await api.directMessages(subject.member!.user_id,undefined,before)
        if(activeIdRef.current!==subject.id||detailRequestRef.current!==revision)return
        setDetail(value=>{
          if(activeIdRef.current!==subject.id||detailRequestRef.current!==revision)return value
          const rows=mergeConversationRows(page.items,value.directRows||[])
          return {...value,directRows:rows,directHasOlder:page.has_more,messages:rows.map(row=>mapTaskMessage(row,identity))}
        })
      }catch(reason){if(activeIdRef.current===subject.id&&detailRequestRef.current===revision)setError(errorText(reason))}
      finally{setLoadingOlder(false)}
      return
    }
    if (active?.agent && detail.subjectId === active.id && detail.historyOlder && !loadingOlder) {
      const subject = active, agentId = active.agent.id, sessionId = detail.activeSession?.id, revision = detailRequestRef.current
      if (!sessionId) return
      setLoadingOlder(true)
      try {
        // Whole turns that end right before the ones shown.
        const page = await api.sessionNewest(agentId, sessionId, undefined, detail.historyOlder)
        if (activeIdRef.current !== subject.id || detailRequestRef.current !== revision) return
        setDetail(value => {
          if (activeIdRef.current !== subject.id || detailRequestRef.current !== revision || value.activeSession?.id !== sessionId) return value
          return { ...value, historyOlder: page.next_cursor ?? null, messages: [...agentHistory(page.items, subject, identity.username, value.activeSession.work_delegation), ...value.messages] }
        })
      } catch (reason) { if (activeIdRef.current === subject.id && detailRequestRef.current === revision) setError(errorText(reason)) }
      finally { setLoadingOlder(false) }
      return
    }
    if (!active?.room || loadingOlder) return
    const subject = active, roomId = active.room.id
    const before = detail.roomMessages[0]?.sequence
    const accessRevision=roomAccessRevisionRef.current
    if (!before) return
    setLoadingOlder(true)
    try {
      const page = await api.roomMessages(roomId, undefined, {limit:100,before})
      if (activeIdRef.current !== subject.id || accessRevision!==roomAccessRevisionRef.current) return
      setDetail(value => {
        const rows = new Map([...page.items,...value.roomMessages].map(row=>[row.id,row]))
        const messages = [...rows.values()].sort((a,b)=>(a.sequence||0)-(b.sequence||0))
        return {...value,roomHasOlder:page.has_more,roomMessages:messages,messages:roomConversationMessages(subject,messages,value.roomJobs,value.workActivity,[],identity)}
      })
    } catch(reason) { if(activeIdRef.current===subject.id)setError(errorText(reason)) }
    finally {setLoadingOlder(false)}
  }
  const roomMessageRefreshRef = useRef(0)
  const loadSubjectsRef = useRef(loadSubjects)
  const refreshDirectConversationRef = useRef(refreshDirectConversation)
  loadDetailRef.current = loadDetail
  loadSubjectsRef.current = loadSubjects
  refreshDirectConversationRef.current = refreshDirectConversation

  useEffect(() => { void loadSubjects() }, [loadSubjects])
  // Resume signals arrive in bursts: visibility, network, the socket reconnecting
  // and replaying. Reconcile the directory and the open chat once per burst.
  const reconcileTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined)
  const scheduleReconcile=useCallback(()=>{
    if(reconcileTimer.current!==undefined)return
    reconcileTimer.current=setTimeout(()=>{
      reconcileTimer.current=undefined
      if(!isAppVisible())return
      void loadSubjectsRef.current()
      const current=activeRef.current
      if(current?.room||current?.workItem)void loadDetailRef.current(current,true)
      if(current?.member)void refreshDirectConversationRef.current(current)
      if(current?.agent)refreshAgentHistoryRef.current()
    },400)
  },[])
  const scheduleReconcileRef=useRef(scheduleReconcile)
  scheduleReconcileRef.current=scheduleReconcile
  useEffect(() => {
    const resume = () => { if(isAppVisible())scheduleReconcileRef.current() }
    window.addEventListener('synbeat:resume', resume)
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener('synbeat:resume', resume)
      window.removeEventListener('online', resume)
      document.removeEventListener('visibilitychange', resume)
      clearTimeout(reconcileTimer.current)
    }
  }, [])
  useLayoutEffect(() => { if (active) void loadDetail(active) }, [active?.id, active?.room?.workspace_id])
  // Selecting work changes the workbench, never the room's message history.
  useEffect(() => {
    if (!active?.room) return
    const subjectId = active.id, workId = active.workItem?.id || null
    const accessRevision=roomAccessRevisionRef.current
    const controller = new AbortController(), runId = active.workItem?.process_run_id
    if (!runId) { setDetail(current => current.subjectId === subjectId ? { ...current, selectedWorkId: null, run: null, runtime: null, artifacts: [] } : current); return }
    const ownsWork = () => !controller.signal.aborted && accessRevision===roomAccessRevisionRef.current && activeRef.current?.id === subjectId && activeRef.current?.workItem?.id === workId
    const runRequest = api.run(runId, controller.signal).then(run => {
      if (ownsWork()) setDetail(current => ({ ...current, selectedWorkId: workId, run, runtime: null, artifacts: [] }))
      return run
    })
    // Runtime state and artifacts are legacy routes; the PostgreSQL Hub only serves the run.
    void Promise.all([runRequest, postgresHub ? Promise.resolve(null) : api.runtime(runId, controller.signal).catch(() => null), postgresHub ? Promise.resolve({ items: [] as Artifact[] }) : api.artifacts(runId, controller.signal).catch(() => ({ items: [] }))]).then(([run, runtime, artifacts]) => {
      if (!ownsWork()) return
      setDetail(current => ({ ...current, selectedWorkId: workId, run, runtime, artifacts: artifacts.items }))
    }).catch(reason => { if (ownsWork()) { setError(errorText(reason)); setDetail(current => ({ ...current, selectedWorkId: workId, run: null, runtime: null, artifacts: [] })) } })
    return () => controller.abort()
  }, [active?.id, active?.workItem?.id, active?.room?.workspace_id, postgresHub])
  useEffect(() => { workbenchViewGeneration.current++; setWorkbenchPage('progress'); setWorkbenchFocusOnOpen(true); setWorkbenchSubjectId(current => current === active?.id ? current : null); setWorkbenchExpanded(false); if (mobile) setDrawerOpen(false); if (previousActiveSubject.current) setMobileListOpen(false); previousActiveSubject.current = active?.id || ''; setReplyTo(null); setHighlightedId(''); setRelayDraft(null) }, [active?.id])
  const refreshRoomProgressRef = useRef<() => void>(() => {})
  // Where the Hub pushes events, the timer of a poll only covers an event that was missed.
  const pushed = Boolean(identity.hub_capabilities?.durable_events)
  useEffect(() => {
    if (shellView !== 'messages' || !active?.room || activeRoomBackend !== 'legacy') return
    const subject = active, roomId = active.room.id
    let disposed = false, fetching = false
    let timer: ReturnType<typeof setTimeout>
    // This poll owns job history; loadDetail must not fetch the same transcript.
    // An event for this room starts a poll at once (refreshRoomProgress), so the
    // timer below is only the fallback for a missed one.
    const cached = detailRef.current.roomId === roomId ? detailRef.current : undefined
    let previous = new Map<string, string>(cached?.roomJobs.map(job => [job.id, job.status]))
    let revision = cached?.roomJobsRevision
    const poll = async () => {
      if (disposed || fetching) return
      fetching = true
      clearTimeout(timer)
      const accessRevision=roomAccessRevisionRef.current
      try {
        const result = await api.roomAgentJobs(roomId, undefined, revision)
        if (disposed || activeIdRef.current !== subject.id || accessRevision!==roomAccessRevisionRef.current) return
        revision = result.revision
        if (result.unchanged) return
        const { items } = result
        const ended = items.some(job => previous.has(job.id) && previous.get(job.id) !== job.status && !['running', 'cancel_requested', 'queued', 'retry_wait'].includes(job.status))
        previous = new Map(items.map(job => [job.id, job.status]))
        setDetail(current => current.roomId === roomId ? { ...current, roomJobs: items, roomJobsRevision: result.revision, messages: withRoomStreams(current.messages, items, current.roomMessages, subject.room!.conversation_kind) } : current)
        if (ended) void loadDetailRef.current(activeRef.current?.id === subject.id ? activeRef.current : subject, true)
      } catch { /* Keep the current progress until the connection recovers. */ }
      finally { fetching = false; if (!disposed) timer = setTimeout(() => void poll(), [...previous.values()].some(status => ['running', 'cancel_requested', 'queued', 'retry_wait'].includes(status)) ? fallbackInterval(pushed, 5000, 1200) : fallbackInterval(pushed, 30_000, 10_000)) }
    }
    refreshRoomProgressRef.current = () => { void poll() }
    void poll()
    return () => { disposed = true; clearTimeout(timer); refreshRoomProgressRef.current = () => {} }
  }, [active?.id, shellView, activeRoomBackend, pushed])
  useEffect(() => {
    let rosterTimer: ReturnType<typeof setTimeout> | undefined
    let workDetailTimer:ReturnType<typeof setTimeout>|undefined
    const scheduleRoster = () => {
      if (rosterTimer) return
      rosterTimer=setTimeout(()=>{rosterTimer=undefined;void loadSubjectsRef.current()},250)
    }
    const unsubscribe=subscribeToHub((event) => {
    const current = activeRef.current
    let data: HubRealtimeEvent = {}
    try { data = JSON.parse(event.data) as HubRealtimeEvent }
    catch { /* Ignore malformed frames; the next valid event will reconcile. */ }
    window.dispatchEvent(new CustomEvent('synbeat:hub-event',{detail:data}))
    if(data.type==='workspace.files.changed')return

    if(data.type==='workspace.access.changed'){
      for(const [key,value] of conversationCacheRef.current)if(value.workspaceId===data.workspace_id)conversationCacheRef.current.delete(key)
      if(current?.room&&current.room.workspace_id===data.workspace_id){
        roomAccessRevisionRef.current++
        setMessageContext(null)
        detailRequestRef.current++;detailReadAbortRef.current?.abort()
        setDetail({...emptyDetail,subjectId:current.id,roomId:current.room.id,loading:true})
        setRoomApproval(null);setDrawerOpen(false);setWorkbenchSubjectId(null)
        void loadDetailRef.current(current,true)
      }
      scheduleRoster()
      return
    }
    if(data.type==='workspace.changed'||data.type==='team.room.changed'||data.type==='team.room.members.changed'){
      scheduleRoster()
      if(current?.room&&(current.room.id===data.room_id||current.room.workspace_id===data.workspace_id)){
        clearTimeout(workDetailTimer)
        workDetailTimer=setTimeout(()=>{const selected=activeRef.current;if(selected?.room&&(selected.room.id===data.room_id||selected.room.workspace_id===data.workspace_id))void loadDetailRef.current(selected,true)},150)
      }
      return
    }

    if(data.type==='execution.changed'||data.type==='approval.changed'){
      if(data.room_id&&current?.room?.id===data.room_id)refreshRoomProgressRef.current()
      return
    }

    if (data.type === 'session.changed') {
      // The Hub said a session of this account changed on another device or by an
      // agent. What is read again depends only on what is on screen.
      const view = { agentId: current?.agent?.id, sessionId: currentPrivateSessionRef.current }
      if (sessionChangeActions(data as SessionChange, view).directory) scheduleRoster()
      sessionChangedRef.current(data as SessionChange)
      return
    }
    if (data.type === 'binding.changed' || data.type === 'device.changed') {
      // The Hub said that the execution settings of a session changed on another
      // device, or that a computer of this account was registered, replaced or
      // revoked. The open control listens for these events itself. The directory
      // lists computers and agents with their settings, so it is read again when
      // the change is not in the agent being read.
      if (data.type === 'device.changed' || data.agent_id !== current?.agent?.id) scheduleRoster()
      return
    }
    if (data.type === 'team.room.agent_job') {
      if (current?.room?.id === data.room_id) refreshRoomProgressRef.current()
      return
    }

    if (data.type === 'team.avatar.updated') void api.me().then(onIdentityChange).catch(() => undefined)

    const ownEcho = Boolean(data.message_id && data.sender_user_id === identity.user_id)

    if (data.type === 'team.organization.changed') { void loadSubjectsRef.current(); return }
    if (data.type === 'team.direct.read' || data.type === 'team.room.read' || data.type === 'notification.changed' || data.type === 'work_item.read') { scheduleRoster(); return }
    if (data.type === 'hub.reconnected') { scheduleReconcileRef.current(); return }
    if (data.type === 'team.direct.message') {
      const peer=data.sender_user_id===identity.user_id?data.recipient_user_id:data.sender_user_id
      if(!peer||![data.sender_user_id,data.recipient_user_id].includes(identity.user_id))return
      const directoryPeer = directoryId(peer, data.organization_id !== identity.organization_id ? data.organization_id : undefined)
      const subjectId=`human:${directoryPeer}`
      if(!subjectsRef.current.some(subject=>subject.id===subjectId))scheduleRoster()
      if(data.message){
        const row=directMessageForPeer(data.message, directoryPeer)
        const rows=receivedDirect.current.get(subjectId)||[]
        if(rows.some(item=>item.id===row.id))return
        receivedDirect.current.set(subjectId,[...rows,row].slice(-200))
        if(receivedDirect.current.size>30)receivedDirect.current.delete(receivedDirect.current.keys().next().value!)
        if(data.client_request_id&&ownEcho){confirmedDirect.current.add(data.client_request_id);if(confirmedDirect.current.size>100)confirmedDirect.current.delete(confirmedDirect.current.values().next().value!);setPendingDirect(value=>Object.fromEntries(Object.entries(value).filter(([,message])=>message.id!==data.client_request_id)))}
        if(current?.id===subjectId){
          if(!detailRef.current.loading)appendLocalMessage(current,mapTaskMessage(row,identity))
          markDirectSubjectRead(current,row)
        }
        setSubjects(items=>items.map(item=>item.id!==subjectId?item:{...item,recent:true,preview:row.text||tr('attachmentSent'),time:displayTime(row.ts),unread:current?.id===subjectId?0:(item.unread||0)+(ownEcho?0:1)}))
      }else if(current?.id===subjectId)void refreshDirectConversationRef.current(current)
      else scheduleRoster()
      return
    }

    if (data.type === 'team.room.message' && current?.room && current.room.id === data.room_id) {
      if(!conversationVisibleRef.current||!isAppVisible())scheduleRoster()
      if (!ownEcho) {
        // A message notification does not invalidate files, members or work history.
        const subject = current, requestId = detailRequestRef.current, refreshId = ++roomMessageRefreshRef.current
        void (async () => {
          const start = detailRef.current.roomId === subject.room!.id ? detailRef.current.roomMessages : []
          let after = Math.max(0, ...start.map(row => row.sequence || 0)), more = true
          const incoming: TaskMessage[] = []
          while (more) {
            const page = await api.roomMessages(subject.room!.id, undefined, {limit:200,after})
            incoming.push(...page.items); more = Boolean(page.has_more)
            if (!page.items.length || activeIdRef.current !== subject.id || roomMessageRefreshRef.current !== refreshId) break
            after = page.items.at(-1)?.sequence || after
          }
          const rows = new Map(start.map(row => [row.id,row])); for (const row of incoming) rows.set(row.id,row)
          return {items:[...rows.values()].sort((a,b)=>(a.sequence||0)-(b.sequence||0))}
        })().then(result => {
          if (activeIdRef.current !== subject.id || detailRequestRef.current !== requestId || roomMessageRefreshRef.current !== refreshId) return
          setDetail(value => {
            if (value.roomId !== subject.room!.id) return value
            const rows = new Map([...value.roomMessages,...result.items].map(row=>[row.id,row]))
            const messages = [...rows.values()].sort((a,b)=>(a.sequence||0)-(b.sequence||0))
            return {...value,refreshedAt:Date.now(),roomMessages:messages,messages:roomConversationMessages(subject,messages,value.roomJobs,value.workActivity,[],identity)}
          })
        }).catch(() => undefined)
      }
      return
    }
    scheduleRoster()
    // Room events are scoped by room id. Never refresh a private chat or Agent
    // session because an unrelated task/room event arrived on the global bus.
    const targetsCurrentRoom = Boolean(current?.room && (!data.room_id || data.room_id === current.room.id))
    const streamingHere = Boolean(current?.agent && liveRunsRef.current.has(current.agent.id))
    if (targetsCurrentRoom && !streamingHere && !ownEcho) void loadDetailRef.current(current!, true)
    if(data.type==='workflow.changed'&&data.run_id&&current?.workItem?.process_run_id===data.run_id){
      clearTimeout(workDetailTimer)
      workDetailTimer=setTimeout(()=>{const selected=activeRef.current;if(selected?.workItem&&selected.workItem.process_run_id===data.run_id)void loadDetailRef.current(selected,true)},150)
    }
    },Boolean(identity.hub_capabilities?.durable_events))
    return()=>{unsubscribe();clearTimeout(rosterTimer);clearTimeout(workDetailTimer)}
  }, [identity.user_id,identity.organization_id,identity.hub_capabilities?.durable_events])
  const deviceApprovalActive = privateControl.hubDevice && privateBinding?.execution_mode === 'device_loop' && privateControl.ownsDeviceWorkspace && privateControl.active
  useEffect(() => {
    if ((!deviceApprovalActive&&!activeStreaming&&!agentActivity.some(item=>item.subjectId===active?.id&&item.sessionId===detail.activeSession?.id)) || !active?.agent || !detail.activeSession) { setApproval(null); return }
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const read = async () => {
      try { const result = await api.approvals(active.agent!.id, detail.activeSession!.id); if (!disposed) setApproval(result.items[0] || null) }
      catch { /* The live run remains authoritative during a transient polling failure. */ }
    }
    const poll = async () => { await read(); if (!disposed) timer = setTimeout(() => void poll(), fallbackInterval(pushed, 4000, 900)) }
    // The Hub says when an approval of this session appears or is settled. A read
    // here is one request on its own: the timer keeps the one steady sequence.
    const wake = (event: Event) => {
      const data = hubEvent(event)
      if (hubReconnected(data) || approvalChangedFor(data, { agentId: active.agent!.id, sessionId: detail.activeSession!.id })) void read()
    }
    window.addEventListener('synbeat:hub-event', wake)
    void poll()
    return () => { disposed = true; clearTimeout(timer); window.removeEventListener('synbeat:hub-event', wake) }
  }, [active?.id, detail.activeSession?.id, activeStreaming, deviceApprovalActive, pushed, agentActivity.some(item=>item.subjectId===active?.id&&item.sessionId===detail.activeSession?.id)])

  // A room Agent runs headless in the background; without this poll a pending
  // tool approval would sit invisible until its timeout and the room would
  // only see the agent "stuck" on a tool.
  useEffect(() => {
    if (shellView !== 'messages' || !active?.room || activeRoomBackend !== 'legacy') { setRoomApproval(null); return }
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const read = async () => {
      const accessRevision=roomAccessRevisionRef.current
      try { const result = await api.roomApprovals(active.room!.id); if (!disposed&&accessRevision===roomAccessRevisionRef.current) setRoomApproval(result.items[0] || null); if(window.synbeatDesktop){const permission=await api.localRoomPermissions(active.room!.id);if(!disposed&&accessRevision===roomAccessRevisionRef.current)setLocalRoomPermissionModes(current=>({...current,[active.room!.id]:permission.mode}))} }
      catch { /* Keep the last known approval during a transient polling failure. */ }
    }
    const poll = async () => { await read(); if (!disposed) timer = setTimeout(() => void poll(), fallbackInterval(pushed, 5000, 1500)) }
    // The Hub says when an approval of this room appears or is settled.
    const wake = (event: Event) => {
      const data = hubEvent(event)
      if (hubReconnected(data) || approvalChangedFor(data, { roomId: active.room!.id })) void read()
    }
    window.addEventListener('synbeat:hub-event', wake)
    void poll()
    return () => { disposed = true; clearTimeout(timer); window.removeEventListener('synbeat:hub-event', wake) }
  }, [active?.id, shellView, activeRoomBackend, pushed])

  const visibleSubjects = useMemo(() => subjects.filter((subject) => {
    const needle = query.trim().toLowerCase()
    return (subject.kind !== 'human' || subject.recent) && (!needle || `${subject.name} ${subject.preview}`.toLowerCase().includes(needle))
  }), [query, subjects])
  const pickedMembers=useRef(new Map<string,PickedMember[]>())
  const joinedAgentIds = active?.room ? groupAgents[active.room.id] || [] : []
  const roomAgents = active?.room ? groupAgentSubjects[active.room.id] || noSubjects : noSubjects
  const mentionNames=useMemo(()=>active?.room?[...roomAgents.map(a=>a.name),...detail.members.map(m=>m.username)]:undefined,[active?.room,roomAgents,detail.members])
  // Who can be picked in this room. The composer narrows the list by what was typed.
  const mentionable = useMemo(() => [...roomAgents, ...subjects].filter((subject, index, all) => all.findIndex((item) => item.id === subject.id) === index).filter((subject) => {
    if (subject.kind === 'team') return false
    if (active?.room && subject.agent && !joinedAgentIds.includes(subject.agent.id)) return false
    if (active?.room && subject.member && !detail.members.some((member) => member.user_id === subject.member?.user_id)) return false
    return true
  }), [active?.id, detail.members, joinedAgentIds, subjects, roomAgents])


  const removeGroupAgent = async (agentId: string) => {
    if (!active?.room) return
    const roomId = active.room.id
    try {
      await api.removeRoomMember(roomId, 'agent', agentId, groupAgentGrants[roomId]?.[agentId])
      setGroupAgents(current => ({ ...current, [roomId]: (current[roomId] || []).filter(id => id !== agentId) }))
      setGroupAgentSubjects(current => ({ ...current, [roomId]: (current[roomId] || []).filter(subject => subject.agent?.id !== agentId) }))
    } catch (reason) { setError(errorText(reason)) }
  }

  const toggleGroupMember = async (person: Subject) => {
    if (!active?.room) return
    if (person.agent) {
      // Removing stays a one-tap action; joining always passes through the
      // asset grant dialog so un-selected Skills never enter the room.
      if ((groupAgents[active.room.id] || []).includes(person.agent.id)) { await removeGroupAgent(person.agent.id); return }
      if (!postgresHub && !active.room.execution_capabilities?.cloud_tasks && resourceOrganization(active.room.id)) {
        try { await api.addRoomMember(active.room.id, 'agent', person.agent.id); await loadDetail(active, true) }
        catch (reason) { setError(errorText(reason)) }
        return
      }
      const grants = groupAgentGrants[active.room.id]?.[person.agent.id]
      setAssetDialog({ roomId: active.room.id, agent: person.agent, joined: false, skills: grants?.skills || [], memory: grants?.memory || [] })
      return
    }
    if (!person.member) return
    try {
      await api.addRoomMember(active.room.id, 'user', person.member.user_id)
      await loadDetail(active, true)
    } catch (reason) { setError(errorText(reason)) }
  }

  const removeGroupHuman = async (userId: string) => {
    if (!active?.room) return
    try {
      await api.removeRoomMember(active.room.id, 'user', userId,{version:detail.members.find(member=>member.user_id===userId)?.version})
      await loadDetail(active, true)
    } catch (reason) { setError(errorText(reason)) }
  }

  const adjustAgentAssets = (person: Subject) => {
    if (!active?.room || !person.agent) return
    const grants = groupAgentGrants[active.room.id]?.[person.agent.id]
    setAssetDialog({ roomId: active.room.id, agent: person.agent, joined: true, skills: grants?.skills || [], memory: grants?.memory || [] })
  }

  const finishAssetGrant = async () => {
    const target = assetDialog
    const queue = pendingGrants
    const rest = queue ? queue.agents.filter((agent) => agent.id !== target?.agent.id) : []
    if (queue && rest.length) {
      setPendingGrants({ roomId: queue.roomId, agents: rest })
      setAssetDialog({ roomId: queue.roomId, agent: rest[0], joined: true, skills: [], memory: [], defaultAll: true })
    } else {
      setPendingGrants(null)
      setAssetDialog(null)
    }
    if (target && active?.room?.id === target.roomId) await loadDetail(active, true)
    if (target) void loadSubjects()
  }

  const cancelAssetGrant = () => {
    setPendingGrants(null)
    setAssetDialog(null)
  }

  // Tokens arrive faster than the display refreshes. Each event still updates its
  // run immediately; the transcript commit is merged so the list renders once per frame.
  const flushStreamFrame = (agentId: string) => {
    const pending = streamFrames.current.get(agentId)
    if (!pending) return
    streamFrames.current.delete(agentId)
    pending.cancel?.()
    const { entries, run } = pending
    setDetail(current => {
      const messages = applyStreamFrame(current.messages, entries, run.message,
        entry => activeIdRef.current === `agent:${agentId}` && current.activeSession?.id === entry.sessionId, applyAgentEvent)
      return messages === current.messages ? current : { ...current, messages }
    })
  }
  const scheduleStreamFrame = (agentId: string, run: LiveAgentRun, entry: StreamFrameEntry) => {
    let pending = streamFrames.current.get(agentId)
    // A replacement stream never inherits the previous run's uncommitted events.
    if (pending && pending.run !== run) { flushStreamFrame(agentId); pending = undefined }
    pending ??= { run, entries: [], cancel: undefined }
    pending.entries.push(entry)
    streamFrames.current.set(agentId, pending)
    if (pending.cancel) return
    if (typeof requestAnimationFrame === 'function') { const handle = requestAnimationFrame(() => flushStreamFrame(agentId)); pending.cancel = () => cancelAnimationFrame(handle) }
    else { const handle = setTimeout(() => flushStreamFrame(agentId), 16); pending.cancel = () => clearTimeout(handle) }
  }

  const finishStreaming = (agentId: string, streamId:string) => {
    const run = liveRunsRef.current.get(agentId)
    if(!run||run.streamId!==streamId)return
    flushStreamFrame(agentId)
    if(activeIdRef.current!==`agent:${agentId}`||!conversationVisibleRef.current||!isAppVisible())setAgentUnread(current=>({...current,[`agent:${agentId}`]:(current[`agent:${agentId}`]||0)+1}))
    if(run?.pendingMessages?.length){const ids=new Set(run.pendingMessages.map(message=>message.id));setDetail(current=>({...current,messages:current.messages.map(message=>ids.has(message.id)?{...message,delivery:'undelivered'}:message)}))}
    liveRunsRef.current.delete(agentId)
    setStreamingAgents((current) => current.filter((id) => id !== agentId))
    run?.done?.()
  }

  const streamIntoMessage = (agentId: string, _messageId: string, eventType: string, data: Record<string, unknown>) => {
    const run = liveRunsRef.current.get(agentId)
    if(!run||run.streamId!==_messageId)return
    if (['tool_result','run.completed','run.failed','run.cancelled'].includes(eventType)) setWorkspaceFilesRevision(value => value + 1)
    if (eventType === 'run.started') {run.runId = String(data.run_id || '');run.segmentStartedAt=Date.now()}
    if(eventType==='run.snapshot'&&Array.isArray(data.messages)){
      flushStreamFrame(agentId)
      const subject=subjects.find(subject=>subject.agent?.id===agentId)
      if(subject){
        const rows=data.messages as AgentMessage[],firstUser=rows.findIndex(row=>row.role==='user')
        for(const row of rows)if(row.role==='userQueued'||row.role==='segmentBoundary'){try{acknowledgeSteering(JSON.parse(row.content).request_id)}catch{}}
        const restored=agentHistory(rows.slice(firstUser>=0?firstUser+1:0),subject,identity.username,run.session.work_delegation,data.state==='running'?run.runId:undefined)
        run.pendingMessages=restored.filter(message=>message.delivery==='steer_pending')
        const rebuilt=restored.filter(message=>message.delivery!=='steer_pending')
        const oldIds=new Set([...(run.segments||[]).map(message=>message.id),run.messageId])
        const tail=rebuilt.at(-1)
        if(tail&&!tail.mine&&tail.blocks){run.message={...tail,modelRetry:undefined,connectionStatus:undefined,progress:data.progress?advanceAgentProgress(run.message.progress,'run.progress',data.progress as Record<string,unknown>,Date.now()):run.message.progress,running:data.state==='running'};run.segments=rebuilt.slice(0,-1)}
        else{run.segments=rebuilt;run.message={...run.message,modelRetry:undefined,connectionStatus:undefined,progress:data.progress?advanceAgentProgress(run.message.progress,'run.progress',data.progress as Record<string,unknown>,Date.now()):run.message.progress,blocks:[],finalText:undefined,running:data.state==='running'}}
        run.messageId=run.message.id;run.segmentStartedAt=run.message.startedAt
        setDetail(current=>activeIdRef.current!==`agent:${agentId}`||current.activeSession?.id!==run.sessionId?current:{...current,privateReadCursor:{sessionId:run.sessionId,throughId:Math.max(0,...rows.map(row=>Number(row.id)||0))},messages:[...current.messages.filter(message=>!oldIds.has(message.id)&&!(message.runId===run.runId&&message.id.startsWith('queued:'))),...(run.segments||[]),run.message,...(run.pendingMessages||[])]})
        return
      }
    }
    if(eventType==='message.queued'){
      flushStreamFrame(agentId)
      const now=String(data.created_at||new Date().toISOString()),requestId=String(data.request_id)
      acknowledgeSteering(requestId)
      if(run.pendingMessages?.some(message=>message.id===`queued:${requestId}`)||run.segments?.some(message=>message.steeringRequestId===requestId))return
      const pending:UiMessage={id:`queued:${requestId}`,author:identity.username,avatar:avatarText(identity.username),accent:accentFor(identity.username),text:String(data.message||''),time:displayTime(now),ts:now,mine:true,delivery:'steer_pending',runId:run.runId}
      run.pendingMessages=[...(run.pendingMessages||[]),pending]
      setDetail(current=>activeIdRef.current!==`agent:${agentId}`||current.activeSession?.id!==run.sessionId?current:{...current,messages:[...current.messages,pending]})
      return
    }
    if(eventType==='message.accepted'){
      flushStreamFrame(agentId)
      const now=String(data.created_at||new Date().toISOString()),requestId=String(data.request_id||crypto.randomUUID())
      acknowledgeSteering(requestId)
      if(run.segments?.some(message=>message.steeringRequestId===requestId))return
      const closed={...run.message,running:false,durationMs:typeof data.duration_ms==='number'?data.duration_ms:Date.now()-(run.segmentStartedAt||Date.now()),retryable:false}
      const submitted=run.pendingMessages?.find(message=>message.id===`queued:${requestId}`)
      const user:UiMessage={id:String(data.message_id||`delivery:${requestId}`),steeringRequestId:requestId,author:identity.username,avatar:avatarText(identity.username),accent:accentFor(identity.username),text:String(data.message||''),time:submitted?.time||displayTime(now),ts:submitted?.ts||now,mine:true,delivery:data.mode==='follow_up'?'follow_up':'steer',runId:run.runId}
      const next:UiMessage={id:`segment:${requestId}`,author:run.message.author,avatar:run.message.avatar,accent:run.message.accent,time:displayTime(now),ts:now,blocks:[],running:true,runId:run.runId,startedAt:Date.parse(now)}
      run.pendingMessages=(run.pendingMessages||[]).filter(message=>message.id!==`queued:${requestId}`)
      run.segments=[...(run.segments||[]),closed,user];run.message=next;run.messageId=next.id;run.segmentStartedAt=Date.parse(now)
      setDetail(current=>activeIdRef.current!==`agent:${agentId}`||current.activeSession?.id!==run.sessionId?current:{...current,messages:[...current.messages.filter(message=>!message.id.startsWith('queued:')).map(message=>message.id===closed.id?closed:message),user,next,...(run.pendingMessages||[])]})
      return
    }
    if(eventType==='run.cancelled'){
      flushStreamFrame(agentId)
      run.segments=(run.segments||[]).map(message=>message.blocks?{...message,blocks:finishAgentTools(message.blocks,'cancelled')}:message)
      const previousIds=new Set(run.segments.map(message=>message.id))
      setDetail(current=>activeIdRef.current!==`agent:${agentId}`||current.activeSession?.id!==run.sessionId?current:{...current,messages:current.messages.map(message=>previousIds.has(message.id)&&message.blocks?{...message,blocks:finishAgentTools(message.blocks,'cancelled')}:message)})
    }
    // A tool can finish after steering was accepted. Keep its result attached to
    // the segment that started it instead of creating a second tool in the new one.
    const previous=eventType==='tool_result'?(run.segments||[]).find(message=>message.blocks?.some(block=>block.kind==='tool'&&block.id===String(data.toolCallId||''))):undefined
    const messageId=previous?.id||run.messageId
    if(previous)run.segments=run.segments!.map(message=>message.id===messageId?applyAgentEvent(message,eventType,data):message)
    else run.message=applyAgentEvent(run.message,eventType,data)
    scheduleStreamFrame(agentId, run, { sessionId: run.sessionId, messageId, eventType, data })
  }

  const runAgent = (agent: Agent, session: AgentSession, text: string, displayText = text, messageAttachments: NonNullable<UiMessage['attachments']> = [], permissionMode: PermissionMode = 'default') => new Promise<void>((resolve) => {
    requestedPrivateSessionRef.current.set(agent.id, session.id)
    const now = new Date().toISOString()
    const assistantId = `stream:${crypto.randomUUID()}`
    const placeholder: UiMessage = { id: assistantId, author: agent.name, avatar: avatarText(agent.name, true), accent: accentFor(agent.id), time: displayTime(now), blocks: [], running: true }
    liveRunsRef.current.set(agent.id, { streamId:assistantId, agentId: agent.id, sessionId: session.id, session, runId: '', messageId: assistantId, controller: null, done: resolve, message: placeholder })
    setStreamingAgents((current) => current.includes(agent.id) ? current : [...current, agent.id])
    setDetail((current) => {
      if (activeIdRef.current !== `agent:${agent.id}` || (current.activeSession && current.activeSession.id !== session.id)) return current
      return { ...current, activeSession: session, sessions: current.sessions.some((item) => item.id === session.id) ? current.sessions : [session, ...current.sessions], messages: [...current.messages,
        { id: `local:${crypto.randomUUID()}`, author: identity.username, avatar: avatarText(identity.username), accent: accentFor(identity.username), text: displayText, time: displayTime(now), mine: true, attachments: messageAttachments },
        placeholder,
      ] }
    })
    const controller = submitAgentTurn(agent.id, session.id, text, session.workspace_id, session.task_id, permissionMode,
      (eventType, data) => streamIntoMessage(agent.id, assistantId, eventType, data),
      () => finishStreaming(agent.id,assistantId),
      (message) => { const run = liveRunsRef.current.get(agent.id); streamIntoMessage(agent.id, assistantId, 'run.failed', { message, run_id: run?.runId || '' }); finishStreaming(agent.id,assistantId) },
    )
    const entry = liveRunsRef.current.get(agent.id)
    if (entry) entry.controller = controller
  })

  const returnToAssistantWork = (link: WorkAssistantDelegation) => {
    setSelectedRoomWorkIds(current => ({ ...current, [link.room_id]: link.work_item_id }))
    setActiveId(`room:${link.room_id}`); setShellView('messages'); setWorkbenchSubjectId(`room:${link.room_id}`); void loadSubjects()
  }
  const openWorkAssistantTeam = async (link: WorkAssistantDelegation) => {
    if (!link.target_team_id) throw new ApiError(409, localText("Private team link not found.", "私人团队关联不存在。"))
    await loadSubjects()
    setTeamWorkSelection(current => ({ ...current, [link.target_team_id!]: link }))
    setActiveId(`room:${link.target_team_id}`); setShellView('messages'); setDrawerOpen(false); setHistoryOpen(false)
  }
  const openWorkAssistantSession = (session: AgentSession, prompt?: string) => {
    if (liveRunsRef.current.has(session.agent_id)) throw new ApiError(409, tr('agentBusy'))
    requestedPrivateSessionRef.current.set(session.agent_id, session.id)
    pendingWorkSessionRef.current = { session, prompt }
    setActiveId(`agent:${session.agent_id}`)
    setShellView('messages'); setHistoryOpen(false); setDrawerOpen(false)
  }
  useEffect(() => {
    const pending = pendingWorkSessionRef.current
    if (!pending || detail.loading || active?.agent?.id !== pending.session.agent_id || detail.activeSession?.id !== pending.session.id) return
    if (pending.prompt && !privateControl.view && !privateControl.unavailable) return
    pendingWorkSessionRef.current = null
    const delegation = pending.session.work_delegation
    if (!delegation) return
    const key = `agent:${pending.session.agent_id}:${pending.session.id}`
    const restoreDraft = () => { if (!readComposerDraft(key)) writeComposerDraft(key, delegation.prompt) }
    const binding = privateControl.view?.binding
    if (pending.prompt && binding?.enabled && binding.online) {
      const subjectId = `agent:${pending.session.agent_id}`
      const dismissal = workbenchDismissals.current.get(subjectId) || 0
      const generation = workbenchViewGeneration.current
      void privateControl.submit(pending.prompt,binding.consent_id,`work-start:${delegation.id}`)
        .then(() => {
          if (activeIdRef.current === subjectId && generation === workbenchViewGeneration.current && dismissal === (workbenchDismissals.current.get(subjectId) || 0)) autoOpenWorkbench(subjectId)
        }).catch(error => { restoreDraft(); if (activeIdRef.current === subjectId) setError(errorText(error)) })
    } else if (!detail.messages.length) restoreDraft()
  }, [active?.agent?.id, detail.loading, detail.activeSession?.id, privateControl.view, privateControl.unavailable])

  const priorNativeChat=useRef<{agent:string;session:string}|undefined>(undefined)
  const openSession = async (session: AgentSession) => {
    if (!active?.agent || liveRunsRef.current.has(active.agent.id)) return
    // A row of a list read before another device deleted the session does not bring it back.
    if (isSessionDeleted(deletedSessionsRef.current, active.agent.id, session.id)) return
    if(nativeAgent&&detail.activeSession?.native_connection_id&&detail.activeSession.native_connection_id===nativeAgent.nativeRuntimeConnectionId)
      priorNativeChat.current={agent:nativeAgent.id,session:detail.activeSession.id}
    if (detail.activeSession?.id === session.id && !detail.loading && !detail.loadError) {
      setHistoryOpen(false)
      return
    }
    const agentId = active.agent.id
    const requestId = ++detailRequestRef.current
    detailReadAbortRef.current?.abort()
    const controller = new AbortController()
    detailReadAbortRef.current = controller
    const ownsView = () => !controller.signal.aborted && activeIdRef.current === active.id && detailRequestRef.current === requestId
    requestedPrivateSessionRef.current.set(agentId, session.id)
    setHistoryOpen(false)
    setError('')
    // Rows opened from History are filed under their own key, like loadDetail
    // does. Without it the cache-write effect stored them under the key of
    // whichever session loadDetail last read.
    detailSubjectRef.current = active.id
    const cacheKey = agentSessionCacheKey(active.id, session.id)
    detailCacheKeyRef.current = cacheKey
    const cached = conversationCacheRef.current.get(cacheKey)
    // Rows already seen render at once while the history is read again behind
    // them. The session list stays the live one.
    setDetail(current => cached
      ? { ...cached, sessions: current.sessions, activeSession: session, workspaceId: session.workspace_id || cached.workspaceId, loading: false, loadError: undefined }
      : { ...current, workspaceId: session.workspace_id, loading: true, loadError: undefined, activeSession: session, messages: [], files: [] })
    try {
      const page = await api.sessionHistory(agentId, session.id, controller.signal, newestHistory)
      if (!ownsView()) return
      rememberHistoryRevision(agentId, session.id, page.revision)
      const history = agentHistory(page.items, active, identity.username, session.work_delegation)
      setDetail(current => ownsView() ? { ...current, loading: false, refreshedAt: Date.now(), historyOlder: page.older ?? null, historyLead: historyLeadText(page.lead, session.work_delegation), privateReadCursor:{sessionId:session.id,throughId:Math.max(0,...page.items.map(row=>Number(row.id)||0))}, messages: history } : current)
    } catch (reason) {
      if (!ownsView()) return
      const loadError = errorText(reason)
      setError(loadError)
      setDetail(current => ownsView() ? { ...current, loading: false, loadError } : current)
    }
  }

  const hubDeviceFirst=active?.agent?.harnessKind==='dsh'&&identity.hub_capabilities?.hub_device_conversations&&identity.hub_capabilities?.hub_private_conversations&&identity.hub_capabilities?.private_execution_control
  const unifiedFirst=Boolean(nativeAgent||hubDeviceFirst||active?.agent&&preferCloudForNewSession({desktop:Boolean(window.synbeatDesktop),supported:Boolean(identity.hub_capabilities?.remote_tool_execution&&identity.hub_capabilities?.private_execution_control),harness:active.agent.harnessKind,shared:Boolean(identity.hub_capabilities?.shared_private_conversations),hubConversations:identity.hub_capabilities?.hub_private_conversations,hubHarnesses:identity.hub_capabilities?.hub_execution_harnesses,hubOpenCodeConversations:identity.hub_capabilities?.hub_opencode_conversations,hubDshConversations:identity.hub_capabilities?.hub_dsh_conversations}))
  const createUnifiedSession=async(openEnvironment=false,firstMessage?:string,beforeOpen?:(id:string)=>Promise<void>)=>{
    if(!active?.agent||creatingEnvironmentSession.current)return
    creatingEnvironmentSession.current=true
    const agentId=active.agent.id,subjectId=active.id
    const stillSelected=()=>activeIdRef.current===subjectId&&(!firstMessage||!nativeTarget||draftTargetRef.current===nativeTarget)
    try{
      let request=pendingHubConversation.current.get(agentId)
      if(!request){request=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');pendingHubConversation.current.set(agentId,request)}
      const created:AgentSession&{system_session_id:string}=await api.createHubConversation(agentId,request)
      pendingHubConversation.current.delete(agentId)
      if(!stillSelected())return
      if(beforeOpen)await beforeOpen(created.system_session_id)
      if(!stillSelected())return
      detailReadAbortRef.current?.abort()
      const session:AgentSession={...created,id:created.system_session_id,execution_kind:created.execution_kind,shared:true}
      requestedPrivateSessionRef.current.set(agentId,session.id)
      if(firstMessage)firstHubMessage.current={subjectId,sessionId:session.id,text:firstMessage,nativeTarget}
      if(openEnvironment)setEnvironmentSessionToOpen(session.id)
      const from=subjectId+':new',to=subjectId+':'+session.id
      writeComposerDraft(to,readComposerDraft(to)||readComposerDraft(from))
      draftTakenFrom.current=from
      setAttachmentsBySubject(values=>({...values,[to]:values[to]?.length?values[to]:values[from]||[],[from]:[]}))
      setDetail(current=>({...current,subjectId,loading:false,loadError:undefined,workspaceId:session.workspace_id,activeSession:session,sessions:[session,...current.sessions.filter(item=>item.id!==session.id)],messages:current.activeSession?.id===session.id?current.messages:[],historyOlder:current.activeSession?.id===session.id?current.historyOlder??null:null,historyLead:current.activeSession?.id===session.id?current.historyLead:undefined}))
      setHistoryOpen(false)
      return session
    }catch(reason){
      if(reason instanceof ApiError&&reason.status===410)pendingHubConversation.current.delete(agentId)
      throw reason
    }finally{creatingEnvironmentSession.current=false}
  }
  const openNativeDraft=(grant?:Parameters<typeof nativeDirectory.choose>[0])=>{
    if(!nativeAgent||!active)return
    detailRequestRef.current++
    detailReadAbortRef.current?.abort()
    requestedPrivateSessionRef.current.set(nativeAgent.id,NATIVE_DRAFT_SESSION_ID)
    setDetail(current=>({...current,loading:false,loadError:undefined,activeSession:null,privateReadCursor:undefined,historyOlder:null,historyLead:undefined,messages:[],files:[]}))
    setHistoryOpen(false);setError('')
    if(grant)nativeDirectory.choose(grant,NATIVE_DRAFT_SESSION_ID)
    else setEnvironmentSessionToOpen(NATIVE_DRAFT_SESSION_ID)
  }
  const switchNativeFolder=async(grant:Parameters<typeof nativeDirectory.choose>[0],roster?:import('@synbeat/types').NativeRemoteFolders)=>{
    const current=nativeSession
    if(!nativeAgent?.nativeRuntimeConnectionId||!current||!active)return
    const stillHere=()=>activeIdRef.current===active.id&&(detailRef.current.activeSession?.id||NATIVE_DRAFT_SESSION_ID)===current
    if(!roster&&!window.synbeatDesktop){
      const remote=await nativeDirectory.readFolders()
      if(!stillHere())return
      roster=remote
      grant=remote.items.find(row=>row.id===grant.id)??grant
    }
    const items=roster?.history??(await api.nativeFolderHistory(nativeAgent.id)).items
    if(!stillHere())return
    const target=nativeFolderTarget(current,nativeAgent.nativeRuntimeConnectionId,grant,nativeDirectory.grant,items,detail.sessions,
      !!otherRuntime||!!chatOrigin||!!roster?.currentFolderUnavailable||nativeDirectory.folderConflict||
      detail.messages.length>0||nativeActivity.items.length>0)
    if(target===null){
      openNativeDraft(grant)
      return
    }
    if(target!==current){
      const destination=detail.sessions.find(item=>item.id===target)
      if(!destination)return
      nativeDirectory.choose(grant,target)
      await openSession(destination)
      return
    }
    const sameFolder=nativeDirectory.grant?.id===grant.id
    if(current!==NATIVE_DRAFT_SESSION_ID&&(nativeAgent.nativeHarness!=='claude-code'||nativeActivity.permissionMode==='auto')&&!sameFolder){
      await api.setNativePermission(nativeAgent,current,'request')
      if(stillHere())nativeActivity.permissionSaved('request')
    }
    if(stillHere())nativeDirectory.choose(grant,current,sameFolder?nativeDirectory.historyMode:undefined)
  }
  const fileDirectory=nativeDirectory.grant??(nativeDirectory.fileProject&&{...nativeDirectory.fileProject,read_only:true})
  const fileSelection=useMemo(()=>nativeAgent?.nativeRuntimeConnectionId&&nativeAgent.nativeRuntimeRevision!=null&&fileDirectory&&
    nativeSession?{agentId:nativeAgent.id,sessionId:nativeSession,connectionId:nativeAgent.nativeRuntimeConnectionId,
      bindingRevision:nativeAgent.nativeRuntimeRevision,workspaceGrantId:fileDirectory.id}:undefined,
    [nativeAgent?.id,nativeAgent?.nativeRuntimeConnectionId,nativeAgent?.nativeRuntimeRevision,nativeSession,fileDirectory?.id])
  const chatSelection=nativeDirectory.grant?fileSelection:undefined
  const historySelection=window.synbeatDesktop||nativeDirectory.historyMode?chatSelection:undefined
  const hasNativeHistory=!!nativeDirectory.historyMode||nativeActivity.items.length>0
  const transcript=useNativeTranscript(hasNativeHistory?historySelection:undefined,!!nativeActivity.active)
  const transcriptReconnect=!!historySelection&&!otherRuntime&&transcript.view?.status==='reconnect'
  const writerSelection=hasNativeHistory&&!otherRuntime&&!transcriptReconnect&&nativeAgent?.nativeHarness!=='claude-code'
    &&!(nativeDirectory.historyMode==='fork'&&!nativeActivity.items.length)?chatSelection:undefined
  const writer=useCodexWriter(writerSelection,!!nativeActivity.active||!!nativeActivity.items.some(item=>item.task.requiresReview),
    nativeActivity.items.at(-1)?.task.id)
  const reconnectChat=transcriptReconnect||writer.needsReconnect
  const [branching,setBranching]=useState(false)
  const forkCurrentChat=async()=>{
    const source=writerSelection,folder=nativeDirectory.grant
    if(!source||!active||!folder||branching||!writer.locked||!writer.canFork)return
    setBranching(true)
    try{
      const created=await createUnifiedSession(false,undefined,async sessionId=>{
        const result=await api.codexFork({...source,sessionId},source.sessionId)
        if(!result.linked)throw Error(localText('Could not create the branch.','未能创建分支。'))
      })
      if(!created)return
      nativeDirectory.choose(folder,created.id,'fork')
      const target=active.id+':'+created.id
      writeComposerDraft(target,readComposerDraft(composerKey)||readComposerDraft(target))
      writeComposerDraft(composerKey,'')
      setError('')
    }catch(reason){setError(errorText(reason))}
    finally{setBranching(false)}
  }
  const browserSelection=chatSelection
  const openNativeHistory=()=>{
    if(!browserSelection)return
    setHistoryOpen(false)
    setHistoryAgent(browserSelection.agentId)
  }
  const attachNativeHistory=async(id:string,mode:'resume'|'fork',linked:boolean,preview:import('@synbeat/types').NativeHistoryMessage[])=>{
    if(!browserSelection||!active||pendingNative||nativeActivity.active)throw Error()
    const grant=nativeDirectory.grant
    if(!grant||activeIdRef.current!==active.id)throw Error()
    const selection={...browserSelection,workspaceGrantId:grant.id}
    const bind=async(sessionId:string)=>{
      const result=await api.nativeHistory({...selection,sessionId},mode,id)
      if(!result.link||result.link.id!==id||result.link.mode!==mode)throw Error()
    }
    let sid=selection.sessionId
    if(!sid||sid===NATIVE_DRAFT_SESSION_ID||linked||otherRuntime||detail.messages.length||nativeActivity.items.length){
      const created=await createUnifiedSession(false,undefined,bind)
      if(!created)throw Error()
      sid=created.id
    }else await bind(sid)
    if(activeIdRef.current===active.id){
      transcript.attach({...selection,sessionId:sid},preview)
      nativeDirectory.choose(grant,sid,mode)
    }
  }
  const newSession = () => {
    if (!active?.agent || liveRunsRef.current.has(active.agent.id)||privateControl.active) return
    if(nativeAgent){openNativeDraft(nativeDirectory.grant);return}
    if(unifiedFirst){
      void createUnifiedSession().catch(reason=>setError(errorText(reason)))
      return
    }
    const agentId=active.agent.id
    setHistoryOpen(false)
    void api.conversationWorkspaces('agent',agentId).then(view=>{
      if(activeIdRef.current!==`agent:${agentId}`||liveRunsRef.current.has(agentId))return
      requestedPrivateSessionRef.current.delete(agentId)
      setDetail(current=>({...current,workspaceId:view.current_id,activeSession:null,messages:[]}))
    }).catch(reason=>setError(errorText(reason)))
  }

  const renameSession = async (session: AgentSession, title: string) => {
    if (!active?.agent) return
    try {
      const saved = await api.renameSession(active.agent.id, session.id, title, session.version)
      const update = (item: AgentSession) => item.id === session.id ? { ...item, title: saved.title, ...(saved.version === undefined ? {} : {version:saved.version}) } : item
      setDetail((current) => ({ ...current, sessions: current.sessions.map(update), activeSession: current.activeSession ? update(current.activeSession) : null }))
    } catch (reason) { setError(errorText(reason)); throw reason }
  }

  /** The Hub said a session of the open agent changed elsewhere. The directory
   * was dealt with by the caller; this keeps the agent's own views current. */
  const sessionChanged = (data: SessionChange) => {
    const current = activeRef.current
    const requested = requestedPrivateSessionRef.current.get(data.agent_id) === data.session_id
    if (data.state === 'deleted') {
      forgetSession(deletedSessionsRef.current, data.agent_id, data.session_id)
      if (requested) requestedPrivateSessionRef.current.delete(data.agent_id)
      conversationCacheRef.current.clear()
    }
    if (!current?.agent || current.agent.id !== data.agent_id) return
    const actions = sessionChangeActions(data, { agentId: current.agent.id, sessionId: currentPrivateSessionRef.current })
    if (data.state === 'deleted') {
      setDetail(state => ({ ...state, sessions: state.sessions.filter(item => item.id !== data.session_id) }))
      // The conversation on screen is gone, or the one that was asked for and has not arrived
      // yet: a retry would ask for it again. Show what the agent has left, as deleting it here does.
      if (actions.leave || requested) {
        // The conversation on screen is gone. Show what the agent has left, as deleting it here does.
        const rest = detailRef.current.sessions.filter(item => item.agent_id === data.agent_id && !isSessionDeleted(deletedSessionsRef.current, data.agent_id, item.id)).sort((a, b) => b.created_at.localeCompare(a.created_at))
        if (rest.length) void openSession(rest[0])
        else {
          // Nothing is on hand to show instead. The list may merely have failed to load, so the
          // agent is read again: it shows what is left, or the welcome when nothing is.
          requestedPrivateSessionRef.current.delete(current.agent.id)
          void loadDetailRef.current(current, true)
        }
      }
      return
    }
    void refreshSessionListRef.current(current)
    // The conversation on screen only checks whether its history moved.
    if (actions.history) refreshAgentHistoryRef.current()
  }
  const sessionChangedRef = useRef(sessionChanged); sessionChangedRef.current = sessionChanged

  const deleteSession = async (session: AgentSession) => {
    if (!active?.agent) return
    const subjectId=active.id,agentId=active.agent.id
    try {
      await api.deleteSession(agentId, session.id, session.version)
      forgetSession(deletedSessionsRef.current, agentId, session.id)
      conversationCacheRef.current.clear()
      if(activeIdRef.current!==subjectId)return
      detailReadAbortRef.current?.abort()
      detailRequestRef.current++
      setDetail(current => ({ ...current, sessions: current.sessions.filter(item => item.id !== session.id) }))
      if (detail.activeSession?.id === session.id || requestedPrivateSessionRef.current.get(agentId) === session.id) {
        const rest = detail.sessions.filter((item) => item.id !== session.id).sort((a, b) => b.created_at.localeCompare(a.created_at))
        if (rest.length) await openSession(rest[0])
        else { requestedPrivateSessionRef.current.delete(active.agent.id); setDetail((current) => ({ ...current, activeSession: null, sessions: [], messages: [] })) }
      } else {
        setDetail((current) => ({ ...current, sessions: current.sessions.filter((item) => item.id !== session.id) }))
      }
    } catch (reason) { setError(errorText(reason)); throw reason }
  }

  // A row that is in memory but not mounted: the transcript mounts back to it, then the jump lands.
  const jumpIntoTranscript = useRef<(target: string) => boolean>(() => false)
  const jumpToMessage = (messageId: string) => {
    const target = active?.room ? roomMessageJumpTarget(messageId, detail.roomMessages, roomConversationJobs, roomConversationRows) : messageId
    if (!target || !scrollToMessage(target) && !jumpIntoTranscript.current(target)) {
      if (active?.room && identity.hub_capabilities?.durable_events) {
        setMessageContext({roomId:active.room.id,messageId})
        return
      }
      setError(detail.roomHasOlder ? tr('sourceNotLoaded') : tr('sourceGone'))
      return
    }
    setHighlightedId(target)
    setTimeout(() => setHighlightedId((current) => current === target ? '' : current), 1800)
  }

  const openRelayDialog = (prefill: { toAgentName?: string; content?: string; sourceMessageId: string }) => {
    if (!active?.room) return
    setRelayIntent('request')
    relayRequest.current={key:'',id:''}
    const selected=roomAgents.find(subject=>subject.agent?.id===prefill.toAgentName||subject.agent?.name===prefill.toAgentName)
    setRelayDraft({ sourceMessageId: prefill.sourceMessageId, toAgentRef: selected?.agent?.id || '', content: prefill.content || '' })
  }

  const relayAgents = active?.room ? roomAgents.filter((subject) => subject.agent && isTeamRuntime(subject.agent.harnessKind)) : []

  const submitRelay = async () => {
    if (!active?.room || !relayDraft || relaying) return
    setRelaying(true); setError('')
    try {
      const key=JSON.stringify([active.room.id,relayDraft,relayIntent])
      if(relayRequest.current.key!==key)relayRequest.current={key,id:crypto.randomUUID()}
      await api.relayRoomMessage(active.room.id, { request_id:relayRequest.current.id, to_agent: relayDraft.toAgentRef, intent: relayIntent, content: relayDraft.content, source_message_id: relayDraft.sourceMessageId })
      setRelayDraft(null)
      await loadDetail(active, true)
      await loadSubjects()
    } catch (reason) { setError(errorText(reason)) }
    finally { setRelaying(false) }
  }

  const togglePinned = async (message: UiMessage) => {
    if (!active?.room || !message.id) return
    try {
      if (message.pinnedAt) await api.unpinRoomMessage(active.room.id, message.id)
      else await api.pinRoomMessage(active.room.id, message.id)
      await loadDetail(active, true)
    } catch (reason) { setError(errorText(reason)) }
  }

  const saveAnnouncement = async (text: string) => {
    if (!active?.room) return
    try {
      await api.updateRoomAnnouncement(active.room.id, text, active.room.version)
      await loadSubjects()
      await loadDetail(active, true)
    } catch (reason) { setError(errorText(reason)); throw reason }
  }

  const appendLocalMessage = (subject: Subject, message: UiMessage) => {
    const append = (current: DetailState) => current.subjectId !== subject.id || current.messages.some(item => item.id === message.id)
      ? current : { ...current, messages: [...current.messages, message] }
    if (activeIdRef.current === subject.id) {
      // A history response started before this POST must not remove the new row.
      detailRequestRef.current++
      detailReadAbortRef.current?.abort()
      setDetail(append)
    } else {
      for (const [key, value] of conversationCacheRef.current) {
        if (value.subjectId === subject.id) conversationCacheRef.current.set(key, append(value))
      }
    }
  }

  const send = async () => {
    const subjectKey = active?.id || ''
    const draftKey = composerKey
    const draft = readComposerDraft(draftKey), text = draft.trim()
    const filesToSend = [...attachments]
    if (!active || (!text && !filesToSend.length) || detail.loading || conversationReadOnly || postingSubjectsRef.current.has(subjectKey)) return
    if(privateControl.active)return
    if(nativeAgent&&permissionSaving)return
    if(nativeAgent&&!detail.activeSession){
      const folder=nativeDirectory.grant
      if(!folder){nativeDirectory.setOpen(true);return}
      if(filesToSend.length){setError(tr('codexAttachments'));return}
      try{
        const created=await createUnifiedSession(false,text,draftPermission==='auto'||draftPermission==='full'&&nativeAgent.nativeHarness!=='claude-code'
          ? async sid=>{await api.setNativePermission(nativeAgent,sid,draftPermission,folder.id)}:undefined)
        if(created)nativeDirectory.choose(folder,created.id)
      }catch(reason){setError(errorText(reason))}
      return
    }
    if(active.agent&&unifiedFirst&&!detail.activeSession){try{await createUnifiedSession(false,text)}catch(reason){setError(errorText(reason))}return}
    if(!nativeAgent&&active.agent&&privateControl.requiresSetup){privateControl.setEnvironmentOpen(true);return}
    if (active.agent?.nativeRuntimeConnectionId) {
      if(nativeDirectory.restoring||reconnectChat||writer.locked||branching)return
      if (!detail.activeSession || !nativeDirectory.grant) { nativeDirectory.setOpen(true); return }
      if(nativePending?.key===nativeDirectory.key||nativeActivity.items.some(v=>v.task.requiresReview||['queued','running','cancelling'].includes(v.task.state))){setError(localText('Finish or review the previous reply first.','请先等待上一条回复或核对未确认的结果。'));return}
      const workspaceGrantId = nativeDirectory.grant.id
      if (filesToSend.length) { setError(tr('codexAttachments')); return }
      if (!beginPosting(subjectKey)) return
      const previous = directRequests.current.get(subjectKey)
      const requestId = previous?.text === text ? previous.id : privateRequestId()
      directRequests.current.set(subjectKey, { text, id: requestId })
      try {
        writeComposerDraft(draftKey,'')
        setNativePending({key:nativeDirectory.key,known:nativeActivity.items.map(v=>v.task.id),message:{id:requestId,author:identity.username,avatar:avatarText(identity.username),accent:accentFor(identity.username),text,time:displayTime(new Date().toISOString()),mine:true,connectionStatus:localText('Sending…','发送中…')}})
        scrollToBottom()
        const submitted:import('@synbeat/types').NativeRuntimeTask & {view?:import('@synbeat/types').NativeRuntimeTaskView}=window.synbeatDesktop
          ? await api.submitLocalNativeTask(active.agent.id,detail.activeSession.id,text,requestId,workspaceGrantId,active.agent.nativeRuntimeConnectionId,active.agent.nativeRuntimeRevision)
          : await remoteChat<import('@synbeat/types').NativeRuntimeTask>(active.agent,detail.activeSession.id,{kind:'submit',message:text,requestId,workspaceGrantId})
        setNativePending(p=>p?.message.id===requestId?{...p,taskId:submitted.id,message:{...p.message,connectionStatus:undefined}}:p)
        if(activeIdRef.current===active.id&&detailRef.current.activeSession?.id===detail.activeSession.id)
          nativeActivity.refresh(submitted.view?.task.id===submitted.id?submitted.view:undefined)
        directRequests.current.delete(subjectKey)
        setError(''); scrollToBottom()
      } catch (reason) {
        if(!readComposerDraft(draftKey))writeComposerDraft(draftKey,draft)
        setNativePending(p=>p?.message.id===requestId?undefined:p);nativeActivity.refresh()
        setError(writer.handleConflict(reason)?'':errorText(reason))
      }
      finally { finishPosting(subjectKey) }
      return
    }
    if(active.agent&&privateControl.hubManaged&&!privateControl.enabled){setError(tr('verifyHub'));return}
    if (active.agent && liveRunsRef.current.has(active.agent.id)) return
    if (['hub'].includes(detail.activeSession?.storage || '') && !privateControl.hubManaged && active.agent) { setError(tr('cloudContinue')); return }
    if (!beginPosting(subjectKey)) return
    scrollToBottom()
    writeComposerDraft(draftKey, ''); closeMentions.current()
    const replyId = active.room ? replyTo?.id : undefined
    const workDelegationId=active.room?.conversation_kind==='agent_team'?teamWorkSelection[active.room.id]?.id:undefined
    const picks=active.room?rebasePicks(draft,draft.trimStart(),pickedMembers.current.get(draftKey)??[]):[]
    if(active.room) pickedMembers.current.delete(draftKey)
    const spans=roomMentions(text,mentionNames??[],new Set(picks.map(p=>p.start)))
    const mentions=active.room&&postgresHub?picks.filter(p=>spans.some(span=>span.start===p.start&&span.name===p.name))
      .map(({start,kind,id})=>({start,kind,id})).sort((a,b)=>a.start-b.start):undefined
    const mentionKey=JSON.stringify(mentions)
    let directRequestId:string|undefined
    if(active.member||active.room&&(postgresHub||!filesToSend.length)||active.agent&&privateControl.enabled&&!filesToSend.length){
      const previous=directRequests.current.get(subjectKey)
      directRequestId=previous?.text===text&&previous.mentionKey===mentionKey&&previous.replyId===replyId&&previous.workDelegationId===workDelegationId&&(previous.files||[]).length===filesToSend.length&&filesToSend.every((file,index)=>previous.files?.[index]===file)?previous.id:privateRequestId()
      if(active.member||active.room&&postgresHub)directRequests.current.set(subjectKey,{text,id:directRequestId,mentionKey,files:filesToSend,replyId,workDelegationId})
      setPendingDirect(value=>({...value,[subjectKey]:{id:directRequestId!,author:identity.username,avatar:avatarText(identity.username),accent:accentFor(identity.username),text,time:displayTime(new Date().toISOString()),mine:true,connectionStatus:localText("Sending…", "发送中…")}}))
    }
    try {
      if(active.agent&&privateControl.enabled){
        if (!privateBinding) throw new ApiError(409, tr('chooseEnvironment'))
        let message = text
        if (filesToSend.length) {
          if (!privateAttachmentWorkspace || !activeSessionId) throw new ApiError(409, tr('attachHelp'))
          let upload = privateAttachmentUploads.current.get(draftKey)
          if (!upload || upload.consentId !== privateBinding.consent_id || upload.files.length !== filesToSend.length || filesToSend.some((file, index) => file !== upload?.files[index])) {
            upload = { consentId: privateBinding.consent_id, files: filesToSend, batch: privateRequestId(), paths: [] }
            privateAttachmentUploads.current.set(draftKey, upload)
          }
          // Keep both the folder and uploaded paths if the Hub response is lost.
          for (let index = upload.paths.length; index < filesToSend.length; index++) {
            const stored = await api.uploadWorkspaceFile(privateAttachmentWorkspace.id, filesToSend[index], `attachments/${upload.batch}/${index + 1}`, activeSessionId)
            upload.paths.push(stored.path)
            setWorkspaceFilesRevision(value => value + 1)
          }
          message = (currentLanguage() === 'en' ? `${text || localText("Please review and process these attachments.", "请查看并处理这些附件。")}\n\nRead the uploaded attachments in the current workspace using these relative paths:\n${upload.paths.map(path => `- ${JSON.stringify(path)}`).join('\n')}` : `${text || '请查看并处理这些附件。'}\n\n附件已上传到当前工作空间，请按以下相对路径读取：\n${upload.paths.map(path => `- ${JSON.stringify(path)}`).join('\n')}`)
        }
        await privateControl.submit(message, privateBinding.consent_id)
        privateAttachmentUploads.current.delete(draftKey)
        setSubjectAttachments(draftKey, [])
        return
      }
      if (active.room) {
        const created = await api.postRoomMessage(active.room.id, text, filesToSend, replyId, workDelegationId, directRequestId,mentions)
        const unknown=created.unrecognized_mentions??spans.filter(span=>!span.known).map(span=>span.name)
        if(unknown.length) setError(tr('unknownMentions', {names: unknown.slice(0,5).map(name=>'@'+name).join(language === 'en' ? ', ' : '、')}))
        directRequests.current.delete(subjectKey)
        if (activeRoomBackend === 'cloud') roomCloudTasks.refresh()
        setReplyTo(null)
        if (filesToSend.length) setWorkspaceFilesRevision((value) => value + 1)
        setSubjectAttachments(draftKey, [])
        // The history refresh below advances the cursor after filling any gap
        // between the messages already displayed and this new outgoing row.
        // Append the server-created row instead of reloading the whole view —
        // a full non-silent loadDetail makes the conversation flash "loading".
        const parentById = new Map(detail.messages.flatMap((message) => message.id && !message.id.includes(':')
          ? [[message.id, { id: message.id, user: message.author, text: message.text || '' } as TaskMessage] as const]
          : []))
        appendLocalMessage(active, mapTaskMessage(created, identity, parentById))
        setPendingDirect(value=>Object.fromEntries(Object.entries(value).filter(([key])=>key!==subjectKey)))

        void loadDetail(active, true)
      }
      if (active.member) {
        const created = directMessageForPeer(await api.postDirectMessage(active.member.user_id, text, filesToSend,directRequestId), active.member.user_id)
        if (filesToSend.length) setWorkspaceFilesRevision((value) => value + 1)
        setSubjectAttachments(draftKey, [])
        appendLocalMessage(active, mapTaskMessage(created, identity))
        directRequests.current.delete(subjectKey)
        setPendingDirect(value=>Object.fromEntries(Object.entries(value).filter(([key])=>key!==subjectKey)))
        void loadDetail(active,true)
      }
      if (active.agent) {
        const defaultWorkspace = agentProjectFor(workspaces, active.agent.id)
        const workspace = detail.workspaceId ? { ...defaultWorkspace, id: detail.workspaceId } : defaultWorkspace
        let session = detail.activeSession?.agent_id === active.agent.id && detail.activeSession.workspace_id === workspace?.id ? detail.activeSession : null
        if (!session) {
          if (!workspace) throw new ApiError(400, localText("No projects available for this account", "当前账号没有可用的项目"))
          const task = { id: '' }
          const created = await api.createSession(active.agent.id, workspace.id, task.id)
          session = { id: created.system_session_id, agent_id: active.agent.id, title: null, workspace_id: workspace.id, room_id: null, work_item_id: null, task_id: task.id || null, created_at: new Date().toISOString(), closed_at: null }
          setDirectPermissionModes((current) => ({ ...current, [session!.id]: current[active.agent!.id] || directPermissionMode }))
        }
        if (!session.workspace_id) throw new ApiError(409, localText("No workspace available for this chat", "当前会话没有可用的 Workspace"))
        const uploaded: NonNullable<UiMessage['attachments']> = []
        if (filesToSend.length) {
          const batch = crypto.randomUUID(), workspaceId = session.workspace_id, sessionId = session.id
          const stored = await Promise.all(filesToSend.map(file => api.uploadWorkspaceFile(workspaceId, file, `attachments/${batch}`, sessionId)))
          uploaded.push(...filesToSend.map((file, index) => ({ name: file.name, path: stored[index].path, size: stored[index].size, type: file.type || 'application/octet-stream' })))
        }
        const attachmentContext = uploaded.length
          ? (currentLanguage() === 'en' ? `\n\nAttachments uploaded to /workspace. Read them as needed:\n${uploaded.map((file) => `- ${file.name}: ${file.path}`).join('\n')}` : `\n\n附件已上传到当前 /workspace，请按需读取：\n${uploaded.map((file) => `- ${file.name}: ${file.path}`).join('\n')}`)
          : ''
        const prompt = `${text || localText("Please review and process these attachments.", "请查看并处理这些附件。")}${attachmentContext}`
        if (uploaded.length) setWorkspaceFilesRevision((value) => value + 1)
        setSubjectAttachments(draftKey, [])
        // From here the live-run registry guards this Agent's composer.
        finishPosting(subjectKey)
        await runAgent(active.agent, session, prompt, text || localText("Please process these attachments", "请处理这些附件"), uploaded, directPermissionMode)
      }
      if(active.agent)void loadSubjects()
    } catch (reason) {
      if(directRequestId&&confirmedDirect.current.has(directRequestId)){directRequests.current.delete(subjectKey);return}
      setPendingDirect(value=>Object.fromEntries(Object.entries(value).filter(([key])=>key!==subjectKey)))
      setError(errorText(reason))
      if(active.room&&!pickedMembers.current.has(draftKey)) pickedMembers.current.set(draftKey,picks)
      if(!readComposerDraft(draftKey).trim())writeComposerDraft(draftKey,text)
      if (filesToSend.length) setSubjectAttachments(draftKey, filesToSend)
    }
    finally { setPendingDirect(value=>Object.fromEntries(Object.entries(value).filter(([key])=>key!==subjectKey))); finishPosting(subjectKey) }
  }

  useEffect(() => {
    const pending = firstHubMessage.current
    if (!pending) return
    if(pending.nativeTarget){
      // Never forward a delayed first message to a different tool, device or directory.
      if(pending.subjectId===active?.id&&pending.sessionId===detail.activeSession?.id&&nativeDirectory.restoring)return
      firstHubMessage.current=null
      if(pending.subjectId===active?.id&&pending.sessionId===detail.activeSession?.id&&
         nativeTarget===pending.nativeTarget&&readComposerDraft(composerKey).trim()===pending.text)void send()
      return
    }
    if (pending.subjectId !== active?.id || pending.sessionId !== detail.activeSession?.id) {
      firstHubMessage.current = null
      return
    }
    if (!privateControl.view) return
    firstHubMessage.current = null
    const binding = privateControl.view.binding
    if (binding?.enabled && binding.online && binding.execution_target === 'cloud_sandbox' && readComposerDraft(composerKey).trim() === pending.text) void send()
  }, [active?.id, detail.activeSession?.id, privateControl.view,nativeTarget,nativeDirectory.restoring])

  const openNewRoom = () => {
    setNewRoom({ name: '', organization: '', userIds: [], agentIds: [] })
    setNewRoomOpen(true)
  }

  const createRoom = async () => {
    if (!newRoom.name.trim() || creatingRoom) return
    setCreatingRoom(true)
    try {
      const room = await api.createRoom({ name: newRoom.name.trim(), user_ids: newRoom.userIds, agent_ids: newRoom.agentIds, ...(postgresHub && newRoom.agentIds.length ? {authorize_agent_execution:true} : {}) }, newRoom.organization || undefined)
      setNewRoomOpen(false)
      await loadSubjects()
      setActiveId('room:' + room.id)
      setShellView('messages'); setMobileListOpen(false)
      // Agents joined at creation carry nothing yet; walk the invitee list
      // through the grant dialog so each one selects what it brings.
      const invited = newRoom.agentIds.filter(id => !room.published_agents?.[id]).flatMap((agentId) => {
        const found = subjects.find((item) => item.agent?.id === agentId)?.agent
        return found ? [found] : []
      })
      if (invited.length) {
        setPendingGrants({ roomId: room.id, agents: invited.slice(1) })
        setAssetDialog({ roomId: room.id, agent: invited[0], joined: true, skills: [], memory: [], defaultAll: true })
      }
    } catch (reason) { setError(errorText(reason)) }
    finally { setCreatingRoom(false) }
  }

  const openWorkLink = async () => {
    if (!active?.room) return
    setMessageWorkSource(null)
    setWorkLinkOpen(true)
    setWorkLinkMode(active.room.execution_capabilities?.workflows?'new':'existing')
    setSelectedWorkItemId('')
    setNewWorkTitle('')
    setNewWorkDescription('')
    setNewWorkKind(active.room.execution_capabilities?.workflows?'workflow':'simple')
    setNewWorkAssignee({})
    setNewWorkGraph(initialWorkGraph('', identity.username))
    if(active.room.execution_capabilities?.workflows){setLoadingWorkItems(false);return}
    setLoadingWorkItems(true)
    try {
      const result = await api.workItems()
      const linked = new Set(active.room.work_items.map((item) => item.id))
      const available = result.items.filter((item) => item.workspace_id === active.room!.workspace_id && !linked.has(item.id) && !['completed', 'cancelled'].includes(item.state))
      setAvailableWorkItems(available)
      setSelectedWorkItemId(available[0]?.id || '')
    } catch (reason) { setError(errorText(reason)); setAvailableWorkItems([]) }
    finally { setLoadingWorkItems(false) }
  }

  const openMessageAsWork = (message: UiMessage) => {
    if (!active?.room || !message.text?.trim()) return
    const source = message.text.trim()
    const firstLine = source.split('\n').find((line) => line.trim())?.trim() || localText("Group work", "群聊工作")
    const title = firstLine.length > 64 ? `${firstLine.slice(0, 61)}…` : firstLine
    setMessageWorkSource(message)
    setWorkLinkOpen(true)
    setWorkLinkMode('new')
    setNewWorkTitle(title)
    setNewWorkDescription((currentLanguage() === 'en' ? `Group message from ${message.author}${message.time ? `（${message.time}）` : ''}:\n${source}` : `来自 ${message.author}${message.time ? `（${message.time}）` : ''} 的群消息：\n${source}`))
    setNewWorkKind(active.room.execution_capabilities?.workflows?'workflow':'simple')
    setNewWorkAssignee({})
    setNewWorkGraph(initialWorkGraph(title, identity.username))
  }

  const attachWork = async () => {
    if (!active?.room || linkingWork) return
    setLinkingWork(true)
    setWorkLinkError('')
    try {
      let workItemId = selectedWorkItemId
      let linked = false
      if (workLinkMode === 'new') {
        if (!newWorkTitle.trim()) return
        if (newWorkKind === 'workflow') {
          const created = await api.createRoomWorkflow(active.room.id, { title: newWorkTitle.trim(), description: newWorkDescription.trim(), graph: newWorkGraph, request_id: workRequestId.current, ...(messageWorkSource ? { source_message_id: messageWorkSource.id } : {}) })
          workRequestId.current = privateRequestId()
          if(active.room.execution_capabilities?.workflows){setWorkLinkOpen(false);setMessageWorkSource(null);await loadSubjects();return}
          workItemId = created.work_item_id
          linked = true
        } else {
          const created = await api.createRoomWork(active.room.id, { title: newWorkTitle.trim(), description: newWorkDescription.trim(), ...newWorkAssignee, ...(active.room.execution_capabilities?.work_items?{request_id:workRequestId.current}:{}) })
          workRequestId.current = privateRequestId()
          if(active.room.execution_capabilities?.work_items){setWorkLinkOpen(false);setMessageWorkSource(null);await loadSubjects();return}
          workItemId = created.work_item_id
          linked = true
        }
      }
      if (!workItemId) return
      if (!linked) await api.linkRoomWorkItem(active.room.id, workItemId)
      setSelectedRoomWorkIds((current) => ({ ...current, [active.room!.id]: workItemId }))
      if (workLinkMode === 'new') autoOpenWorkbench(active.id)
      setWorkLinkOpen(false)
      setMessageWorkSource(null)
      await loadSubjects()
    } catch (reason) { setWorkLinkError(errorText(reason)) }
    finally { setLinkingWork(false) }
  }

  const liveRunId = async (run: { agentId: string; sessionId: string; runId: string }) => {
    if (run.runId) return run.runId
    const runs = await api.sessionRuns(run.agentId, run.sessionId)
    run.runId = runs.items.find((item) => ['running', 'cancel_requested', 'cancel_failed'].includes(item.state))?.run_id || ''
    return run.runId
  }

  const queueDraftDuringRun = () => {
    const text = readComposerDraft(composerKey).trim()
    if (!active?.agent || !text) return
    const run = liveRunsRef.current.get(active.agent.id)
    const privateConsentId = privateQueueing ? privateControl.view?.binding?.consent_id : undefined
    const session = privateConsentId ? detail.activeSession : run?.session
    if (!session || session.agent_id !== active.agent.id) return
    setQueuedAgentMessages((current) => [...current, {
      id: privateRequestId(),
      agentId: active.agent!.id,
      sessionId: session.id,
      agent: active.agent!,
      session,
      text,
      createdAt: new Date().toISOString(),
      privateConsentId,
    }])
    writeComposerDraft(composerKey, '')
    setQueueCollapsed(false)
  }

  const dispatchQueuedMessage = async (message: QueuedAgentMessage) => {
    const subjectId = `agent:${message.agentId}`
    if (message.error || liveRunsRef.current.has(message.agentId) || queuedDispatchingAgentsRef.current.has(message.agentId)) return
    if (!beginPosting(subjectId)) return
    queuedDispatchingAgentsRef.current.add(message.agentId)
    setQueuedAgentMessages((current) => current.filter((item) => item.id !== message.id))
    try {
      await runAgent(message.agent, message.session, message.text, message.text, [], directPermissionModes[message.sessionId] || directPermissionModes[message.agentId] || 'default')
    } catch (reason) {
      setQueuedAgentMessages((current) => [{ ...message, error: errorText(reason) }, ...current])
      setError(errorText(reason))
    } finally {
      queuedDispatchingAgentsRef.current.delete(message.agentId)
      finishPosting(subjectId)
    }
  }

  dispatchQueuedRef.current = (message) => { void dispatchQueuedMessage(message) }

  useEffect(() => {
    const next = queuedAgentMessages.find((message) => (
      !message.error
      && !message.privateConsentId
      && !liveRunsRef.current.has(message.agentId)
      && !postingSubjectsRef.current.has(`agent:${message.agentId}`)
      && !queuedDispatchingAgentsRef.current.has(message.agentId)
    ))
    if (next) dispatchQueuedRef.current(next)
  }, [postingSubjects, queuedAgentMessages, streamingAgents])

  useEffect(() => {
    const heads = new Map<string, QueuedAgentMessage>()
    for (const message of queuedAgentMessages) {
      if (message.privateConsentId && !heads.has(message.sessionId)) heads.set(message.sessionId, message)
    }
    const pending = [...heads.values()].filter(message => !message.error)
    if (!pending.length) return
    let live = true
    const checking = new Set<string>()
    const markError = (id: string, reason: string) => setQueuedAgentMessages(current => current.map(message => message.id === id ? { ...message, error: reason } : message))
    const dispatch = async (message: QueuedAgentMessage) => {
      if (!live || checking.has(message.id)) return
      checking.add(message.id)
      const subjectId = `agent:${message.agentId}`
      try {
        await privateControl.waitPermissionUpdate(message.agentId, message.sessionId)
        const view = await api.privateExecutionView(message.agentId, message.sessionId)
        if (!live) return
        if (!view.binding?.enabled || view.binding.consent_id !== message.privateConsentId) {
          markError(message.id, tr('authChanged'))
          return
        }
        if (!view.binding.online || isPrivateTaskActive(view.task) || view.task?.requires_review || !beginPosting(subjectId)) return
        try {
          const task = await api.submitPrivateTask(message.agentId, message.sessionId, message.text, message.id, message.privateConsentId)
          acceptPrivateTask.current(task)
          setQueuedAgentMessages(current => current.filter(item => item.id !== message.id))
        } finally { finishPosting(subjectId) }
      } catch (reason) {
        // The Hub may accept a request whose reply is lost. Retry with the same
        // request id; an occupied session can be checked again on the next tick.
        if (live && reason instanceof ApiError && [400, 401, 403, 404, 410, 422].includes(reason.status)) markError(message.id, errorText(reason))
      } finally { checking.delete(message.id) }
    }
    const tick = () => { for (const message of pending) void dispatch(message) }
    tick()
    const timer = setInterval(tick, 1500)
    return () => { live = false; clearInterval(timer) }
  }, [queuedAgentMessages])

  const moveQueuedMessage = (messageId: string, direction: -1 | 1) => {
    setQueuedAgentMessages((current) => {
      const index = current.findIndex((message) => message.id === messageId)
      if (index < 0) return current
      const { agentId, sessionId } = current[index]
      let target = index + direction
      while (target >= 0 && target < current.length && (current[target].agentId !== agentId || current[target].sessionId !== sessionId)) target += direction
      if (target < 0 || target >= current.length) return current
      const next = [...current]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
  }

  const editQueuedMessage = (message: QueuedAgentMessage) => {
    if (readComposerDraft(composerKey).trim()) {
      setError(tr('emptyDraft'))
      composerRef.current?.focus()
      return
    }
    setQueuedAgentMessages((current) => current.filter((item) => item.id !== message.id))
    writeComposerDraft(`agent:${message.agentId}:${message.sessionId}`, message.text)
    requestAnimationFrame(() => composerRef.current?.focus())
  }

  const deliverQueuedNow = async (message: QueuedAgentMessage) => {
    const text = message.text.trim()
    const run = liveRunsRef.current.get(message.agentId)
    if (!active?.agent || active.agent.id !== message.agentId || !text || deliveringQueuedByAgent[message.agentId] || [...steeringSubmissions.current.values()].some(item=>item.message.agentId===message.agentId&&item.delivery==='sending')) return
    const submitted:SendingSteering={message:{...message,createdAt:new Date().toISOString()},runId:message.privateConsentId?privateControl.view?.task?.id||'':run?.runId||'',delivery:'sending',acknowledged:false}
    steeringSubmissions.current.set(message.id,submitted)
    setSendingSteering([...steeringSubmissions.current.values()])
    setQueuedAgentMessages(current=>current.filter(item=>item.id!==message.id))
    setDeliveringQueuedByAgent((current) => ({ ...current, [message.agentId]: message.id }))
    try {
      if(message.privateConsentId){
        const view=await api.privateExecutionView(message.agentId,message.sessionId)
        if(!view.binding?.enabled||view.binding.consent_id!==message.privateConsentId||view.task?.state!=='running'||view.task.id!==submitted.runId)throw new Error(tr('runChanged'))
        const task=await api.controlPrivateTask(message.agentId,message.sessionId,view.task.id,{type:'steer',message:text,request_id:message.id})
        acceptPrivateTask.current(task)
        if(task.snapshot.events?.some(event=>event.kind==='steering'&&event.id===message.id))submitted.acknowledged=true
        submitted.delivery='pending';setSendingSteering([...steeringSubmissions.current.values()])
        return
      }
      if(!run||run.sessionId!==message.sessionId)throw new Error(tr('runEnded'))
      const runId = await liveRunId(run)
      if (!runId) throw new Error(tr('startingSend'))
      submitted.runId=runId
      await api.steerRun(run.agentId, run.sessionId, runId, text, message.id)
      if(!window.synbeatDesktop&&!submitted.acknowledged&&liveRunsRef.current.get(message.agentId)===run)streamIntoMessage(message.agentId,run.messageId,'message.accepted',{message:text,mode:'steer',request_id:message.id,created_at:new Date().toISOString()})
      else if(!submitted.acknowledged){submitted.delivery='pending';setSendingSteering([...steeringSubmissions.current.values()])}
    } catch (reason) {
      if(!submitted.acknowledged){
        steeringSubmissions.current.delete(message.id)
        setSendingSteering([...steeringSubmissions.current.values()])
        setQueuedAgentMessages(current=>current.some(item=>item.id===message.id)?current:[{...message,error:errorText(reason)},...current])
        setQueueCollapsed(false)
        setError(errorText(reason))
      }
    }
    finally {
      setDeliveringQueuedByAgent((current) => {
        const next = { ...current }
        delete next[message.agentId]
        return next
      })
    }
  }

  const stopAgent = async () => {
    const agentId = active?.agent?.id
    const run = agentId ? liveRunsRef.current.get(agentId) : undefined
    if (!agentId || !run || stoppingAgents.includes(agentId)) return
    setStoppingAgents((current) => current.includes(agentId) ? current : [...current, agentId])
    try {
      const runId = await liveRunId(run)
      if (!runId) throw new Error(tr('startingStop'))
      await api.abortRun(agentId, run.sessionId, runId)
      streamIntoMessage(agentId,run.streamId,'run.cancelled',{run_id:runId})
      run.controller?.abort()
      if (activeIdRef.current === `agent:${agentId}`) {
        setDetail((current) => current.activeSession?.id !== run.sessionId ? current : ({ ...current, messages: current.messages.map((message) => message.running ? { ...message, running: false } : message) }))
      }
      finishStreaming(agentId,run.streamId)
    } catch (reason) { setError(errorText(reason)) }
    finally { setStoppingAgents((current) => current.filter((id) => id !== agentId)) }
  }

  const decide = async (decision: 'approved' | 'rejected') => {
    if (decidingApproval) return
    if (active?.room) {
      if (!roomApproval) return
      const approvalId = roomApproval.id
      setDecidingApproval(true)
      try { await api.decideRoomApproval(active.room.id, approvalId, decision,roomApproval.local_device); (resolveApproval(approvalId), setRoomApproval(current => current?.id === approvalId ? null : current)) }
      catch (reason) {
        if (reason instanceof ApiError && [404, 409].includes(reason.status)) (resolveApproval(approvalId), setRoomApproval(current => current?.id === approvalId ? null : current))
        setError(errorText(reason))
      }
      finally { setDecidingApproval(false) }
      return
    }
    if (!approval || !active?.agent || !detail.activeSession) return
    const approvalId = approval.id
    setDecidingApproval(true)
    try { await api.decideApproval(active.agent.id, detail.activeSession.id, approvalId, decision, approval.action_digest); (resolveApproval(approvalId), setApproval(current => current?.id === approvalId ? null : current)) }
    catch (reason) {
      if (reason instanceof ApiError && [404, 409].includes(reason.status)) (resolveApproval(approvalId), setApproval(current => current?.id === approvalId ? null : current))
      setError(errorText(reason))
    }
    finally { setDecidingApproval(false) }
  }

  const updateRoomPermissionMode = async (permissionMode: PermissionMode) => {
    if(identity.hub_capabilities?.durable_events)return
    if (!active?.room || updatingRoomPermission || (window.synbeatDesktop?localRoomPermissionModes[active.room.id]:active.room.permission_mode) === permissionMode) return
    setUpdatingRoomPermission(true)
    try {
      if(window.synbeatDesktop){const updated=await api.localRoomPermissions(active.room.id,permissionMode);setLocalRoomPermissionModes(current=>({...current,[active.room!.id]:updated.mode}));return}
      const updated = await api.updateRoomPermissionMode(active.room.id, permissionMode)
      setSubjects((current) => current.map((subject) => subject.room?.id === updated.id
        ? { ...subject, room: updated, workItem: updated.active_work_item || undefined }
        : subject))
    } catch (reason) { setError(errorText(reason)) }
    finally { setUpdatingRoomPermission(false) }
  }

  const retry = async (message: UiMessage) => {
    const agentId = active?.agent?.id
    if (!agentId || !detail.activeSession || !message.runId || liveRunsRef.current.has(agentId)) return
    const assistantId = `retry:${crypto.randomUUID()}`
    const placeholder: UiMessage = { id: assistantId, author: active.name, avatar: active.avatar, accent: active.accent, time: displayTime(new Date().toISOString()), blocks: [], running: true }
    liveRunsRef.current.set(agentId, { streamId:assistantId, agentId, sessionId: detail.activeSession.id, session: detail.activeSession, runId: message.runId, messageId: assistantId, controller: null, done: null, message: placeholder })
    setStreamingAgents((current) => current.includes(agentId) ? current : [...current, agentId])
    setDetail((current) => ({ ...current, messages: [...current.messages, placeholder] }))
    try {
      const response = await api.retryRun(agentId, detail.activeSession.id, message.runId)
      const controller = new AbortController()
      const entry = liveRunsRef.current.get(agentId)
      if (entry) entry.controller = controller
      readAgentStream(response, (eventType, data) => streamIntoMessage(agentId, assistantId, eventType, data), () => finishStreaming(agentId,assistantId), (reason) => { streamIntoMessage(agentId, assistantId, 'run.failed', { message: reason }); finishStreaming(agentId,assistantId) }, controller, { agentId, sessionId: detail.activeSession.id })
    } catch (reason) { streamIntoMessage(agentId, assistantId, 'run.failed', { message: errorText(reason) }); finishStreaming(agentId,assistantId) }
  }

  // Transcript rows outlive the render that built them. An action a row hands out reads the
  // current function through a ref instead of the closure of that earlier render.
  const retryRef = useRef(retry); retryRef.current = retry
  const jumpToMessageRef = useRef(jumpToMessage); jumpToMessageRef.current = jumpToMessage
  const togglePinnedRef = useRef(togglePinned); togglePinnedRef.current = togglePinned
  const openRelayDialogRef = useRef(openRelayDialog); openRelayDialogRef.current = openRelayDialog
  const openMessageAsWorkRef = useRef(openMessageAsWork); openMessageAsWorkRef.current = openMessageAsWork
  const bypassAllowed = Boolean(identity?.hub_capabilities?.unsafe_bypass_allowed)
  const shownApproval: RoomApproval | ToolApproval | null = active?.room ? roomApproval : approval
  const approvalActor = shownApproval && 'agent_name' in shownApproval ? shownApproval.agent_name : active?.name
  const localApproval = privateControl.active ? privateControl.localApprovals[0] : undefined
  const taskApproval = privateControl.active ? privateControl.view?.task?.snapshot.approvals[0] : undefined
  const composerApproval = nativeActivity.approval ?? (localApproval ? {
    id: `local:${localApproval.id}`, tool: localApproval.toolName, summary: localApproval.summary, input: JSON.stringify(localApproval.toolInput, null, 2), busy: privateControl.busy,
    decide: (decision: 'approved' | 'rejected') => privateControl.decideLocal(localApproval.id, decision, localApproval.actionDigest || '').then(() => resolveApproval(localApproval.id)).catch(() => undefined),
  } : taskApproval ? {
    id: `task:${taskApproval.id}`, tool: taskApproval.tool_name, summary: taskApproval.summary, input: taskApproval.tool_input, busy: privateControl.busy,
    decide: (decision: 'approved' | 'rejected') => privateControl.control('approval', taskApproval.id, decision, taskApproval.action_digest).then(() => resolveApproval(taskApproval.id)).catch(() => undefined),
  } : shownApproval ? {
    id: `approval:${shownApproval.id}`, tool: shownApproval.tool_name, summary: shownApproval.summary, input: JSON.stringify(shownApproval.tool_input, null, 2), busy: decidingApproval, decide,
  } : null)
  const reviewingNative = composerApproval?.id.startsWith('review:')
  const approvalPanel = composerApproval ? <section key={`${active?.id}:${composerApproval.id}`} role="alertdialog" aria-label={reviewingNative?localText('Review result','核对结果'):tr('toolApproval')} aria-describedby="tool-approval-summary" className="flex min-h-[112px] flex-col gap-3 px-1.5 py-2" data-testid="composer-approval" onKeyDown={event => { if (event.key === 'Enter' && event.repeat) event.preventDefault() }}>
    <div className="flex items-start gap-2.5"><ShieldAlert className="mt-0.5 size-4 shrink-0 text-muted-foreground"/><div className="min-w-0 flex-1"><strong className="text-xs font-semibold">{reviewingNative?localText('Review result','核对结果'):tr('needsApproval')}</strong><p id="tool-approval-summary" className="mt-1 break-words text-xs leading-relaxed">{composerApproval.summary || tr('askTool', {actor: String(approvalActor || tr('agent')), tool: String(composerApproval.tool)})}</p>{!reviewingNative&&<details className="mt-2 text-[11px] text-muted-foreground"><summary className="cursor-pointer">{tr('viewAction')} · {composerApproval.tool}</summary><pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/40 p-2">{composerApproval.input}</pre></details>}</div></div>
    <div className="flex items-center justify-end gap-2"><span className="mr-auto text-[10px] text-muted-foreground">{!reviewingNative&&tr('enterAllow')}</span><Button size="sm" variant="secondary" disabled={composerApproval.busy} onClick={()=>void composerApproval.decide('rejected')}>{reviewingNative?localText('Cancel','取消'):tr('reject')}</Button><Button autoFocus={!reviewingNative} size="sm" disabled={composerApproval.busy} onClick={()=>void composerApproval.decide('approved')}>{composerApproval.busy&&<LoaderCircle className="size-3 animate-spin"/>}{reviewingNative?localText('Checked, close task','已核对，关闭本次任务'):localText("Allow once", "允许本次操作")}</Button></div>
  </section> : null
  const unreadNotifications = notifications.filter((item) => !item.read_at)
  const orderedNotifications = [...notifications].sort((a, b) => Number(!b.read_at) - Number(!a.read_at) || b.created_at.localeCompare(a.created_at))
  const messageGroups: Array<{ key: keyof typeof messageGroupsExpanded; label: string; items: Subject[] }> = [
    { key: 'rooms', label: tr('groupChats'), items: visibleSubjects.filter((subject) => subject.room && subject.room.conversation_kind !== 'agent_team') },
    { key: 'teams', label: tr('agentTeams'), items: visibleSubjects.filter((subject) => subject.room?.conversation_kind === 'agent_team') },
    { key: 'agents', label: tr('agents'), items: visibleSubjects.filter((subject) => subject.kind === 'agent') },
    { key: 'humans', label: tr('colleagues'), items: visibleSubjects.filter((subject) => subject.kind === 'human') },
  ]
  const openAgentActivity=async(item:AgentActivity)=>{
    setNotificationOpen(false);setShellView('messages');setMobileListOpen(false)
    if(item.sessionId){
      requestedPrivateSessionRef.current.set(item.agentId,item.sessionId)
      if(activeIdRef.current===item.subjectId){
        const target=subjects.find(subject=>subject.id===item.subjectId)
        if(target)await loadDetail(target,true)
      }
    }
    setActiveId(item.subjectId)
  }
  const pendingAgentActivity=agentActivity.filter(item=>item.approvals.length)
  const approvalNotices=pendingAgentActivity.filter(item=>!dismissedApprovalNotices.includes(item.approvals.map(approval=>approval.id).sort().join(','))&&(active?.id!==item.subjectId||shellView!=='messages'||Boolean(item.sessionId&&detail.activeSession?.id!==item.sessionId)))
  const subjectUnread=(subject:Subject)=>subject.agent?((postgresHub||window.synbeatDesktop)?privateUnreads[subject.id]||0:agentUnread[subject.id]||0):subject.room?subject.unread:subject.id===active?.id&&shellView==='messages'&&chatVisible&&!mobileListOpen?0:subject.unread
  const totalUnread=subjects.reduce((total,subject)=>total+subjectUnread(subject),0)
  const directWorkbenchRunning = Boolean(active?.agent && detail.subjectId === active.id && (privateControl.active || !!nativeActivity.active || nativePending?.key===nativeDirectory.key || detail.messages.some(message => message.running)))
  const activityLabel = (subject: Subject) => conversationActivityLabel(subject.id, agentActivity,
    Boolean(subject.agent && (nativeWorking.has(subject.agent.id) || (remoteAgent?.id===subject.agent.id&&!!nativeActivity.active) || streamingAgents.includes(subject.agent.id) || postingSubjects.includes(subject.id) || (active?.id === subject.id && directWorkbenchRunning))))
  // A row is built again only when what it shows changed: whether it is the open conversation, what
  // it is doing, how much of it is unread, and the language. A value a row comes to read beyond
  // these belongs here too.
  const renderSidebarSubject = (subject: Subject) => sidebarRow(subject, [active?.id === subject.id, activityLabel(subject), subjectUnread(subject), tr], () => <button type="button" aria-current={active?.id === subject.id ? 'page' : undefined} key={subject.id} className={cn('conversation-row flex w-full cursor-pointer items-center gap-2.5 rounded-xl p-2.5 text-left transition-colors', active?.id === subject.id ? 'bg-primary/10' : 'hover:bg-secondary/70')} onClick={() => { setActiveId(subject.id); setMobileListOpen(false); setHistoryOpen(false); closeMentions.current() }}><Avatar subject={{...subject,presence:activityLabel(subject)?'working':subject.presence}} /><span className="block min-w-0 flex-1"><span className="flex min-w-0 items-center justify-between gap-2"><strong className="truncate text-[13px] font-[620] text-foreground">{subject.name}</strong><time className="shrink-0 text-[11px] text-muted-foreground">{subject.time}</time></span><span className="mt-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground"><span className="truncate">{activityLabel(subject)&&<span className="mr-1.5 text-primary">{activityLabel(subject)==='工作中'&&<span aria-hidden="true" className="mr-1 inline-block size-1.5 animate-pulse rounded-full bg-primary motion-reduce:animate-none" />}{activityLabel(subject) === '工作中' ? tr('working') : tr('pendingApproval')} ·</span>}{subject.preview}</span>{subjectUnread(subject) ? <b className="grid h-[18px] min-w-[18px] shrink-0 place-items-center rounded-full bg-destructive px-[5px] text-[10px] font-medium text-white" aria-label={tr('unreadCount', {count: subjectUnread(subject)})}>{subjectUnread(subject)>99?'99+':subjectUnread(subject)}</b> : null}</span></span></button>)

  const roomConversationJobs = useMemo(() => activeRoomBackend === 'cloud' ? roomCloudConversationJobs(roomCloudTasks.tasks) : detail.roomJobs,
    [activeRoomBackend,roomCloudTasks.tasks,detail.roomJobs])
  const roomSteers = useMemo(() => activeRoomBackend === 'cloud' ? roomSteerDeliveries(roomCloudTasks.tasks) : undefined, [activeRoomBackend,roomCloudTasks.tasks])
  const roomSurface=active?.room?.conversation_kind
  const roomConversationRows=useMemo(() => activeRoomBackend === 'cloud' && roomConversationJobs.length && detail.roomId === active?.room?.id
    ? withRoomStreams(detail.messages,roomConversationJobs,detail.roomMessages,roomSurface) : detail.messages,
    [activeRoomBackend,roomConversationJobs,detail.messages,detail.roomMessages,detail.roomId,active?.room?.id,roomSurface])
  const workbenchOpen = Boolean(active && (active.room || active.agent) && workbenchSubjectId === active.id)
  const runningRoomChats = detail.roomId === active?.room?.id
    ? detail.roomJobs.filter(job => !job.task_id && !job.work_delegation_id && isLiveRoomJob(job))
    : []
  const directWorkbenchNeedsApproval = Boolean(composerApproval)
  const roomCloudAttention = roomCloudTasks.tasks.some(task=>task.snapshot.approvals.length>0||task.requires_review)
  const roomCloudRunning = roomCloudTasks.tasks.filter(task=>!['completed','failed','cancelled','interrupted'].includes(task.state)).length
  const status = detail.loading || detail.subjectId !== active?.id
    ? { label: tr('benchSync'), description: tr('benchSyncDetail'), tone: 'idle' as const }
    : active?.room
    ? roomCloudAttention ? {label:tr('benchAttention'),description:tr('benchReview'),tone:'attention' as const} : roomCloudRunning ? {label:tr('benchBusy'),description:tr('benchCount', {count: roomCloudRunning}),tone:'busy' as const} : workbenchStatus(active.room.work_items, detail.roomId === active.room.id ? detail.workActivity : [], detail.roomId === active.room.id ? detail.roomJobs : [], identity.username, Boolean(shownApproval), tr)
    : { label: directWorkbenchNeedsApproval ? tr('benchApprove') : directWorkbenchRunning ? tr('benchBusy') : tr('benchIdle'), description: directWorkbenchNeedsApproval ? tr('benchApprovalHint') : directWorkbenchRunning ? tr('benchRunningHint') : tr('benchIdleHint'), tone: directWorkbenchNeedsApproval ? 'attention' as const : directWorkbenchRunning ? 'busy' as const : 'idle' as const }
  const closeWorkbench = () => { if (active) workbenchDismissals.current.set(active.id, (workbenchDismissals.current.get(active.id) || 0) + 1); setWorkbenchSubjectId(null); setWorkbenchExpanded(false); setWorkbenchFocusOnOpen(true) }
  const conversationReadOnly = !!otherRuntime || Boolean(active?.agent && !nativeAgent && !privateControl.hubManaged && (window.synbeatDesktop ? ['hub'].includes(detail.activeSession?.storage || '') : detail.activeSession?.execution_kind === 'hub-device'&&!privateControl.enabled))
  const privateTask = privateControl.view?.task
  useEffect(()=>{
    for(const event of privateTask?.snapshot.events||[])if(event.kind==='steering'&&event.id)acknowledgeSteering(event.id)
    for(const event of privateTask?.snapshot.events||[])if(event.kind==='tool'&&event.name==='steer'&&event.state==='failed'){
      const submitted=steeringSubmissions.current.get(event.id.replace(/^steer:/,''))
      if(submitted){
        acknowledgeSteering(submitted.message.id)
        setQueuedAgentMessages(current=>current.some(item=>item.id===submitted.message.id)?current:[{...submitted.message,error:event.result||tr('noSteer')},...current])
        setQueueCollapsed(false)
      }
    }
  },[privateTask?.snapshot.events])
  const privateQueueing = privateControl.active || (privateControl.enabled && activeQueuedMessages.some(message => message.privateConsentId && !message.error))
  const agentRunActive = activeStreaming || privateControl.active || !!nativeActivity.active
  const composerStopping =nativeActivity.active ? nativeActivity.disabled || nativeActivity.active.task.state==='cancelling' : privateControl.active ? privateControl.busy || privateTask?.state === "cancelling" : stopping
  const privateTaskInHistory = Boolean(privateTask && detail.messages.some(message => message.runId === privateTask.id))
  const cloudReplyInHistory = Boolean(privateTask && detail.messages.some(message => message.runId === privateTask.id && (message.finalText || message.failure || message.stopped || message.blocks?.some(block => block.kind === 'text'))))
  const liveCloudTask = privateTask && !privateTask.automation && (privateTask.execution_mode === 'cloud_loop' || privateControl.hubDevice) && privateTask.agent_id === active?.agent?.id
    && (privateControl.active
      || (privateTask.state === 'completed' && privateTask.snapshot.output && !cloudReplyInHistory)
      || (['failed', 'cancelled', 'interrupted'].includes(privateTask.state) && !cloudReplyInHistory)) ? privateTask : null
  let conversationMessages = roomConversationRows
  const imported=transcript.view?.messages
  const continuations=new Map<string,UiMessage[]>()
  if(active?.agent&&historySelection&&imported?.length){
    const previous:UiMessage[]=[]
    const visibleTasks=new Set(nativeActivity.items.map(item=>item.task.id))
    imported.forEach((row,index)=>{
      const mine=row.role==='user'
      const message:UiMessage={id:'cli-history:'+historySelection.sessionId+':'+index,localTranscript:true,mine,
        time:row.at?displayTime(new Date(row.at).toISOString()):'',text:row.text,markdown:!mine,
        author:mine?identity.username:active.name,avatar:mine?avatarText(identity.username):active.avatar,
        accent:mine?accentFor(identity.username):active.accent}
      if(!row.afterTaskId||!visibleTasks.has(row.afterTaskId))previous.push(message)
      else{
        const group=continuations.get(row.afterTaskId)??[]
        group.push(message)
        continuations.set(row.afterTaskId,group)
      }
    })
    conversationMessages=[...previous,...conversationMessages]
  }
  const pendingNative=nativeAgent&&nativePending?.key===nativeDirectory.key?nativePending:undefined
  const receivedNative=pendingNative&&nativeActivity.items.find(v=>pendingNative.taskId?v.task.id===pendingNative.taskId:!pendingNative.known.includes(v.task.id)&&v.requestText===pendingNative.message.text)
  useEffect(()=>{
    if(receivedNative&&pendingNative?.taskId)setNativePending(p=>p===pendingNative?undefined:p)
  },[receivedNative,pendingNative])
  if(active?.agent&&nativeActivity.items.length){
    const replies:UiMessage[]=[]
    for(const {task,requestText,content} of nativeActivity.items){
      const time=displayTime(task.createdAt),running=['queued','running','cancelling'].includes(task.state)
      if(requestText)replies.push({id:'cli-user:'+task.id,author:identity.username,avatar:avatarText(identity.username),accent:accentFor(identity.username),text:requestText,time,mine:true,runId:task.id})
      replies.push({id:'cli-reply:'+task.id,author:active.name,avatar:active.avatar,accent:active.accent,time,runId:task.id,
        blocks:nativeTaskBlocks(content,task.state).map(block=>block.kind==='tool'&&block.detail
          ?{...block,readDetail:nativeActivity.readDetail}:block),running,startedAt:content.startedAt??Date.parse(task.createdAt),
        durationMs:content.endedAt!=null&&content.startedAt!=null?Math.max(0,content.endedAt-content.startedAt):task.endedAt?Math.max(0,Date.parse(task.endedAt)-Date.parse(task.createdAt)):undefined,
        progress:running?{phase:task.state==='queued'?'waiting':'working',since:Date.parse(task.createdAt),label:task.state==='queued'?localText('Waiting for this computer','等待本机接收'):localText('Responding','正在回复')}:undefined})
      const following=continuations.get(task.id)
      if(following)replies.push(...following)
    }
    conversationMessages=[...conversationMessages,...replies]
  }
  if(pendingNative&&!receivedNative)conversationMessages=[...conversationMessages,pendingNative.message]
  if (liveCloudTask && active) {
    const time = displayTime(liveCloudTask.created_at)
    const blocks = privateTaskBlocks(liveCloudTask.snapshot).map(block=>block.kind==='steering'?{...block,author:identity.username,avatar:avatarText(identity.username),accent:accentFor(identity.username),avatarDataUrl:identity.avatar_data_url,avatarId:identity.user_id}:block)
    const mr = liveCloudTask.snapshot.model_requests
    const liveCloudModelRetry = privateControl.active && mr?.retrying ? { attempt: mr.attempts, status: mr.last_status, error: mr.last_error } : undefined
    const liveCloudFailure = !privateControl.active && (liveCloudTask.state === 'failed' || liveCloudTask.state === 'interrupted')
      ? (liveCloudTask.error || liveCloudTask.snapshot.failure_message || (liveCloudTask.state === 'interrupted' ? localText("Run interrupted.", "执行已中断。") : localText("Run incomplete.", "执行未完成。")))
      : undefined
    const liveCloudStopped = !privateControl.active && liveCloudTask.state === 'cancelled'
      ? {
          label: localText("Stopped", "已停止"),
          detail: liveCloudTask.error || liveCloudTask.snapshot.failure_message || (mr && mr.attempts > mr.ok && mr.last_error ? (currentLanguage() === 'en' ? `Model requests before stopping: ${mr.attempts}. Last failure: ${mr.last_error}` : `停止前已尝试 ${mr.attempts} 次模型请求，最近一次失败：${mr.last_error}`) : undefined),
        }
      : undefined
    conversationMessages = [
      ...detail.messages.filter(message => message.runId !== liveCloudTask.id && message.id!==`queued:${liveCloudTask.continuation?.request_id}`),
      { id: `cloud-user:${liveCloudTask.id}`, steeringRequestId:liveCloudTask.continuation?.request_id, author: identity.username, avatar: avatarText(identity.username), accent: accentFor(identity.username), text: liveCloudTask.message, time, mine: true, runId: liveCloudTask.id },
      { id: `cloud-reply:${liveCloudTask.id}`, author: active.name, avatar: active.avatar, accent: active.accent, time, blocks, finalText: liveCloudTask.snapshot.final_text, running: privateControl.active, runId: liveCloudTask.id, ...privateTaskTiming(liveCloudTask),
        progress: privateTaskProgress(liveCloudTask,privateBinding?.online),
        modelRetry: liveCloudModelRetry,
        failure: liveCloudFailure,
        stopped: liveCloudStopped,
      },
    ]
  }
  for(const submitted of sendingSteering){
    const queued=submitted.message
    if(queued.agentId!==active?.agent?.id||queued.sessionId!==detail.activeSession?.id)continue
    if(privateTask?.continuation?.request_id===queued.id)continue
    if(privateTask?.snapshot.events?.some(event=>event.kind==='steering'&&event.id===queued.id))continue
    const stillRunning=queued.privateConsentId?privateControl.active:liveRunsRef.current.has(queued.agentId)
    conversationMessages=[...conversationMessages,{id:`sending:${queued.id}`,author:identity.username,avatar:avatarText(identity.username),accent:accentFor(identity.username),text:queued.text,time:displayTime(queued.createdAt),mine:true,runId:submitted.runId||liveRunsRef.current.get(queued.agentId)?.runId,delivery:submitted.delivery==='sending'?'steer_sending':stillRunning?'steer_pending':'undelivered'}]
  }
  if(active&&pendingDirect[active.id]&&!(active.agent&&privateControl.active))conversationMessages=[...conversationMessages,pendingDirect[active.id]]
  const detailSyncFailed = !detail.loading && detail.subjectId === active?.id && Boolean(detail.loadError)
  const agentExecution = active?.agent && !detail.loading && detail.subjectId === active.id ? conversationMessages.filter(message => !message.mine && message.blocks).at(-1) : undefined
  const renderRoomDrawer = (surface: 'workbench' | 'sidebar') => active?.room ? <WorkDrawer selectedWorkId={selectedRoomWorkIds[active.room.id]??undefined} detailRequest={workDetailRequest?.roomId === active.room.id ? workDetailRequest : undefined} surface={surface} onReferenceFile={referenceConversationFile} approvalPanel={null} key={active.room.id} discussionDraft={drafts[`work:${active.room.id}:${(active.room?.execution_capabilities?.workflows ? selectedRoomWorkIds[active.room.id] : active.workItem?.process_run_id) || ""}`] || ""} onDiscussionDraftChange={value => setDrafts(current => ({ ...current, [`work:${active.room!.id}:${(active.room?.execution_capabilities?.workflows ? selectedRoomWorkIds[active.room.id] : active.workItem?.process_run_id) || ""}`]: value }))} expanded={surface === 'workbench' && workbenchExpanded} onJumpToMessage={(id) => { closeWorkbench(); requestAnimationFrame(() => jumpToMessage(id)) }} subject={active} detail={detail} tab={surface === 'workbench' ? 'work' : drawerTab} setTab={setDrawerTab} onClose={() => { if (surface === 'workbench') setWorkbenchSubjectId(null); else setDrawerOpen(false); setWorkbenchExpanded(false) }} people={subjects.filter(subject => subject.agent || contacts.some(m => m.user_id === subject.member?.user_id && m.organization_id === (active.room?.organization_id || identity.organization_id)))} memberAgents={roomAgents} joinedAgentIds={joinedAgentIds} agentGrants={groupAgentGrants[active.room.id] || {}} onToggleMember={(person) => void toggleGroupMember(person)} onRemoveHuman={removeGroupHuman} onAdjustAssets={adjustAgentAssets} onOpenMember={person => { setActiveId(person.id); setHistoryOpen(false); closeMentions.current(); setShellView('messages') }} onSelectWork={(workItemId) => setSelectedRoomWorkIds((current) => ({ ...current, [active.room!.id]: workItemId }))} onCreateWork={() => void openWorkLink()} username={identity.username} onAssistantSession={openWorkAssistantSession} onAssistantTeam={openWorkAssistantTeam} onRefresh={() => { if(activeRoomBackend==='cloud')roomCloudTasks.refresh(); void loadSubjects(); if (active) void loadDetail(active, true) }} filesRevision={workspaceFilesRevision} /> : null

  const conversationDrawer = active?.room ? renderRoomDrawer('sidebar') : active?.agent ? <AgentDrawer directory={fileDirectory} chatSelection={fileSelection} onReselectProject={nativeDirectory.reselect} restoringDirectory={nativeDirectory.restoring} executionControl={privateControl} onOpenEnvironment={nativeAgent&&nativeSession ? ()=>nativeDirectory.setOpen(true) : otherRuntime ? undefined : privateControl.eligible ? () => privateControl.setEnvironmentOpen(true) : unifiedFirst && !detail.activeSession?.work_delegation ? () => { void createUnifiedSession(true).catch(reason => setError(errorText(reason))) } : undefined} onOpenUsage={() => openUsage(active.agent!.id)} onReferenceFile={referenceConversationFile} subject={active} detail={{...detail,messages:conversationMessages}} workspace={agentProjectFor(workspaces, active.agent.id)} tab={drawerTab} setTab={setDrawerTab} onClose={() => setDrawerOpen(false)} onChanged={() => { setWorkspaceFilesRevision(value => value + 1); if (active) void loadDetail(active, true); void loadSubjects() }} filesRevision={workspaceFilesRevision} /> : active?.kind === 'human' ? <HumanDrawer postgresHub={postgresHub} tab={drawerTab} setTab={setDrawerTab} onReferenceFile={referenceConversationFile} subject={active} onClose={() => setDrawerOpen(false)} onChanged={() => { if (active) void loadDetail(active, true) }} filesRevision={workspaceFilesRevision} /> : null

  const backToMore = mobile && <button type="button" className="mobile-back-to-more flex min-h-12 shrink-0 items-center gap-2 border-b border-border bg-card px-4 text-sm text-muted-foreground hover:text-foreground" onClick={() => setShellView('more')}><ArrowLeft className="size-4" />{localText("Back to More", "返回更多")}</button>

  const notificationsPopover = <Popover open={notificationOpen} onOpenChange={(open) => { setNotificationOpen(open); if (open) void loadSubjects() }}>
  <PopoverTrigger asChild><button type="button" aria-label={localText("Notifications", "通知")} title={localText("Notifications", "通知")} className={cn("relative grid size-[38px] place-items-center rounded-xl text-muted-foreground hover:bg-card hover:text-foreground [&_svg]:size-[18px]", notificationOpen && "bg-card text-primary")}>{(unreadNotifications.length > 0||pendingAgentActivity.length>0) && <i className="absolute right-1 top-1 size-2 rounded-full bg-destructive" />}<Bell /></button></PopoverTrigger>
  <PopoverContent data-testid="notification-panel" side={mobile ? 'bottom' : 'right'} align="end" sideOffset={mobile ? 12 : 6} className="notification-panel flex w-80 flex-col overflow-hidden p-2" style={{ maxHeight: mobile ? 'min(560px, calc(var(--team-viewport-height, 100dvh) - 136px - env(safe-area-inset-top) - env(safe-area-inset-bottom)))' : 'min(560px, var(--radix-popover-content-available-height))' }}>
    <div className="flex shrink-0 items-center gap-2 px-2 py-1"><strong className="min-w-0 flex-1 text-xs">{localText("Notifications", "通知")}</strong><span className="text-[10px] text-muted-foreground">{pendingAgentActivity.length?(currentLanguage() === 'en' ? `Pending approvals: ${pendingAgentActivity.length}` : `${pendingAgentActivity.length} 项待授权`):unreadNotifications.length ? (currentLanguage() === 'en' ? `Unread: ${unreadNotifications.length}` : `${unreadNotifications.length} 条未读`) : localText("Mark all as read", "全部已读")}</span><button type="button" aria-label={localText("Close notifications", "关闭通知")} className="grid min-h-11 min-w-11 place-items-center rounded-lg text-muted-foreground hover:bg-accent" onClick={() => setNotificationOpen(false)}><X className="size-4" /></button></div>
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 pb-1">
      <button type="button" disabled={clearingNotifications || !notifications.some(item => item.read_at)} className="min-h-11 text-xs text-muted-foreground hover:text-foreground disabled:opacity-40" onClick={() => void clearNotifications('read')}>{localText("Clear read", "清除已读")}</button>
      <button type="button" disabled={clearingNotifications || !notifications.length} className="ml-auto min-h-11 text-xs text-muted-foreground hover:text-destructive disabled:opacity-40" onClick={() => void clearNotifications('all')}>{localText("Clear all", "全部清除")}</button>
      {clearingNotifications && <LoaderCircle aria-label={localText("Clearing notifications", "正在清除通知")} className="size-3.5 animate-spin text-muted-foreground" />}
    </div>
    {notificationClearError && <p role="alert" className="shrink-0 px-2 py-1 text-xs text-destructive">{localText("Could not clear notifications: ", "清除通知失败：")}{notificationClearError}</p>}
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{agentActivity.length>0&&<section aria-label={localText("Agent activity", "智能体工作状态")} className="mb-2 border-b border-border pb-2"><p className="px-2 py-1 text-[10px] text-muted-foreground">{new Set(agentActivity.map(item=>item.agentId)).size} {localText("agents working ·", "个智能体工作中 ·")} {pendingAgentActivity.length} {localText("awaiting approval", "项等待授权")}</p>{agentActivity.map(item=><button key={item.id} type="button" className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-accent" onClick={()=>void openAgentActivity(item)}><Bot className="size-4 shrink-0 text-primary" /><span className="min-w-0 flex-1"><strong className="block truncate text-xs font-medium">{item.name}</strong><span className="block truncate text-[11px] text-muted-foreground">{item.approvals[0]?.summary||subjects.find(subject=>subject.id===item.subjectId)?.name||localText("Working on task", "正在处理任务")}</span></span><span className="shrink-0 text-[10px] text-primary">{item.state==='approval'?localText("Review permissions", "去授权"):localText("Working", "工作中")}</span></button>)}</section>}{orderedNotifications.length ? orderedNotifications.map((item) => <div key={item.id} data-testid="notification-item" className={cn('flex items-start rounded-lg', !item.read_at && 'bg-primary/5')}><button type="button" disabled={clearingNotifications} className="flex min-w-0 flex-1 flex-col gap-1 rounded-lg px-2 py-2 text-left hover:bg-accent" onClick={() => void (async () => {
      try {
        if (!item.read_at) {
          const updated = await api.markNotificationRead(item.id)
          setNotifications((current) => current.map((entry) => entry.id === item.id ? updated : entry))
        }
        setNotificationOpen(false)
        if (item.source_type === 'room' || item.source_type === 'direct') {
          setShellView('messages')
          setActiveId(`${item.source_type === 'room' ? 'room' : 'human'}:${item.source_id}`)
          setMobileListOpen(false)
        }
        if((item.source_type==='task'||item.source_type==='work_item'||item.source_type==='change_set')&&typeof item.metadata?.room_id==='string'&&typeof item.metadata?.work_item_id==='string'){
          const roomId=item.metadata.room_id,workId=item.metadata.work_item_id
          setWorkDetailRequest({roomId,workId,tab:item.source_type==='change_set'?'results':item.kind==='work_item_message'?'discussion':'progress',key:item.id+':'+Date.now()})
          setSelectedRoomWorkIds(current=>({...current,[roomId]:workId}))
          setShellView('messages');setActiveId('room:'+roomId);setMobileListOpen(false)
          setWorkbenchPage('progress');setWorkbenchFocusOnOpen(true)
          setWorkbenchSubjectId('room:'+roomId)
        }
        await loadSubjects()
      } catch (reason) { setError(errorText(reason)) }
    })()}><span className="flex items-center justify-between gap-2"><span className="min-w-0 truncate text-xs font-medium">{item.title}</span>{!item.read_at && <span aria-label={localText("Unread", "未读")} className="size-1.5 shrink-0 rounded-full bg-destructive" />}</span><span className="line-clamp-2 text-[11px] text-muted-foreground">{item.body}</span></button><button type="button" aria-label={(currentLanguage() === 'en' ? `Clear notification: ${item.title}` : `清除通知：${item.title}`)} title={localText("Clear notifications", "清除通知")} disabled={clearingNotifications} className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-destructive disabled:opacity-40" onClick={() => void clearNotifications({ id: item.id })}><X className="size-3.5" /></button></div>) : !agentActivity.length ? <p className="px-2 py-4 text-center text-xs text-muted-foreground">{localText("No notifications", "暂无通知")}</p> : null}</div>
  </PopoverContent>
</Popover>

  // Both lists keep their identity until an input changes. A transcript row is reused only
  // while everything it reads is the same object.
  const conversationAgents = useMemo(() => [...new Map([...(groupAgentSubjects[active?.room?.id || ''] || noSubjects), ...subjects.filter(subject => subject.agent)].map(subject => [subject.id, subject])).values()], [groupAgentSubjects[active?.room?.id || ''], subjects])
  const historySessions = detail.sessions.map(session => session.title || session.id !== detail.activeSession?.id ? session : {
    ...session, title: conversationTitle(detail.historyLead || detail.messages.find(message => message.mine && message.text)?.text || privateControl.view?.task?.message || ''),
  })
  const renderHistorySession=(session:AgentSession,previous=false)=><SessionRow key={session.id} session={session} current={session.id === detail.activeSession?.id}
    readOnly={session.id===activeSessionId?!!otherRuntime:!!otherChatRuntime(nativeAgent?.nativeRuntimeConnectionId,session.native_connection_id,
      !!session.has_managed_history||previous&&!!session.title)} busy={activeStreaming||!!pendingNative||!!nativeActivity.active}
    onOpen={() => void openSession(session)} onRename={title => renameSession(session, title)} onDelete={() => deleteSession(session)} />
  const conversationPeople = useMemo(() => [...new Map([...(active?.member ? [active.member] : []), ...detail.members, ...contacts, ...organizationMembers].map(person => [person.user_id, { id: person.user_id, name: person.username, avatarDataUrl: person.avatar_data_url }])).values()], [active?.member, detail.members, contacts, organizationMembers])

  const roomOrganizations = [...new Map(organizationMembers.filter(m => m.organization_name && m.organization_id).map(m => [m.organization_id!, m.organization_name!])).entries()]
  const newRoomDialog = newRoomOpen && <Dialog open onOpenChange={(open) => { if (!open && !creatingRoom) setNewRoomOpen(false) }}>
      <DialogContent className="flex max-h-[calc(100vh-48px)] max-w-[430px] flex-col gap-4 overflow-y-auto" onOpenAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader><DialogTitle>{tr('createRoom')}</DialogTitle><DialogDescription>{tr('roomHelp')}</DialogDescription></DialogHeader>
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5"><Label htmlFor="new-room-name">{tr('roomName')}</Label><Input id="new-room-name" autoFocus value={newRoom.name} onChange={(event) => setNewRoom((current) => ({ ...current, name: event.target.value }))} placeholder={tr('roomExample')} /></div>
          {!!roomOrganizations.length && !newRoom.userIds.length && <label className="grid gap-1 text-xs">{tr('roomScope')}<NativeSelect value={newRoom.organization} onChange={event => setNewRoom(current => ({ ...current, organization: event.target.value }))}><option value="">{tr('roomAuto')}</option>{roomOrganizations.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</NativeSelect></label>}
          <div className="flex flex-col gap-1.5"><strong className="text-[11px] font-medium text-muted-foreground">{tr('invitePeople')}</strong><div className="grid grid-cols-2 gap-1.5">{contacts.filter(member => (!newRoom.organization || member.organization_id === newRoom.organization) && (!newRoom.userIds.length || directoryEntry(newRoom.userIds[0]).organization === directoryEntry(member.user_id).organization)).map((member) => <label key={member.user_id} className="flex h-[34px] items-center gap-2 rounded-lg border border-border bg-secondary px-2.5 text-xs"><Checkbox checked={newRoom.userIds.includes(member.user_id)} onCheckedChange={() => setNewRoom((current) => ({ ...current, userIds: current.userIds.includes(member.user_id) ? current.userIds.filter((id) => id !== member.user_id) : [...current.userIds, member.user_id] }))} /><span className="truncate">{member.username}{member.organization_name && ' · ' + member.organization_name}</span></label>)}</div></div>
          <div className="flex flex-col gap-1.5"><strong className="text-[11px] font-medium text-muted-foreground">{tr('inviteAgents')}</strong><div className="grid grid-cols-2 gap-1.5">{subjects.filter((subject) => subject.agent).map((subject) => <label key={subject.agent!.id} className="flex h-[34px] items-center gap-2 rounded-lg border border-border bg-secondary px-2.5 text-xs"><Checkbox checked={newRoom.agentIds.includes(subject.agent!.id)} onCheckedChange={() => setNewRoom((current) => ({ ...current, agentIds: current.agentIds.includes(subject.agent!.id) ? current.agentIds.filter((id) => id !== subject.agent!.id) : [...current.agentIds, subject.agent!.id] }))} /><span className="truncate">{subject.name}</span></label>)}</div></div>
        </div>
        {!postgresHub && window.synbeatDesktop && <p className="text-xs text-muted-foreground">{tr('roomLocal')}</p>}<DialogFooter className="flex-row gap-2"><Button variant="secondary" onClick={() => setNewRoomOpen(false)}>{tr('cancel')}</Button><Button data-testid="create-room" disabled={!newRoom.name.trim() || creatingRoom} onClick={() => void createRoom()}>{creatingRoom && <LoaderCircle className="spin" />}{tr('createGroup')}</Button></DialogFooter>
      </DialogContent>
    </Dialog>

  // Draft chats have no session ID yet. Do not carry a file preview into another project.
  // The same message objects for the same transcript, and the list of what a transcript row
  // reads besides its message. A row that reads nothing new is used again as it is.
  const transcriptRows = useMemo(() => active?.agent ? mergeSteeredTurns(conversationMessages.map(message=>message.mine?{...message,avatarDataUrl:identity.avatar_data_url,avatarId:identity.user_id}:message)) : conversationMessages,
    [conversationMessages, active?.agent, identity.avatar_data_url, identity.user_id])
  const transcriptReads = [active, identity, subjects, highlightedId, openRoomExecutions, conversationAgents, conversationPeople, mentionNames, roomSteers,
    detail.workspaceId, detail.activeSession?.id, tr, nativeActivity.items.length ? nativeActivity.items : undefined]
  // An Agent chat mounts its newest rows first; the others are already in memory and mount when
  // the reader comes near the top. The first mounted row is remembered per chat, so a reading
  // place survives switching away and back.
  const transcriptScope = JSON.stringify([active?.id, detail.activeSession?.id])
  const [transcriptWindows, setTranscriptWindows] = useState(() => new Map<string, string>())
  const rememberedFirst = active?.agent ? transcriptWindows.get(transcriptScope) : undefined
  const mountedFrom = !active?.agent ? 0 : rememberedFirst === undefined
    ? Math.max(0, transcriptRows.length - TRANSCRIPT_WINDOW)
    : Math.max(0, transcriptRows.findIndex(message => message.id === rememberedFirst))
  const hiddenAbove = mountedFrom > 0
  const mountedRows = hiddenAbove ? transcriptRows.slice(mountedFrom) : transcriptRows
  const mountTranscriptFrom = (from: number) => setTranscriptWindows(windows => {
    const next = new Map(windows)
    next.delete(transcriptScope)
    next.set(transcriptScope, transcriptRows[from].id)
    if (next.size > TRANSCRIPT_CHAT_MEMORY) next.delete(next.keys().next().value!)
    return next
  })
  const revealSentinel = useRef<HTMLDivElement>(null)
  const revealEarlier = useRef(() => {})
  revealEarlier.current = () => { if (mountedFrom > 0) mountTranscriptFrom(Math.max(0, mountedFrom - TRANSCRIPT_WINDOW)) }
  const pendingJump = useRef('')
  jumpIntoTranscript.current = target => {
    const at = transcriptRows.findIndex(message => message.id === target)
    if (at < mountedFrom) { pendingJump.current = target; mountTranscriptFrom(Math.max(0, at - TRANSCRIPT_WINDOW)); return true }
    return false
  }
  useEffect(() => {
    const sentinel = revealSentinel.current, viewport = scrollRef.current
    if (!hiddenAbove || !sentinel || !viewport || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) revealEarlier.current() },
      { root: viewport, rootMargin: `${TRANSCRIPT_REVEAL_SCREENS * 100}% 0px 0px 0%` })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hiddenAbove])
  // New rows extend the window while the reader follows the end. Once they read higher up, the
  // first mounted row stays where it is so nothing moves under them.
  useEffect(() => {
    if (active?.agent && awayFromBottom && rememberedFirst === undefined && hiddenAbove) mountTranscriptFrom(mountedFrom)
  }, [awayFromBottom])
  // The reading place is restored first. After it, keep revealing while the top is still this
  // close, so a short batch, or mounted rows shorter than the viewport, never leaves a dead end.
  useLayoutEffect(preserveReadingPosition, [preserveReadingPosition, imported, roomConversationRows, detail.roomHasOlder, detail.directHasOlder, liveCloudTask?.id,nativeActivity.items.at(-1)?.task.id,nativeActivity.items.at(-1)?.content.outputText, mountedFrom])
  useLayoutEffect(() => {
    const viewport = scrollRef.current
    if (hiddenAbove && viewport && viewport.scrollTop <= viewport.clientHeight * TRANSCRIPT_REVEAL_SCREENS) revealEarlier.current()
  }, [hiddenAbove, mountedFrom])
  useLayoutEffect(() => {
    const target = pendingJump.current
    if (!target || !scrollToMessage(target)) return
    pendingJump.current = ''
    setHighlightedId(target)
    setTimeout(() => setHighlightedId(current => current === target ? '' : current), 1800)
  }, [mountedFrom])
  const returnChat=otherRuntime&&nativeAgent?returnToNativeChat(historySessions,nativeAgent.nativeRuntimeConnectionId,
    priorNativeChat.current?.agent===nativeAgent.id?priorNativeChat.current.session:undefined):undefined
  const projectScope=nativeDirectory.fileProject?.id??(nativeDirectory.grant?.workspace_id.startsWith('native-project:')?nativeTarget:undefined)
  return <SidePanelProvider scope={JSON.stringify([active?.id,detail.activeSession?.id,projectScope])} request={panelRequest} onReveal={() => { setDrawerOpen(true); closeWorkbench() }}><div data-workbench-shell={workbenchOpen} data-mobile-list={mobileListOpen || !active} data-mobile-conversation={shellView === 'messages' && !mobileListOpen && Boolean(active)} className="app-shell relative flex h-full w-full min-w-0 overflow-hidden"><div className="mac-window-titlebar" aria-hidden="true"><span>{localText("SynBeat", "即应 SynBeat")}</span></div><NetworkStatus />{newRoomDialog}<RoomJoinDialog open={roomJoinOpen} onOpenChange={setRoomJoinOpen} onJoined={async roomId => { await loadSubjects(); setActiveId('room:' + roomId); setShellView('messages'); setMobileListOpen(false); setDrawerOpen(true); setDrawerTab('details') }} />
<aside className="app-rail flex w-[52px] shrink-0 flex-col items-center border-r border-border bg-sidebar py-2.5"><div className="brand-mark relative mb-5 size-[34px]"><img src="./icons/synbeat-mark.png" alt="SynBeat" className="size-full" /><i className="absolute -right-px -bottom-px size-[9px] rounded-full border-2 border-sidebar bg-[#3bc48b]" /></div><nav aria-label={tr('navigation')} className="flex flex-col items-center gap-1.5"><RailButton icon={<span className="relative"><MessageCircleMore />{totalUnread>0&&<b className="absolute -right-2 -top-2 grid min-w-3.5 place-items-center rounded-full bg-destructive px-1 text-[9px] leading-[14px] text-white">{totalUnread>99?'99+':totalUnread}</b>}</span>} label={tr('messages')} active={shellView === 'messages'} onClick={() => { setShellView('messages'); if (mobile) setMobileListOpen(true) }} /><RailButton icon={<Users />} label={tr('contacts')} active={shellView === 'contacts'} onClick={() => setShellView('contacts')} />{mobile ? <><RailButton icon={<MoreHorizontal />} label={tr('more')} active={['more', 'files', 'connectors', 'market'].includes(shellView)} onClick={() => setShellView('more')} /></> : <><RailButton icon={<FolderOpen />} label={tr('files')} active={shellView === 'files'} onClick={() => setShellView('files')} /><RailButton icon={<Plug />} label={localText('Connectors','连接器')} active={shellView === 'connectors'} onClick={() => setShellView('connectors')} /><RailButton icon={<Store />} label={tr('market')} active={shellView === 'market'} onClick={() => setShellView('market')} /></>}</nav><div className="mt-auto flex flex-col items-center gap-1.5">{!mobile && <>{notificationsPopover}<RailButton icon={<Settings />} label={tr('settings')} active={shellView === 'settings'} onClick={() => setShellView('settings')} /></>}<Popover open={avatarOpen} onOpenChange={open => { if (mobile && open) { setAvatarOpen(false); setNotificationOpen(false); setSettingsSection(null); setShellView('settings') } else setAvatarOpen(open) }}><PopoverTrigger asChild><button type="button" className={cn('mt-1.5 grid size-[31px] cursor-pointer place-items-center rounded-full bg-gradient-to-br from-[#6072e3] to-[#8a6bd7] text-xs font-bold text-white transition-shadow', (avatarOpen || mobile && shellView === 'settings') && 'ring-2 ring-primary/40')} data-rail-account aria-label={tr('account')} aria-current={mobile && shellView === 'settings' ? 'page' : undefined} title={identity.username}>{<img src={identity.avatar_data_url || defaultAvatar('human', identity.user_id)} alt="" className="size-full rounded-full object-cover" />}</button></PopoverTrigger><PopoverContent side="right" align="end" sideOffset={6} className="w-52 p-2"><div className="flex items-center gap-2.5 px-1.5 pt-1 pb-2.5"><span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-gradient-to-br from-[#6072e3] to-[#8a6bd7] text-xs font-bold text-white">{<img src={identity.avatar_data_url || defaultAvatar('human', identity.user_id)} alt="" className="size-full rounded-[10px] object-cover" />}</span><div className="min-w-0"><strong className="block truncate text-xs font-[620]">{identity.username}</strong><small className="block truncate text-[10px] text-muted-foreground">{identity.role === 'admin' ? tr('admin') : tr('user')}</small></div></div><button type="button" className="flex h-[34px] w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground [&_svg]:size-4" onClick={() => { setAvatarOpen(false); setSettingsSection('account'); setShellView('settings') }}><User />{tr('accountSettings')}</button><InstallTeamApp install={installation} /><button type="button" className="hidden max-[760px]:flex h-11 w-full items-center gap-2 rounded-lg px-2 text-xs text-muted-foreground hover:bg-accent [&_svg]:size-4" onClick={() => { setAvatarOpen(false); setShellView('market') }}><Store />{tr('market')}</button><button type="button" className="hidden max-[760px]:flex h-11 w-full items-center gap-2 rounded-lg px-2 text-xs text-muted-foreground hover:bg-accent [&_svg]:size-4" onClick={() => { setAvatarOpen(false); setShellView('settings') }}><Settings />{tr('settings')}</button><button type="button" className="flex h-[34px] w-full items-center gap-2 rounded-lg px-2 text-xs text-muted-foreground hover:bg-accent/60 [&_svg]:size-4" onClick={() => openUsage()}><BarChart3 />{tr('usage')}</button><button type="button" className="flex h-[34px] w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive [&_svg]:size-4" onClick={() => { setAvatarOpen(false); logout() }}><LogOut />{tr('logout')}</button></PopoverContent></Popover></div></aside>{approvalNotices.length>0&&!notificationOpen&&<div className="fixed bottom-16 left-16 z-50 flex w-[min(320px,calc(100vw-80px))] flex-col gap-2" data-approval-reminder role="region" aria-label={localText("Approval reminder", "待授权提醒")} aria-live="polite">{approvalNotices.slice(0,3).map(item=><div key={item.id} className="rounded-xl border border-border bg-card p-3 shadow-float"><div className="flex items-center gap-2"><BadgeCheck className="size-4 shrink-0 text-primary" /><strong className="min-w-0 flex-1 truncate text-xs">{item.name} {localText("Approval required", "需要授权")}</strong><button type="button" aria-label={(currentLanguage() === 'en' ? `Dismiss approval reminder for ${item.name}` : `关闭 ${item.name} 的授权提醒`)} className="text-muted-foreground hover:text-foreground" onClick={()=>setDismissedApprovalNotices(current=>[...current,item.approvals.map(approval=>approval.id).sort().join(',')])}><X className="size-3.5" /></button></div><p className="my-2 line-clamp-2 text-[11px] text-muted-foreground">{item.approvals[0]?.summary}</p><button type="button" className="text-xs font-medium text-primary hover:underline" onClick={()=>void openAgentActivity(item)}>{localText("Review now", "前往处理")}{item.approvals.length>1?(currentLanguage() === 'en' ? ` (${item.approvals.length} items)` : `（${item.approvals.length} 项）`):''}</button></div>)}{approvalNotices.length>3&&<button type="button" className="rounded-lg border border-border bg-card p-2 text-xs shadow-panel" onClick={()=>setNotificationOpen(true)}>{localText("Another ", "还有")} {approvalNotices.length-3} {localText("items, view all", "项，查看全部")}</button>}</div>}
    {shellView === 'contacts' && <PeopleCenter loadStatus={<SubjectLoadStatus errors={subjectLoadErrors} busy={subjectsRefreshing} onRetry={() => void loadSubjects()} />} onCreateRoom={openNewRoom} requestedAction={contactAction} onActionHandled={() => setContactAction(null)} identity={identity} members={organizationMembers} contacts={contacts} agents={subjects.flatMap((subject) => subject.agent ? [subject.agent] : [])} rooms={subjects.flatMap((subject) => subject.room ? [subject.room] : [])} onChanged={loadSubjects} onOpenTeam={(room) => { setActiveId(`room:${room.id}`); setShellView('messages'); setMobileListOpen(false) }} onChatMember={(member) => { setActiveId(`human:${member.user_id}`); setShellView('messages'); setMobileListOpen(false) }} onChatAgent={(agent) => { setActiveId(`agent:${agent.id}`); setShellView('messages'); setMobileListOpen(false) }} />}
    <AgentTeams postgresHub={postgresHub} createRef={messageTeamCreationRef} agents={subjects.flatMap(subject => subject.agent ? [subject.agent] : [])} rooms={[]} onChanged={loadSubjects} onOpen={room => { setActiveId(`room:${room.id}`); setShellView('messages'); setMobileListOpen(false) }} />
    {shellView === 'more' && <main data-testid="mobile-more" className="min-w-0 flex-1 overflow-y-auto bg-detail-canvas"><header className="flex h-[54px] shrink-0 items-center gap-2.5 border-b border-border bg-[var(--chrome-solid)] px-4"><span className="grid size-8 shrink-0 place-items-center rounded-lg bg-secondary text-foreground/80 [&_svg]:size-4"><MoreHorizontal /></span><h1 className="m-0 min-w-0 text-base font-semibold leading-tight">{localText("More", "更多")}</h1></header><nav aria-label={localText("More features", "更多功能")} className="p-4"><InsetGroup>{([{ view: 'files', label: localText("My space", "我的空间"), icon: FolderOpen }, { view: 'connectors', label: localText('Connectors','连接器'), icon: Plug }, { view: 'market', label: localText("Marketplace", "市场"), icon: Store }] as const).map(({ view, label, icon: Icon }) => <button key={view} type="button" className="flex min-h-14 w-full items-center gap-3 px-4 text-left text-sm font-medium transition-colors hover:bg-[var(--row-hover)]" onClick={() => setShellView(view)}><span className="grid size-9 place-items-center rounded-lg bg-secondary text-foreground/80"><Icon className="size-4" /></span><span className="flex-1">{label}</span><ChevronRight className="size-4 text-muted-foreground" /></button>)}</InsetGroup></nav></main>}
    {shellView === 'files' && <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card">{backToMore}<div className="min-h-0 flex-1"><WorkspaceFilesTab key={mySpaceRoot} postgresHub={postgresHub && (!window.synbeatDesktop || fileLocation === 'cloud')} workspaceId={mySpaceRoot} title={localText("My space", "我的空间")} wide fileLocation={window.synbeatDesktop ? { value: fileLocation, onChange: setFileLocation } : undefined} onChanged={() => setWorkspaceFilesRevision((value) => value + 1)} revision={workspaceFilesRevision} /></div></main>}
    {shellView === 'connectors' && <main className="market-shell flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{backToMore}<Connectors focusAgent={permissionsAgentId}/></main>}
    {shellView === 'market' && <main className="market-shell flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{backToMore}<MarketCenter rooms={subjects.flatMap((subject) => subject.room ? [subject.room] : [])} agents={subjects.flatMap(subject => subject.agent ? [subject.agent] : [])} identity={identity} onChanged={loadSubjects} onOpen={id => { setActiveId(id); setShellView('messages'); setMobileListOpen(false) }} /></main>}
    {shellView === 'settings' && <SettingsCenter navigateRun={run=>{
      const subject=subjects.find(s=>run.room_id?s.room?.id===run.room_id:s.agent?.id===run.agent_id&&run.username===identity.username)
      if(!subject)return undefined
      return ()=>{
        if(run.session_id)requestedPrivateSessionRef.current.set(run.agent_id,run.session_id)
        setActiveId(subject.id);setShellView('messages');setMobileListOpen(false)
        if(subject.id===activeIdRef.current)void loadDetail(subject,true)
      }
    }} onArchiveChanged={loadSubjects} devices={<DevicesSettings agents={Object.fromEntries(subjects.flatMap(item => item.agent ? [[item.agent.id, item.agent.name]] : []))} pushedEvents={pushed} onAgent={openAgentPermissions} />} usageAgentId={usageAgentId} mobileActions={mobile ? <InstallTeamApp install={installation} /> : undefined} identity={identity} onIdentityChange={(updated) => { onIdentityChange(updated); if (updated.organization_id === identity.organization_id) void loadSubjects() }} theme={theme} setTheme={setTheme} onLogout={logout} section={settingsSection} setSection={setSettingsSection} />}
    {/* The conversation list and transcript stay mounted while another module is shown: rebuilding
        them on the way back was most of what a switch cost. Everything around them unmounts as before. */}
    <>
    <aside data-conversation-list className={cn("flex min-h-0 w-[320px] shrink-0 flex-col border-r border-border bg-card max-[900px]:w-[285px] app-nav-pane", "conversation-list", !messagesShown && 'hidden')}>
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4 pl-[19px]"><div className="flex items-baseline gap-1.5 text-[19px] tracking-[-0.03em]"><strong className="font-[680]">{language === 'zh-CN' ? '即应' : 'SynBeat'}</strong>{language === 'zh-CN' && <span className="font-[430] text-muted-foreground">SynBeat</span>}</div>{mobile && notificationsPopover}</header>
      <SubjectLoadStatus errors={subjectLoadErrors} busy={subjectsRefreshing} onRetry={() => void loadSubjects()} />
      <div className="flex items-center gap-2 px-3.5 pt-2.5">
        <label className="conversation-search flex h-9 min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-border bg-secondary px-2.5 text-muted-foreground transition-[border-color,box-shadow] focus-within:border-ring/40 focus-within:bg-card focus-within:ring-[3px] focus-within:ring-primary/10 [&_svg]:size-4"><Search /><input className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground" value={query} onChange={(event) => setQuery(event.target.value)} aria-label={tr('searchChat')} placeholder={mobile ? localText('Search chats', '搜索会话') : tr('searchChat')} /></label>
        <ConversationCreateMenu agents={subjects.flatMap(subject => subject.agent ? [subject.agent] : [])} onAddContact={() => { setContactAction('add-contact'); setShellView('contacts'); setMobileListOpen(false) }} onCreateRoom={openNewRoom} onCreateAgent={() => { setContactAction('create-agent'); setShellView('contacts'); setMobileListOpen(false) }} onCreateTeam={() => messageTeamCreationRef.current?.create()} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-[7px] pt-2 pb-2.5">{loading ? <div className="flex h-[180px] flex-col items-center justify-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="spin size-[19px]" /><span>{tr('syncActive')}</span></div> : visibleSubjects.length ? messageGroups.filter((group) => !query.trim() || group.items.length > 0).map((group) => <div key={group.key}><CollapsibleGroupHeader label={group.label} count={group.items.length} expanded={messageGroupsExpanded[group.key]} onToggle={() => setMessageGroupsExpanded((current) => ({ ...current, [group.key]: !current[group.key] }))} />{messageGroupsExpanded[group.key] && <div className="pl-2">{group.items.map(renderSidebarSubject)}</div>}</div>) : <div className="flex h-[180px] flex-col items-center justify-center gap-2 text-xs text-muted-foreground"><Search className="size-[19px]" /><span>{tr('noMatch')}</span></div>}</div>
    </aside>
    <main className={cn('conversation-main relative flex min-w-0 flex-1 flex-col bg-canvas', !messagesShown && 'hidden')}>{active ? <>
      {messageContext && active.room?.id === messageContext.roomId && <RoomMessageContext key={`${messageContext.roomId}:${messageContext.messageId}`} {...messageContext} onClose={() => setMessageContext(null)} />}
      <header className="conversation-toolbar relative z-[4] flex h-[54px] shrink-0 items-center justify-between border-b border-border bg-card/90 px-4 pl-5 backdrop-blur-[14px]"><div className="flex min-w-0 items-center gap-2"><button type="button" data-chat-back aria-label={tr('conversationList')} className="hidden size-8 shrink-0 place-items-center rounded-lg hover:bg-secondary max-[760px]:grid" onClick={() => setMobileListOpen(true)}><ArrowLeft className="size-4" /></button><h1 className="m-0 truncate text-[15px] font-[650] text-foreground">{active.name}</h1><span className="shrink-0 rounded-[5px] border border-border bg-secondary px-1.5 py-0.5 text-[10px] font-[550] text-muted-foreground">{active.room?.conversation_kind === 'agent_team' ? tr('agentTeam') : tr(kindLabel[active.kind])}</span></div><div className="flex shrink-0 items-center gap-1.5"><Popover open={historyOpen} onOpenChange={open => { if (mobile && open && workbenchOpen) closeWorkbench(); setHistoryOpen(open) }}><PopoverTrigger asChild><button type="button" aria-label={tr('historyTitle')} className="flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-input bg-card px-[9px] text-xs text-muted-foreground shadow-[0_1px_2px_rgb(15_23_42/0.025)] transition-colors hover:bg-secondary/70 hover:text-foreground max-[900px]:w-8 max-[900px]:gap-0 max-[900px]:px-0 max-[900px]:text-[0px] [&_svg]:size-3.5 [&_svg:last-child:not(:first-child)]:size-[11px] [&_svg:last-child]:max-[900px]:hidden"><History />{tr('history')}<ChevronDown /></button></PopoverTrigger><PopoverContent side="bottom" align="end" sideOffset={8} className="w-[min(360px,calc(100vw-24px))] p-[7px] max-[760px]:data-[state=closed]:hidden"><div className="flex items-center justify-between px-[7px] pt-[5px] pb-[9px]"><strong className="text-xs font-semibold">{tr('historyTitle')}</strong><button type="button" className="flex cursor-pointer items-center gap-1 bg-transparent text-[11px] text-primary disabled:cursor-default disabled:text-muted-foreground/50 [&_svg]:size-[13px]" onClick={newSession} disabled={!active.agent || activeStreaming||privateControl.active||!!nativeAgent&&(nativeDirectory.restoring||!!pendingNative||!!nativeActivity.active)}><Plus />{tr('startSession')}</button></div>{nativeAgent?.nativeRuntimeConnectionId&&(window.synbeatDesktop||nativeSession&&nativeAgent.nativeRuntimeRevision)
          ?<NativeFolderHistory key={nativeDirectory.key+':'+(nativeDirectory.grant?.id??'')} agent={nativeAgent.id} tool={runtimeName(nativeAgent)} connection={nativeAgent.nativeRuntimeConnectionId}
            folder={nativeDirectory.grant} rememberedGrant={nativeDirectory.rememberedGrant} sessions={historySessions} render={renderHistorySession}
            busy={!!pendingNative||!!nativeActivity.active||detail.loading} restoring={nativeDirectory.restoring}
            cached={nativeDirectory.history} remote={!window.synbeatDesktop&&nativeSession&&nativeAgent.nativeRuntimeRevision?{session:nativeSession,revision:nativeAgent.nativeRuntimeRevision,read:nativeDirectory.readFolders}:undefined}
            browse={browserSelection?openNativeHistory:undefined}/>
          :active.agent && historySessions.length ? historySessions.map(session=>renderHistorySession(session)) : <button type="button" className="flex w-full cursor-pointer items-center justify-between rounded-lg bg-accent p-[9px] text-left text-foreground [&_svg]:size-3.5"><span className="flex items-center gap-[7px]"><MessageCircleMore /><b className="text-xs font-[570]">{active.name}</b></span><small className="text-[10px] text-muted-foreground">{tr('current')}</small></button>}</PopoverContent></Popover>{(active.room || active.agent) && <WorkbenchTrigger buttonRef={workbenchTriggerRef} open={workbenchOpen} status={status} onClick={() => { if (workbenchOpen) closeWorkbench(); else { setHistoryOpen(false); setWorkbenchFocusOnOpen(true); setWorkbenchSubjectId(active.id); setWorkbenchPage(active.room ? 'running' : 'progress'); setWorkbenchExpanded(false) } }} />}<button type="button" ref={detailsTriggerRef} aria-label={tr('details')} aria-expanded={drawerOpen} title={tr('details')} className={cn('grid size-8 shrink-0 place-items-center rounded-lg border [&_svg]:size-4', drawerOpen ? 'border-primary/30 bg-primary/10 text-primary' : 'border-border bg-card text-muted-foreground hover:bg-secondary')} onClick={() => { setHistoryOpen(false); if (mobile && !drawerOpen && workbenchOpen) closeWorkbench(); setDrawerOpen(open => !open) }}>{drawerOpen ? <PanelRightClose /> : <PanelRightOpen />}</button></div></header>
      <div className="conversation-stage relative flex min-h-0 flex-1" data-workbench-pinned={workbenchOpen && workbenchPinned && !workbenchExpanded}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {messagesShown && active.room?.conversation_kind === 'agent_team' && active.room.execution_capabilities?.assistant_delegations?.team!==false && <TeamWorkAssistantBanner key={"team-assistant:"+active.room.id} room={active.room} jobs={roomConversationJobs} selected={teamWorkSelection[active.room.id]} onSelect={link => setTeamWorkSelection(current => ({ ...current, [active.room!.id]: link }))} onReturn={returnToAssistantWork} />}
      {messagesShown && active.agent && detail.activeSession?.work_delegation && <WorkAssistantBanner key={detail.activeSession.id} session={detail.activeSession} running={privateControl.active} onReturn={returnToAssistantWork} />}
      {error && (!detailSyncFailed || error !== detail.loadError) && <button type="button" className="absolute top-[64px] left-1/2 z-[7] flex max-w-[min(520px,calc(100%-32px))] -translate-x-1/2 cursor-pointer items-center gap-3 rounded-[9px] border border-destructive/20 bg-destructive/10 px-3 py-[9px] text-left text-xs text-destructive shadow-panel" onClick={() => setError('')}>{error}<X className="size-3.5" /></button>}
      {detailSyncFailed && <div role="status" data-testid="conversation-sync-status" className="absolute top-3 left-1/2 z-[6] flex max-w-[calc(100%-32px)] -translate-x-1/2 items-center gap-2 rounded-lg border border-border bg-popover px-3 py-1 text-xs text-muted-foreground shadow-panel"><span>{detail.messages.length ? tr('incomplete') : tr('loadFailed')}</span><Button variant="ghost" size="sm" onClick={() => void loadDetail(active, true)}>{tr('tryAgain')}</Button></div>}
       <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto bg-canvas" ref={scrollRef} data-testid="conversation-scroll" style={{ overflowAnchor: 'none' }}>
        <div ref={contentRef} className="flow-root">
        {nativeActivity.more&&<div className="flex justify-center py-3"><Button variant="ghost" size="sm" disabled={nativeActivity.paging} onClick={()=>void nativeActivity.loadOlder()}>{localText('Load earlier messages','加载更早的消息')}</Button></div>}
        {(active.room && detail.roomHasOlder || active.member && detail.directHasOlder || active.agent && detail.subjectId === active.id && detail.activeSession?.agent_id === active.agent.id && detail.historyOlder) && <div className="flex justify-center py-3"><Button variant="ghost" size="sm" disabled={loadingOlder} onClick={() => void loadOlderMessages()}>{loadingOlder ? tr('loading') : tr('older')}</Button></div>}
        {active.room && <div className="sticky top-0 z-[3] mx-auto w-[min(760px,calc(100%-48px))] bg-canvas/95 pt-[13px] pb-1 backdrop-blur-[10px] max-[900px]:w-[calc(100%-30px)]"><RoomAnchorBar room={active.room} pinnedMessages={(detail.roomPinned?.map(message => ({id:message.id,author:message.user,text:message.text,pinnedAt:message.pinned_at})) ?? detail.messages).filter((message) => message.pinnedAt && message.id && !message.id.includes(':')).sort((a, b) => String(b.pinnedAt).localeCompare(String(a.pinnedAt))).map((message) => ({ id: message.id as string, user: message.author, text: message.text || '' }))} canManage={['owner','admin','manager'].includes(active.room.my_role || '')} onEditAnnouncement={saveAnnouncement} onUnpin={async (messageId) => { if (active.room) { await api.unpinRoomMessage(active.room.id, messageId); await loadDetail(active, true) } }} onJump={jumpToMessage} /></div>}
        {!otherRuntime&&(nativeDirectory.fileProject||remoteAgent&&nativeDirectory.folderConflict)&&!nativeDirectory.grant&&!nativeDirectory.restoring&&<p role="status" className="mx-auto w-[min(760px,calc(100%-48px))] pt-3 text-xs text-muted-foreground">
          {nativeDirectory.fileProject
            ?localText('You can browse this folder. Choose an environment to continue in a separate chat.','原目录的文件可查看。要继续对话，请选择执行环境打开对应会话或新草稿。')
            :localText('The original folder is no longer authorized. Choose a folder to open a separate chat. This history will stay here.','此会话原有的目录授权已失效。选择目录后会打开对应会话或新草稿，原记录保留。')}
          {' '}<button type="button" className="text-primary" onClick={nativeDirectory.reselect}>{localText('Choose folder again','重新选择目录')}</button>
        </p>}
        {remoteAgent&&!otherRuntime&&nativeActivity.remoteError&&<p role="status" className="mx-auto w-[min(760px,calc(100%-48px))] pt-3 text-xs text-muted-foreground">
          {nativeActivity.retrying ? localText('Reading chat…','正在重新读取会话…') : <>{nativeActivity.remoteError} <button type="button" className="text-primary" onClick={nativeActivity.retry}>{localText('Retry','重试')}</button></>}</p>}
        {conversationReadOnly && !otherRuntime && <p role="status" data-testid="conversation-execution-location" className="mx-auto w-[min(760px,calc(100%-48px))] pt-3 text-xs text-muted-foreground">{window.synbeatDesktop ? tr('cloudView') : tr('localView')}</p>}
        {active.agent && !active.agent.nativeRuntimeConnectionId && privateControl.eligible && privateControl.view?.cloud_config_overridden && (() => {
          const pinned = privateControl.view!.cloud_config
          const currentAgentProvider = privateControl.view!.agent_model?.provider_id ?? active.agent!.llmProvider ?? ''
          const currentAgentModel = privateControl.view!.agent_model?.model ?? active.agent!.llmModel ?? ''
          if (!pinned || (pinned.provider_id === currentAgentProvider && pinned.model === currentAgentModel)) return null
          return <div role="status" data-testid="session-model-override-banner" className="mx-auto mt-3 flex w-[min(760px,calc(100%-48px))] flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.06] px-3.5 py-2.5 text-xs text-amber-800 dark:border-amber-400/20 dark:bg-amber-400/[0.06] dark:text-amber-300">
            <span className="min-w-0 flex-1">{tr('pinnedModel', {model: pinned.model, current: currentAgentModel ? (language === 'en' ? ' “' + currentAgentModel + '”' : '「' + currentAgentModel + '」') : ''})}</span>
            <span className="flex shrink-0 items-center gap-1.5">
              {currentAgentProvider && currentAgentModel && <Button type="button" size="sm" variant="outline" disabled={privateControl.busy || privateControl.active} onClick={() => void privateControl.followAgentModel().catch(() => undefined)}>{tr('switchModel')}</Button>}
              <Button type="button" size="sm" variant="ghost" disabled={privateControl.busy} onClick={() => privateControl.setEnvironmentOpen(true)}>{tr('changeEnvironment')}</Button>
            </span>
          </div>
        })()}
        <div className="conversation-transcript mx-auto">
        {hiddenAbove && <div ref={revealSentinel} aria-hidden="true" data-transcript-earlier="" className="h-px" />}
          {!detail.loading&&historySelection&&hasNativeHistory&&
            (transcript.view?.status==='loading'&&nativeDirectory.historyMode?<p role="status" className="my-3 text-center text-xs text-muted-foreground">{localText('Loading local history…','正在读取本机历史…')}</p>
            :transcript.view?.status==='consent'||transcript.view?.status==='failed'?<button type="button" onClick={transcript.show} className="mx-auto my-3 block rounded-lg px-3 py-2 text-xs text-primary hover:bg-secondary">
              {transcript.view.status==='consent'?localText('Show local history','显示本机历史'):<>{transcript.view.error} {localText('Retry','重试')}</>}</button>:null)}
          {detail.loading||(!mountedRows.length&&!otherRuntime&&nativeActivity.awaitingRemotePage&&!nativeActivity.remoteError) ? <div className="flex min-h-[240px] items-center justify-center gap-2 text-[13px] text-muted-foreground"><LoaderCircle className="spin size-[17px]" />{tr('loadingChat')}</div> : mountedRows.length ? mountedRows.map((message) => transcriptRow(message, transcriptReads, () => {
            if (message.notice) {
              const member = subjects.find(subject => subject.id === message.noticeMemberId)
              const nameRange = member && message.text?.match(/「([^」]+)」/)
              const nameStart = nameRange?.index === undefined ? -1 : nameRange.index + 1
              const workId = message.noticeWorkId
              return <div key={message.id} data-message-id={message.id} className="my-4 text-center text-[11px] leading-5 text-muted-foreground">
                {member && nameRange && nameStart >= 0 ? <>
                  {message.text?.slice(0, nameStart)}
                  <button type="button" className="text-primary hover:underline" onClick={() => { setActiveId(member.id); setShellView('messages'); setMobileListOpen(false) }}>{nameRange[1]}</button>
                  {message.text?.slice(nameStart + nameRange[1].length)}
                </> : message.text}
                {workId && active.room?.work_items.some(work => work.id === workId) && <button type="button" className="ml-2 text-primary hover:underline" onClick={() => {
                  setSelectedRoomWorkIds(current => ({ ...current, [active.room!.id]: workId }))
                  setWorkbenchPage('progress')
                  setWorkbenchFocusOnOpen(true)
                  setWorkbenchSubjectId(active.id)
                }}>{tr('viewWork')}</button>}
              </div>
            }
            const hasActions = Boolean(active.room && (message.text || message.attachments?.length) && !message.activity)
            const agentMessage = Boolean(message.markdown || message.agentJob || message.execution || message.running || (active.agent && !message.mine && message.author === active.name))
            const roomAgent = agentMessage ? findAvatarParticipant(conversationAgents, message.avatarId || active.agent?.id, message.author) : undefined
            const colleague = agentMessage ? undefined : findAvatarParticipant(conversationPeople, message.avatarId, message.author)
            const avatarId = message.mine ? identity.user_id : roomAgent?.agent?.id || colleague?.id || message.avatarId || message.author
            const avatarDataUrl = message.mine ? identity.avatar_data_url : roomAgent ? roomAgent.avatarDataUrl : colleague ? colleague.avatarDataUrl : message.avatarDataUrl
            const canPin = Boolean(active.room && ['owner','admin','manager'].includes(active.room.my_role || '') && !message.id.includes(':'))
            const canRelay = Boolean(active.room && message.text && !message.relay && !message.suggestion && message.id && !message.id.includes(':'))
            return <article
              data-message-id={message.id}
              data-run-id={message.runId}
              data-message-role={message.mine?"user":"assistant"}
              data-testid={message.id.startsWith("cloud-reply:") ? "private-live-reply" : undefined}
              style={active.agent&&message.blocks?{containerType:'inline-size'}:undefined}
              className={cn('group/msg my-3 flex min-w-0 max-w-full items-start gap-2.5 rounded-lg transition-shadow', message.mine && 'flex-row-reverse', highlightedId === message.id && 'ring-2 ring-primary/40')}
              key={message.id}
              onContextMenu={(event) => {
                if (!hasActions) return
                event.preventDefault()
                event.currentTarget.querySelector<HTMLButtonElement>('[data-message-menu-trigger]')?.click()
              }}
            >
              {message.system ? <span aria-label={tr('systemMessage')} title={tr('systemAuthor')} className="grid size-[37px] shrink-0 place-items-center rounded-[10px] bg-primary/10 text-primary ring-1 ring-primary/15 [&_svg]:size-[18px]"><Megaphone /></span> : <Avatar small subject={{ id: avatarId, kind: agentMessage ? 'agent' : 'human', avatar: message.avatar, accent: message.accent, avatarDataUrl }} />}
              <div className={cn('message-column relative flex min-w-0 flex-col', !message.mine && agentMessage ? 'w-full' : 'w-fit', message.mine ? 'items-end' : 'items-start')}>
                <div className={cn('mb-1 flex max-w-full min-w-0 items-baseline gap-2 [overflow-wrap:anywhere]', message.mine && 'flex-row-reverse')}>
                  <strong className="text-[11px] font-[560] text-muted-foreground">{message.author}{active.room && agentMessage && !message.mine && <AgentOwner owner={roomAgent?.agent?.createdBy} />}</strong>
                </div>
                {!message.mine && message.connectionStatus && <p role="status" className="mb-1 text-xs text-muted-foreground">{deliveryText(message.connectionStatus)}</p>}
                {message.workTitle && <div className="mb-1.5 flex min-w-0 items-center gap-1.5 text-[10px] text-muted-foreground"><BriefcaseBusiness className="size-3 shrink-0" /><span className="truncate" title={message.workTitle}>{message.workTitle}</span></div>}
                {message.execution && !message.blocks && <RoomExecutionProcess execution={message.execution} open={Boolean(openRoomExecutions[`${active.id}:${message.execution.id}`])} onOpenChange={open => { const key = `${active.id}:${message.execution!.id}`; setOpenRoomExecutions(current => Boolean(current[key]) === open ? current : { ...current, [key]: open }) }} onRefresh={() => { const current = activeRef.current; if (current?.room) void loadDetailRef.current(current, true) }} />}
                {message.relay ? <RelayCard relay={message.relay} /> : message.suggestion ? <RelaySuggestionCard suggestion={message.suggestion} onRelay={(prefill) => openRelayDialogRef.current(prefill)} /> : message.agentJob ? <AgentJobCard job={message.agentJob} /> : <AgentMessageBody message={message} mentionNames={mentionNames} onRetry={(item: UiMessage) => retryRef.current(item)} autoExpand={Boolean(active.agent || active.room?.conversation_kind === 'agent_team')} />}
                {message.id.startsWith('cli-reply:')&&message.runId&&nativeActivityRef.current.controls(message.runId)}
                {message.replyTo && <button type="button" disabled={message.replyTo === 'missing'} className={cn('mt-1 flex max-w-full items-baseline gap-1.5 self-start rounded-[8px] border-l-2 border-primary/40 bg-secondary/70 px-2 py-1 text-left text-xs text-muted-foreground transition-colors enabled:hover:bg-secondary', message.mine && 'self-end')} onClick={() => { const target = message.replyTo; if (target && target !== 'missing') jumpToMessageRef.current(target.id) }}>{message.replyTo === 'missing' ? <span className="line-clamp-1">{tr('missingOriginal')}</span> : <><b className="max-w-[42%] truncate font-[600] text-muted-foreground">{message.replyTo.author}</b><span className="line-clamp-1 flex-1">{message.replyTo.text.replace(/\s+/g, ' ').slice(0, 60)}</span></>}</button>}


                {message.attachments?.length && (message.attachmentWorkspaceId || detail.workspaceId) ? <div><MessageAttachments sessionId={detail.activeSession?.id} workspaceId={message.attachmentWorkspaceId || detail.workspaceId!} items={message.attachments} />{!message.attachments.some(file=>file.workspace_id === 'direct-attachment') && <button type="button" className="mt-1 text-[11px] text-muted-foreground hover:text-foreground hover:underline" onClick={() => { setDrawerTab('files'); setDrawerOpen(true); closeWorkbench() }}>{tr('conversationFiles')}</button>}</div> : null}
                {message.mine && (message.connectionStatus || steerDeliveryLabel(message.delivery,roomSteers?.get(message.id))) && <p role="status" className="mt-1 text-[10px] text-muted-foreground">{deliveryText(message.connectionStatus || steerDeliveryLabel(message.delivery,roomSteers?.get(message.id)))}</p>}
                {message.activity && <ActivityCard activity={message.activity} unavailable={Boolean(active.room && message.activity.workItemId && !active.room.work_items.some(work => work.id === message.activity!.workItemId))} onOpen={() => { if (active.room && message.activity?.target === 'work') setSelectedRoomWorkIds((current) => ({ ...current, [active.room!.id]: message.activity?.workItemId || null })); if (message.activity?.target === 'files') { setDrawerTab('files'); setDrawerOpen(true) } else { setWorkbenchPage('progress'); setWorkbenchFocusOnOpen(true); setWorkbenchSubjectId(active.id) } }} />}
                <div data-testid="message-footer" className="message-footer mt-1 flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-muted-foreground">
                  <time className="text-[10px] text-muted-foreground">{message.time}</time>
                  {hasActions && <MessageActions
                    mine={Boolean(message.mine)}
                    pinned={Boolean(message.pinnedAt)}
                    onReply={() => { setReplyTo({ id: message.id, author: message.author, text: message.text || message.attachments?.map(file => file.name).join('、') || '' }); composerRef.current?.focus() }}
                    onPin={canPin ? () => void togglePinnedRef.current(message) : undefined}
                    onRelay={canRelay ? () => openRelayDialogRef.current({ sourceMessageId: message.id, content: (message.text || '').slice(0, 2000) }) : undefined}
                    onWork={() => openMessageAsWorkRef.current(message)}
                  />}
                  {!message.mine && (message.runId || message.execution?.jobs.at(-1)?.run_id) && <RunUsage inline runId={message.runId || message.execution?.jobs.at(-1)?.run_id} running={message.running || message.execution?.live} />}
                  {message.execution && <AgentJobCard footerOnly job={message.execution.jobs.at(-1)!} onChanged={() => { const current = activeRef.current; if (current?.room) void loadDetailRef.current(current, true) }} />}
                  {message.failure && message.runId && message.retryable !== false && <button type="button" className="flex items-center gap-1 hover:text-foreground" onClick={() => retryRef.current(message)}><RotateCcw className="size-3" />{tr('tryAgain')}</button>}
                </div>
              </div>
            </article>
          })) : nativeAgent&&!otherRuntime&&(nativeDirectory.historyMode&&historySelection||nativeActivity.awaitingRemotePage) ? null : active.agent ? <AgentConversationWelcome key={active.id + ':' + (detail.activeSession?.id || 'new')} agent={active.agent} onModelChanged={async () => { await loadSubjects(); if (active) await loadDetail(active, true); await privateControl.refreshEnvironment() }} providerId={privateControl.view?.cloud_config?.provider_id || active.agent.llmProvider} model={privateControl.view?.cloud_config?.model || active.agent.llmModel || tr('noModel')} environment={nativeAgent ? runtimeName(nativeAgent)+' · '+(nativeDirectory.grant?.workspace_name||localText('Select a folder','选择工作目录')) : privateControl.eligible ? [privateControl.folderIssue?.name,environmentStatus(privateControl.view, privateControl.localEnvironment, privateControl.unavailable, privateControl.folderIssue).label].filter(Boolean).join(' · ') : window.synbeatDesktop ? tr('localRun') : tr('configuredRun')} onChoose={prompt => { writeComposerDraft(composerKey, prompt); requestAnimationFrame(() => composerRef.current?.focus()) }} /> : <div className="flex min-h-[280px] flex-1 flex-col items-center justify-center text-center text-muted-foreground"><MessageCircleMore className="size-7" /><h2 className="mt-3 mb-[5px] text-sm text-foreground">{tr('startChat')}</h2><p className="m-0 max-w-[360px] text-xs leading-[1.55]">{active.kind === 'human' ? tr('firstMessage') : tr('firstPrompt')}</p></div>}
        {window.synbeatDesktop&&nativeAgent&&historySelection&&!otherRuntime&&!reconnectChat&&!writer.locked&&(nativeDirectory.historyMode||nativeActivity.items.length>0)&&
          <NativeHandoff key={nativeDirectory.key+':'+historySelection.workspaceGrantId} selection={historySelection}
            claude={nativeAgent.nativeHarness==='claude-code'} busy={!!nativeActivity.active||!!pendingNative||detail.loading}
            pendingFork={nativeDirectory.historyMode==='fork'&&!nativeActivity.items.length}/>}
        {active.agent&&!nativeAgent&&<PrivateExecutionControl control={privateControl} inlineReply={Boolean(liveCloudTask)} inHistory={privateTaskInHistory} />}
        </div>
      </div>
      </div>
      <ComposerDraft composerKey={composerKey} mentionable={mentionable} inRoom={Boolean(active?.room)} pickedMembers={pickedMembers} composerRef={composerRef} closeRef={closeMentions}
        resizeKey={JSON.stringify([shellView, approval?.id, roomApproval?.id])} awayFromBottom={awayFromBottom} scrollToBottom={scrollToBottom}>
      {({ draft, mentionIndex, composingMention, mentionsOpen, showMentions, mentionCandidates, updateDraft, openMentions, insertMention, focusComposer, setMentionIndex, setMentionCaret, setMentionsOpen, setComposingMention }) => {
        const stopInComposer = !!nativeActivity.active || (agentRunActive && !draft.trim())
        return <>
      <footer className={cn("conversation-footer relative shrink-0 bg-canvas/95 px-5 pt-[11px] pb-[var(--composer-bottom-gap)]",composerApproval&&"z-20")}>
        {awayFromBottom && <button type="button" aria-label={tr('jumpLatest')} title={tr('jumpLatest')} onClick={scrollToBottom} className="absolute bottom-[calc(100%+12px)] left-1/2 z-[7] grid size-9 -translate-x-1/2 place-items-center rounded-full border border-border bg-card text-muted-foreground shadow-panel transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><ArrowDown className="size-[18px]" /></button>}
        <div className="chat-composer relative mx-auto w-[min(760px,100%)] rounded-[13px] border border-input bg-card px-2.5 pt-[9px] pb-[7px] shadow-[0_8px_28px_-17px_rgb(15_23_42/0.34)] transition-[border-color,box-shadow] focus-within:border-ring/40 focus-within:ring-[3px] focus-within:ring-primary/10">
          {approvalPanel || (writer.locked&&!detail.loading&&!pendingNative?<div data-testid="codex-writer-locked" className="flex flex-wrap items-center gap-2 px-1 py-1.5">
            <p role="status" className="min-w-[170px] flex-1 text-xs leading-relaxed text-muted-foreground">
              {localText('Another Codex client still has this chat open, even if it is idle. Close it there to continue here. Your draft is saved.','其他 Codex 客户端仍打开着此会话，空闲时也可能占用。关闭后会自动恢复输入，草稿已保留。')}
            </p>
            <button type="button" className="rounded-lg px-2 py-2 text-xs hover:bg-secondary disabled:opacity-60" disabled={writer.checking||branching} onClick={writer.recheck}>
              {writer.checking?localText('Checking…','正在检查…'):localText('Check again','重新检查')}
            </button>
            {writer.canFork&&<button type="button" disabled={branching} onClick={()=>void forkCurrentChat()} className="rounded-lg bg-secondary px-3 py-2 text-xs font-medium hover:bg-accent disabled:opacity-50">
              {branching?localText('Creating…','正在创建…'):localText('Continue in a branch','创建分支继续')}
            </button>}
          </div>:reconnectChat&&!detail.loading&&!nativeActivity.active?<div className="flex flex-wrap items-center gap-3 px-1 py-1.5">
            <p role="status" className="min-w-[150px] flex-1 text-xs leading-relaxed text-muted-foreground">
              {window.synbeatDesktop
                ?transcript.view?.error||localText('Confirm the current account to continue this older Codex chat.','确认当前账号后，即可继续这条旧版 Codex 会话。')
                :localText('Open this chat in SynBeat on the connected computer and reconnect it to Codex. Then check again here.','请在连接 Codex 的电脑上打开 SynBeat，进入此会话并重新关联原会话，再回来检查。')}
            </p>
            <button type="button" data-testid="reconnect-codex-history" disabled={transcript.view?.pending||writer.checking} onClick={transcriptReconnect?transcript.show:writer.recheck}
              className="shrink-0 rounded-lg bg-secondary px-3 py-2 text-xs font-medium hover:bg-accent disabled:opacity-50">
              {transcript.view?.pending||writer.checking?localText('Checking…','正在核对…'):window.synbeatDesktop?localText('Reconnect original chat','重新关联原会话'):localText('Check again','重新检查')}
            </button>
          </div>:otherRuntime&&active.agent&&!detail.loading?<div data-testid="runtime-history-readonly" className="flex flex-wrap items-center gap-3 px-1 py-1.5">
            <p role="status" className="min-w-[150px] flex-1 text-xs leading-relaxed text-muted-foreground">
              {otherRuntime==='managed'
                ?localText('Read-only. Switch back to a built-in runtime to continue this chat.','此会话只读。切回内置运行方式后可继续对话。')
                :localText('Read-only. To continue, reconnect the original tool on its computer.','此会话只读。切回原电脑上的工具连接后可继续对话。')}
            </p>
            {returnChat&&nativeAgent&&<button type="button" data-testid="return-native-chat" disabled={activeStreaming||!!pendingNative||!!nativeActivity.active||detail.loading}
              onClick={()=>void openSession(returnChat)} className="shrink-0 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground disabled:opacity-50">
              {localText('Return to '+runtimeName(nativeAgent)+' chat','返回 '+runtimeName(nativeAgent)+' 会话')}
            </button>}
            {active.agent&&<button type="button" onClick={newSession} disabled={activeStreaming||!!pendingNative||!!nativeActivity.active||nativeDirectory.restoring}
              className="flex shrink-0 items-center gap-1 rounded-lg bg-secondary px-3 py-2 text-xs font-medium hover:bg-accent disabled:opacity-50">
              <Plus className="size-3.5"/>{nativeAgent?localText('New chat with '+runtimeName(nativeAgent),'用 '+runtimeName(nativeAgent)+' 新建会话'):tr('startSession')}
            </button>}
          </div>:<>
          {showMentions && <div id="room-mentions" role="listbox" aria-label={tr('members')} className="absolute right-0 bottom-[calc(100%+9px)] left-0 z-[8] max-h-[330px] overflow-y-auto rounded-xl border border-border/80 bg-popover p-[7px] text-popover-foreground shadow-float"><div className="flex items-center gap-1.5 px-2 pt-1.5 pb-2 text-[11px] font-medium text-muted-foreground [&_svg]:size-3.5 [&_svg]:text-primary"><AtSign />{tr('mentionPicker')}</div>{mentionCandidates.length ? mentionCandidates.map((subject,index) => <button role="option" id={"room-mention-"+index} aria-selected={index===mentionIndex} tabIndex={-1} type="button" key={subject.id} className="aria-selected:bg-accent flex w-full cursor-pointer items-center gap-2.5 rounded-lg bg-transparent px-2 py-[7px] text-left transition-colors hover:bg-accent/60 focus-visible:bg-accent/60" onMouseDown={event=>event.preventDefault()} onClick={() => insertMention(subject)}><Avatar subject={subject} small /><span className="flex min-w-0 flex-1 flex-col"><strong className="flex min-w-0 items-baseline text-xs font-semibold"><span className="truncate">{subject.name}</span><AgentOwner owner={subject.agent?.createdBy} /></strong><small className="mt-0.5 truncate text-[10px] text-muted-foreground">{subject.kind === 'agent' ? tr('collaborator') : subject.meta}</small></span><b className="rounded-[5px] bg-primary/10 px-1.5 py-[3px] text-[9px] font-semibold text-primary">{subject.kind === 'agent' ? 'Agent' : tr('member')}</b></button>) : <div className="px-2.5 py-[22px] text-center text-[11px] text-muted-foreground">{tr('noMentions')}</div>}</div>}
          {activeQueuedMessages.length > 0 && <div className="absolute right-0 bottom-[calc(100%+9px)] left-0 z-[8] overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-float">
            <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent/50" onClick={() => setQueueCollapsed((collapsed) => !collapsed)} aria-expanded={!queueCollapsed}>
              <span className="grid size-5 place-items-center rounded-md bg-primary/10 text-[10px] font-semibold text-primary">{activeQueuedMessages.length}</span>
              <span className="flex-1 text-[11px] font-semibold">{tr('queued')}</span>
              <span className="text-[10px] text-muted-foreground">{tr('queueHint')}</span>
              <ChevronDown className={cn('size-3.5 text-muted-foreground transition-transform', !queueCollapsed && 'rotate-180')} />
            </button>
            {!queueCollapsed && <div className="max-h-52 overflow-y-auto border-t border-border/70 p-1.5">{activeQueuedMessages.map((message, index) => <div key={message.id} className="group/queue flex items-center gap-1.5 rounded-lg px-2 py-1.5 hover:bg-accent/50">
              <span className="w-4 shrink-0 text-center text-[10px] text-muted-foreground">{index + 1}</span>
              <span className="min-w-0 flex-1 text-[11px]"><span className="block truncate" title={message.text}>{message.text}</span>{message.error && <small className="block text-destructive">{message.error}</small>}</span>
              <button type="button" aria-label={tr('up')} title={tr('up')} className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-25" disabled={index === 0} onClick={() => moveQueuedMessage(message.id, -1)}><ArrowUp className="size-3" /></button>
              <button type="button" aria-label={tr('down')} title={tr('down')} className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-25" disabled={index === activeQueuedMessages.length - 1} onClick={() => moveQueuedMessage(message.id, 1)}><ArrowDown className="size-3" /></button>
              <button type="button" aria-label={tr('editQueued')} title={tr('editQueued')} className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground" disabled={posting && Boolean(message.privateConsentId)} onClick={() => editQueuedMessage(message)}><Pencil className="size-3" /></button>
              <button type="button" className="h-6 rounded-md bg-primary/10 px-2 text-[10px] font-medium text-primary hover:bg-primary/15 disabled:opacity-40" disabled={(message.privateConsentId ? privateControl.view?.task?.state !== 'running' : !activeStreaming || liveRunsRef.current.get(message.agentId)?.sessionId !== message.sessionId) || Boolean(deliveringQueuedId) || Boolean(message.error)} onClick={() => void deliverQueuedNow(message)}>{deliveringQueuedId === message.id ? <LoaderCircle className="spin size-3" /> : tr('sendNow')}</button>
              <button type="button" aria-label={tr('removeQueued')} title={tr('delete')} className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive" onClick={() => setQueuedAgentMessages((current) => current.filter((item) => item.id !== message.id))}><X className="size-3" /></button>
            </div>)}</div>}
          </div>}
          {replyTo && <div data-testid="reply-quote" className="mb-1.5 flex items-center gap-1.5 px-1"><Reply className="size-3 shrink-0 text-primary" /><b className="shrink-0 text-[10px] font-[600] text-muted-foreground">{replyTo.author}</b><span className="min-w-0 flex-1 truncate text-[10px] text-muted-foreground">{replyTo.text.replace(/\s+/g, ' ').slice(0, 80)}</span><button type="button" aria-label={tr('cancelReply')} className="grid size-4 shrink-0 cursor-pointer place-items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" onClick={() => setReplyTo(null)}><X className="size-3" /></button></div>}
          {attachments.length > 0 && <div className="mb-1.5 flex flex-wrap gap-1.5 px-1">{attachments.map((file, index) => <span key={`${file.name}:${index}`} className="flex max-w-[220px] items-center gap-1.5 rounded-md bg-secondary px-2 py-1 text-[10px]"><Paperclip className="size-3 text-primary" /><span className="truncate">{file.name}</span><button type="button" aria-label={tr('removeFile', {name: file.name})} disabled={posting} onClick={() => composerKey && setSubjectAttachments(composerKey, (current) => current.filter((_, itemIndex) => itemIndex !== index))}><X className="size-3" /></button></span>)}</div>}
          <textarea className="block min-h-[48px] w-full resize-none border-0 bg-transparent px-[5px] py-1 text-[13px] leading-normal text-foreground outline-none placeholder:text-muted-foreground" ref={composerRef} value={draft}
            onFocus={remoteAgent&&!otherRuntime&&!nativeActivity.active?nativeDirectory.prepareOnFocus:undefined}
            aria-controls={showMentions?'room-mentions':undefined} aria-activedescendant={showMentions&&mentionCandidates[mentionIndex]?'room-mention-'+mentionIndex:undefined} onCompositionStart={()=>setComposingMention(true)} onCompositionEnd={()=>setComposingMention(false)} onChange={(event) => updateDraft(event.target.value,event.target.selectionStart)} onSelect={event=>{if(mentionsOpen){const caret=event.currentTarget.selectionStart;setMentionCaret(caret);if(!mentionAt(draft,caret))setMentionsOpen(false)}}} onKeyDown={(event) => {
            if(event.nativeEvent.isComposing||composingMention||event.nativeEvent.keyCode===229) return
            if(event.key==='Escape'&&showMentions){event.preventDefault();event.stopPropagation();setMentionsOpen(false);return}
            if(showMentions&&mentionCandidates.length&&!event.shiftKey&&!event.ctrlKey&&!event.metaKey&&!event.altKey){
              const count=mentionCandidates.length
              if(event.key==='ArrowDown'||event.key==='ArrowUp'){
                event.preventDefault()
                setMentionIndex((mentionIndex+(event.key==='ArrowDown'?1:count-1))%count)
                return
              }
              if(event.key==='Enter'&&mentionCandidates[mentionIndex]){
                event.preventDefault()
                insertMention(mentionCandidates[mentionIndex])
                return
              }
            }
            if(active.room&&event.key==='Backspace'&&event.currentTarget.selectionStart===event.currentTarget.selectionEnd){
              const removal=removePickedMention(draft,event.currentTarget.selectionStart,pickedMembers.current.get(composerKey)??[])
              if(removal){event.preventDefault();updateDraft(removal.value,removal.caret);focusComposer(removal.value,removal.caret);return}
            }
            if (event.key === 'Enter' && !mobile && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (activeStreaming || privateQueueing) queueDraftDuringRun(); else void send() } }} placeholder={agentRunActive ? tr('continuePrompt', {name: active.name}) : active.room ? (active.room.conversation_kind === 'agent_team' ? tr('teamPrompt') : tr('roomPrompt')) : tr('messageTo', {name: active.name})} rows={2} disabled={detail.loading || conversationReadOnly} />
          <div className="flex items-center justify-end gap-[9px]">
            <div className="composer-tools mr-auto flex items-center">
              <button type="button" aria-label={tr('attach')} title={nativeAgent?localText('Attachments are unavailable here. Use files in the authorized folder.','此运行方式暂不支持附件，请使用授权目录中的文件。'):(privateControl.hubManaged || privateControl.enabled) && !privateAttachmentWorkspace ? tr('attachHelp') : undefined} className="grid size-[29px] cursor-pointer place-items-center rounded-[7px] bg-transparent text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground disabled:cursor-default disabled:opacity-35 [&_svg]:size-[15px]" disabled={Boolean(nativeAgent) || activeStreaming || privateQueueing || posting || ((privateControl.hubManaged || privateControl.enabled) && !privateAttachmentWorkspace) || (unifiedFirst && !detail.activeSession) || conversationReadOnly} onClick={() => attachmentInputRef.current?.click()}><Paperclip /></button>
              <input ref={attachmentInputRef} type="file" multiple className="hidden" onChange={(event) => { const picked = Array.from(event.target.files || []); if (composerKey) setSubjectAttachments(composerKey, (current) => [...current, ...picked].slice(0, 10)); event.target.value = '' }} />
              <button type="button" aria-label={tr('mention')} className={cn('grid size-[29px] cursor-pointer place-items-center rounded-[7px] bg-transparent transition-colors hover:bg-accent/60 hover:text-foreground [&_svg]:size-[15px]', mentionsOpen ? 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary' : 'text-muted-foreground', !active.room && 'hidden')} onClick={openMentions}><AtSign /></button>
              <button type="button" aria-label={tr('linkWork')} title={tr('linkWork')} className={cn('grid size-[29px] cursor-pointer place-items-center rounded-[7px] bg-transparent text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground [&_svg]:size-[15px]', !active.room && 'hidden')} onClick={() => void openWorkLink()}><Link2 /></button>
              {active.room && !identity.hub_capabilities?.durable_events && <RoomPermissionModeSelect room={window.synbeatDesktop?{...active.room,permission_mode:localRoomPermissionModes[active.room.id]||'request'}:active.room} busy={updatingRoomPermission} bypassAllowed={bypassAllowed} cloudModes={cloudModes} onChange={(mode) => void updateRoomPermissionMode(mode)} />}
              {nativeAgent && nativeSession && !otherRuntime && (nativeSession!==NATIVE_DRAFT_SESSION_ID&&!nativeActivity.permissionMode&&(nativeActivity.remoteError||nativeActivity.remoteReady)
                ? <button type="button" className="composer-permission px-1.5 text-[10px] text-muted-foreground" disabled={nativeActivity.retrying} onClick={nativeActivity.retry}>{nativeActivity.retrying?localText('Retrying…','正在重试…'):localText('Retry loading permissions','重试加载权限')}</button>
                : nativeSession!==NATIVE_DRAFT_SESSION_ID&&!nativeActivity.permissionMode
                  ? <span role="status" className="composer-permission inline-flex items-center gap-1.5 px-1.5 text-[10px] text-muted-foreground"><LoaderCircle className="spin size-3.5"/>{localText('Checking permissions…','正在读取权限…')}</span>
                : <DirectPermissionModeSelect key={nativeDirectory.key} value={nativeSession===NATIVE_DRAFT_SESSION_ID?draftPermission:nativeActivity.permissionMode??'request'}
                    nativeTool={nativeAgent.nativeHarness==='claude-code'?'claude-code':'codex'} nativeFolder={nativeDirectory} bypassAllowed={false}
                    busy={permissionSaving} onChange={changeNativePermission}/>)}
              {active.agent && !active.agent.nativeRuntimeConnectionId && (privatePermissionMode || (!privateControl.hubManaged && !privateControl.enabled && !(unifiedFirst && !detail.activeSession))) && <DirectPermissionModeSelect value={privatePermissionMode || directPermissionMode} bypassAllowed={bypassAllowed} cloudModes={cloudModes} privateModes={privateModes} cloudSandbox={privateBinding?.execution_target === 'cloud_sandbox'} cloudNetwork={privateCloudNetwork} readOnly={privateBinding?.read_only} busy={Boolean(privateModes && privateControl.permissionBusy)} onReauthorize={reauthorizePrivateWorkspace} onChange={(mode) => {
                if (privateModes && (mode === 'request' || mode === 'auto' || mode === 'full')) void privateControl.setPermissionMode(mode).catch(() => undefined)
                else setDirectPermissionModes((current) => ({ ...current, [directPermissionKey]: mode }))
              }} />}
            </div>
            <span className="text-[10px] text-muted-foreground">{nativeDirectory.restoring?localText('Restoring folder…','正在恢复目录…'):(activeStreaming || privateQueueing) && draft.trim() ? tr('enterQueue') : agentRunActive ? tr('generating') : tr('enterSend')}</span>
            <button type="button" className={cn('grid size-[29px] cursor-pointer place-items-center rounded-[7px] transition-colors disabled:cursor-default disabled:opacity-30 [&_svg]:size-[15px]', stopInComposer ? 'border border-border bg-card text-destructive hover:bg-destructive/5 [&_svg]:size-[11px] [&_svg]:fill-current' : 'bg-primary text-primary-foreground hover:bg-primary/90')} onClick={() => { if (stopInComposer) { if(nativeActivity.active) void nativeActivity.stop(); else if (privateControl.active) void privateControl.control('cancel').catch(() => undefined); else void stopAgent() } else if (activeStreaming || privateQueueing) queueDraftDuringRun(); else void send() }} disabled={stopInComposer ? composerStopping : ((!draft.trim() && !attachments.length) || detail.loading || nativeDirectory.restoring || permissionSaving || conversationReadOnly || posting)} data-composer-action={stopInComposer ? 'stop' : 'send'} aria-label={stopInComposer ? tr('stopAgent') : posting ? tr('sending') : tr('send')}>{stopInComposer ? (composerStopping ? <LoaderCircle className="spin fill-none" /> : <Square />) : <ArrowUp />}</button>
          </div>
          </>)}
        </div>
      </footer>
        </>
      }}
      </ComposerDraft>
      </div>
      {messagesShown && workbenchOpen && <div className="workbench-gutter" aria-hidden="true" />}
      {messagesShown && workbenchOpen && <WorkbenchPanel onRefresh={() => { void loadDetail(active, true); if (active.room) { refreshRoomProgressRef.current(); if (activeRoomBackend === 'cloud') roomCloudTasks.refresh() } }} key={active.id} pinned={workbenchPinned} onPinnedChange={value => { setWorkbenchPinned(value); try { localStorage.setItem('team_workbench_pinned', String(value)) } catch { /* Optional preference. */ } }} expanded={workbenchExpanded} onExpandedChange={setWorkbenchExpanded} onClose={closeWorkbench} triggerRef={workbenchTriggerRef} subject={active.name} focusOnOpen={workbenchFocusOnOpen} page={workbenchPage} onPageChange={setWorkbenchPage} runningCount={active.room ? (active.room.execution_capabilities?.cloud_tasks ? roomCloudRunning : runningRoomChats.length) : undefined}>
        <div id="workbench-progress-content" className="min-h-0 flex-1 flex-col" style={{ display: workbenchPage === 'progress' ? 'flex' : 'none' }}>
        {active.room ? renderRoomDrawer('workbench') : <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <div role="status" className="flex items-center gap-2 text-sm font-medium">
            {directWorkbenchNeedsApproval ? <ShieldCheck className="size-4 text-amber-700 dark:text-amber-400" /> : directWorkbenchRunning ? <LoaderCircle className="size-4 motion-safe:animate-spin" /> : <CheckCircle2 className="size-4 text-muted-foreground" />}
            {status.description}
          </div>
          {agentExecution && <section className="mt-4 border-t border-border pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{agentExecution.running ? tr('runNow') : tr('runLast')}</h3>
              <Button size="sm" variant="ghost" onClick={() => { if (mobile || !workbenchPinned) closeWorkbench(); jumpToMessage(agentExecution.id) }}>{tr('locate')}<ArrowRight className="size-3.5" /></Button>
            </div>
            <RunUsage runId={agentExecution.runId} running={agentExecution.running} />
          </section>}
        </div>}

        </div>
        {active.room && workbenchPage === 'running' && (active.room.execution_capabilities?.cloud_tasks ? <div id="workbench-running-content" data-testid="workbench-running-jobs" className="min-h-0 flex-1 overflow-y-auto p-3"><RoomCloudExecution key={JSON.stringify([identity.organization_id,identity.user_id,active.room.id])} viewerKey={JSON.stringify([identity.organization_id,identity.user_id,active.room.id])} room={active.room} taskState={roomCloudTasks} renderAvatar={task=><Avatar small subject={{id:task.agent_id,kind:'agent',avatar:avatarText(task.agent_name,true),avatarDataUrl:findAvatarParticipant(conversationAgents,task.agent_id,task.agent_name)?.avatarDataUrl,accent:accentFor(task.agent_id)}}/>} onJump={task=>{const target=roomCloudTaskJumpTarget(task,roomConversationRows);if(target){closeWorkbench();requestAnimationFrame(()=>jumpToMessage(target))}}} onMessagesChanged={()=>void loadDetail(active,true)}/></div> : <RoomRunningJobs jobs={runningRoomChats} messages={detail.messages} agents={conversationAgents} onJump={id => { closeWorkbench(); requestAnimationFrame(() => jumpToMessage(id)) }} />)}
        <div id="workbench-followups-content" className="min-h-0 flex-1 flex-col" style={{ display: workbenchPage === 'followups' ? 'flex' : 'none' }}><WorkbenchFollowups key={`${active.id}:${detail.activeSession?.id || ''}`} roomId={active.room?.id} agentId={active.agent?.id} sessionId={detail.activeSession?.id} agents={active.agent ? [active.agent] : roomAgents.flatMap(subject => subject.agent ? [subject.agent] : [])} visible={workbenchPage === 'followups'} onSource={id => { const message = detail.messages.find(message => active.room ? message.id === id : message.runId === id); if (message) { closeWorkbench(); requestAnimationFrame(() => jumpToMessage(message.id)) } else setError(tr('sourceHistory')) }} /></div>
        <div id="workbench-schedules-content" className="min-h-0 flex-1 flex-col" style={{ display: workbenchPage === 'schedules' ? 'flex' : 'none' }}>
          <WorkbenchSchedules canJumpToRun={(runId, agentId) => detail.roomMessages.some(raw => raw.sender_id === agentId && raw.metadata?.runtime_run_id === runId && detail.messages.some(message => message.id === raw.id))} key={active.id} room={active.room} agent={active.agent} sessionId={privateControl.hubManaged ? detail.activeSession?.id : undefined} agents={roomAgents.flatMap(subject => subject.agent ? [subject.agent] : [])} visible={workbenchPage === 'schedules'} onJumpToRun={active.room ? (runId, agentId) => { const reply = detail.messages.find(message => detail.roomMessages.some(raw => raw.id === message.id && raw.sender_id === agentId && raw.metadata?.runtime_run_id === runId)); if (reply?.id) { closeWorkbench(); requestAnimationFrame(() => jumpToMessage(reply.id!)) } else { setError(tr('noReply')) } } : undefined} />
        </div>
      </WorkbenchPanel>}
      </div>
    </> : <div className="flex min-h-[280px] flex-1 flex-col items-center justify-center text-center text-muted-foreground"><Inbox className="size-7" /><h2 className="mt-3 mb-[5px] text-sm text-foreground">{tr('noSubjects')}</h2><p className="m-0 max-w-[360px] text-xs leading-[1.55]">{tr('noSubjectsHint')}</p></div>}</main>
    {mobile ? drawerOpen && messagesShown && <Dialog open onOpenChange={setDrawerOpen}>
      <DialogContent hideClose className="mobile-details-dialog translate-x-0 translate-y-0" aria-describedby={undefined} onCloseAutoFocus={event => { event.preventDefault(); detailsTriggerRef.current?.focus({ preventScroll: true }) }}>
        <DialogTitle className="sr-only">{tr('details')}</DialogTitle>
        {conversationDrawer}
      </DialogContent>
    </Dialog> : <div className={cn('conversation-sidebar-host', drawerOpen && messagesShown ? 'contents' : 'hidden')}><PanelVisibility visible={drawerOpen}>{conversationDrawer}</PanelVisibility></div>}
    {messagesShown && browserSelection&&historyAgent===nativeAgent?.id&&<NativeHistoryDialog key={nativeDirectory.key} selection={browserSelection}
      claude={nativeAgent?.nativeHarness==='claude-code'} folder={nativeDirectory.grant?.location||nativeDirectory.grant?.workspace_name||''}
      close={()=>setHistoryAgent('')} attach={attachNativeHistory}/>}
    {messagesShown && nativeAgent && nativeDirectory.open && nativeSession && <NativeDirectoryDialog switchFolder={switchNativeFolder} locked={!!pendingNative||!!nativeActivity.active||nativeActivity.items.some(i=>i.task.requiresReview)||detail.loading} owned={nativeAgent.createdBy===identity.username} key={nativeDirectory.key+':'+nativeDirectory.projectEpoch} agent={nativeAgent} session={nativeSession} control={nativeDirectory} onPermissions={()=>openAgentPermissions(nativeAgent.id)}/>}
    {messagesShown && !nativeAgent&&privateControl.eligible&&<ExecutionEnvironmentDialog agentId={active?.agent?.createdBy===identity.username?active?.agent?.id:undefined} control={privateControl} localBusy={activeStreaming} onPermissions={() => { if (active?.agent) openAgentPermissions(active.agent.id) }} />}
    {messagesShown && relayDraft && active?.room && <Dialog open onOpenChange={(open) => { if (!open && !relaying) setRelayDraft(null) }}>
      <DialogContent className="max-w-[440px]" onOpenAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="text-sm">{tr('relay')}</DialogTitle>
          <DialogDescription className="text-[11px]">{tr('relayHelp')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5"><span className="text-[11px] font-[600] text-muted-foreground">{tr('relayTarget')}</span>
            <NativeSelect value={relayDraft.toAgentRef} onChange={(event) => setRelayDraft((current) => current ? { ...current, toAgentRef: event.target.value } : current)}>
              <option value="">{tr('chooseAgent')}</option>
              {relayAgents.map((subject) => <option key={subject.agent!.id} value={subject.agent!.id}>{subject.agent!.name}</option>)}
            </NativeSelect>
          </label>
          <label className="flex flex-col gap-1.5"><span className="text-[11px] font-[600] text-muted-foreground">{tr('relayType')}</span>
            <NativeSelect value={relayIntent} onChange={(event) => setRelayIntent(event.target.value as 'request' | 'result' | 'fyi')}>
              <option value="request">{tr('request')}</option>
              <option value="result">{tr('result')}</option>
              <option value="fyi">{tr('fyi')}</option>
            </NativeSelect>
          </label>
          <label className="flex flex-col gap-1.5"><span className="text-[11px] font-[600] text-muted-foreground">{tr('relayContent')}</span>
            <Textarea className="min-h-[110px] text-xs leading-relaxed" maxLength={2000} value={relayDraft.content} onChange={(event) => setRelayDraft((current) => current ? { ...current, content: event.target.value } : current)} placeholder={tr('relayPlaceholder')} />
          </label>
        </div>
        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={relaying} onClick={() => setRelayDraft(null)}>{tr('cancel')}</Button>
          <Button size="sm" disabled={relaying || !relayDraft.toAgentRef || !relayDraft.content.trim()} onClick={() => void submitRelay()}>{relaying && <LoaderCircle className="spin" />}{tr('send')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}

    {messagesShown && assetDialog && <AgentRoomAssetsDialog key={`${assetDialog.roomId}:${assetDialog.agent.id}:${assetDialog.joined}`} roomId={assetDialog.roomId} agent={assetDialog.agent} joined={assetDialog.joined} initialSkills={assetDialog.skills} initialMemory={assetDialog.memory} defaultAll={assetDialog.defaultAll} cloud={postgresHub} assetsAvailable={assetDialog.joined||!resourceOrganization(assetDialog.roomId)||resourceOrganization(assetDialog.roomId)===identity.organization_id} onClose={cancelAssetGrant} onDone={() => void finishAssetGrant()} />}
    {messagesShown && workLinkOpen && active?.room && <Dialog open onOpenChange={(open) => { if (!open && !linkingWork) { setWorkLinkOpen(false); setMessageWorkSource(null) } }}>
      <DialogContent className="flex max-h-[calc(100vh-48px)] max-w-[500px] flex-col gap-4 overflow-y-auto" onOpenAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader><DialogTitle>{messageWorkSource ? tr('workTurnMessageIntoWork') : tr('workLinkWork')}</DialogTitle><DialogDescription>{messageWorkSource ? tr('workTheMessageIsIncludedCreateThe') : tr('workFollowProgressAndSeeTheWorkflow')}</DialogDescription></DialogHeader>
        {!active.room.execution_capabilities?.workflows&&<div className="grid grid-cols-2 rounded-lg bg-secondary p-[3px]"><button type="button" className={cn('h-8 cursor-pointer rounded-[7px] text-xs transition-colors', workLinkMode === 'existing' ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')} onClick={() => setWorkLinkMode('existing')}>{tr('workChooseExistingWork')}</button><button type="button" className={cn('h-8 cursor-pointer rounded-[7px] text-xs transition-colors', workLinkMode === 'new' ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')} onClick={() => setWorkLinkMode('new')}>{tr('workCreateNewWork')}</button></div>}
        {workLinkMode === 'existing' ? <div className="flex max-h-[280px] flex-col gap-1.5 overflow-y-auto">{loadingWorkItems ? <div className="flex min-h-[150px] flex-col items-center justify-center gap-1.5 text-center text-muted-foreground"><LoaderCircle className="spin size-6" /></div> : availableWorkItems.length ? availableWorkItems.map((item) => <button type="button" key={item.id} className={cn('flex w-full cursor-pointer items-center gap-2.5 rounded-lg border bg-card px-2.5 py-2.5 text-left transition-colors', selectedWorkItemId === item.id ? 'border-primary bg-primary/10' : 'border-border hover:bg-secondary/60')} onClick={() => setSelectedWorkItemId(item.id)}><span className={cn('grid size-[15px] shrink-0 place-items-center rounded-full border bg-card', selectedWorkItemId === item.id ? 'border-primary' : 'border-input')}>{selectedWorkItemId === item.id && <i className="size-[7px] rounded-full bg-primary" />}</span><span className="flex min-w-0 flex-1 flex-col gap-0.5"><strong className="truncate text-xs">{item.title}</strong><small className="truncate text-[10px] text-muted-foreground">{item.description || tr('workCreatedByAt', { name: item.creator, time: displayTime(item.created_at) })}</small></span><em className="rounded-md bg-primary/10 px-[7px] py-1 text-[9px] not-italic text-primary">{item.state}</em></button>) : <div className="flex min-h-[150px] flex-col items-center justify-center gap-1.5 text-center text-muted-foreground"><Workflow className="size-6" /><strong className="text-xs">{tr('workNoWorkToLink')}</strong><span className="max-w-[280px] text-[10px] leading-relaxed">{tr('workAllWorkInThisWorkspaceIs')}</span></div>}</div> : <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5"><Label htmlFor="new-work-title">{tr('workWorkTitle')}</Label><Input id="new-work-title" autoFocus value={newWorkTitle} onChange={(event) => setNewWorkTitle(event.target.value)} placeholder={tr('workEGPrepareAReleasePlan')} /></div>
          <div className="flex flex-col gap-1.5"><Label htmlFor="new-work-description">{tr('workDescription')}</Label><Textarea id="new-work-description" className="min-h-[88px] text-xs" value={newWorkDescription} onChange={(event) => setNewWorkDescription(event.target.value)} placeholder={tr('workAddGoalsDeliverablesOrNotes')} rows={3} /></div>
          {(!active.room.execution_capabilities?.workflows||active.room.execution_capabilities?.work_items)&&<div className="grid grid-cols-2 gap-1.5"><button type="button" className={cn('flex min-w-0 cursor-pointer items-center gap-2 rounded-lg border p-2.5 text-left transition-colors', newWorkKind === 'simple' ? 'border-primary/50 bg-primary/10' : 'border-border bg-card hover:bg-secondary/60')} onClick={() => setNewWorkKind('simple')}><BriefcaseBusiness className="size-[17px] shrink-0 text-primary" /><span className="flex min-w-0 flex-col gap-0.5"><strong className="text-[11px] text-foreground">{tr('workSingleTask')}</strong><small className="truncate text-[9px] text-muted-foreground">{tr('workStartNowAndFollowUpIn')}</small></span></button><button type="button" className={cn('flex min-w-0 cursor-pointer items-center gap-2 rounded-lg border p-2.5 text-left transition-colors', newWorkKind === 'workflow' ? 'border-primary/50 bg-primary/10' : 'border-border bg-card hover:bg-secondary/60')} onClick={() => { setNewWorkKind('workflow'); if (newWorkGraph.stations[1]?.name === localText("Complete work", "完成工作") && newWorkTitle.trim()) setNewWorkGraph(initialWorkGraph(newWorkTitle, identity.username)) }}><Workflow className="size-[17px] shrink-0 text-primary" /><span className="flex min-w-0 flex-col gap-0.5"><strong className="text-[11px] text-foreground">{tr('workWorkflow')}</strong><small className="truncate text-[9px] text-muted-foreground">{tr('workConnectPeopleAndAgentsInA')}</small></span></button></div>}
          {newWorkKind === 'simple' && <div className="flex flex-col gap-1.5"><Label>{tr('workspaceOwner')}</Label><NativeSelect value={newWorkAssignee.actor_agent ? `agent:${newWorkAssignee.actor_agent}` : newWorkAssignee.actor_user || ''} onChange={(event) => { const value = event.target.value; setNewWorkAssignee(value.startsWith('agent:') ? { actor_agent: value.slice(6) } : value ? { actor_user: value } : {}) }}><option value="">{tr('workspaceMe', { name: identity.username })}</option>{detail.members.filter((member) => member.username !== identity.username).map((member) => <option key={member.user_id} value={member.username}>{member.username}{tr('workMember')}</option>)}{roomAgents.map((subject) => subject.agent ? <option key={subject.agent.id} value={`agent:${subject.agent.id}`}>{subject.name}{tr('workAgent')}</option> : null)}</NativeSelect><small className="text-[10px] leading-relaxed text-muted-foreground">{tr('workTheTaskStartsAutomaticallyAfterAssignment')}</small></div>}
          {newWorkKind === 'workflow' && active?.room && <RoomWorkflowDraft key={active.room.id} roomId={active.room.id} instruction={[newWorkTitle, newWorkDescription].filter(Boolean).join('\n\n')} disabled={linkingWork} onDraft={graph => { setNewWorkGraph(graph); setGraphEditorOpen(true) }} />}
          {newWorkKind === 'workflow' && <button type="button" className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg border border-dashed border-primary/50 bg-primary/5 p-2.5 text-left" onClick={() => setGraphEditorOpen(true)}><span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-card text-primary"><GitFork className="size-4" /></span><div className="flex min-w-0 flex-1 flex-col gap-0.5"><strong className="text-[11px] text-foreground">{tr('workspaceDesignWorkflow')}</strong><small className="text-[9px] text-muted-foreground">{newWorkGraph.stations.length} {tr('workspaceSteps')} {newWorkGraph.edges.length} {tr('workspaceConnections')}</small></div><em className="text-[10px] not-italic text-primary">{tr('workOpenCanvas')}</em></button>}
        </div>}
        {workLinkError && <p role="alert" className="text-xs text-destructive">{workLinkError}</p>}
        <DialogFooter className="flex-row gap-2"><Button variant="secondary" disabled={linkingWork} onClick={() => { setWorkLinkOpen(false); setMessageWorkSource(null) }}>{tr('workCancel')}</Button><Button disabled={linkingWork || (workLinkMode === 'existing' ? !selectedWorkItemId : !newWorkTitle.trim())} onClick={() => void attachWork()}>{linkingWork && <LoaderCircle className="spin" />}{workLinkMode === 'existing' ? tr('workLinkToGroupChat') : newWorkKind === 'workflow' ? tr('workConfirmAndStartWorkflow') : messageWorkSource ? tr('workCreateWork') : tr('workCreateAndLink')}</Button></DialogFooter>
      </DialogContent>
    </Dialog>}
    {messagesShown && graphEditorOpen && <WorkGraphEditor teamWorkflow workingCopies={Boolean(identity.hub_capabilities?.working_copy_files)} graph={newWorkGraph} people={[...roomAgents, ...detail.members.map((member): Subject => ({ id: `human:${member.user_id}`, kind: 'human', name: member.username, avatar: avatarText(member.username), accent: accentFor(member.user_id), preview: '', time: '', unread: 0, meta: '', presence: 'online' }))]} currentUsername={identity.username} onClose={() => setGraphEditorOpen(false)} onSave={(graph) => { setNewWorkGraph(graph); setGraphEditorOpen(false) }} />}
    </>
  </div></SidePanelProvider>
}

function mapTaskMessage(message: TaskMessage, identity?: Identity, parentById?: Map<string, TaskMessage>): UiMessage {
  const author = String(message.metadata?.agent_name || message.user || message.sender_id || (message.sender_type === 'system' ? localText("System", "系统") : localText("Member", "成员")))
  const meta = message.metadata
  const event = String(meta?.event || '')
  if(meta?.legacy_history===true&&message.sender_type==='system'&&!(Array.isArray(meta.attachments)&&meta.attachments.length))return {
    id:message.id||`${message.ts}:history:${message.text}`,ts:message.ts||undefined,
    author:localText("System", "系统"),system:true,avatar:'',accent:'',time:displayTime(message.ts),text:message.text,notice:true,
  }
  if ((message.sender_type === 'system' && meta?.legacy_history!==true && event && event !== 'work_delivered' && event !== 'a2a_suggestion')
    || (event === 'agent_relay' && message.sender_type === 'human' && meta?.legacy_history!==true)) {
    const memberId = event === 'member_joined' && (meta?.subject_id || meta?.agent_id)
    return {
      id: message.id || `${message.ts}:notice:${message.text}`, ts: message.ts || undefined,
      author: localText("System", "系统"), system: true, avatar: '', accent: '', time: displayTime(message.ts),
      text: message.text, notice: true,
      noticeMemberId: memberId ? `${meta?.subject_type === 'user' ? 'human' : 'agent'}:${memberId}` : undefined,
      noticeWorkId: meta?.work_item_id ? String(meta.work_item_id) : undefined,
    }
  }
  if (message.metadata?.event === 'agent_relay' && message.metadata.legacy_history!==true) {
    const meta = message.metadata as { from_agent_name?: string; to_agent_name?: string; intent?: 'request' | 'result' | 'fyi'; content?: string; hop?: number }
    return {
      id: message.id || `${message.ts}:relay`, ts: message.ts || undefined, author, markdown: message.sender_type === 'agent', avatarId: message.sender_id, system: message.sender_type === 'system', avatar: '⇄', accent: '#7c66d9', time: displayTime(message.ts),
      replyTo: roomMessageReference(message, parentById),
      relay: { fromName: meta.from_agent_name || null, toName: String(meta.to_agent_name || ''), intent: meta.intent || 'request', content: String(meta.content || ''), hop: Number(meta.hop || 0) },
    }
  }
  if (message.metadata?.event === 'a2a_suggestion' && message.metadata.legacy_history!==true) {
    const meta = message.metadata as { agent_id?: string; agent_name?: string; from_agent_name?: string; source_message_id?: string; reply_excerpt?: string }
    return {
      id: message.id || `${message.ts}:suggestion`, ts: message.ts || undefined, author: localText("System", "系统"), system: true, avatar: '⇄', accent: '#d99a4e', time: displayTime(message.ts),
      suggestion: { agentId: String(meta.agent_id || ''), agentName: String(meta.agent_name || ''), fromName: String(meta.from_agent_name || ''), sourceMessageId: String(meta.source_message_id || ''), replyExcerpt: String(meta.reply_excerpt || '') },
    }
  }
  if (message.metadata?.event === 'work_linked'&&message.metadata.legacy_history!==true) return {
    id: message.id || `${message.ts}:${author}:${message.text}`, ts: message.ts || undefined, author: localText("System", "系统"), system: true, avatar: '↗', accent: '#6577d8', time: displayTime(message.ts),
    activity: { title: String(message.metadata.work_item_title || localText("Linked work", "已关联工作")), detail: message.text, state: 'running', action: localText("View work", "查看工作"), target: 'work', workItemId: String(message.metadata.work_item_id || '') || undefined },
  }
  const rawAttachments = Array.isArray(message.metadata?.attachments) ? message.metadata.attachments : []
  const attachments = rawAttachments.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const value = item as Record<string, unknown>
    const path = String(value.path || '')
    if (!path) return []
    return [{ name: String(value.name || path), path, size: Number(value.size || 0), type: String(value.type || 'application/octet-stream'), workspace_id: String(value.workspace_id || message.metadata?.workspace_id || '') || undefined }]
  })
  const replyTo = roomMessageReference(message, parentById)
  if (message.sender_type === 'agent' && (message.execution_state === 'failed' || message.execution_state === 'cancelled')) {
    const base: UiMessage = { id: message.id || `${message.ts}:${author}:${message.text}`, author, system: false, avatar: avatarText(author, true), avatarId: message.sender_id, accent: accentFor(message.sender_id || author), blocks: [], time: displayTime(message.ts), ts: message.ts || undefined, mine: false, markdown: true, replyTo, pinnedAt: message.pinned_at || null, attachments, attachmentWorkspaceId: typeof message.metadata?.workspace_id === 'string' ? message.metadata.workspace_id : undefined }
    if (message.execution_state === 'failed') return { ...base, failure: message.text || localText("Run incomplete.", "执行未完成。"), retryable: false }
    const detail = message.text && message.text !== '执行已停止。' ? message.text.replace(/^已停止[。.]?\s*/, '') : undefined
    return { ...base, stopped: { label: localText("Stopped", "已停止"), detail: detail || undefined }, retryable: false }
  }
  return { id: message.id || `${message.ts}:${author}:${message.text}`, author, system: message.sender_type === 'system', avatar: message.sender_type === 'system' ? '↗' : avatarText(author, message.sender_type === 'agent'), avatarId: message.sender_id, accent: message.sender_type === 'system' ? '#6577d8' : accentFor(message.sender_id || author), text: message.text, mentions:message.mentions, time: displayTime(message.ts), ts: message.ts || undefined, mine: isOwnChatMessage(message, identity), markdown: message.sender_type === 'agent', replyTo, pinnedAt: message.pinned_at || null, attachments, attachmentWorkspaceId: typeof message.metadata?.workspace_id === 'string' ? message.metadata.workspace_id : undefined }
}
function mapAgentMessage(message: AgentMessage, subject: Subject, username: string): UiMessage {
  const mine = message.role === 'user'
  const author = mine ? username : subject.name
  return { id: String(message.id), author, avatar: mine ? avatarText(username) : subject.avatar, accent: mine ? accentFor(username) : subject.accent, text: message.content, time: displayTime(message.created_at), mine }
}

export default function App() {
  const tr = useMessages()
  const [identity, setIdentity] = useState<Identity | null>(null)
  const [checking, setChecking] = useState(Boolean(getToken()) || Boolean(desktopTransport()))
  const [connectionError, setConnectionError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!getToken() && !desktopTransport()) return
    let current = true
    setChecking(true); setConnectionError('')
    void api.me().then(value => { if (current) setIdentity(value) }).catch(async reason => {
      if (!current) return
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) await clearSession()
      else setConnectionError(errorText(reason))
    }).finally(() => { if (current) setChecking(false) })
    return () => { current = false }
  }, [attempt])
  useEffect(() => {
    if (!connectionError) return
    const retry = () => setAttempt(value => value + 1)
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [connectionError])
  if (checking) return <div className="flex h-full w-full items-center justify-center gap-2 bg-canvas text-[13px] text-muted-foreground"><LoaderCircle className="spin size-[17px]" />{tr('starting')}</div>
  if (connectionError) return <main className="connection-retry-screen flex h-full flex-col items-center justify-center gap-4 bg-canvas p-6 text-center"><NetworkStatus /><h1 className="text-lg font-semibold">{tr('unavailable')}</h1><p role="alert" className="max-w-sm text-sm text-muted-foreground">{connectionError}</p><div className="w-full max-w-sm"><MobileHubConnection /><MobileAppUpdateEntry /></div><Button onClick={() => setAttempt(value => value + 1)}><RefreshCw />{tr('retry')}</Button></main>
  if (!identity) return <Login onSuccess={setIdentity} />
  return <TeamApp key={`${identity.user_id}:${identity.organization_id}`} identity={identity} onIdentityChange={setIdentity} onLogout={() => { void clearSession().finally(() => setIdentity(null)) }} />
}
