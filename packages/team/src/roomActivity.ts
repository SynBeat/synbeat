import type { RoomCloudTask } from './api'
import { isActiveRoomCloudTask } from './roomExecutionAuthority'
import type { AgentActivity } from './useAgentActivity'

const running = (roomId: string, tasks: readonly RoomCloudTask[]): AgentActivity[] => tasks.filter(isActiveRoomCloudTask).map(task => {
  const approvals = task.can_control ? task.snapshot.approvals : []
  return { id: `room:${roomId}:${task.id}`, subjectId: `room:${roomId}`, agentId: task.agent_id, name: task.agent_name, state: approvals.length ? 'approval' : 'working', approvals }
})

/** What the poll records for a room whose tasks come from the Hub's task service.
 *
 *  The open conversation is read from what it already polls, whichever way the Hub answered for
 *  the other rooms. Any other room is read from that answer: it carries the running tasks once
 *  anything changed, and nothing while nothing did, in which case what was found before holds. */
export function cloudRoomActivity(roomId: string, previous: readonly AgentActivity[], shown: readonly RoomCloudTask[] | undefined,
  answer: { items: RoomCloudTask[]; unchanged?: boolean } | undefined): AgentActivity[] {
  if (shown) return running(roomId, shown)
  if (answer?.unchanged) return previous.filter(item => item.subjectId === `room:${roomId}`)
  return running(roomId, answer?.items ?? [])
}
