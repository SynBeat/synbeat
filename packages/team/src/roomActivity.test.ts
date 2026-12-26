import { describe, expect, it } from 'vitest'
import type { RoomCloudTask } from './api'
import { cloudRoomActivity } from './roomActivity'

const task = (id: string, room: string, state = 'running', canControl = true): RoomCloudTask => ({
  id, room_id: room, agent_id: 'agent', agent_name: 'Worker', state, message: '', created_at: '', ended_at: null,
  request_message_id: '', published_room_message_id: null, attempt: 1, version: 1,
  snapshot: { phase: 'running', output: '', approvals: canControl ? [{ id: 'approval-' + id, action_digest: '', tool_name: 'write', tool_input: '{}', summary: 'write a file', severity: 'high', created_at: 0, timeout_ms: 60000 }] : [], events: [] },
  error: '', requires_review: false, can_control: canControl,
})

describe('what the poll records for a room of the task service', () => {
  it('reads the open conversation from what it already polls, whatever the Hub answered for the others', () => {
    const before = [{ id: 'room:r:t1', subjectId: 'room:r', agentId: 'agent', name: 'Worker', state: 'working' as const, approvals: [] }]
    const fromPolling = [task('t1', 'r'), task('t2', 'r', 'queued', false)]
    expect(cloudRoomActivity('r', before, fromPolling, { items: [], unchanged: true })).toEqual([
      { id: 'room:r:t1', subjectId: 'room:r', agentId: 'agent', name: 'Worker', state: 'approval', approvals: fromPolling[0].snapshot.approvals },
      { id: 'room:r:t2', subjectId: 'room:r', agentId: 'agent', name: 'Worker', state: 'working', approvals: [] },
    ])
  })
  it('keeps what it found before for another room while the Hub says nothing changed, and only for that room', () => {
    const previous = [
      { id: 'room:r:t1', subjectId: 'room:r', agentId: 'agent', name: 'Worker', state: 'working' as const, approvals: [] },
      { id: 'room:other:t9', subjectId: 'room:other', agentId: 'agent', name: 'Worker', state: 'working' as const, approvals: [] },
    ]
    expect(cloudRoomActivity('r', previous, undefined, { items: [], unchanged: true })).toEqual([previous[0]])
    expect(cloudRoomActivity('r', previous, undefined, { items: [task('t5', 'r')] })).toEqual([
      { id: 'room:r:t5', subjectId: 'room:r', agentId: 'agent', name: 'Worker', state: 'approval', approvals: [expect.objectContaining({ id: 'approval-t5' })] },
    ])
    expect(cloudRoomActivity('r', previous, undefined, undefined)).toEqual([])
  })
  it('leaves out tasks that are no longer running', () => {
    expect(cloudRoomActivity('r', [], undefined, { items: [task('done', 'r', 'completed'), task('failed', 'r', 'failed'), task('live', 'r')] })).toEqual([
      expect.objectContaining({ id: 'room:r:live' }),
    ])
  })
  it('does not accumulate the tasks of the open conversation over the sweeps of one poll after another', () => {
    // Before this was a function of its own, an unchanged answer made the sweep copy what it had
    // recorded for the open conversation, and then record what the conversation polls once more.
    let recorded: ReturnType<typeof cloudRoomActivity> = []
    const polled = [task('t1', 'r')]
    for (let sweep = 0; sweep < 4; sweep++) recorded = [...cloudRoomActivity('r', recorded, polled, { items: [], unchanged: true }), ...cloudRoomActivity('o', recorded.filter(item => item.subjectId === 'room:o'), undefined, { items: [task('t7', 'o')], unchanged: sweep > 0 })]
    expect(recorded.map(item => item.id)).toEqual(['room:r:t1', 'room:o:t7'])
  })
})
