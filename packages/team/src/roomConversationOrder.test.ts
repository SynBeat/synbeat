import {describe,it,expect} from 'vitest'
import type {RoomAgentJob,TaskMessage} from './api'
import {orderRoomConversation} from './roomConversationOrder'
import {displayTime} from './displayTime'

describe('room reply ordering',()=>{
  const jobs=[
    {id:'glm',agent_id:'glm',run_id:'r1',created_at:'2026-11-01T14:17:45.021Z',started_at:'2026-11-01T14:17:45.925Z'},
    {id:'test',agent_id:'test',run_id:'r2',created_at:'2026-11-01T14:18:29.316Z',started_at:'2026-11-01T14:18:52.041Z'},
  ] as RoomAgentJob[]
  const durable=[
    {id:'glm-final',user:'glm',text:'first reply',sender_id:'glm',metadata:{runtime_run_id:'r1'},ts:'2026-11-01T14:18:51.575Z'},
    {id:'test-final',user:'test',text:'second reply',sender_id:'test',metadata:{runtime_run_id:'r2'},ts:'2026-11-01T14:19:14.492Z'},
  ] as Array<TaskMessage & {id:string}>
  const human={id:'human',ts:'2026-11-01T14:17:45.021Z'}
  const completed = jobs.map((job,index) => ({...job,status:'completed' as const,completed_at:durable[index].ts}))
  it('places a streaming recipient after its delivered sender even when queued earlier',()=>{
    const recipient={id:'room-execution:test',ts:jobs[1].created_at}
    const sender={id:'room-execution:glm',ts:jobs[0].created_at}
    expect(orderRoomConversation([recipient,human,sender],jobs,[]).map(row=>row.id)).toEqual(['human','room-execution:glm','room-execution:test'])
    const partial=[human,recipient,durable[0]]
    expect(orderRoomConversation(partial,[completed[0],jobs[1]],durable).map(row=>row.id)).toEqual(['human','glm-final','room-execution:test'])
    expect(orderRoomConversation([human,...durable],completed,durable).map(row=>row.id)).toEqual(['human','glm-final','test-final'])
  })
  it('keeps a recipient below its sender during streaming, then moves it past later human messages on completion',()=>{
    const laterUser={id:'later-human',ts:'2026-11-01T14:19:00.000Z'}
    const streaming={id:'room-stream:test',ts:jobs[1].created_at}
    const before=[human,durable[0],laterUser,streaming]
    expect(orderRoomConversation(before,[completed[0],{...jobs[1],status:'running'}],durable).map(row=>row.id)).toEqual(['human','glm-final','room-stream:test','later-human'])
    expect(orderRoomConversation([human,durable[0],laterUser,durable[1]],completed,durable).map(row=>row.id)).toEqual(['human','glm-final','later-human','test-final'])
  })
  it('keeps the live row in place and sorts the finals after intervening user messages',()=>{
    const laterUser={id:'later-human',ts:'2026-11-01T14:18:35.000Z'}
    const before=JSON.stringify(durable)
    const running={id:'room-stream:glm',ts:jobs[0].started_at}
    expect(orderRoomConversation([human,laterUser,durable[1],running],[jobs[0],completed[1]],durable).map(row=>row.id)).toEqual(['human','room-stream:glm','later-human','test-final'])
    expect(orderRoomConversation([human,laterUser,...durable].reverse(),completed,durable).map(row=>row.id)).toEqual(['human','later-human','glm-final','test-final'])
    expect(JSON.stringify(durable)).toBe(before)
  })

  describe.each([false,true])('agent teams with overlapping turns (postgres=%s)',postgres=>{
    // The analyst is queued early, then starts while the steward is still writing.
    const overlapping = [
      {...jobs[0],postgres,status:'running' as const},
      {...jobs[1],postgres,created_at:'2026-11-01T14:17:44.000Z',started_at:'2026-11-01T14:18:50.000Z',status:'running' as const},
    ]
    const live = overlapping.map(job=>({id:`room-stream:${job.id}`,ts:job.created_at,time:'queue time'}))
    const laterUser = {id:'later-human',ts:'2026-11-01T14:18:51.000Z',time:'human time'}
    const ids = (rows:Array<{id:string}>)=>rows.map(row=>row.id)
    const settled = overlapping.map((job,index)=>({...job,status:'completed' as const,completed_at:durable[index].ts}))

    it('does not move the steward below a streaming analyst when the steward completes',()=>{
      expect(ids(orderRoomConversation([laterUser,live[1],human,live[0]],overlapping,[],'agent_team')))
        .toEqual(['human','room-stream:glm','room-stream:test','later-human'])
      // The final reply can arrive before the job status does.
      for (const currentJobs of [overlapping,[settled[0],overlapping[1]]]) {
        expect(ids(orderRoomConversation([laterUser,live[1],human,durable[0]],currentJobs,durable,'agent_team')))
          .toEqual(['human','glm-final','room-stream:test','later-human'])
      }
      // Refresh rebuilds rows from persisted messages/jobs, in arbitrary arrival order.
      expect(ids(orderRoomConversation([laterUser,...durable,human].reverse(),settled,durable,'agent_team')))
        .toEqual(['human','glm-final','test-final','later-human'])
    })

    it('keeps the same order when the analyst completes first',()=>{
      const analystFirst = {...settled[1],completed_at:'2026-11-01T14:18:51.500Z'}
      const earlyReply = {...durable[1],ts:analystFirst.completed_at}
      const stewardLast = {...settled[0],completed_at:'2026-11-01T14:19:00.000Z'}
      const lateReply = {...durable[0],ts:stewardLast.completed_at}
      expect(ids(orderRoomConversation([earlyReply,live[0],laterUser,human],[overlapping[0],analystFirst],[earlyReply],'agent_team')))
        .toEqual(['human','room-stream:glm','test-final','later-human'])
      expect(ids(orderRoomConversation([earlyReply,lateReply,laterUser,human],[stewardLast,analystFirst],[earlyReply,lateReply],'agent_team')))
        .toEqual(['human','glm-final','test-final','later-human'])
    })

    it('places a new steward summary after the earlier turns, using each run separately',()=>{
      const summaryJob = {...settled[0],id:'summary',run_id:'r3',started_at:'2026-11-01T14:19:15.000Z',completed_at:'2026-11-01T14:19:20.000Z'}
      const summary = {...durable[0],id:'summary-final',ts:summaryJob.completed_at,metadata:{runtime_run_id:'r3'}}
      const messages = [...durable,summary]
      expect(ids(orderRoomConversation([summary,laterUser,...durable,human],[...settled,summaryJob],messages,'agent_team')))
        .toEqual(['human','glm-final','test-final','later-human','summary-final'])
    })

    it('uses the same start timestamp for streaming and delivered team rows without changing source records',()=>{
      const replies = durable.map(reply=>({...reply,time:'completion time'}))
      const before = JSON.stringify({replies,settled,live})
      const running = orderRoomConversation(live,overlapping,[],'agent_team')
      const completedRows = orderRoomConversation(replies,settled,replies,'agent_team')
      for (const [index,job] of overlapping.entries()) {
        expect(running[index]).toMatchObject({ts:job.started_at,time:displayTime(job.started_at!)})
        expect(completedRows[index]).toMatchObject({ts:job.started_at,time:displayTime(job.started_at!)})
      }
      expect(JSON.stringify({replies,settled,live})).toBe(before)
    })

    it('retains the start anchor for a tool-only relay report after reload',()=>{
      const relay = {...durable[0],id:'relay-report',sender_id:'other',metadata:{event:'agent_relay',from_agent_id:'glm',source_run_id:'r1'}}
      expect(ids(orderRoomConversation([live[1],relay,human],[settled[0],overlapping[1]],[relay],'agent_team')))
        .toEqual(['human','relay-report','room-stream:test'])
    })

    it('falls back for older jobs and messages without a linked run',()=>{
      const legacyJob = {...settled[0],started_at:null}
      const reply = {...durable[0],time:'completion time'}
      expect(orderRoomConversation([reply],[legacyJob],[reply],'agent_team')[0])
        .toMatchObject({ts:legacyJob.created_at,time:displayTime(legacyJob.created_at)})
      expect(orderRoomConversation([reply],[],[reply],'agent_team')[0]).toEqual(reply)
    })

    it('still moves completed ordinary group replies past live rows and intervening human messages',()=>{
      expect(ids(orderRoomConversation([durable[0],live[1],laterUser,human],[settled[0],overlapping[1]],durable,'collaboration')))
        .toEqual(['human','room-stream:test','later-human','glm-final'])
      expect(ids(orderRoomConversation([laterUser,...durable,human],settled,durable,'collaboration')))
        .toEqual(['human','later-human','glm-final','test-final'])
    })
  })
})
