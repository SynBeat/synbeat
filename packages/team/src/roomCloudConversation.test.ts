import { setLanguage } from './language'
import { workbenchRoomTasks } from './roomExecutionAuthority'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import type { RoomCloudTask } from './api'
import { roomCloudConversationJobs, roomCloudTaskJumpTarget, roomSteerDeliveries, steerDeliveryLabel } from './roomCloudConversation'
import { orderRoomConversation } from './roomConversationOrder'
import { roomAgentReply } from './roomAgentReply'
import { splitAgentTurn } from './agentTurnPresentation'

const task: RoomCloudTask = {
  id: 'job', room_id: 'room', agent_id: 'agent', agent_name: '管家', state: 'running', message: '请检查',
  created_at: '2026-12-04T02:00:00.000Z', started_at: '2026-12-04T02:00:01.000Z', ended_at: null,
  request_message_id: 'request', published_room_message_id: null, attempt: 1, version: 2,
  error: '', requires_review: false, can_control: true,
  snapshot: { phase: 'running', output: '正在核对', approvals: [], events: [{ kind: 'text', text: '正在核对' }] },
}

describe('PostgreSQL room conversation', () => {
  it.each([['queued','排队中'],['preparing','正在准备'],['retrying','等待重试']])('renders the actual %s phase before output starts', (phase,label) => {
    const [job]=roomCloudConversationJobs([{...task,state:'queued',snapshot:{phase,output:'',approvals:[],events:[]}}])
    expect(roomAgentReply(job)).toMatchObject({running:true,blocks:[],progress:{label}})
  })
  it('renders live output and locates the actual running message from the workbench', () => {
    const [job] = roomCloudConversationJobs([task])
    expect(roomAgentReply(job)).toMatchObject({ running: true, blocks: [{ kind: 'text', text: '正在核对' }] })
    expect(roomCloudTaskJumpTarget(task, [{ id: 'request' }, { id: 'room-stream:job', execution: { jobs: [job] } }])).toBe('room-stream:job')
  })

  it('keeps the work association on live team tasks for delivery gating',()=>{
    expect(roomCloudConversationJobs([{...task,work_delegation_id:'work-link'}])[0].work_delegation_id).toBe('work-link')
  })

  it.each(['collaboration', 'agent_team'] as const)('places the published %s reply at its surface-specific anchor', surface => {
    const finished = { ...task, state: 'completed', published_room_message_id: 'reply', ended_at: '2026-12-04T02:00:09.000Z' }
    const jobs = roomCloudConversationJobs([finished])
    const rows = orderRoomConversation([{ id: 'reply', ts: task.created_at, time: '' }, { id: 'other', ts: '2026-12-04T02:00:05.000Z', time: '' }], jobs, [], surface)
    expect(rows.map(row => row.id)).toEqual(surface === 'agent_team' ? ['reply', 'other'] : ['other', 'reply'])
    expect(rows.find(row => row.id === 'reply')?.ts).toBe(surface === 'agent_team' ? task.started_at : finished.ended_at)
    expect(roomCloudTaskJumpTarget(finished, rows)).toBe('reply')
  })

  it('keeps the final answer visible when completion arrives before room history',()=>{
    const events:NonNullable<RoomCloudTask['snapshot']['events']>=[{kind:'text',text:'检查中'},{kind:'tool',id:'read',name:'read',input:'{}',state:'completed',result:'ok'},{kind:'text',text:'检查完成'}]
    const running={...task,snapshot:{...task.snapshot,events,output:'检查中检查完成'}}
    const completed={...running,state:'completed',published_room_message_id:'reply',snapshot:{...running.snapshot,final_text:'检查完成'}}
    const present=(value:RoomCloudTask,history?:string)=>{
      const reply=roomAgentReply(roomCloudConversationJobs([value])[0],history)
      return splitAgentTurn(reply.blocks,reply)
    }
    for(const turn of [present(running),present(completed),present(completed,'检查完成')]){
      expect(turn.answer).toBe('检查完成')
      expect(turn.process).toHaveLength(2)
    }
  })

  it('keeps quiet workflow checks out of the conversation while they run', () => {
    expect(roomCloudConversationJobs([{ ...task, schedule_notification: 'changes' }])).toEqual([])
  })

  it('reports whether a re-@ into a running task was read by the Agent', () => {
    const steer = (id: string, delivery: 'pending' | 'delivered') => ({ kind: 'steering' as const, id, text: '补充', delivery })
    const deliveries = roomSteerDeliveries([
      { ...task, snapshot: { ...task.snapshot, events: [steer('mention:re-at:agent', 'pending')] } },
      { ...task, id: 'other', snapshot: { ...task.snapshot, events: [
        { kind: 'tool', id: 'steer:mention:old-at:agent', name: 'steer', input: '', state: 'failed' }, steer('mention:read-at:agent', 'delivered')] } },
    ])
    expect([...deliveries]).toEqual([['re-at', 'pending'], ['old-at', 'undelivered']])
    expect(steerDeliveryLabel('steer_sending', undefined)).toBe('发送中…')
    expect(steerDeliveryLabel('steer_pending', undefined)).toBe('待接收')
    expect(steerDeliveryLabel(undefined, 'pending')).toBe('待接收')
    expect(steerDeliveryLabel(undefined, 'undelivered')).toBe('本轮未接收')
    // Read by the Agent, an ordinary message, or a follow-up: nothing to report.
    expect(steerDeliveryLabel('steer', undefined)).toBeUndefined()
    expect(steerDeliveryLabel(undefined, undefined)).toBeUndefined()
    expect(steerDeliveryLabel('follow_up', undefined)).toBeUndefined()
  })

  it('omits superseded queued mentions from the conversation timeline', () => {
    expect(roomCloudConversationJobs([{ ...task, state: 'cancelled', superseded: true, error: '已合并至后续的 @ 提醒统一处理。' }])).toEqual([])
  })

  it('propagates model_requests retry progress from room cloud task snapshot', () => {
    const retrying: RoomCloudTask = {
      ...task,
      snapshot: { phase: 'waiting-model', output: '', approvals: [], events: [], model_requests: { attempts: 3, ok: 0, retrying: true, last_status: 429, last_error: '今日内测模型额度已用完。' } },
    }
    const [job] = roomCloudConversationJobs([retrying])
    expect(roomAgentReply(job).modelRetry).toEqual({ attempt: 3, status: 429, error: '今日内测模型额度已用完。' })
  })
})

it('only offers retries explicitly granted by the PG task projection', () => {
  for (const can_retry of [true, false, undefined]) {
    expect(roomCloudConversationJobs([{ ...task, state: 'failed', can_retry }])[0].can_retry).toBe(can_retry === true)
  }
})

it('dismisses only terminal retries and never hides active, review or approval items', () => {
  const failed = { ...task, state: 'failed' as const, can_retry: true }
  expect(workbenchRoomTasks([failed], [task.id])).toEqual({active: [], retryable: [failed], visible: []})
  expect(workbenchRoomTasks([failed], []).visible).toEqual([failed])
  for (const item of [task, { ...failed, requires_review: true },
    { ...failed, snapshot: { ...task.snapshot, approvals: [{ id: 'approval' }] } } as RoomCloudTask]) {
    expect(workbenchRoomTasks([item], [task.id]).active).toEqual([item])
  }
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
