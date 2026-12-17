import { localText } from './language'
import type { Identity, RoomAgentJob, TaskMessage } from './api'
import { isLiveRoomJob } from './roomWorkbench'

export type RoomExecution = {
  id: string
  jobs: RoomAgentJob[]
  messages: TaskMessage[]
  request?: TaskMessage
  replyId?: string
  live: boolean
  ts: string
}

export function isOwnChatMessage(message: TaskMessage, identity?: Pick<Identity, 'user_id' | 'username'>) {
  if (!identity || message.sender_type === 'agent' || message.sender_type === 'system') return false
  if (message.metadata?.execution_backend === 'postgres' || message.metadata?.legacy_history === true) {
    return message.sender_id === identity.user_id
  }
  return message.sender_id === identity.user_id || (message.sender_id || message.user || '').toLowerCase() === identity.username.toLowerCase()
}

/** Quote the immediate handoff, preserving its sender and task instead of the chain's human root. */
export function roomRequest(messageId: string | undefined, messages: ReadonlyMap<string, TaskMessage>): TaskMessage | undefined {
  const message = messageId ? messages.get(messageId) : undefined
  if (message?.metadata?.event !== 'agent_relay') return message
  return { ...message, text: String(message.metadata.content || message.text),
    user: String(message.metadata.from_agent_name || message.user || message.sender_id || localText("Member", "成员")) }
}

/** Keep references outside the loaded SQL page navigable. */
export function roomMessageReference(message: TaskMessage, parentById?: Map<string, TaskMessage>) {
  if (!message.reply_to_message_id) return undefined
  const parent = parentById ? roomRequest(message.reply_to_message_id, parentById) : undefined
  if (parent) return {id:parent.id || '',author:String(parent.metadata?.agent_name || parent.user || parent.sender_id || localText("Member", "成员")),
    text:parent.text|| (Array.isArray(parent.metadata?.attachments)&&parent.metadata.attachments.length ? localText("Attachment", "附件") : '')}
  // A page boundary is not evidence that the referenced message was deleted.
  if (parentById && Number.isSafeInteger(message.sequence)) return {id:message.reply_to_message_id,author:localText("Quoted message", "引用消息"),text:localText("View original message", "点击查看原消息")}
  return 'missing' as const
}

/** A handoff record can be hidden while its sender's reply/process is visible. */
export function roomMessageJumpTarget(messageId: string, messages: TaskMessage[], jobs: RoomAgentJob[], rows: { id: string; execution?: Pick<RoomExecution, 'jobs'> }[]): string | undefined {
  const visible = new Set(rows.map(row => row.id))
  if (visible.has(messageId)) return messageId
  const message = messages.find(item => item.id === messageId)
  if (!message) return undefined
  const meta = message.metadata || {}
  const relay = meta.event === 'agent_relay'
  const agentId = relay ? meta.from_agent_id : message.sender_type === 'agent' ? message.sender_id : undefined
  if (typeof agentId !== 'string' || !agentId) return undefined

  // Older handoffs may point straight at the sender's published reply. Native
  // tool calls instead reference its triggering message and identify the turn.
  const source = relay ? messages.find(item => item.id === meta.source_message_id && item.sender_type === 'agent' && item.sender_id === agentId && item.metadata?.event !== 'agent_relay') : message
  const runId = (relay ? meta.source_run_id : meta.runtime_run_id) || source?.metadata?.runtime_run_id
  const sourceJobs = jobs.filter(job => job.agent_id === agentId && (runId
    ? job.run_id === runId
    : meta.source_job_id ? job.id === meta.source_job_id : relay && job.message_id === meta.source_message_id))
  // Never guess a turn from an agent's name or from another hop in the chain.
  const sourceJob = sourceJobs.length === 1 ? sourceJobs[0] : undefined
  const sourceRun = runId || sourceJob?.run_id
  const reply = messages.find(item => item.sender_type === 'agent' && item.sender_id === agentId && item.metadata?.event !== 'agent_relay'
    && (sourceRun ? item.metadata?.runtime_run_id === sourceRun : item.id === source?.id) && visible.has(item.id || ''))
  if (reply?.id) return reply.id
  const process = rows.find(row => row.execution?.jobs.some(job => job.agent_id === agentId
    && (sourceRun ? job.run_id === sourceRun : sourceJob && job.id === sourceJob.id)))
  if (process) return process.id
  // A tool-only turn is rendered as one report combining all its handoffs.
  return messages.find(item => visible.has(item.id || '') && item.metadata?.event === 'agent_relay'
    && item.metadata.from_agent_id === agentId && (sourceRun
      ? item.metadata.source_run_id === sourceRun
      : sourceJob && item.metadata.source_job_id === sourceJob.id))?.id
}

/** Chat runs own separate processes; explicit work retains its aggregated chain. */
export function roomExecutions(jobs: RoomAgentJob[], messages: TaskMessage[], visibleIds: ReadonlySet<string>): RoomExecution[] {
  const byId = new Map(messages.flatMap(message => message.id ? [[message.id, message] as const] : []))
  const groups = new Map<string, RoomAgentJob[]>()
  for (const job of jobs) {
    const chain=job.chain_id || job.task_id || job.message_id || job.id
    const key=job.task_id||job.work_delegation_id?chain:job.id
    groups.set(key, [...(groups.get(key) || []), job])
  }
  return [...groups].map(([id, entries]) => {
    const ordered = [...entries].sort((a, b) => a.created_at.localeCompare(b.created_at) || (a.hop || 0) - (b.hop || 0))
    const root = ordered.find(job => (job.hop || 0) === 0) || ordered[0]
    const runs = new Set(ordered.filter(job => job.run_id).map(job => `${job.agent_id}:${job.run_id}`))
    const live = ordered.some(isLiveRoomJob)
    const exactReply=ordered.at(-1)?.published_message_id
    const reply = messages.filter(message => {
      if (!message.id || !visibleIds.has(message.id)) return false
      if (exactReply) return message.sender_type === 'agent' && message.id === exactReply
      // A tool-only turn is projected as a normal reply under its relay ID.
      // Attach the process to that report instead of adding a second chat row.
      const meta = message.metadata
      if (meta?.event === 'agent_relay' && meta.legacy_history !== true) {
        return Boolean(String(meta.content || '').trim()) && runs.has(`${meta.from_agent_id}:${meta.source_run_id}`)
      }
      return message.sender_type === 'agent' && Boolean(message.text.trim()) && runs.has(`${message.sender_id}:${meta?.runtime_run_id}`)
    }).at(-1)
    const sources = new Set(ordered.map(job => job.message_id))
    const related = messages.filter(message => sources.has(message.id || '')
      || runs.has(`${message.sender_id}:${message.metadata?.runtime_run_id}`)
      || ordered.some(job => Boolean(job.chain_id) && message.metadata?.chain_id === job.chain_id && (id===job.chain_id || ordered.some(entry=>entry.id===message.metadata?.source_job_id)))
      || runs.has(`${message.metadata?.from_agent_id}:${message.metadata?.source_run_id}`))
    return { id, jobs: ordered, messages: related, request: roomRequest(root.message_id, byId),
      replyId: !live && (exactReply || ordered.at(-1)?.status === 'completed') ? reply?.id : undefined, live, ts: root.created_at }
  })
}
