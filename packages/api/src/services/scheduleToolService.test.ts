import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { agents, closeDatabase, getDatabase, initDatabase, memberships, schedules, scheduleRuns, teamRoomAgentJobs, teamRoomMembers, teamRoomMessages, teamRooms, users, workspaces } from '@synbeat/core'
import type { RelayTurnContext, ScheduleAction } from '@synbeat/types'
import { ScheduleToolService, scheduleTiming, scheduledReply } from './scheduleToolService.js'
import { fireSchedule, recoverScheduleRuns, sweepOnce } from '../scheduleRunner.js'
import { reconcileRoomSchedules } from './roomScheduleService.js'

const context:RelayTurnContext={organizationId:'org',roomId:'room',fromAgentId:'agent',requesterUserId:1,messageId:'source',chainId:'source',hop:0}
const operation:ScheduleAction={action:'create',name:'巡检',instructions:'检查材料，只报告新变化。',cron:'0 9 * * *',timezone:'Asia/Shanghai',ends_at:null,notification:'changes',reason:'用户要求每天检查材料。'}
const service=new ScheduleToolService()
beforeEach(()=>{
  const db=initDatabase(':memory:'),now=new Date().toISOString()
  db.insert(users).values({id:1,publicId:'u',username:'alice',passwordHash:'x'}).run()
  db.insert(memberships).values({id:'member',organizationId:'org',userId:1,role:'member'}).run()
  db.insert(workspaces).values({id:'ws',organizationId:'org',slug:'ws',name:'Space',visibility:'organization',createdBy:'alice'}).run()
  db.insert(agents).values({id:'agent',organizationId:'org',name:'Agent',harnessKind:'pi',createdBy:'alice'}).run()
  db.insert(teamRooms).values({id:'room',organizationId:'org',workspaceId:'ws',name:'Team',createdByUserId:1,createdBy:'alice'}).run()
  db.insert(teamRoomMembers).values([{id:'human',organizationId:'org',roomId:'room',subjectType:'user',subjectId:'1',role:'owner',addedBy:'alice',joinedAt:now,updatedAt:now},{id:'agent-member',organizationId:'org',roomId:'room',subjectType:'agent',subjectId:'agent',role:'member',addedBy:'alice',joinedAt:now,updatedAt:now}]).run()
  db.insert(teamRoomMessages).values({id:'source',organizationId:'org',roomId:'room',sequence:1,senderType:'human',senderId:'1',body:'每天检查材料，有变化再告诉我。',createdAt:now}).run()
  db.insert(teamRoomAgentJobs).values({id:'source-job',organizationId:'org',roomId:'room',workspaceId:'ws',messageId:'source',agentId:'agent',requestedByUserId:1,chainId:'source',status:'running',createdAt:now}).run()
})
afterEach(()=>closeDatabase())
const create=()=>service.action(context,operation,'create') as {id:string;next_run_at:string}

describe('agent-created recurring schedules',()=>{
  it('persists attribution, binds identity, deduplicates retries and protects completed or revoked runs',()=>{
    const first=create()
    expect(create()).toEqual(first)
    expect(getDatabase().select().from(schedules).all()).toMatchObject([{userId:1,agentId:'agent',roomId:'room',workspaceId:'ws',sourceMessageId:'source',createdByAgentId:'agent',notificationMode:'changes'}])
    expect(()=>service.action(context,{...operation,name:'改参'},'create')).toThrow('不能更改参数')
    expect(()=>service.action(context,{...operation,room_id:'forged'} as any,'forged')).toThrow('Unknown')
    expect(()=>service.action(context,operation,'another')).toThrow('同名')
    expect(()=>service.action({...context,readOnly:true},{action:'pause',id:first.id},'readonly')).toThrow('只读')
    getDatabase().update(teamRoomAgentJobs).set({status:'completed'}).run()
    expect(()=>create()).toThrow('当前执行')
  })
  it('rejects invalid timezones, seconds, dense schedules and elapsed cutoffs',()=>{
    expect(()=>scheduleTiming('0 9 * * *','Mars/Olympus',null)).toThrow()
    expect(()=>scheduleTiming('* * * * *','UTC',null)).toThrow('15 分钟')
    expect(()=>scheduleTiming('0 * * * * *','UTC',null)).toThrow('五段')
    expect(()=>scheduleTiming('0 9 * * *','UTC','2020-01-01T00:00:00Z')).toThrow('未来')
    expect(scheduleTiming('0 9 * * *','Asia/Shanghai',null,new Date('2026-11-26T00:00:00Z')).next).toBe('2026-11-26T01:00:00.000Z')
  })
  it('enqueues one group job across duplicate firings and restart, and pause withdraws it',async()=>{
    const plan=create(),db=getDatabase()
    await fireSchedule(plan.id,{triggerKey:'tick'})
    await fireSchedule(plan.id,{triggerKey:'tick'})
    recoverScheduleRuns();await sweepOnce()
    const firing=db.select().from(scheduleRuns).get()!
    expect(firing).toMatchObject({status:'queued',roomJobId:expect.any(String)})
    expect(db.select().from(teamRoomAgentJobs).all()).toHaveLength(2)
    const paused=service.action(context,{action:'pause',id:plan.id},'pause')
    expect(paused).toMatchObject({enabled:false,next_run_at:null})
    expect(db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id,firing.roomJobId!)).get()?.status).toBe('cancelled')
    service.action(context,{action:'resume',id:plan.id},'resume')
    expect(db.select().from(schedules).get()?.enabled).toBe(true)
    service.action(context,{action:'cancel',id:plan.id},'cancel')
    expect(db.select().from(schedules).get()?.cancelledAt).toBeTruthy()
    expect(()=>service.action(context,{action:'resume',id:plan.id},'resume-again')).toThrow('已取消')
  })
  it('leaves started work running when paused and commits quiet results only after successful work',async()=>{
    const plan=create(),db=getDatabase()
    await fireSchedule(plan.id,{triggerKey:'tick'})
    const firing=db.select().from(scheduleRuns).get()!
    db.update(teamRoomAgentJobs).set({status:'running',startedAt:new Date().toISOString()}).where(eq(teamRoomAgentJobs.id,firing.roomJobId!)).run()
    const job=db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id,firing.roomJobId!)).get()!
    const check={...context,messageId:job.messageId,chainId:job.chainId!}
    expect(()=>service.action(check,operation,'renew')).toThrow('不能自行')
    service.action(check,{action:'complete',notify:false,summary:'材料没有变化。'},'complete')
    expect(scheduledReply(job.id,job.chainId!,'模型输出不应自动通知')).toBe('')
    service.action(context,{action:'pause',id:plan.id},'pause')
    expect(db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id,job.id)).get()?.status).toBe('running')
    db.update(teamRoomAgentJobs).set({status:'completed',completedAt:new Date().toISOString()}).where(eq(teamRoomAgentJobs.id,job.id)).run()
    reconcileRoomSchedules()
    expect(db.select().from(scheduleRuns).get()).toMatchObject({status:'completed',resultText:'材料没有变化。'})
  })
  it('fails quiet chains without a confirmed conclusion and never publishes a failed result',async()=>{
    const plan=create(),db=getDatabase()
    await fireSchedule(plan.id,{triggerKey:'missing'})
    const firing=db.select().from(scheduleRuns).get()!
    const job=db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id,firing.roomJobId!)).get()!
    expect(()=>scheduledReply(job.id,job.chainId!,'unconfirmed text')).toThrow('未提交')
    db.update(teamRoomAgentJobs).set({status:'completed',completedAt:new Date().toISOString()}).where(eq(teamRoomAgentJobs.id,job.id)).run()
    reconcileRoomSchedules()
    expect(db.select().from(scheduleRuns).get()).toMatchObject({status:'failed',error:expect.stringContaining('最终检查结论')})
  })
  it('skips revoked membership and expires plans without creating new room work',async()=>{
    const plan=create(),db=getDatabase()
    db.update(teamRoomMembers).set({status:'removed'}).where(eq(teamRoomMembers.id,'agent-member')).run()
    await fireSchedule(plan.id,{triggerKey:'revoked'})
    expect(db.select().from(scheduleRuns).get()).toMatchObject({status:'skipped',error:expect.stringContaining('离开')})
    db.update(schedules).set({expiresAt:'2020-01-01T00:00:00Z',nextRunAt:'2020-01-01T00:00:00Z'}).run()
    await sweepOnce()
    expect(db.select().from(schedules).get()).toMatchObject({enabled:false,nextRunAt:null})
    expect(db.select().from(teamRoomAgentJobs).all()).toHaveLength(1)
  })
})
