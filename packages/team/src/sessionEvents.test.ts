import { describe, expect, it } from 'vitest'
import { sessionChangeActions } from './sessionEvents'

const change = (state: string | undefined, sessionId = 's1', agentId = 'a1') => ({ session_id: sessionId, agent_id: agentId, state })
const none = { directory: false, list: false, history: false, leave: false }

describe('sessionChangeActions', () => {
  it('reads the directory alone when the change is in an agent that is not open', () => {
    for (const state of ['created', 'updated', 'deleted']) {
      expect(sessionChangeActions(change(state), { agentId: 'other', sessionId: 's1' })).toEqual({ ...none, directory: true })
      expect(sessionChangeActions(change(state), {})).toEqual({ ...none, directory: true })
    }
  })

  it('updates the conversation on screen without touching the directory', () => {
    // A message arrived, the title changed, or the same account read it on another device.
    expect(sessionChangeActions(change('updated'), { agentId: 'a1', sessionId: 's1' })).toEqual({ ...none, list: true, history: true })
    // An event that does not say what changed may have moved anything.
    expect(sessionChangeActions(change(undefined), { agentId: 'a1', sessionId: 's1' })).toEqual({ ...none, directory: true, list: true, history: true })
  })

  it('reads the directory as well when another session of the open agent changed', () => {
    // That session may now be unread, and the agent's place in the list may move.
    expect(sessionChangeActions(change('updated', 's2'), { agentId: 'a1', sessionId: 's1' })).toEqual({ ...none, directory: true, list: true })
    expect(sessionChangeActions(change('created', 's2'), { agentId: 'a1', sessionId: 's1' })).toEqual({ ...none, directory: true, list: true })
  })

  it('leaves the conversation on screen when it was deleted elsewhere, and only drops the list entry otherwise', () => {
    expect(sessionChangeActions(change('deleted'), { agentId: 'a1', sessionId: 's1' })).toEqual({ ...none, directory: true, leave: true })
    // The list is not read again for a deletion: the entry is removed where it is shown.
    expect(sessionChangeActions(change('deleted', 's2'), { agentId: 'a1', sessionId: 's1' })).toEqual({ ...none, directory: true })
  })

  it('never re-reads the history of a deleted conversation', () => {
    expect(sessionChangeActions(change('deleted'), { agentId: 'a1', sessionId: 's1' }).history).toBe(false)
  })
})
