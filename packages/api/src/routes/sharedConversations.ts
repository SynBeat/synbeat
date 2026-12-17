import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { requireUser } from '../middleware/auth.js'
import type { AgentDb } from './agents.js'
import { HubConversationService } from '../services/hubConversationService.js'

export function createSharedConversationRoutes(db: AgentDb) {
  const router = new Hono()
  router.use('/:id/conversations', bodyLimit({ maxSize: 4096 }))
  router.post('/:id/conversations', async c => {
    const input = await c.req.json().catch(() => null)
    const result = new HubConversationService().create(requireUser(c), c.req.param('id'), input)
    return c.json(result.session, result.created ? 201 : 200)
  })
  return router
}
