import type { RoomAgentJob, TaskMessage } from './api'
import { isLiveRoomJob } from './roomWorkbench'

export function roomJobProcessInConversation(job: RoomAgentJob, surface?: string) {
  return surface === 'agent_team' && !job.task_id && !job.work_delegation_id
}

export function roomJobInConversation(job: RoomAgentJob, _jobs: RoomAgentJob[], surface?: string) {
  return surface === 'agent_team' && !job.task_id && !job.work_delegation_id
}

/** Presentation only: original messages stay in room history and Agent context. */
export function roomMessagePresentation(messages: TaskMessage[], jobs: RoomAgentJob[], surface: 'group' | 'agent_team' = 'group') {
  const byRun = new Map(jobs.filter(job => job.run_id).map(job => [`${job.agent_id}:${job.run_id}`, job]))
  const rootsByChain = new Map<string, Set<string>>()
  for (const job of jobs) if (job.chain_id && (job.hop ?? 0) === 0 && job.initiated_by !== 'agent') {
    const agents = rootsByChain.get(job.chain_id) || new Set<string>()
    agents.add(job.agent_id); rootsByChain.set(job.chain_id, agents)
  }
  const outgoingRuns = new Set(messages.filter(message => message.metadata?.event === 'agent_relay'
    && message.metadata.legacy_history !== true
    && message.metadata.from_agent_id && message.metadata.intent !== 'fyi' && message.metadata.source_run_id)
    .map(message => `${message.metadata!.from_agent_id}:${message.metadata!.source_run_id}`))
  // Tool-only team turns still have a real report: project the persisted relay
  // content without inventing an assistant reply or exposing protocol markers.
  const teamReports=new Map<string,TaskMessage>()
  {
    const relays=new Map<string,TaskMessage[]>()
    for(const message of messages){
      const meta=message.metadata
      if(meta?.legacy_history===true)continue
      if(meta?.notification_mode==='changes')continue
      if(meta?.event!=='agent_relay'||!meta.from_agent_id||!meta.source_run_id||!String(meta.content||'').trim())continue
      const key=`${meta.from_agent_id}:${meta.source_run_id}`
      if(messages.some(reply=>reply.metadata?.event!=='agent_relay'&&reply.sender_type==='agent'&&reply.sender_id===meta.from_agent_id&&reply.metadata?.runtime_run_id===meta.source_run_id&&reply.text.trim()))continue
      const source=byRun.get(key)
      if(source&&['queued','running','retry_wait','cancel_requested'].includes(source.status))continue
      relays.set(key,[...(relays.get(key)||[]),message])
    }
    for(const reports of relays.values()){
      const last=reports.at(-1)!,meta=last.metadata!
      teamReports.set(last.id!,{...last,user:String(meta.from_agent_name||last.user),sender_type:'agent',sender_id:String(meta.from_agent_id),text:reports.map(report=>`${report.metadata?.to_agent_name?'@'+report.metadata.to_agent_name+'\n\n':''}${report.metadata?.content}`).join('\n\n'),metadata:{...meta,event:undefined,runtime_run_id:String(meta.source_run_id),agent_name:String(meta.from_agent_name||last.user)}})
    }
  }
  const coordination: TaskMessage[] = [], conversation: TaskMessage[] = []
  for (const original of messages) {
    if(original.metadata?.legacy_history===true){conversation.push(original);continue}
    const message=teamReports.get(original.id||'')||original
    const meta = message.metadata || {}, event = String(meta.event || '')
    let internal = false
    {
      if (meta.background_quiet === true || meta.notification_mode === 'changes' && ['schedule_trigger', 'agent_relay'].includes(event)) internal = true
      // Chats already show each agent's streamed turn. Keep handoff records for
      // context and references without adding a redundant coordination card.
      else if (event === 'agent_relay') internal = Boolean(meta.from_agent_id)
      else if (message.sender_type === 'agent') {
        const key = `${message.sender_id}:${meta.runtime_run_id}`, job = byRun.get(key)
        const roots = job?.chain_id ? rootsByChain.get(job.chain_id) : undefined
        internal = Boolean(job && ((!job.task_id && !job.work_delegation_id && isLiveRoomJob(job))
          || (surface === 'group' && (job.task_id || job.work_delegation_id) && (outgoingRuns.has(key) || ((job.hop || 0) > 0 && roots && !roots.has(job.agent_id))))))
      } else if (message.sender_type === 'system') {
        internal = ['agent_started', 'agent_completed', 'agent_queued', 'agent_progress'].includes(event)
      }
    }
    ;(internal ? coordination : conversation).push(message)
  }
  return { conversation, coordination }
}

/** One actionable alert per chain; retries or recovered sibling work do not look like a new failure. */
export function blockedRoomJobs(jobs: RoomAgentJob[]) {
  const chains = new Map<string, RoomAgentJob[]>()
  for (const job of jobs) {
    const key = job.chain_id || job.task_id || job.message_id
    chains.set(key, [...(chains.get(key) || []), job])
  }
  return [...chains.values()].flatMap(chain => {
    if (chain.some(job => ['queued', 'retry_wait', 'running', 'cancel_requested'].includes(job.status))) return []
    const latest = [...chain].sort((a, b) => (b.completed_at || b.created_at).localeCompare(a.completed_at || a.created_at))[0]
    return latest && ['failed', 'interrupted'].includes(latest.status) ? [latest] : []
  })
}
