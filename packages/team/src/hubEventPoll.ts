/**
 * The parts of a Hub event that decide what it touches on screen.
 * Every Hub event reaches the whole app as a `synbeat:hub-event` window event.
 */
export type HubEventLike = { type?: string; agent_id?: string; session_id?: string; room_id?: string }

/** Reads the Hub event carried by a window event, if it carries one. */
export function hubEvent(event: Event): HubEventLike | undefined {
  const detail = (event as CustomEvent<unknown>).detail
  return detail && typeof detail === 'object' ? (detail as HubEventLike) : undefined
}

/**
 * True when the Hub said that an approval appeared or was settled for the place
 * on screen. A room reads its own approvals. A private session reads approvals
 * of that session alone: an approval of another session of the same Agent, or of
 * a room, does not change what this screen shows.
 */
export function approvalChangedFor(data: HubEventLike | undefined, view: { agentId?: string; sessionId?: string; roomId?: string }): boolean {
  if (!data || data.type !== 'approval.changed') return false
  if (view.roomId) return data.room_id === view.roomId
  return Boolean(view.agentId && data.agent_id === view.agentId && data.session_id === view.sessionId)
}

/**
 * True when the Hub said that the event connection is back. Whatever was missed
 * while it was down is caught up by reading again.
 */
export function hubReconnected(data: HubEventLike | undefined): boolean {
  return data?.type === 'hub.reconnected'
}

/**
 * The interval a poll keeps when the Hub pushes the events that would otherwise
 * arrive by polling. It is then only the fallback for a missed event. Without
 * pushed events the poll is the only way to learn of a change, so it keeps its
 * own interval.
 */
export function fallbackInterval(pushed: boolean, pushedMs: number, polledMs: number): number {
  return pushed ? pushedMs : polledMs
}

/** The two reads behind the list of conversations: private conversations and rooms. */
export type ActivityReads = { private: boolean; rooms: boolean }

/**
 * What the conversation list reads again after a Hub event. Each is read only for the events
 * that can change what it shows. A private job, an approval in a private session and a change
 * to a session never move what runs in a room. A change to a room, or to who is in it, never
 * moves a private conversation. A reconnect reads both: what arrived while the connection was
 * down is not known. Events of another kind change neither.
 */
export function activityReads(data: HubEventLike | undefined): ActivityReads | undefined {
  if (!data) return undefined
  const own: ActivityReads = { private: true, rooms: false }, rooms: ActivityReads = { private: false, rooms: true }
  switch (data.type) {
    case 'hub.reconnected': return { private: true, rooms: true }
    case 'session.changed': case 'agent.history.changed': return own
    case 'execution.changed': case 'approval.changed': return data.room_id ? rooms : own
    case 'team.room.changed': case 'team.room.members.changed': return rooms
    // A workspace holds private Agents too, so a change to it or to access to it is not assumed to leave them alone.
    case 'workspace.access.changed': case 'workspace.changed': return { private: true, rooms: true }
    default: return undefined
  }
}
