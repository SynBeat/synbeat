import { localText } from './language'
import type { RoomAgentJob, RoomCloudTask } from './api'

export function roomCloudConversationJobs(tasks: RoomCloudTask[]): RoomAgentJob[] {
  return tasks.filter(task => task.schedule_notification !== 'changes' && !task.superseded).map(task => {
    const events: RoomAgentJob['progress']['events'] = []
    for (const event of task.snapshot.events ?? []) {
      if (event.kind === 'text' || event.kind === 'thinking' || event.kind === 'tool') events.push(event)
    }
    if (!events.some(event => event.kind === 'text') && task.snapshot.output) events.push({ kind: 'text', text: task.snapshot.output })
    const status = task.state === 'cancelling' ? 'cancel_requested'
      : task.state === 'queued' && task.snapshot.phase === 'retrying' ? 'retry_wait' : task.state
    const phase = status === 'queued' || status === 'retry_wait'
      ? (task.snapshot.phase === 'preparing' ? 'preparing' : 'waiting') : 'active'
    return { id: task.id, room_id: task.room_id, agent_id: task.agent_id, agent_name: task.agent_name, message_id: task.request_message_id,
      work_delegation_id:task.work_delegation_id,status: status as RoomAgentJob['status'], run_id: task.id, error: task.error || null, attempt: task.attempt, max_attempts: task.attempt,
      postgres: true, can_retry: task.can_retry === true, published_message_id: task.published_room_message_id, created_at: task.created_at, started_at: task.started_at ?? null,
      completed_at: task.ended_at, next_attempt_at: null, last_heartbeat_at: null,
      progress: { events, final_text:task.snapshot.final_text, ...(task.snapshot.model_requests?{model_requests:task.snapshot.model_requests}:{}), startup: { phase, since: task.started_at || task.created_at } } }
  })
}

/** A member's @ that steered a running task is delivered by that task, not by a new one.
 * Message ID → delivery, kept only while unread or after the task ended without reading it. */
export function roomSteerDeliveries(tasks: RoomCloudTask[]): ReadonlyMap<string, 'pending' | 'undelivered'> {
  const deliveries = new Map<string, 'pending' | 'undelivered'>()
  for (const task of tasks) for (const event of task.snapshot.events ?? []) {
    const requestId = event.kind === 'steering' ? event.id : event.kind === 'tool' && event.name === 'steer' ? event.id.replace(/^steer:/, '') : undefined
    // The Hub issues mention:<messageId>:<agentId>; message IDs never contain a colon.
    if (!requestId?.startsWith('mention:')) continue
    const messageId = requestId.slice('mention:'.length).split(':')[0]!
    if (event.kind === 'steering' && event.delivery !== 'pending') deliveries.delete(messageId)
    else deliveries.set(messageId, event.kind === 'steering' ? 'pending' : 'undelivered')
  }
  return deliveries
}

/** Status under the requester's own message: undefined once the Agent has read it. */
export function steerDeliveryLabel(delivery: string | undefined, roomSteer: 'pending' | 'undelivered' | undefined): string | undefined {
  if (delivery === 'steer_sending') return localText("Sending…", "发送中…")
  if (delivery === 'steer_pending' || roomSteer === 'pending') return localText("Awaiting acceptance", "待接收")
  if (delivery === 'undelivered' || roomSteer === 'undelivered') return localText("Not accepted this round", "本轮未接收")
  return undefined
}

export function roomCloudTaskJumpTarget(task: RoomCloudTask, rows: ReadonlyArray<{ id: string; execution?: { jobs: RoomAgentJob[] } }>) {
  return rows.find(row => row.id === task.published_room_message_id)?.id
    ?? rows.find(row => row.execution?.jobs.some(job => job.id === task.id))?.id
    ?? task.published_room_message_id ?? task.request_message_id
}
