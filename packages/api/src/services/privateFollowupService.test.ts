import { PrivateFollowupService, projectPrivateFollowupHistory, privateFollowupTool } from './privateFollowupService.js'
import { privateScheduleTool, privateScheduleVisibility, preservePrivateScheduleHistory } from './privateScheduleService.js'
import { withdrawQueuedSchedules } from './scheduleToolService.js'
import { FollowupService, followupsEnabled } from './followupService.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initDatabase,closeDatabase,getDatabase,getRawDatabase,organizations,users,memberships,workspaces,workspaceMembers,agents,type AuthUserRow } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { SharedConversationService } from './sharedConversationService.js'
import { AgentMemoryService } from './agentMemoryService.js'
import { desktopNodeCapabilities } from '@synbeat/types'
import type { ExecutionNode } from './executionNodeService.js'

const start=Date.now(),device='desktop-11111111-1111-1111-1111-111111111111'
let clock=start,service:PrivateExecutionControlService,user:AuthUserRow,node:ExecutionNode
const poll=(active:Array<{id:string;cursor:number}>=[])=>service.poll(user,node,{version:1,active,busy_agents:[]})
const bind=(consent='consent-a')=>service.bind(user,node,{agent_id:'agent',session_id:'chat',enabled:true,consent_id:consent,workspace_ref:'local-agent:agent',workspace_name:'资料项目'})
const submit=(request='request-a')=>service.submit(user,'agent','chat',{request_id:request,message:'整理当前项目'})
const snapshot={phase:'working',output:'已经开始整理',approvals:[]}
beforeEach(()=>{
  closeDatabase();initDatabase(':memory:');clock=start;service=new PrivateExecutionControlService(()=>clock)
  const db=getDatabase(),now=new Date(start).toISOString()
  db.insert(organizations).values({id:'org',slug:'org',name:'Org',createdAt:now}).run()
  db.insert(users).values({publicId:'alice',username:'alice',email:'alice@example.test',passwordHash:'x',role:'user',status:'active',createdAt:now}).run()
  user=db.select().from(users).where(eq(users.publicId,'alice')).get()! as AuthUserRow
  Object.assign(user,{__jwtPayload:{org_id:'org'}})
  db.insert(memberships).values({id:'member',organizationId:'org',userId:user.id,role:'member',status:'active',createdAt:now}).run()
  db.insert(workspaces).values({id:'workspace',organizationId:'org',slug:'workspace',name:'Project',status:'active',createdBy:'alice',createdAt:now,updatedAt:now}).run()
  db.insert(workspaceMembers).values({id:'workspace-owner',organizationId:'org',workspaceId:'workspace',userId:user.id,role:'owner',status:'active',createdBy:'alice',createdAt:now,updatedAt:now}).run()
  db.insert(agents).values({id:'agent',organizationId:'org',name:'Assistant',createdBy:'alice',harnessKind:'dsh',harnessConfigJson:'{}',capabilitiesJson:'[]',createdAt:now}).run()
  getRawDatabase().prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,workspace_id,scope,runtime_session_json,created_at) VALUES ('chat','org','agent',?,'workspace','private',?,?)").run(user.id,JSON.stringify({type:'dsh',id:'chat',metadata:{execution_location:'hub-device'}}),new Date().toISOString())
  getRawDatabase().prepare("INSERT INTO shared_conversation_sessions VALUES ('chat','org',?,'agent','desktop-11111111-1111-1111-1111-111111111111',NULL)").run(user.id)
  getRawDatabase().prepare("INSERT INTO desktop_execution_nodes(id,organization_id,user_id,device_id,epoch,token_hash,name,heartbeat_at) VALUES ('node','org',?,?,'epoch','hash','Windows',?)").run(user.id,device,now)
  getRawDatabase().prepare("UPDATE desktop_execution_nodes SET capabilities_json=?").run(JSON.stringify(desktopNodeCapabilities(['pi','dsh'],'darwin',true)))
  node=getRawDatabase().prepare("SELECT * FROM desktop_execution_nodes WHERE id='node'").get() as ExecutionNode
})
afterEach(()=>{vi.restoreAllMocks();closeDatabase()})

const followups = () => new PrivateFollowupService()
const items = () => followups().list(user,'agent','chat').items
const action = () => ({action:'create' as const,title:'检查材料',instructions:'检查已交办材料的进展，完成则静默结束。',due_at:new Date(Date.now()+3600000).toISOString()})
const marker = () => '<!-- SYNBEAT_FOLLOWUP '+JSON.stringify(action())+' -->'
function complete(task: ReturnType<typeof submit>, text: string) {
  const at=new Date().toISOString()
  const history={version:1,device_id:device,session:{id:'chat',title:'资料整理',created_at:at},run:{id:task.id,state:'completed',started_at:at,ended_at:at,failure_message:'',messages:[{role:'user',content:task.message,created_at:at},{role:'assistant',content:text,created_at:at}]}}
  const report={revision:1,snapshot:{phase:'completed',output:text,approvals:[]},history}
  service.report(user,node,task.id,report)
  return report
}
function schedule() {
  bind();const task=submit();poll();privateFollowupTool(task.id,'create-call',action());const report=complete(task,'已安排跟进，可在工作台查看。')
  return {task,report,item:items()[0]}
}
function due() {getRawDatabase().prepare("UPDATE private_followups SET due_at=?").run(new Date(Date.now()-1000).toISOString())}
const history = () => projectPrivateFollowupHistory(getRawDatabase().prepare('SELECT * FROM messages ORDER BY id').all() as Array<Record<string,any>>)

describe('private recurring schedules',()=>{
  const plan=()=>({action:'create',name:'项目日报',instructions:'汇总本会话项目的进展',cron:'0 9 * * 1-5',timezone:'Asia/Shanghai',ends_at:null,notification:'changes',reason:'用户要求持续检查项目'})
  function createPlan() {
    bind();const task=submit();poll()
    const result=privateScheduleTool(task.id,'schedule-create',plan())
    complete(task,'已安排计划')
    return result
  }
  function firing(id:string,pollNow=true) {
    getRawDatabase().prepare("INSERT INTO schedule_runs(id,organization_id,schedule_id,trigger_key,status,notification_mode,queued_at) VALUES (?,'org',?,?,'running','changes',?)").run(id,recordId,id,new Date().toISOString())
    clock=Date.now()
    const task=submit('schedule:'+id)
    if(pollNow)poll()
    return task
  }
  let recordId:string
  it('binds plans to the private session, preserves timezone, deduplicates calls and isolates another session',()=>{
    bind();const task=submit();poll();const input=plan()
    const result=privateScheduleTool(task.id,'create',input)
    expect(result).toMatchObject({status:'created',agent_id:'agent',session_id:'chat',room_id:null,timezone:'Asia/Shanghai',source_run_id:task.id,notification_mode:'changes'})
    expect(privateScheduleTool(task.id,'create',input)).toEqual(result)
    expect(()=>privateScheduleTool(task.id,'create',{...input,name:'另一个'})).toThrow('更改参数')
    expect(()=>privateScheduleTool(task.id,'duplicate',input)).toThrow('同名')
    const raw=getRawDatabase()
    expect(raw.prepare('SELECT consent_id,execution_mode FROM schedules').get()).toEqual({consent_id:'consent-a',execution_mode:'device_loop'})
    raw.prepare("UPDATE schedules SET session_id='other-chat'").run()
    expect(privateScheduleTool(task.id,'list',{action:'list'})).toEqual({items:[]})
    expect(()=>privateScheduleTool(task.id,'pause',{action:'pause',id:result.id})).toThrow('不属于')
  })
  it('updates, pauses, resumes and cancels through the same workbench records',()=>{
    bind();const task=submit();poll();const result=privateScheduleTool(task.id,'create',plan())
    expect(privateScheduleTool(task.id,'change',{action:'update',id:result.id,cron:'0 17 * * 5',timezone:'Asia/Tokyo'})).toMatchObject({cron_expression:'0 17 * * 5',timezone:'Asia/Tokyo'})
    expect(privateScheduleTool(task.id,'pause',{action:'pause',id:result.id})).toMatchObject({enabled:false,next_run_at:null})
    expect(privateScheduleTool(task.id,'resume',{action:'resume',id:result.id})).toMatchObject({enabled:true})
    expect(privateScheduleTool(task.id,'cancel',{action:'cancel',id:result.id})).toMatchObject({status:'cancelled',enabled:false})
    expect(()=>privateScheduleTool(task.id,'resume-again',{action:'resume',id:result.id})).toThrow('已取消')
    complete(task,'已取消')
    expect(()=>privateScheduleTool(task.id,'late',{action:'list'})).toThrow('已结束')
  })
  it('rejects readonly changes, forged scope and short intervals',()=>{
    bind();const task=submit();poll()
    expect(()=>privateScheduleTool(task.id,'readonly',plan(),true)).toThrow('只读')
    expect(()=>privateScheduleTool(task.id,'scope',{...plan(),session_id:'other'})).toThrow('Unknown schedule field')
    expect(()=>privateScheduleTool(task.id,'fast',{...plan(),cron:'* * * * *'})).toThrow('15 分钟')
    expect(()=>privateScheduleTool(task.id,'complete',{action:'complete',summary:'test',notify:false})).toThrow('当前没有')
  })
  it.each([false,true])('publishes a check only after successful completion (notify=%s)',notify=>{
    recordId=String(createPlan().id);const task=firing('check')
    expect(service.view(user,'agent','chat').task?.automation).toBe('schedule')
    expect(privateScheduleVisibility(task.id)).toEqual({visible:0})
    privateScheduleTool(task.id,'conclusion',{action:'complete',summary:'检查完成',notify,...(notify?{message:'项目需要处理'}:{})})
    expect(privateScheduleVisibility(task.id)).toEqual({visible:0})
    const report=complete(task,'模型的过程输出不应直接发送')
    service.report(user,node,task.id,report)
    expect(privateScheduleVisibility(task.id)).toEqual({visible:Number(notify)})
    const visible=history().filter(row=>row.run_id===task.id)
    expect(visible.map(row=>row.content)).toEqual(notify?['项目需要处理']:[])
    expect(service.view(user,'agent','chat').task?.snapshot.final_text).toBe(notify?'项目需要处理':'')
  })
  it('does not publish failed or missing conclusions and prohibits self-renewal via either tool',()=>{
    recordId=String(createPlan().id);const task=firing('failed')
    expect(()=>privateScheduleTool(task.id,'renew',plan())).toThrow('后台检查')
    expect(()=>privateFollowupTool(task.id,'escape',action())).toThrow('不能自行')
    privateScheduleTool(task.id,'conclusion',{action:'complete',summary:'处理项目',notify:true,message:'不应发送'})
    getRawDatabase().prepare("UPDATE private_execution_tasks SET state='failed' WHERE id=?").run(task.id)
    expect(privateScheduleVisibility(task.id)).toEqual({visible:0})
    expect(history().filter(row=>row.run_id===task.id)).toEqual([])
    const missing=firing('missing');complete(missing,'没有提交结论')
    expect(privateScheduleVisibility(missing.id)).toEqual({visible:0})
    expect(getRawDatabase().prepare("SELECT error FROM schedule_runs WHERE id='missing'").get()).toMatchObject({error:expect.stringContaining('未提交结论')})
    preservePrivateScheduleHistory(recordId)
    getRawDatabase().prepare('DELETE FROM schedule_runs WHERE schedule_id=?').run(recordId)
    getRawDatabase().prepare('DELETE FROM schedules WHERE id=?').run(recordId)
    expect(privateScheduleVisibility(task.id)).toEqual({visible:0})
    expect(privateScheduleVisibility(missing.id)).toEqual({visible:0})
  })
  it('suppresses a stale scheduled notification and preserves that decision after deleting the plan',()=>{
    recordId=String(createPlan().id);const task=firing('stale')
    const raw=getRawDatabase(),at=new Date(Date.now()+1000).toISOString()
    raw.prepare("INSERT INTO runs(id,session_id,organization_id,state,started_at) VALUES ('new-run','chat','org','completed',?)").run(at)
    raw.prepare("INSERT INTO messages(organization_id,run_id,role,content,created_at) VALUES ('org','new-run','user','已经处理完了',?)").run(at)
    privateScheduleTool(task.id,'conclusion',{action:'complete',summary:'需要处理',notify:true,message:'请处理项目'})
    complete(task,'检查结束')
    expect(privateScheduleVisibility(task.id)).toEqual({visible:0})
    expect(raw.prepare("SELECT error FROM schedule_runs WHERE id='stale'").get()).toMatchObject({error:expect.stringContaining('新消息')})
    raw.prepare('DELETE FROM schedule_runs WHERE schedule_id=?').run(recordId)
    raw.prepare('DELETE FROM schedules WHERE id=?').run(recordId)
    expect(history().filter(row=>row.run_id===task.id)).toEqual([])
  })
  it('withdraws queued device work without cancelling already-running work',()=>{
    recordId=String(createPlan().id);const queued=firing('queued',false)
    withdrawQueuedSchedules(recordId)
    expect(service.view(user,'agent','chat').task?.state).toBe('cancelled')
    expect(poll()).toEqual([])
    expect(getRawDatabase().prepare("SELECT status FROM schedule_runs WHERE id='queued'").get()).toEqual({status:'cancelled'})
    expect(queued.id).toBeTruthy()
    const active=firing('active');withdrawQueuedSchedules(recordId)
    expect(service.view(user,'agent','chat').task).toMatchObject({id:active.id,state:'running'})
  })
})
describe('private conversation follow-ups',()=>{
  it('never interprets reply examples or intermediate text as follow-up operations',()=>{
    bind();const task=submit();poll()
    complete(task,'我考虑过这个写法：\n'+marker()+'\n最终不安排跟进。\n```html\n'+marker()+'\n```')
    expect(items()).toEqual([])
  })
  it('deduplicates tool calls, rejects rewritten IDs and denies operations after completion',()=>{
    bind();const task=submit();poll();const input=action()
    const first=privateFollowupTool(task.id,'same-call',input)
    expect(privateFollowupTool(task.id,'same-call',input)).toEqual(first)
    expect(items()).toHaveLength(1)
    expect(()=>privateFollowupTool(task.id,'same-call',{...input,title:'different'})).toThrow('更改参数')
    expect(()=>privateFollowupTool(task.id,'spoof',{...input,session_id:'other'})).toThrow()
    complete(task,'安排完成')
    expect(()=>privateFollowupTool(task.id,'same-call',input)).toThrow('已结束')
  })
  it('does not publish a staged conclusion when the run fails',async()=>{
    schedule();due();await followups().sweep();const task=poll()[0]!.task
    privateFollowupTool(task.id,'complete',{action:'complete',outcome:'attention',summary:'需要材料',notify:true,message:'请补材料'})
    expect(items()[0].visible).toBe(0)
    getRawDatabase().prepare("UPDATE private_execution_tasks SET state='failed',error='model failed' WHERE id=?").run(task.id)
    await followups().sweep()
    expect(items()[0]).toMatchObject({status:'failed',visible:0})
    expect(()=>privateFollowupTool(task.id,'late',{action:'complete',outcome:'completed',summary:'done',notify:false})).toThrow('已结束')
  })
  it('is enabled by default and only the agent owner can change the switch',()=>{
    expect(followupsEnabled('org','agent')).toBe(true)
    const config=new FollowupService()
    expect(()=>config.configure({...user,username:'bob'} as AuthUserRow,'agent',false)).toThrow()
    expect(()=>config.configure({...user,__jwtPayload:{org_id:'other'}} as AuthUserRow,'agent',false)).toThrow()
    config.configure(user,'agent',false);expect(followupsEnabled('org','agent')).toBe(false)
  })
  it('processes a trusted device completion once and preserves immutable upload receipts',()=>{
    const {task,report}=schedule()
    expect(items()).toHaveLength(1)
    expect(items()[0]).toMatchObject({status:'pending',agent_id:'agent',source_run_id:task.id})
    expect(service.report(user,node,task.id,report).state).toBe('completed')
    expect(items()).toHaveLength(1)
    expect(history().filter(m=>m.role==='assistant')[0].content).toContain('已安排跟进')
    expect(JSON.stringify(history())).not.toContain('SYNBEAT_FOLLOWUP')
    expect(service.view(user,'agent','chat').task?.snapshot.output).toContain('已安排跟进')
  })
  it('delivers policy through claimed task instructions, not a forged human message',()=>{
    bind();submit();const claimed=poll()[0]!.task
    expect(claimed.message).toBe('整理当前项目')
    expect(claimed.followup_instructions).toContain('manage_followup')
  })
  it('dispatches exactly once to the original authorized device and completes silently',async()=>{
    schedule();due();await followups().sweep();await followups().sweep()
    const item=items()[0];expect(item.status).toBe('queued')
    expect(getRawDatabase().prepare("SELECT COUNT(*) AS n FROM private_execution_tasks").get()).toEqual({n:2})
    const task=poll()[0]!.task
    expect(task).toMatchObject({id:item.run_id,automation:'followup',node_id:'node',consent_id:'consent-a'})
    privateFollowupTool(task.id,'complete-call',{action:'complete',outcome:'completed',summary:'材料已经完成',notify:false})
    expect(items()[0].status).not.toBe('completed')
    complete(task,'无需通知')
    expect(items()[0]).toMatchObject({status:'completed',result:'材料已经完成',visible:0})
    expect(history().some(m=>m.run_id===task.id)).toBe(false)
  })
  it('shows only the final useful notification and never a synthetic user check message',async()=>{
    schedule();due();await followups().sweep();const task=poll()[0]!.task
    privateFollowupTool(task.id,'complete-call',{action:'complete',outcome:'attention',summary:'需要确认',notify:true,message:'请补充确认材料。'})
    complete(task,'检查结束')
    const rows=history().filter(m=>m.run_id===task.id)
    expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({role:'finalAnswer',content:'请补充确认材料。'})
    expect(items()[0].status).toBe('attention')
  })
  it('waits offline and refuses to switch to a replacement consent',async()=>{
    schedule();due();getRawDatabase().prepare("UPDATE desktop_execution_nodes SET heartbeat_at='2000-01-01T00:00:00Z'").run()
    await followups().sweep();expect(items()[0]).toMatchObject({status:'pending',result:'等待设备上线'})
    bind('replacement');await followups().sweep();expect(items()[0].status).toBe('attention')
    expect(items()[0].result).toContain('授权已变化')
  })
  it('cancels pending and queued checks on disable and does not restore them on enable',async()=>{
    schedule();due();await followups().sweep();const item=items()[0]
    new FollowupService().configure(user,'agent',false)
    expect(items()[0].status).toBe('cancelled');expect(poll()).toEqual([])
    expect(getRawDatabase().prepare('SELECT state FROM private_execution_tasks WHERE id=?').get(item.run_id)).toEqual({state:'cancelled'})
    new FollowupService().configure(user,'agent',true);await followups().sweep();expect(items()[0].status).toBe('cancelled')
  })
  it('does not publish a stale reminder when another human message arrived',async()=>{
    schedule();due();await followups().sweep();const task=poll()[0]!.task
    const raw=getRawDatabase(),at=new Date(Date.now()+1000).toISOString()
    raw.prepare("INSERT INTO runs(id,session_id,organization_id,state,started_at) VALUES ('new-run','chat','org','completed',?)").run(at)
    raw.prepare("INSERT INTO messages(organization_id,run_id,role,content,created_at) VALUES ('org','new-run','user','已经处理完了',?)").run(at)
    privateFollowupTool(task.id,'complete-call',{action:'complete',outcome:'attention',summary:'尚未收到',notify:true,message:'请继续提供材料。'})
    complete(task,'检查结束')
    expect(items()[0].result).toContain('新消息');expect(history().some(m=>m.run_id===task.id)).toBe(false)
  })
  it('rejects foreign sessions and only edits checks before they start',async()=>{
    const {item}=schedule()
    expect(()=>followups().list(user,'agent','foreign')).toThrow()
    expect(()=>followups().list({...user,id:999} as AuthUserRow,'agent','chat')).toThrow()
    const later=new Date(Date.now()+7200000).toISOString()
    await followups().change(user,'agent','chat',item.id,{due_at:later});expect(items()[0].due_at).toBe(later)
    due();await followups().sweep()
    await expect(followups().change(user,'agent','chat',item.id,{due_at:later})).rejects.toThrow('尚未开始')
    await followups().change(user,'agent','chat',item.id,{action:'cancel'});expect(poll()).toEqual([])
  })
  it('reconciles a lost device lease without an open conversation or an automatic retry',async()=>{
    schedule();due();await followups().sweep();const task=poll()[0]!.task
    getRawDatabase().prepare("UPDATE private_execution_tasks SET lease_until='2000-01-01T00:00:00Z' WHERE id=?").run(task.id)
    await followups().sweep();expect(items()[0].status).toBe('interrupted')
    await followups().sweep();expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM private_execution_tasks').get()).toEqual({n:2})
  })
  it('does not self-renew or retry a check with a missing final result',async()=>{
    schedule();due();await followups().sweep();const task=poll()[0]!.task
    complete(task,marker());await followups().sweep()
    expect(items()).toHaveLength(1);expect(items()[0]).toMatchObject({status:'attention',visible:0})
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM private_execution_tasks').get()).toEqual({n:2})
  })
})
