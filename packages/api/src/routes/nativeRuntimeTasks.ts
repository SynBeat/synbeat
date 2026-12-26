import { Hono } from 'hono'
import { HttpError } from '@synbeat/core'
import { requireUser } from '../middleware/auth.js'
import { NativeRuntimeTaskService } from '../services/nativeRuntimeTaskService.js'

async function taskBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader(), chunks: Uint8Array[] = []
  let bytes = 0
  try {
    if (reader) while (true) {
      const next = await reader.read()
      if (next.done) break
      bytes += next.value.byteLength
      if (bytes > 1024 * 1024) throw new HttpError(413, '原生任务请求过大。')
      chunks.push(next.value)
    }
  } finally { reader?.releaseLock() }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new HttpError(422, '原生任务请求格式无效。') }
}

export function createNativeRuntimeTaskRoutes(service = new NativeRuntimeTaskService()) {
  const router = new Hono()
  router.use('*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next() })
  router.post('/:id/sessions/:sessionId/native-tasks/remote',async c=>{
    const agent=c.req.param('id'),session=c.req.param('sessionId'),user=requireUser(c)
    const input=await taskBody(c.req.raw),authorize=()=>service.remoteTarget(user,agent,session)
    if(c.req.header('accept')==='text/event-stream')return service.remote.stream(agent,session,input,c.req.raw.signal,authorize,c.req.query('stream')==='2')
    const reply=await service.remote.exchange(agent,session,input,c.req.raw.signal,authorize)
    return c.json(reply.body as object,reply.status as 200)
  })
  router.post('/:id/sessions/:sessionId/native-tasks', async c => c.json(service.submit(requireUser(c), c.req.param('id'), c.req.param('sessionId'), await taskBody(c.req.raw)), 201))
  router.get('/:id/sessions/:sessionId/native-tasks/:taskId', c => c.json(service.get(requireUser(c), c.req.param('id'), c.req.param('sessionId'), c.req.param('taskId'))))
  router.post('/:id/sessions/:sessionId/native-tasks/:taskId/cancel', c => c.json(service.cancel(requireUser(c), c.req.param('id'), c.req.param('sessionId'), c.req.param('taskId'))))
  return router
}
