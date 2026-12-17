import { Hono } from 'hono'
import { requireUser } from '../middleware/auth.js'
import { NativeRuntimeConnectionService } from '../services/nativeRuntimeConnectionService.js'
import { NativeRuntimeTaskService } from '../services/nativeRuntimeTaskService.js'
import { createNativeRuntimeTaskRoutes } from './nativeRuntimeTasks.js'

export function createNativeRuntimeConnectionRoutes() {
  const router = new Hono(), service = new NativeRuntimeConnectionService()
  router.get('/native-connections', c => c.json({ items: service.list(requireUser(c)) }))
  router.post('/native-connections', async c => c.json(service.register(requireUser(c), await c.req.json()), 201))
  router.delete('/native-connections/:id', c => c.json(service.revoke(requireUser(c), c.req.param('id'))))
  return router
}

export function createAgentRuntimeBindingRoutes(tasks = new NativeRuntimeTaskService()) {
  const router = new Hono(), service = new NativeRuntimeConnectionService()
  router.route('/', createNativeRuntimeTaskRoutes(tasks))
  router.get('/:id/runtime-binding', c => c.json(service.binding(requireUser(c), c.req.param('id'))))
  router.put('/:id/runtime-binding', async c => c.json(service.bind(requireUser(c), c.req.param('id'), await c.req.json())))
  return router
}
