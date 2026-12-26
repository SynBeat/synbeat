import { describe, expect, it } from 'vitest'
import { activityReads, approvalChangedFor, fallbackInterval, hubEvent, hubReconnected } from './hubEventPoll'

describe('hubEventPoll', () => {
  it('reads the Hub event from a window event and nothing from anything else', () => {
    expect(hubEvent(new CustomEvent('synbeat:hub-event', { detail: { type: 'approval.changed', room_id: 'r1' } }))).toEqual({ type: 'approval.changed', room_id: 'r1' })
    expect(hubEvent(new CustomEvent('synbeat:hub-event', { detail: 'approval.changed' }))).toBeUndefined()
    expect(hubEvent(new Event('synbeat:hub-event'))).toBeUndefined()
  })

  it('wakes the approvals of a private session only for an approval of that session', () => {
    const view = { agentId: 'a1', sessionId: 's1' }
    expect(approvalChangedFor({ type: 'approval.changed', agent_id: 'a1', session_id: 's1' }, view)).toBe(true)
    // Another session of the same Agent is not on screen.
    expect(approvalChangedFor({ type: 'approval.changed', agent_id: 'a1', session_id: 's2' }, view)).toBe(false)
    expect(approvalChangedFor({ type: 'approval.changed', agent_id: 'a2', session_id: 's1' }, view)).toBe(false)
    // A room approval is scoped by its room and says nothing about a private session.
    expect(approvalChangedFor({ type: 'approval.changed', room_id: 'r1' }, view)).toBe(false)
    // Other kinds of event are not about approvals.
    expect(approvalChangedFor({ type: 'execution.changed', agent_id: 'a1', session_id: 's1' }, view)).toBe(false)
    expect(approvalChangedFor(undefined, view)).toBe(false)
  })

  it('wakes the approvals of a room only for an approval of that room', () => {
    expect(approvalChangedFor({ type: 'approval.changed', room_id: 'r1' }, { roomId: 'r1' })).toBe(true)
    expect(approvalChangedFor({ type: 'approval.changed', room_id: 'r2' }, { roomId: 'r1' })).toBe(false)
    expect(approvalChangedFor({ type: 'approval.changed', agent_id: 'a1', session_id: 's1' }, { roomId: 'r1' })).toBe(false)
  })

  it('treats nothing but a reconnect as a reconnect', () => {
    expect(hubReconnected({ type: 'hub.reconnected' })).toBe(true)
    expect(hubReconnected({ type: 'approval.changed' })).toBe(false)
    expect(hubReconnected(undefined)).toBe(false)
  })

  it('keeps the polled interval where events are not pushed', () => {
    expect(fallbackInterval(true, 4000, 900)).toBe(4000)
    expect(fallbackInterval(false, 4000, 900)).toBe(900)
  })

  it('reads private conversations and rooms again only for the events that can change each', () => {
    const own = { private: true, rooms: false }, rooms = { private: false, rooms: true }, both = { private: true, rooms: true }
    // A private job, an approval in a private session, a session that received a reply or was read elsewhere.
    expect(activityReads({ type: 'execution.changed', session_id: 's1' })).toEqual(own)
    expect(activityReads({ type: 'approval.changed', session_id: 's1' })).toEqual(own)
    expect(activityReads({ type: 'session.changed', session_id: 's1' })).toEqual(own)
    // The same kinds of event, for a room.
    expect(activityReads({ type: 'execution.changed', room_id: 'r1' })).toEqual(rooms)
    expect(activityReads({ type: 'approval.changed', room_id: 'r1' })).toEqual(rooms)
    expect(activityReads({ type: 'team.room.changed', room_id: 'r1' })).toEqual(rooms)
    expect(activityReads({ type: 'team.room.members.changed', room_id: 'r1' })).toEqual(rooms)
    // What arrived while the connection was down is not known, and a workspace holds private Agents too.
    expect(activityReads({ type: 'hub.reconnected' })).toEqual(both)
    expect(activityReads({ type: 'workspace.access.changed' })).toEqual(both)
    expect(activityReads({ type: 'workspace.changed' })).toEqual(both)
    // A computer, an execution setting or a file moves neither.
    expect(activityReads({ type: 'device.changed' })).toBeUndefined()
    expect(activityReads({ type: 'binding.changed' })).toBeUndefined()
    expect(activityReads({ type: 'workspace.files.changed' })).toBeUndefined()
    expect(activityReads(undefined)).toBeUndefined()
  })
})
