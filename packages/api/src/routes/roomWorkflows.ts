import { Hono } from 'hono'
import { requireUser, organizationIdForUser } from '../middleware/auth.js'
import { createRoomWorkflow, draftRoomWorkflow } from '../services/roomWorkflowService.js'
import { wsHub } from '../ws/hub.js'
const router = new Hono()
router.post('/:id/workflows/draft', async c => c.json(await draftRoomWorkflow(requireUser(c), c.req.param('id'), (await c.req.json()).instruction)))
router.post('/:id/workflows', async c => {
  const user = requireUser(c), roomId = c.req.param('id')
  const result = createRoomWorkflow(user, roomId, await c.req.json())
  await wsHub.broadcastGlobal(organizationIdForUser(user), { type: 'team.room.work_linked', room_id: roomId, work_item_id: result.work_item_id })
  return c.json(result, 201)
})
export default router
