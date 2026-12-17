import type { AgentActivity } from './useAgentActivity'

/** Sidebar status belongs to the conversation where the work actually runs. */
export function conversationActivityLabel(subjectId: string, activities: AgentActivity[], privateWorkRunning = false) {
  const current = activities.filter(activity => activity.subjectId === subjectId)
  if (current.some(activity => activity.state === 'approval')) return '等待授权'
  if (current.length || privateWorkRunning) return '工作中'
  return ''
}
