import { describe, expect, it } from 'vitest'
import type { RoomAgentJob, TaskMessage } from './api'
import { blockedRoomJobs, roomMessagePresentation, roomJobInConversation, roomJobProcessInConversation } from './roomMessagePresentation'
import {roomMessageJumpTarget,roomRequest} from './roomExecutionPresentation'
import { roomMessageView } from '../../core/src/db/postgres/roomMessages'
import { orderRoomConversation } from './roomConversationOrder'

const job = (extra: Partial<RoomAgentJob> = {}) => ({ id: 'root', chain_id: 'chain', hop: 0, initiated_by: 'human', agent_id: 'lead', run_id: 'r1', message_id: 'human', status: 'completed', created_at: '2026-10-28T00:00:00Z', completed_at: '2026-10-28T00:01:00Z', ...extra }) as RoomAgentJob
const msg = (id: string, extra: Partial<TaskMessage> = {}) => ({ id, user: 'lead', text: id, ts: null, sender_type: 'agent', sender_id: 'lead', ...extra }) as TaskMessage

describe('room conversation versus workbench projection', () => {
  it.each(['group','agent_team'] as const)('connects actual SQL relay metadata to its source turn in %s',surface=>{
    const relay=roomMessageView({id:'sql-relay',room_id:'room',sequence:2,sender_type:'agent',sender_agent_id:'lead',agent_name:'Lead',
      execution_job_id:'r1',relay_intent:'result',relay_target_name:'Worker',body:'Verified findings',created_at:'2026-10-28T00:01:00Z'}) as TaskMessage
    const source=job({id:'r1',postgres:true,started_at:'2026-10-28T00:00:01Z'})
    const projected=roomMessagePresentation([relay],[source],surface).conversation
    expect(projected).toMatchObject([{id:'sql-relay',text:'@Worker\n\nVerified findings',metadata:{runtime_run_id:'r1',event:undefined}}])
    expect(roomMessagePresentation([relay],[{...source,status:'running'}],surface).conversation).toEqual([])
    const final=msg('final',{metadata:{runtime_run_id:'r1'}})
    expect(roomMessagePresentation([relay,final],[source],surface).conversation).toEqual([final])
    // Navigation still works after the source job has fallen outside the task page.
    expect(roomMessageJumpTarget('sql-relay',[relay,final],[],[{id:'final'}])).toBe('final')
    if(surface==='agent_team')expect(orderRoomConversation(projected.map(row=>({...row,id:row.id!,time:''})),[source],[relay],surface)[0].ts).toBe(source.started_at)
  })
  it('keeps migrated notices and relay text intact without reconstructing a live team report',()=>{
    const messages=[msg('old-progress',{sender_type:'system',metadata:{event:'agent_progress',legacy_history:true}}),
      msg('old-relay',{sender_type:'system',metadata:{event:'agent_relay',legacy_history:true,from_agent_id:'lead',source_run_id:'old',content:'old relay'}})]
    expect(roomMessagePresentation(messages,[])).toMatchObject({conversation:messages,coordination:[]})
  })
  it.each(['group','agent_team'] as const)('hides SQL handoff cards without run metadata in %s',surface=>{
    const handoff=msg('handoff',{text:'Check this report',metadata:{execution_backend:'postgres',event:'agent_relay',from_agent_id:'lead',from_agent_name:'审核员',to_agent_name:'研究员',content:'Check this report',intent:'request'}})
    const reply=msg('reply',{sender_id:'worker',reply_to_message_id:'handoff'})
    const projected=roomMessagePresentation([handoff,reply],[],surface)
    expect(projected.conversation).toEqual([reply]);expect(projected.coordination).toEqual([handoff])
    expect(roomRequest('handoff',new Map([['handoff',handoff]]))).toMatchObject({id:'handoff',user:'审核员',text:'Check this report'})
  })
  it.each(['group','agent_team'] as const)('hides SQL handoff cards in %s while retaining their content and jump to the sender turn',surface=>{
    const handoff=msg('handoff',{metadata:{execution_backend:'postgres',event:'agent_relay',from_agent_id:'lead',from_agent_name:'审核员',source_run_id:'r1',content:'Check this report',intent:'request'}})
    const sender=msg('sender',{metadata:{runtime_run_id:'r1'}})
    const reply=msg('reply',{sender_id:'worker',reply_to_message_id:'handoff'})
    const messages=[sender,handoff,reply]
    const projected=roomMessagePresentation(messages,[job({postgres:true})],surface)
    expect(projected.conversation).toEqual([sender,reply])
    expect(projected.coordination).toEqual([handoff])
    expect(roomMessageJumpTarget('handoff',messages,[job({postgres:true})],projected.conversation.map(message=>({id:message.id!})))).toBe('sender')
    expect(roomRequest('handoff',new Map([['handoff',handoff]]))).toMatchObject({text:'Check this report',user:'审核员'})
    expect(roomMessagePresentation([handoff],[job({postgres:true,status:'running'})],surface).conversation).toEqual([])
    expect(roomMessagePresentation([handoff],[job({postgres:true})],surface).conversation).toMatchObject([{id:'handoff',text:'Check this report',metadata:{event:undefined}}])
  })
  it('keeps an early durable reply out of both chat timelines until the job settles', () => {
    const reply = msg('reply', { metadata: { runtime_run_id: 'r1' } })
    for (const surface of ['group', 'agent_team'] as const) {
      expect(roomMessagePresentation([reply], [job({status:'running'})], surface).conversation).toEqual([])
      expect(roomMessagePresentation([reply], [job()], surface).conversation).toEqual([reply])
    }
  })
  it('shows every team member reply in chat and respects explicit work', () => {
    const root = job(), child = job({ id: 'child', agent_id: 'worker', hop: 1, initiated_by: 'agent', run_id: 'r2' })
    const returned = job({ id: 'return', hop: 2, initiated_by: 'agent', run_id: 'r3' })
    const jobs = [root, child, returned]
    expect(roomJobInConversation(root, jobs, 'group')).toBe(false)
    expect(roomJobInConversation(root, jobs, 'agent_team')).toBe(true)
    expect(roomJobInConversation(child, jobs, 'agent_team')).toBe(true)
    expect(roomJobProcessInConversation(child, 'agent_team')).toBe(true)
    expect(roomJobProcessInConversation(child, 'group')).toBe(false)
    expect(roomJobInConversation(returned, jobs, 'agent_team')).toBe(true)
    expect(roomJobInConversation({ ...root, task_id: 'explicit-work' }, jobs, 'agent_team')).toBe(false)
    const messages = [msg('plan', { metadata: { runtime_run_id: 'r1' } }), msg('relay', { metadata: { event: 'agent_relay', from_agent_id: 'lead', source_run_id: 'r1', intent: 'request' } }), msg('child-reply', { sender_id: 'worker', metadata: { runtime_run_id: 'r2' } })]
    expect(roomMessagePresentation(messages, jobs, 'agent_team').conversation.map(message => message.id)).toEqual(['plan', 'child-reply'])
    expect(roomMessagePresentation(messages, jobs, 'agent_team').coordination.map(message => message.id)).toEqual(['relay'])
  })
  it('shows the real tool-only report under its sender, without duplicating normal final replies',()=>{
    const jobs=[job({agent_id:'worker',run_id:'r2',hop:1})]
    const report=msg('report',{sender_id:'worker',metadata:{event:'agent_relay',from_agent_id:'worker',from_agent_name:'Writer',to_agent_name:'Lead',source_run_id:'r2',content:'Verified findings',intent:'result'}})
    const projected=roomMessagePresentation([report],jobs,'agent_team').conversation
    expect(projected).toMatchObject([{id:'report',sender_id:'worker',text:'@Lead\n\nVerified findings',metadata:{runtime_run_id:'r2'}}])
    expect(roomMessagePresentation([report],jobs,'group').conversation).toEqual(projected)
    expect(projected[0].metadata?.event).toBeUndefined()
    expect(report.metadata?.event).toBe('agent_relay')
    const final=msg('reply',{sender_id:'worker',text:'Verified findings',metadata:{runtime_run_id:'r2'}})
    expect(roomMessagePresentation([report,final],jobs,'agent_team').conversation.map(row=>row.id)).toEqual(['reply'])
    expect(roomMessagePresentation([report],[job({...jobs[0],status:'running'})],'agent_team').conversation).toEqual([])
  })
  it('keeps the human request and final lead response while collecting delegation and member replies', () => {
    const messages = [msg('human', { sender_type: 'human' }), msg('lead-plan', { metadata: { runtime_run_id: 'r1' } }), msg('relay', { metadata: { event: 'agent_relay', from_agent_id: 'lead', source_run_id: 'r1', chain_id: 'chain', intent: 'request' } }), msg('worker', { sender_id: 'worker', metadata: { runtime_run_id: 'r2' } }), msg('final', { metadata: { runtime_run_id: 'r3' } })]
    const jobs = [job(), job({ id: 'child', hop: 1, initiated_by: 'agent', agent_id: 'worker', run_id: 'r2' }), job({ id: 'return', hop: 2, initiated_by: 'agent', run_id: 'r3' })]
    const normal=roomMessagePresentation(messages,jobs)
    expect(normal.conversation.map(message=>message.id)).toEqual(['human','lead-plan','worker','final'])
    expect(normal.coordination.map(message=>message.id)).toEqual(['relay'])
    const result = roomMessagePresentation(messages, jobs.map(job=>({...job,task_id:'work'})))
    expect(result.conversation.map(message => message.id)).toEqual(['human', 'final'])
    expect(result.coordination.map(message => message.id)).toEqual(['lead-plan', 'relay', 'worker'])
    expect(messages).toHaveLength(5)
  })
  it('retains explicit human-to-member answers, human relays, and legacy replies with unknown provenance', () => {
    const messages = [msg('answer', { sender_id: 'worker', metadata: { runtime_run_id: 'explicit' } }), msg('human-relay', { sender_type: 'human', metadata: { event: 'agent_relay', from_agent_id: null } }), msg('legacy')]
    expect(roomMessagePresentation(messages, [job({ agent_id: 'worker', run_id: 'explicit' })]).conversation).toHaveLength(3)
  })

  it.each(['group','agent_team'] as const)('keeps quiet monitoring traces out of %s while showing confirmed notifications',surface=>{
    const trigger=msg('quiet-trigger',{sender_type:'system',metadata:{event:'schedule_trigger',notification_mode:'changes'}})
    const relay=msg('quiet-relay',{metadata:{event:'agent_relay',notification_mode:'changes',from_agent_id:'lead',source_run_id:'r1',content:'Internal check result',intent:'result'}})
    const notification=msg('confirmed',{metadata:{runtime_run_id:'r2'}})
    const shown=roomMessagePresentation([trigger,relay,notification],[job(),job({run_id:'r2'})],surface)
    expect(shown.conversation.map(row=>row.id)).toEqual(['confirmed'])
    expect(shown.coordination.map(row=>row.id)).toEqual(['quiet-trigger','quiet-relay'])
  })
  it('keeps membership and failures while collecting routine system progress', () => {
    const messages = ['member_joined', 'team_action_failed', 'agent_started', 'work_linked', 'work_assigned', 'work_delegated', 'work_delivered'].map(event => msg(event, { sender_type: 'system', metadata: { event } }))
    expect(roomMessagePresentation(messages, []).conversation.map(message => message.id)).toEqual(['member_joined', 'team_action_failed', 'work_linked', 'work_assigned', 'work_delegated', 'work_delivered'])
  })
  it.each(['group','agent_team'] as const)('keeps SQL monitoring handoffs quiet in %s',surface=>{
    const relay=msg('quiet-sql',{metadata:{event:'agent_relay',execution_backend:'postgres',background_quiet:true,from_agent_id:'lead',intent:'request'}})
    expect(roomMessagePresentation([relay],[],surface)).toMatchObject({conversation:[],coordination:[{id:'quiet-sql'}]})
  })
  it('allows multiple explicitly addressed coordinators to return their final answers in a normal group', () => {
    const jobs = [job(), job({ agent_id: 'second', run_id: 'r2' }), job({ agent_id: 'lead', hop: 2, initiated_by: 'agent', run_id: 'returned' })]
    expect(roomMessagePresentation([msg('lead-final', { metadata: { runtime_run_id: 'returned' } })], jobs).conversation).toHaveLength(1)
  })
})

describe('actionable chain failure alerts', () => {
  it('suppresses an old failure after recovery, or while the same chain is still running', () => {
    const failure = job({ status: 'failed' }), recovery = job({ id: 'retry', completed_at: '2026-10-28T00:02:00Z' })
    expect(blockedRoomJobs([failure, recovery])).toEqual([])
    expect(blockedRoomJobs([failure, job({ id: 'active', status: 'running' })])).toEqual([])
    expect(blockedRoomJobs([failure])).toEqual([failure])
  })
})
