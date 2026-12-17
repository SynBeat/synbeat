import { setLanguage } from './language'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import type { RoomAgentJob, TaskMessage } from './api'
import { isOwnChatMessage, roomExecutions, roomMessageJumpTarget, roomMessageReference } from './roomExecutionPresentation'
import { roomMessagePresentation } from './roomMessagePresentation'

const job = (extra: Partial<RoomAgentJob> = {}) => ({ id: 'root', chain_id: 'chain', hop: 0, agent_id: 'lead', run_id: 'r1', message_id: 'request', status: 'completed', created_at: '2026-10-29T00:00:00Z', progress: {}, ...extra }) as RoomAgentJob
const message = (id: string, run = 'r1', extra: Partial<TaskMessage> = {}) => ({ id, user: 'lead', text: id, sender_type: 'agent', sender_id: 'lead', metadata: { runtime_run_id: run }, ...extra }) as TaskMessage

it('aligns imported and current PG room messages using the account public ID', () => {
  const identity = { user_id: 'account-id', username: 'Alice' }
  const human = message('message', '', { sender_type: 'human', sender_id: identity.user_id, user: 'Previous display name' })
  expect(isOwnChatMessage({ ...human, metadata: { legacy_history: true } }, identity)).toBe(true)
  expect(isOwnChatMessage({ ...human, metadata: { execution_backend: 'postgres' } }, identity)).toBe(true)
  expect(isOwnChatMessage({ ...human, sender_id: 'other-id', user: 'Alice', metadata: { legacy_history: true } }, identity)).toBe(false)
  expect(isOwnChatMessage({ ...human, sender_id: 'alice' }, identity)).toBe(true)
  expect(isOwnChatMessage({ ...human, sender_type: 'agent' }, identity)).toBe(false)
})

describe('handoff quote navigation', () => {
  it('keeps an unloaded SQL reference clickable instead of declaring it deleted', () => {
    expect(roomMessageReference(message('reply','r2',{sequence:200,reply_to_message_id:'old-handoff'}),new Map())).toEqual({id:'old-handoff',author:'引用消息',text:'点击查看原消息'})
  })
  it('preserves the exact loaded source identity in a quote', () => {
    const source=message('source','r1',{user:'交接智能体',text:'请检查'})
    expect(roomMessageReference(message('reply','r2',{sequence:200,reply_to_message_id:'source'}),new Map([['source',source]]))).toEqual({id:'source',author:'交接智能体',text:'请检查'})
  })
  const original = message('original', '', { sender_type: 'human' })
  const relay = message('relay', '', { metadata: { event: 'agent_relay', source_message_id: 'original', from_agent_id: 'lead', from_agent_name: '审核员', source_run_id: 'r1', source_job_id: 'root', content: '请检查第三段' } })

  it('jumps from a hidden handoff to the exact sender reply, not the human root or another turn', () => {
    const messages = [original, message('unrelated', 'r0'), relay, message('sender-reply'), message('wrong-agent', 'r1', { sender_id: 'worker' })]
    const rows = roomMessagePresentation(messages, [job()], 'agent_team').conversation.map(item => ({ id: item.id! }))
    expect(rows.map(row => row.id)).not.toContain('relay')
    expect(roomMessageJumpTarget('relay', messages, [job()], rows)).toBe('sender-reply')
  })

  it('locates the live sender process before its durable reply arrives', () => {
    const sender = job({ status: 'running' })
    const rows = [{ id: 'original' }, { id: 'room-stream:root', execution: { jobs: [sender] } }]
    expect(roomMessageJumpTarget('relay', [original, relay], [sender], rows)).toBe('room-stream:root')
  })

  it('locates a grouped execution containing the handoff sender', () => {
    const sender = job({ task_id: 'work' })
    expect(roomMessageJumpTarget('relay', [original, relay], [sender], [{ id: 'room-execution:chain', execution: { jobs: [sender] } }])).toBe('room-execution:chain')
  })

  it('locates the combined report when a tool-only sender makes multiple handoffs', () => {
    const secondRelay = { ...relay, id: 'relay-2' }
    const messages = [original, relay, secondRelay]
    const rows = roomMessagePresentation(messages, [job()], 'agent_team').conversation.map(item => ({ id: item.id! }))
    expect(rows.map(row => row.id)).toEqual(['original', 'relay-2'])
    expect(roomMessageJumpTarget('relay', messages, [job()], rows)).toBe('relay-2')
  })

  it('resolves existing handoffs that reference a published reply directly', () => {
    const oldRelay = { ...relay, metadata: { event: 'agent_relay', from_agent_id: 'lead', source_message_id: 'sender-reply' } }
    expect(roomMessageJumpTarget('relay', [original, oldRelay, message('sender-reply')], [], [{ id: 'sender-reply' }])).toBe('sender-reply')
  })

  it('uses the exact source job if run metadata is absent', () => {
    const sourceRelay = { ...relay, metadata: { ...relay.metadata, source_run_id: undefined } }
    expect(roomMessageJumpTarget('relay', [original, sourceRelay, message('sender-reply')], [job()], [{ id: 'sender-reply' }])).toBe('sender-reply')
  })

  it('does not silently redirect a missing source to the original human or another agent turn', () => {
    expect(roomMessageJumpTarget('relay', [original, relay, message('unrelated', 'r0')], [], [{ id: 'original' }, { id: 'unrelated' }])).toBeUndefined()
    expect(roomMessageJumpTarget('deleted', [original], [], [{ id: 'original' }])).toBeUndefined()
  })

  it('preserves normal quotes and handoffs that are already visible', () => {
    expect(roomMessageJumpTarget('original', [original], [], [{ id: 'original' }])).toBe('original')
    expect(roomMessageJumpTarget('relay', [relay], [], [{ id: 'relay' }])).toBe('relay')
  })
})

describe('group execution ownership and completion handoff', () => {
  it('attaches a tool-only group process to its projected report without a duplicate row',()=>{
    const relays=['first','last'].map(id=>message(id,'',{sender_type:'system',metadata:{event:'agent_relay',from_agent_id:'lead',source_run_id:'r1',content:id}}))
    const projected=roomMessagePresentation(relays,[job()],'group').conversation
    expect(projected.map(row=>row.id)).toEqual(['last'])
    expect(roomExecutions([job()],relays,new Set(projected.map(row=>row.id!)))[0].replyId).toBe('last')
    expect(roomExecutions([job()],relays,new Set())[0].replyId).toBeUndefined()
    expect(roomExecutions([job({status:'running'})],relays,new Set(['last']))[0].replyId).toBeUndefined()
  })
  it('quotes the immediate handing-off agent and content for live and completed replies', () => {
    const source = message('original', '', { sender_type: 'human', text: '请检查文档' })
    const relay = message('relay', '', { sender_type: 'agent', metadata: { event: 'agent_relay', source_message_id: 'original', from_agent_name: '审核员', content: '请检查第三段' } })
    for (const status of ['running', 'completed'] as const) {
      const [execution] = roomExecutions([job({ message_id: 'relay', status })], [source, relay, message('final')], new Set(['final']))
      expect(execution.request).toMatchObject({id: 'relay', user: '审核员', text: '请检查第三段'})
    }
  })
  it('keeps simultaneous mentions independent while one Agent finishes before the other',()=>{
    const jobs=[job(),job({id:'second',agent_id:'worker',run_id:'r2',status:'running'})]
    const messages=[message('request','',{sender_type:'human'}),message('first-result'),message('second-result','r2',{sender_id:'worker'})]
    const visible=new Set(messages.map(message=>message.id!))
    const executions=roomExecutions(jobs,messages,visible)
    expect(executions).toHaveLength(2)
    expect(executions[0]).toMatchObject({replyId:'first-result',live:false,jobs:[{agent_id:'lead'}]})
    expect(executions[1]).toMatchObject({replyId:undefined,live:true,jobs:[{agent_id:'worker'}]})
    expect(executions[0].messages.map(message=>message.id)).not.toContain('second-result')
    const complete=roomExecutions([jobs[0],{...jobs[1],status:'completed'}],messages,visible)
    expect(complete.map(execution=>execution.replyId)).toEqual(['first-result','second-result'])
  })
  it('moves a settled chain onto its exact visible final reply, not another reply from the same agent', () => {
    const messages = [message('request', '', { sender_type: 'human' }), message('final'), message('unrelated', 'other')]
    const [execution] = roomExecutions([job()], messages, new Set(['request', 'final', 'unrelated']))
    expect(execution).toMatchObject({ replyId: 'final', live: false, request: { id: 'request' } })
    expect(execution.messages.map(item => item.id)).toEqual(['request', 'final'])
  })
  it('keeps the transient process until a final reply is actually present and visible', () => {
    expect(roomExecutions([job()], [], new Set())[0].replyId).toBeUndefined()
    expect(roomExecutions([job()], [message('internal')], new Set())[0].replyId).toBeUndefined()
    expect(roomExecutions([job({ status: 'running' })], [message('early')], new Set(['early']))[0]).toMatchObject({ live: true, replyId: undefined })
  })
  it('aggregates relays, retries and returning owners without borrowing other chains', () => {
    const jobs = [job({task_id:'work'}), job({task_id:'work', id: 'child', hop: 1, agent_id: 'worker', run_id: 'r2', message_id: 'relay' }), job({task_id:'work', id: 'returned', hop: 2, run_id: 'r3', message_id: 'return' })]
    const messages = [message('request', '', { sender_type: 'human' }), message('relay', '', { metadata: { event: 'agent_relay', chain_id: 'chain' } }), message('internal', 'r2', { sender_id: 'worker' }), message('final', 'r3'), message('wrong-agent', 'r3', { sender_id: 'someone' })]
    const [execution] = roomExecutions(jobs, messages, new Set(['request', 'final', 'wrong-agent']))
    expect(execution.replyId).toBe('final')
    expect(execution.jobs).toHaveLength(3)
    expect(execution.messages.map(item => item.id)).not.toContain('wrong-agent')
    expect(roomExecutions([...jobs, job({task_id:'work', id: 'retry', status: 'queued' })], messages, new Set(['final']))[0]).toMatchObject({ live: true, replyId: undefined })
  })
  it('keeps concurrent requests and explicit work separate even when the triggering message is shared', () => {
    const jobs = [job({ chain_id: undefined, task_id: 'work-one' }), job({ id: 'second', chain_id: undefined, task_id: 'work-two' }), job({ id: 'chat', chain_id: undefined, task_id: null })]
    expect(roomExecutions(jobs, [], new Set()).map(item => item.id)).toEqual(['work-one', 'work-two', 'chat'])
  })
  it('retains failed, interrupted and stopped runs without requiring a reply', () => {
    for (const status of ['failed', 'interrupted', 'cancelled'] as const) {
      expect(roomExecutions([job({ status })], [], new Set())[0]).toMatchObject({ live: false, replyId: undefined, jobs: [{ status }] })
    }
  })
  it('does not hide a later failed attempt behind an older successful answer', () => {
    const jobs = [job({task_id:'work'}), job({task_id:'work', id: 'later-failure', run_id: 'r2', status: 'failed', created_at: '2026-10-29T00:01:00Z' })]
    expect(roomExecutions(jobs, [message('old-final')], new Set(['old-final']))[0]).toMatchObject({ live: false, replyId: undefined })
  })
  it('does not mutate persisted messages or job ordering', () => {
    const jobs = [job({ id: 'later', created_at: '2026-10-29T00:01:00Z' }), job()]
    const messages = [message('final')]
    const before = JSON.stringify({ jobs, messages })
    roomExecutions(jobs, messages, new Set(['final']))
    expect(JSON.stringify({ jobs, messages })).toBe(before)
  })
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
