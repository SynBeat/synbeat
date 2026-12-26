import type { AgentSession } from './api'

/** Deleted IDs are never reused. Keep only their IDs for this signed-in view: a newer read can
 * finish before an older one, so absence from a response cannot retire a deletion. */
export type DeletedSessions = Map<string, Set<string>>

export function forgetSession(deleted: DeletedSessions, agentId: string, sessionId: string) {
  let sessions = deleted.get(agentId)
  if (!sessions) deleted.set(agentId, sessions = new Set())
  sessions.add(sessionId)
}

export function isSessionDeleted(deleted: DeletedSessions, agentId: string, sessionId: string | undefined) {
  return Boolean(sessionId && deleted.get(agentId)?.has(sessionId))
}

export function withoutDeletedSessions(deleted: DeletedSessions, agentId: string, sessions: AgentSession[]): AgentSession[] {
  const gone = deleted.get(agentId)
  if (!gone?.size || !sessions.some(item => gone.has(item.id))) return sessions
  return sessions.filter(item => !gone.has(item.id))
}
