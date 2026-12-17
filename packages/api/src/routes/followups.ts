import { Hono } from 'hono'
import { requireUser, organizationIdForUser } from '../middleware/auth.js'
import { PrivateFollowupService } from '../services/privateFollowupService.js'
import { FollowupService, followupsEnabled, ownedFollowupAgent } from '../services/followupService.js'
export function createFollowupRoutes() {
  const router = new Hono(), service = new FollowupService()
  const privateService = new PrivateFollowupService()
  router.get('/agents/:agentId/settings', c => {
    const user = requireUser(c), agent = c.req.param('agentId')
    ownedFollowupAgent(user, agent)
    return c.json({ enabled: followupsEnabled(organizationIdForUser(user), agent) })
  })
  router.get('/private/:agentId/:sessionId', c => c.json(privateService.list(requireUser(c), c.req.param('agentId'), c.req.param('sessionId'))))
  router.patch('/private/:agentId/:sessionId/:id', async c => {
    const body = await c.req.json()
    if (!body || (body.action !== 'cancel' && typeof body.due_at !== 'string')) return c.json({ detail: '请选择取消或修改检查时间。' }, 422)
    await privateService.change(requireUser(c), c.req.param('agentId'), c.req.param('sessionId'), c.req.param('id'), body)
    return c.json({ ok: true })
  })
  router.get('/:roomId', c => c.json(service.list(requireUser(c), c.req.param('roomId'))))
  router.put('/agents/:agentId/settings', async c => {
    const body = await c.req.json()
    if (!body || typeof body.enabled !== 'boolean') return c.json({ detail: '请选择是否开启跟进。' }, 422)
    service.configure(requireUser(c), c.req.param('agentId'), body.enabled)
    return c.json({ ok: true })
  })
  router.patch('/:roomId/:id', async c => {
    const body = await c.req.json()
    if (!body || (body.action !== 'cancel' && typeof body.due_at !== 'string')) return c.json({ detail: '请选择取消或修改检查时间。' }, 422)
    service.change(requireUser(c), c.req.param('roomId'), c.req.param('id'), body)
    return c.json({ ok: true })
  })
  return router
}
