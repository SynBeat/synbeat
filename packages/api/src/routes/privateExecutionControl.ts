import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { streamSSE } from '../sse.js'
import { getRawDatabase, HttpError } from '@synbeat/core'
import { PRIVATE_TASK_TERMINAL } from '@synbeat/types'
import { CloudLoopTaskService } from '../services/cloudLoopTaskService.js'
import { organizationIdForUser, requireUser } from '../middleware/auth.js'
import { PrivateExecutionControlService } from '../services/privateExecutionControlService.js'
import { NativeRuntimeTaskService } from '../services/nativeRuntimeTaskService.js'
import { RemoteToolQueueService } from '../services/remoteToolQueueService.js'
import { CloudSandboxService } from '../services/cloudSandboxService.js'
import { DeviceWorkspaceService } from '../services/deviceWorkspaceService.js'

export function createPrivateExecutionControlRoutes(service = new PrivateExecutionControlService(),cloud=new CloudLoopTaskService(),sandboxes=new CloudSandboxService()) {
  const router = new Hono()
  const devices = new DeviceWorkspaceService()
  const native = new NativeRuntimeTaskService()
  router.get('/activity/private', c => {
    const user = requireUser(c)
    if (user.token_use === 'worker' || (user as any).__jwtPayload?.token_use === 'worker') throw new HttpError(403, '私人任务需要用户身份。')
    const org = organizationIdForUser(user)
    const db = getRawDatabase()
    const items = []
    for (const table of ['cloud_tool_tasks', 'private_execution_tasks', 'native_runtime_tasks'] as const) {
      const candidates = db.prepare(`SELECT id,agent_id,session_id FROM ${table} WHERE organization_id=? AND user_id=? AND state IN ('queued','running','cancelling')`).all(org, user.id) as Array<{id: string; agent_id: string; session_id: string}>
      for (const row of candidates) {
        try {
          const args = [user, row.agent_id, row.session_id, row.id] as const
          const task = table === 'cloud_tool_tasks' ? cloud.taskProgress(...args) : table === 'private_execution_tasks' ? service.taskProgress(...args) : native.get(...args)
          if (['queued','running','cancelling'].includes(task.state)) items.push({ ...row, approvals: 'snapshot' in task ? task.snapshot.approvals.map(a => ({id:a.id,summary:a.summary})) : [] })
        } catch (error) {
          if (!(error instanceof HttpError && [403,404,409].includes(error.statusCode))) throw error
        }
      }
    }
    return c.json({items}, 200, {'Cache-Control':'no-store'})
  })
  router.get('/:id/device-workspaces', c => c.json({ items: devices.grants(requireUser(c), c.req.param('id')) }, 200, { 'Cache-Control': 'no-store' }))
  router.delete('/:id/device-workspaces/:grantId', c => {
    devices.revoke(requireUser(c), c.req.param('id'), c.req.param('grantId'))
    return c.json({ ok: true })
  })
  router.get('/:id/sessions/:sid/tool-execution', c => c.json(new RemoteToolQueueService().view(requireUser(c),c.req.param('id'),c.req.param('sid'))))
  router.use('/:id/sessions/:sid/execution/*', bodyLimit({maxSize:1024*1024,onError:c=>c.json({detail:'任务请求过大。'},413)}))
  router.get('/:id/sessions/:sid/execution', c => {
    const user = requireUser(c), agent = c.req.param('id'), sid = c.req.param('sid')
    return c.json({ ...cloud.view(user, agent, sid), device_workspaces: devices.grants(user, agent) },200,{'Cache-Control':'no-store'})
  })
  router.get('/:id/sessions/:sid/execution/tasks/:taskId/events', c => {
    const user=requireUser(c),agent=c.req.param('id'),sid=c.req.param('sid'),run=c.req.param('taskId')
    const progress=()=>run.startsWith('local-')?service.taskProgress(user,agent,sid,run):cloud.taskProgress(user,agent,sid,run)
    let task=progress()
    return streamSSE(c,async stream=>{
      let previous='',lastSent=0
      while(!stream.aborted){
        const finished=(PRIVATE_TASK_TERMINAL as readonly string[]).includes(task.state)
        const {id,session_id,state,ended_at,error,snapshot,requires_review}=task
        const data=JSON.stringify({id,session_id,state,ended_at,error,snapshot,requires_review})
        if(data!==previous){
          const event=finished?`run.${task.state==='interrupted'?'failed':task.state}`:'task.progress'
          await stream.writeSSE({event,data})
          previous=data;lastSent=Date.now()
        }else if(Date.now()-lastSent>=10000){
          await stream.writeSSE({event:'heartbeat',data:'{}'})
          lastSent=Date.now()
        }
        if(finished)break
        await stream.sleep(250)
        if(!stream.aborted)task=progress()
      }
    },async (_error,stream)=>{await stream.close()})
  })
  router.post('/:id/sessions/:sid/execution/config',async c=>c.json(cloud.configure(requireUser(c),c.req.param('id'),c.req.param('sid'),await json(c.req.raw))))
  router.post('/:id/sessions/:sid/execution/permission-mode',async c=>c.json(cloud.setPermissionMode(requireUser(c),c.req.param('id'),c.req.param('sid'),await json(c.req.raw))))
  const json = async (request:Request) => { try{const value=await request.json();if(!value||typeof value!=='object'||Array.isArray(value))throw new Error();return value}catch{throw new HttpError(422,'请求格式无效。')} }
  router.post('/:id/sessions/:sid/execution/device-workspace', async c => {
    const user = requireUser(c), agent = c.req.param('id'), sid = c.req.param('sid')
    const value = await json(c.req.raw)
    getRawDatabase().transaction(() => {
      devices.select(user, agent, sid, value.grant_id, value.mode)
      if (value.cloud_config !== undefined) cloud.configure(user, agent, sid, value.cloud_config)
    }).immediate()
    return c.json(cloud.view(user, agent, sid))
  })
  router.post('/:id/sessions/:sid/execution/sandbox',async c=>{
    const user=requireUser(c),agent=c.req.param('id'),sid=c.req.param('sid'),value=await json(c.req.raw)
    getRawDatabase().transaction(() => {
      sandboxes.bind(user,agent,sid,value)
      if (value.enabled && value.cloud_config !== undefined) cloud.configure(user,agent,sid,value.cloud_config)
    }).immediate()
    return c.json(cloud.view(user,agent,sid))
  })
  router.post('/:id/sessions/:sid/execution/tasks', async c => {
    const user=requireUser(c),agent=c.req.param('id'),sid=c.req.param('sid'),v=await json(c.req.raw)
    const deviceRequest=getRawDatabase().prepare('SELECT 1 FROM private_execution_tasks WHERE user_id=? AND organization_id=? AND request_id=?').get(user.id,organizationIdForUser(user),typeof v.request_id==='string'?v.request_id:'')
    return c.json(!deviceRequest&&(cloud.hasRequest(user,v.request_id)||cloud.usesCloud(user,agent,sid))?cloud.submit(user,agent,sid,v):service.submit(user,agent,sid,v))
  })
  router.post('/:id/sessions/:sid/execution/tasks/:taskId/control',async c=>{const user=requireUser(c),agent=c.req.param('id'),sid=c.req.param('sid'),run=c.req.param('taskId'),v=await json(c.req.raw);return c.json(await cloud.control(user,agent,sid,run,v)||service.control(user,agent,sid,run,v))})
  return router
}
