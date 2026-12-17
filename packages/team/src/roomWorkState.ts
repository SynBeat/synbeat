import { translator } from './messages.i18n'
import type { RoomAgentJob } from './api'
import { roomJobQueueState } from './roomJobQueueState'

type Task = { id: string; status: string; to_agent?: string; failure_message?: string | null }
export function roomWorkState(task: Task, jobs: RoomAgentJob[], tr = translator('zh-CN')) : { label: string; state: 'done' | 'waiting' | 'running'; description?: string } {
  if (['acknowledged', 'completed'].includes(task.status)) return { label: tr('stateDone'), state: 'done' }
  if (task.status === 'submitted') return { label: tr('stateSubmitted'), state: 'waiting' }
  if (['failed', 'timed_out'].includes(task.status)) return { label: tr('stateFailed'), state: 'waiting', description: task.failure_message || undefined }
  const related = jobs.filter(job => job.task_id === task.id).sort((a, b) => b.created_at.localeCompare(a.created_at))
  const active = related.find(job => ['running', 'cancel_requested', 'queued', 'retry_wait'].includes(job.status))
  const latest = active || related[0]
  if (latest) {
    const queued = roomJobQueueState(latest, tr)
    if (queued) return { label: queued.label, state: 'waiting', description: queued.description }
    if (latest.status === 'retry_wait') return { label: tr('stateRetry'), state: 'waiting' }
    if (latest.status === 'interrupted' || latest.status === 'failed') return { label: tr('stateBlocked'), state: 'waiting', description: latest.error || undefined }
    if (latest.status === 'cancelled') return { label: tr('stateStopped'), state: 'waiting' }
    if (latest.status === 'completed') return { label: tr('stateResults'), state: 'waiting' }
    return { label: latest.status === 'cancel_requested' ? tr('stateStopping') : tr('stateRunning'), state: 'running' }
  }
  if (task.status === 'pending') return { label: task.to_agent ? tr('statePending') : tr('stateClaim'), state: 'waiting' }
  if (['claimed', 'running'].includes(task.status)) return { label: tr('stateRunning'), state: 'running' }
  return { label: tr('stateWaiting'), state: 'waiting' }
}
