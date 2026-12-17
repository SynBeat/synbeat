import { Hono } from 'hono'
import { requireUser } from '../middleware/auth.js'
import { ConversationWorkspaceService } from '../services/conversationWorkspaceService.js'
import { HttpError } from '@synbeat/core'
import { z } from 'zod'
const selection = z.object({ workspace_id: z.string().min(1).max(200).optional(), name: z.string().trim().min(1).max(120).optional(), session_id: z.string().min(1).max(200).optional() }).strict().refine(value => Boolean(value.workspace_id) !== Boolean(value.name), '请选择空间或填写新空间名称。')
async function readSelection(request: { json(): Promise<unknown> }) {
  let body: unknown
  try { body = await request.json() } catch { throw new HttpError(400, '请选择空间或填写新空间名称。') }
  const parsed = selection.safeParse(body)
  if (!parsed.success) throw new HttpError(400, '请选择空间或填写新空间名称。')
  return parsed.data
}
const router = new Hono()
router.get('/rooms/:id', c => c.json(new ConversationWorkspaceService().roomView(requireUser(c), c.req.param('id'))))
router.post('/rooms/:id', async c => c.json(await new ConversationWorkspaceService().changeRoom(requireUser(c), c.req.param('id'), await readSelection(c.req))))
router.get('/agents/:id', c => c.json(new ConversationWorkspaceService().agentView(requireUser(c), c.req.param('id'), c.req.query('session_id'))))
export default router
