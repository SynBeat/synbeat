import { CloudLoopTaskService } from './cloudLoopTaskService.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { initDatabase,closeDatabase,getDatabase,getRawDatabase,organizations,users,memberships,workspaces,workspaceMembers,agents,type AuthUserRow } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { SharedConversationService } from './sharedConversationService.js'
import { AgentMemoryService } from './agentMemoryService.js'
import { desktopNodeCapabilities } from '@synbeat/types'
import type { ExecutionNode } from './executionNodeService.js'

const start=Date.parse('2026-11-05T00:00:00.000Z'),device='desktop-11111111-1111-1111-1111-111111111111'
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
afterEach(()=>closeDatabase())
describe('private task control',()=>{
  it.each(['completed','cancelled'] as const)('continues only undelivered device steering after %s, once and with the original authorization',state=>{
    bind();const first=submit();poll()
    service.control(user,'agent','chat',first.id,{type:'steer',message:'already delivered',request_id:'delivered'})
    service.control(user,'agent','chat',first.id,{type:'steer',message:'next task',request_id:'pending'})
    const at=new Date(clock).toISOString()
    const report={revision:1,snapshot,history:{version:1,device_id:device,session:{id:'chat',title:'Task',created_at:at},run:{id:first.id,state,started_at:at,ended_at:at,failure_message:'',messages:[{role:'user',content:first.message,created_at:at},{role:'segmentBoundary',content:JSON.stringify({request_id:'delivered',at}),created_at:at},{role:'user',content:'already delivered',created_at:at}]}}}
    service.report(user,node,first.id,report)
    const next=service.view(user,'agent','chat').task!
    expect(next).toMatchObject({state:'queued',message:'next task',consent_id:'consent-a',continuation:{source_run_id:first.id,request_id:'pending'}})
    service.report(user,node,first.id,report)
    expect(service.view(user,'agent','chat').task?.id).toBe(next.id)
    expect(poll()[0]?.task.id).toBe(next.id)
  })
  it('keeps pending steering from running under a replacement workspace authorization',()=>{
    bind();const first=submit();poll()
    service.control(user,'agent','chat',first.id,{type:'steer',message:'next task',request_id:'pending'})
    const at=new Date(clock).toISOString()
    getRawDatabase().prepare("UPDATE private_execution_bindings SET consent_id='replacement' WHERE session_id='chat'").run()
    expect(()=>service.report(user,node,first.id,{revision:1,snapshot,history:{version:1,device_id:device,session:{id:'chat',title:'Task',created_at:at},run:{id:first.id,state:'cancelled',started_at:at,ended_at:at,failure_message:'',messages:[{role:'user',content:first.message,created_at:at}]}}})).toThrow()
    expect(getRawDatabase().prepare('SELECT count(*) AS n FROM private_execution_tasks').get()).toEqual({n:1})
  })
  it('preserves the client steering id through device delivery and retries',()=>{
    bind();const task=submit();poll()
    const command={type:'steer',message:'新的方向',request_id:'client-steer'}
    service.control(user,'agent','chat',task.id,command)
    service.control(user,'agent','chat',task.id,command)
    expect(poll([{id:task.id,cursor:0}])[0]!.commands).toEqual([{sequence:expect.any(Number),request_id:'client-steer',command:{type:'steer',message:'新的方向'}}])
  })
  it('shares saved permission settings with native device tasks while running',()=>{
    clock=Date.now()
    getRawDatabase().prepare("UPDATE desktop_execution_nodes SET heartbeat_at=?").run(new Date(clock).toISOString())
    bind()
    const control=new CloudLoopTaskService()
    const select=(mode:string)=>control.setPermissionMode(user,'agent','chat',{expected_consent_id:'consent-a',permission_mode:mode})
    expect(control.view(user,'agent','chat').permission_modes).toEqual(['request','auto','full'])
    select('full')
    const task=submit()
    poll()
    expect(control.view(user,'agent','chat')).toMatchObject({permission_mode:'full',task:{id:task.id,state:'running'}})
    select('request')
    expect(new CloudLoopTaskService().view(user,'agent','chat')).toMatchObject({permission_mode:'request',task:{id:task.id,state:'running'}})
    expect(()=>control.setPermissionMode(user,'agent','chat',{expected_consent_id:'stale',permission_mode:'full'})).toThrow('授权已变化')
  })
  it('keeps Hub-created DSH history and memory on the exact claimed device task',()=>{
    const db=getRawDatabase(),memory=new AgentMemoryService()
    db.prepare("UPDATE agents SET harness_kind='dsh' WHERE id='agent'").run()
    db.prepare("UPDATE sessions SET runtime_session_json=? WHERE id='chat'").run(JSON.stringify({type:'dsh',id:'chat',metadata:{execution_location:'hub-device'}}))
    db.prepare("INSERT INTO hub_conversation_requests VALUES ('org',?,'agent','create','chat')").run(user.id)
    node.capabilities_json=JSON.stringify(desktopNodeCapabilities(['pi'],'darwin',true))
    expect(()=>bind()).toThrow('支持 DSH')
    node.capabilities_json=JSON.stringify(desktopNodeCapabilities(['pi','dsh'],'darwin',true))
    db.prepare("UPDATE desktop_execution_nodes SET capabilities_json=? WHERE id='node'").run(node.capabilities_json)
    bind()
    const task=submit()
    expect(()=>service.deviceMemoryAuthority(user,node,task.id)).toThrow('任务已结束')
    expect(poll()[0]?.task.id).toBe(task.id)
    expect(()=>service.deviceMemoryAuthority(user,{...node,epoch:'other'},task.id)).toThrow()
    const authority=()=>service.deviceMemoryAuthority(user,node,task.id)
    expect(memory.invoke(user,'agent','chat',task.id,'memory-1',{action:'remember',scope:'agent',content:'Report fixture preference',expected_version:0},{
      signal:new AbortController().signal,deviceLoop:true,validate:authority,
    }).status).toBe('saved')
    expect(memory.view(user,'agent').content).toContain('Report fixture preference')
    expect(()=>service.control(user,'agent','chat',task.id,{type:'approval',id:'local-approval',decision:'approved',request_id:'web-approval'})).toThrow('授权设备')
    const at=new Date(clock).toISOString()
    const history={version:1,device_id:device,session:{id:'chat',title:'DSH',created_at:at},run:{id:task.id,state:'completed',started_at:at,ended_at:at,failure_message:'',messages:[{role:'user',content:task.message,created_at:at},{role:'assistant',content:'Done',created_at:at}]}}
    expect(()=>new SharedConversationService().upload(user,'org',{id:'agent',createdBy:'alice',harnessKind:'dsh'},'workspace',history)).toThrow('已派发任务')
    const report={revision:1,snapshot,history}
    expect(service.report(user,node,task.id,report)).toMatchObject({state:'completed',history:{run_id:task.id,history_order:1}})
    expect(service.report(user,node,task.id,report)).toMatchObject({state:'completed',history:{run_id:task.id,history_order:1}})
    expect(()=>authority()).toThrow('任务已结束')
    expect(service.view(user,'agent','chat').execution_preference).toBe('device_loop')
  })
  it('requires device consent and preserves offline target instead of choosing a cloud runtime',()=>{
    expect(()=>submit()).toThrow('请先在 App')
    bind();getRawDatabase().prepare("UPDATE desktop_execution_nodes SET heartbeat_at='2000-01-01T00:00:00Z'").run()
    const task=submit()
    expect(task.state).toBe('queued');expect(task.node_id).toBe('node')
    expect(service.view(user,'agent','chat').binding?.online).toBe(false)
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n:0})
  })
  it('deduplicates submissions and refuses changed content or a parallel task for the session',()=>{
    bind();const a=submit();expect(submit().id).toBe(a.id)
    expect(()=>service.submit(user,'agent','chat',{request_id:'request-a',message:'另一个操作'})).toThrow('标识已用于')
    expect(()=>submit('second')).toThrow('已有任务')
    expect(new PrivateExecutionControlService(()=>clock).view(user,'agent','chat').task?.id).toBe(a.id)
  })
  it('does not dispatch a queued message to a replacement authorization',()=>{
    bind('consent-new')
    expect(()=>service.submit(user,'agent','chat',{request_id:'queued',message:'follow up',expected_consent_id:'consent-old'})).toThrow('执行环境授权已变化')
    expect(service.view(user,'agent','chat').task).toBeNull()
    const request={request_id:'queued',message:'follow up',expected_consent_id:'consent-new'}
    const task=service.submit(user,'agent','chat',request)
    expect(service.submit(user,'agent','chat',request).id).toBe(task.id)
  })
  it('offers the same Run identity again after a lost delivery and renews only acknowledged active runs',()=>{
    bind();const task=submit()
    expect(poll()[0]?.task.id).toBe(task.id);expect(poll()[0]?.task.id).toBe(task.id)
    clock+=30000;poll([{id:task.id,cursor:0}]);clock+=20000
    expect(service.view(user,'agent','chat').task?.state).toBe('running')
    clock+=26000
    expect(service.view(user,'agent','chat').task?.state).toBe('interrupted')
    expect(poll()).toEqual([])
  })
  it('cancels queued work without starting a Run, and does not automatically retry interrupted work',()=>{
    bind();const task=submit()
    service.control(user,'agent','chat',task.id,{type:'cancel',request_id:'cancel'})
    expect(poll()).toEqual([])
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n:0})
    const next=submit('next');poll();clock+=46000
    expect(service.view(user,'agent','chat').task?.state).toBe('interrupted')
    expect(submit('next').id).toBe(next.id);expect(submit('next').state).toBe('interrupted')
  })
  it('keeps device approval details local and still persists cancellation',()=>{
    bind();const task=submit();poll()
    const approval={id:'approval-a',action_digest:'digest-a',tool_name:'bash',tool_input:'echo fixture',summary:'command',severity:'high',created_at:clock,timeout_ms:300000}
    expect(()=>service.report(user,node,task.id,{revision:1,snapshot:{...snapshot,approvals:[approval]}})).toThrow('不能上传')
    expect(()=>service.control(user,'agent','chat',task.id,{type:'approval',id:'approval-a',decision:'approved',request_id:'bad'})).toThrow('授权设备')
    service.control(user,'agent','chat',task.id,{type:'cancel',request_id:'stop'})
    expect(poll([{id:task.id,cursor:0}])[0]!.commands[0].command).toEqual({type:'cancel'})
  })
  it('writes completed device history once under the same task/Run identity',()=>{
    bind();const task=submit();poll()
    const now=new Date(clock).toISOString(),history={version:1,device_id:device,session:{id:'chat',title:'资料整理',created_at:now},run:{id:task.id,state:'completed',started_at:now,ended_at:now,failure_message:'',messages:[{role:'user',content:task.message,created_at:now},{role:'assistant',content:'完成',created_at:now}]}}
    const first=service.report(user,node,task.id,{revision:1,snapshot,history})
    const replay=service.report(user,node,task.id,{revision:1,snapshot,history})
    expect(first.history).toMatchObject({run_id:task.id,synced:true});expect(replay.state).toBe('completed')
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n:1})
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({n:2})
  })
  it('fences a restarted node or changed consent, and never resurrects its completed status',()=>{
    bind();const task=submit();poll()
    getRawDatabase().prepare("UPDATE desktop_execution_nodes SET epoch='new-epoch'").run()
    expect(service.view(user,'agent','chat').task?.state).toBe('interrupted')
    expect(poll()).toEqual([])
    bind('consent-b');const next=submit('new-task');poll();bind('consent-c')
    expect(service.view(user,'agent','chat').task?.id).toBe(next.id)
    expect(service.view(user,'agent','chat').task?.state).toBe('interrupted')
  })
  it('enforces user, agent, organization and workspace access independently of a device connection',()=>{
    bind();submit()
    expect(()=>service.view({...user,id:user.id+1} as AuthUserRow,'agent','chat')).toThrow('不存在')
    expect(()=>service.view(user,'other','chat')).toThrow('不存在')
    expect(()=>service.view({...user,__jwtPayload:{org_id:'other'}} as any,'agent','chat')).toThrow('不存在')
    expect(()=>service.view({...user,__jwtPayload:{org_id:'org',token_use:'worker'}} as any,'agent','chat')).toThrow('用户身份')
    getRawDatabase().prepare("UPDATE workspace_members SET status='removed'").run()
    expect(()=>service.view(user,'agent','chat')).toThrow('Workspace access')
  })
  it('rejects rewritten progress and wrong-session completion data',()=>{
    bind();const task=submit();poll();service.report(user,node,task.id,{revision:1,snapshot})
    expect(()=>service.report(user,node,task.id,{revision:1,snapshot:{...snapshot,output:'伪造'}})).toThrow('不能被改写')
    expect(()=>service.report(user,node,task.id,{revision:2,snapshot,history:{session:{id:'other'},run:{id:task.id}}})).toThrow('不匹配')
  })
  it('reports actual completion when a stop request arrives after the device already finished',()=>{
    bind();const task=submit();poll();service.control(user,'agent','chat',task.id,{type:'cancel',request_id:'late-stop'})
    const now=new Date(clock).toISOString(),history={version:1,device_id:device,session:{id:'chat',title:'资料整理',created_at:now},run:{id:task.id,state:'completed',started_at:now,ended_at:now,failure_message:'',messages:[{role:'user',content:task.message,created_at:now},{role:'assistant',content:'已经完成',created_at:now}]}}
    expect(service.report(user,node,task.id,{revision:1,snapshot,history}).state).toBe('completed')
  })

})
