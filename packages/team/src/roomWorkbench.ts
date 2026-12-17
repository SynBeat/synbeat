import { translator } from './messages.i18n'
import type { RoomAgentJob, RoomWorkActivity, WorkItem } from './api'
import { roomWorkState } from './roomWorkState'

export const isLiveRoomJob = (job: Pick<RoomAgentJob, 'status'>) => ['queued', 'retry_wait', 'running', 'cancel_requested'].includes(job.status)

export function jobsForWork(work: WorkItem, activities: RoomWorkActivity[], jobs: RoomAgentJob[]) {
  const ids = new Set(activities.find(activity => activity.work_item_id === work.id)?.task_ids || [])
  if (work.active_task_id) ids.add(work.active_task_id)
  return jobs.filter(job => job.task_id && ids.has(job.task_id))
}

export function workbenchItems(works: WorkItem[], activities: RoomWorkActivity[], jobs: RoomAgentJob[], username: string, tr = translator('zh-CN')) {
  return works.map(work => {
    const activity = activities.find(item => item.work_item_id === work.id)
    const related = jobsForWork(work, activities, jobs)
    const finished = ['done', 'completed', 'cancelled', 'archived'].includes(work.state)
    const paused = work.state === 'paused' || work.run_status === 'paused'
    const task = activity?.task
    const state = finished ? { label: work.state === 'cancelled' ? tr('stateCanceled') : tr('stateDone'), state: 'done' as const }
      : paused ? { label: tr('statePaused'), state: 'waiting' as const }
      : task ? roomWorkState(task, related, tr)
      : { label: tr('stateSync'), state: 'waiting' as const }
    // The server decides action eligibility. A running Agent assigned on behalf
    // of this person is not itself a request for that person to do more work.
    const needsAction = !finished && !paused && Boolean(work.requires_my_action) && (
      work.my_action === 'review' ||
      Boolean(task && !task.to_agent && task.to_user === username && ['pending', 'claimed', 'running'].includes(task.status)) ||
      Boolean(task?.to_agent && task.to_user === username && ['failed', 'timed_out'].includes(task.status)) ||
      Boolean(task?.to_agent && task.to_user === username && task.status === 'pending' && !related.length)
    )
    return { work, activity, jobs: related, finished, needsAction, ...state }
  }).sort((a, b) => Number(b.needsAction) - Number(a.needsAction) || b.work.updated_at.localeCompare(a.work.updated_at) || a.work.id.localeCompare(b.work.id))
}

/** Unknown task ownership stays visible; it must never attach to the selected work. */
export function otherRoomJobs(works: WorkItem[], activities: RoomWorkActivity[], jobs: RoomAgentJob[]) {
  const associated = new Set(works.flatMap(work => jobsForWork(work, activities, jobs).map(job => job.id)))
  return jobs.filter(job => !associated.has(job.id))
}

export function workbenchStatus(works: WorkItem[], activities: RoomWorkActivity[], jobs: RoomAgentJob[], username: string, approval: boolean, tr = translator('zh-CN')) {
  const attention = workbenchItems(works, activities, jobs, username, tr).filter(item => item.needsAction).length
  const related = new Set(works.flatMap(work => jobsForWork(work, activities, jobs).map(job => job.id)))
  const workRunning = jobs.filter(job => related.has(job.id) && isLiveRoomJob(job)).length
  const chatRunning = jobs.filter(job => !job.task_id && !job.work_delegation_id && isLiveRoomJob(job)).length
  const running = workRunning + chatRunning
  const description = [
    approval && tr('benchApprovalHint'),
    attention && tr('benchNeedsWork', { count: attention }),
    workRunning && tr('benchRuns', { count: workRunning }),
    chatRunning && tr('benchChats', { count: chatRunning }),
  ].filter(Boolean).join(tr('benchSeparator')) || tr('benchIdleHint')
  if (approval || attention) return { label: approval ? tr('benchApprove') : tr('benchPendingCount', { count: attention }), description, tone: 'attention' as const }
  if (running) return { label: tr('benchActiveCount', { count: running }), description, tone: 'busy' as const }
  return { label: tr('benchIdle'), description, tone: 'idle' as const }
}
