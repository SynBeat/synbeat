/**
 * What the Hub says about a session of this account: it was created, renamed,
 * closed or deleted, or it received a message or was read on another device.
 * The event names the session and carries nothing from it. The reader asks for
 * what it shows again, and each read keeps its own checks.
 */
export type SessionChange = { session_id: string; agent_id: string; state?: string }
export type SessionView = { agentId?: string; sessionId?: string }
export type SessionChangeActions = {
  /** Read the directory again. Agents are listed there by their latest activity and unread state. */
  directory: boolean
  /** Read the list of the open agent's sessions again. */
  list: boolean
  /** Check whether the history of the conversation on screen moved. */
  history: boolean
  /** The conversation on screen was deleted elsewhere. Show what the agent has left. */
  leave: boolean
}

/**
 * Decides what a session change touches, from what is on screen.
 *
 * The directory is the expensive read, so it is left alone exactly when nothing
 * in it can have moved: the change is an update to the conversation being read,
 * which keeps its own activity current. Every other update moves an unread state
 * or a latest activity somewhere in the directory.
 */
export function sessionChangeActions(change: SessionChange, view: SessionView): SessionChangeActions {
  const open = Boolean(view.agentId) && change.agent_id === view.agentId
  const shown = open && change.session_id === view.sessionId
  const deleted = change.state === 'deleted'
  return {
    directory: !shown || deleted || change.state !== 'updated',
    list: open && !deleted,
    history: shown && !deleted,
    leave: shown && deleted,
  }
}
