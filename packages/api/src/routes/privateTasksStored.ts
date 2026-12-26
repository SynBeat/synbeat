import {watchTaskChanges} from '../services/privateTaskWake.js'
import {PostgresNativeTaskService} from '../services/postgresNativeTasks.js'
import {Hono,type Context} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {streamSSE} from '../sse.js'
import {z} from 'zod'
import {randomUUID} from 'node:crypto'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {ExecutionStoreError,PostgresConversationStore,PostgresExecutionSettingsStore,PostgresPrivateTaskStore,type PostgresDatabase,type TenantScope} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'

export interface StoredPrivateTasksOptions {available:()=>boolean;deviceAvailable?:()=>boolean;wake:()=>void}
const id=z.string().min(1).max(200)
const submit=z.object({request_id:id,message:z.string().min(1).max(65536),expected_consent_id:z.string().uuid()}).strict()
const cancel=z.object({type:z.literal('cancel'),request_id:id}).strict()
const approval=z.object({type:z.literal('approval'),request_id:id,id,action_digest:z.string().regex(/^[a-f0-9]{64}$/),decision:z.enum(['approved','rejected'])}).strict()
const review=z.object({type:z.literal('review'),request_id:id,settings_version:z.number().int().min(0).max(2147483646),process_stopped:z.literal(true).optional()}).strict()
const steer=z.object({type:z.literal('steer'),request_id:id,message:z.string().trim().min(1).max(8192)}).strict()
const parse=<T>(schema:z.ZodType<T>,v:unknown)=>{const r=schema.safeParse(v);if(!r.success)throw new ExecutionStoreError(422,'任务请求参数无效。');return r.data}
export function createStoredPrivateTaskRoutes(identity:IdentityStore,database:PostgresDatabase,options:StoredPrivateTasksOptions,signingEnv:NodeJS.ProcessEnv=process.env) {
  const router=new Hono(),sessionPath='/agents/:id/sessions/:sid',base=sessionPath+'/execution/tasks',auth=requireAuth(identity)
  for(const path of [base,base+'/*']) {
    router.use(path,auth)
    router.use(path,bodyLimit({maxSize:512*1024,onError:c=>c.json({detail:'任务请求过大。'},413)}))
    router.use(path,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  }
  const scope=(user:AuthUserRow):TenantScope=>({organizationId:(user as any).__membership.organizationId,userId:user.id})
  const store=(user:AuthUserRow)=>new PostgresPrivateTaskStore(database,scope(user))
  const unavailable=()=>new ExecutionStoreError(409,'任务执行服务尚未就绪。')
  const wake=()=>{try{options.wake()}catch{/* Polling still discovers the admission. */}}
  const run=(c:Context)=>({agent:c.req.param('id')!,session:c.req.param('sid')!})
  const retired=(deviceMode:string|undefined)=>deviceMode==='device_loop'
    ?new ExecutionStoreError(409,'「在所选电脑运行」已停用：智能体现在统一在云端运行，请重新选择执行环境以使用这台电脑的目录。'):null
  const launch=async(c:Context,message:string,requestId:string,input:{expectedConsent?:string;purpose?:'compact';retryOf?:string}={})=>{
    const {agent,session}=run(c),actor=scope(c.get('user')),repo=store(c.get('user'))
    const selected=await new PostgresExecutionSettingsStore(database,actor).getSelection(agent,session)
    const device=Boolean(selected.settings?.device_grant_id),deviceMode=selected.settings?.device_mode??undefined
    if(!selected.settings?.enabled||input.expectedConsent&&selected.settings.consent_id!==input.expectedConsent)
      throw new ExecutionStoreError(409,'请确认当前会话的执行授权。')
    const stopped=retired(deviceMode);if(stopped)throw stopped
    if(!options.available())throw unavailable()
    if(deviceMode==='cloud_loop'&&!selected.cloudDeviceOnline)throw unavailable()
    const task=await repo.submit(agent,session,{requestId,message,consentId:selected.settings.consent_id,
      executionTarget:device?'device':'cloud_sandbox',deviceMode,purpose:input.purpose,retryOf:input.retryOf})
    wake()
    return task
  }
  router.get('/agents/activity/private',auth,async c=>{
    c.header('Cache-Control','no-store')
    const conversations=new PostgresConversationStore(database,scope(c.get('user')))
    if(c.req.query('group_by')==='session'){
      // What a client written before the conversation on screen could be named asks for:
      // one row for every session that has unread replies.
      const [activity,unreads]=await Promise.all([store(c.get('user')).activity(),conversations.unreads(true)])
      return c.json({...activity,unreads})
    }
    // The conversation on screen is left out of its Agent's unread count by the client, so the
    // Hub sends that one count apart and otherwise one count per Agent.
    const agent=c.req.query('agent'),session=c.req.query('session')
    const valid=(id:string|undefined)=>Boolean(id)&&id!.length<=200&&!id!.includes('\0')
    const shown=valid(agent)&&valid(session)?{agentId:agent!,sessionId:session!}:undefined
    const [activity,unread]=await Promise.all([store(c.get('user')).activity(),conversations.unreadActivity(shown)])
    return c.json({...activity,...unread})
  })
  router.post(base,async c=> {
    const body=parse(submit,await c.req.json()),repo=store(c.get('user')),{agent,session}=run(c)
    const selection=await new PostgresExecutionSettingsStore(database,scope(c.get('user'))).getSelection(agent,session)
    const device=Boolean(selection.settings?.device_grant_id)
    const deviceMode=selection.settings?.device_mode??undefined
    const stopped=retired(deviceMode);if(stopped)throw stopped
    if(!options.available()) return c.json({detail:'任务执行服务尚未就绪。'},503)
    if(deviceMode==='cloud_loop'&&!selection.cloudDeviceOnline)return c.json({detail:'目标电脑尚未连接云端工具通道。'},503)
    const task=await repo.submit(agent,session,{requestId:body.request_id,message:body.message.trim(),consentId:body.expected_consent_id,
      executionTarget:device?'device':'cloud_sandbox',deviceMode,...(body.message.trim()==='/compact'?{purpose:'compact'}:{})},
      async (id,state)=>{
        // Subscribe before waking so a fast claim can ride the existing POST
        // response even when a proxy buffers the entire event stream.
        const changes=!device&&state==='queued'&&c.req.query('initial_progress')==='1'?watchTaskChanges(id):undefined
        try {
          wake()
          await changes?.wait(120)
        } finally {changes?.close()}
      })
    return c.json(task)
  })
  router.get(base+'/:taskId',async c=>c.json((await store(c.get('user')).get(c.req.param('id')!,c.req.param('sid')!,c.req.param('taskId')!)).task))
  router.post(base+'/:taskId/control',async c=> {
    const body=parse(z.union([cancel,approval,review,steer]),await c.req.json()),repo=store(c.get('user'))
    const agent=c.req.param('id')!,session=c.req.param('sid')!,task=c.req.param('taskId')!
    if(body.type==='cancel') {const result=await repo.cancel(agent,session,task);try{options.wake()}catch{}return c.json(result)}
    if(body.type==='approval') return c.json(await repo.decide(agent,session,task,body.id,body.action_digest,body.decision))
    if(body.type==='steer')return c.json(await repo.steer(agent,session,task,body.request_id,body.message))
    const current=await repo.get(agent,session,task)
    await new PostgresExecutionSettingsStore(database,scope(c.get('user'))).acknowledgeReview(agent,session,task,current.attempt,body.settings_version,body.process_stopped)
    return c.json((await repo.get(agent,session,task)).task)
  })
  const streams=new Map<string,number>();let total=0
  const streamTask=async(c:Context,taskId:string,legacy=false)=>{
    const actor=scope(c.get('user')),key=JSON.stringify(actor),repo=new PostgresPrivateTaskStore(database,actor)
    const {agent,session}=run(c)
    let current=await repo.get(agent,session,taskId)
    if(total>=256||(streams.get(key)??0)>=4) return c.json({detail:'实时连接过多，请关闭重复页面后重试。'},429)
    streams.set(key,(streams.get(key)??0)+1);total++
    return streamSSE(c,async stream=> {
      const changes=watchTaskChanges(taskId)
      const deadline=Date.now()+30*60*1000;let previous='',sentAt=0,output=''
      try {
        if(legacy)await stream.writeSSE({event:'run.started',data:JSON.stringify({run_id:taskId,session_id:session,source:'postgres'})})
        while(!stream.aborted&&Date.now()<deadline) {
          const {id,session_id,state,ended_at,error,snapshot,requires_review,revision}=current.task
          const data=JSON.stringify({id,session_id,state,ended_at,error,snapshot,requires_review,revision}),terminal=['completed','failed','cancelled','interrupted'].includes(state)
          if(data!==previous) {
            if(legacy){
              if(snapshot.output.startsWith(output)&&snapshot.output.length>output.length)
                await stream.writeSSE({event:'text_delta',data:JSON.stringify({run_id:taskId,delta:snapshot.output.slice(output.length)})})
              output=snapshot.output
              if(terminal)await stream.writeSSE({event:'run.'+state,data:JSON.stringify({run_id:taskId,final_text:output,message:error,source:'postgres'})})
            }else await stream.writeSSE({id:current.cursor,event:terminal?'run.'+state:'task.progress',data})
            previous=data;sentAt=Date.now()
          }
          else if(Date.now()-sentAt>=10000) {await stream.writeSSE({event:'heartbeat',data:'{}'});sentAt=Date.now()}
          if(terminal) break
          await changes.wait()
          if(stream.aborted)break
          // A long-lived stream does not keep a revoked/expired JWT alive.
          await auth(c,async()=>{})
          current=await repo.get(agent,session,taskId)
        }
      } finally {changes.close();total--;const count=(streams.get(key)??1)-1;if(count)streams.set(key,count);else streams.delete(key)}
    },async(_error,stream)=>{await stream.close()})
  }
  router.get(base+'/:taskId/events',c=>streamTask(c,c.req.param('taskId')!))
  const legacyPaths=['/runs','/subagents','/compact','/compact/:taskId','/submit','/cancel/:rid','/abort/:rid','/steer/:rid','/retry/:rid','/follow-up/:rid','/dead-letter/:rid']
  for(const path of legacyPaths)router.use(sessionPath+path,auth,bodyLimit({maxSize:512*1024,onError:c=>c.json({detail:'任务请求过大。'},413)}))
  router.get(sessionPath+'/runs',async c=>{
    const {agent,session}=run(c)
    return c.json(await store(c.get('user')).runs(agent,session))
  })
  router.get(sessionPath+'/subagents',async c=>{
    const {agent,session}=run(c)
    c.header('Cache-Control','no-store')
    return c.json(await store(c.get('user')).subagents(agent,session,c.req.query('run_id')))
  })
  for(const path of ['/cancel/:rid','/abort/:rid'])router.post(sessionPath+path,async c=>{
    const {agent,session}=run(c),repo=store(c.get('user'))
    const source=await repo.original(agent,session,c.req.param('rid')!)
    const result=await repo.cancel(agent,session,source.id);wake()
    return c.json({run_id:result.id,state:result.state})
  })
  router.post(sessionPath+'/steer/:rid',async c=>{
    const body=parse(z.object({instruction:z.string().trim().min(1).max(8192),request_id:id.optional()}).strict(),await c.req.json())
    const {agent,session}=run(c),repo=store(c.get('user'))
    const source=await repo.original(agent,session,c.req.param('rid')!)
    await repo.steer(agent,session,source.id,body.request_id??randomUUID(),body.instruction)
    return c.json({accepted:true,mode:'steer',run_id:source.id},202)
  })
  router.post(sessionPath+'/dead-letter/:rid',async c=>{
    const body=parse(z.object({reason:z.string().trim().min(1).max(500).optional()}).strict(),await c.req.json().catch(()=>({})))
    const {agent,session}=run(c)
    return c.json(await store(c.get('user')).markDeadLetter(agent,session,c.req.param('rid')!,body.reason??'人工标记为死信'))
  })
  for(const action of ['submit','retry','follow-up'] as const){
    router.post(sessionPath+'/'+action+(action==='submit'?'':'/:rid'),async c=>{
      const body=parse(z.object({message:z.string().trim().min(1).max(65536).optional(),request_id:id.optional(),
        expected_consent_id:z.string().uuid().optional()}).strict(),await c.req.json().catch(()=>({})))
      const {agent,session}=run(c)
      const source=action==='submit'?null:await store(c.get('user')).original(agent,session,c.req.param('rid')!)
      if(source&&!['failed','completed','interrupted','cancelled'].includes(source.state))throw new ExecutionStoreError(409,'请等待当前任务结束。')
      if(action==='retry'&&(!source?.prompt||source.state!=='failed'||source.dead_letter_reason))
        throw new ExecutionStoreError(409,'只有未标记为死信且保留原指令的失败任务可以重试。')
      const message=action==='retry'?source!.prompt:body.message
      if(!message)throw new ExecutionStoreError(422,'消息不能为空。')
      const task=await launch(c,message,body.request_id??randomUUID(),{expectedConsent:body.expected_consent_id,retryOf:action==='retry'?source!.id:undefined})
      return streamTask(c,task.id,true)
    })
  }
  router.post(sessionPath+'/compact',async c=>{
    const body=parse(z.object({instructions:z.string().trim().max(2000).optional(),request_id:id.optional()}).strict(),await c.req.json().catch(()=>({})))
    const {agent,session}=run(c),requestId=body.request_id??randomUUID()
    const native=await new PostgresNativeTaskService(database,scope(c.get('user')),signingEnv).compactIfNative(agent,session,requestId,body.instructions)
    const task=native??await launch(c,body.instructions||'保留续聊需要的信息。',requestId,{purpose:'compact'})
    return c.json({status:'queued',task_id:task.id},202)
  })
  router.get(sessionPath+'/compact/:taskId',async c=>{
    c.header('Cache-Control','no-store')
    const {agent,session}=run(c)
    if(c.req.param('taskId')!.startsWith('native-compact-')){
      const task=await new PostgresNativeTaskService(database,scope(c.get('user')),signingEnv).get(agent,session,c.req.param('taskId')!)
      return c.json({status:task.state==='unknown'?'failed':task.state,...(task.requiresReview?{error:'请在设备核对原生压缩任务的结果。'}:{})})
    }
    return c.json(await store(c.get('user')).compaction(agent,session,c.req.param('taskId')!))
  })
  return router
}
