import { Hono } from 'hono'
import { HttpError } from '@synbeat/core'
import { requireUser } from '../middleware/auth.js'
import { acceptRoomInvitation, createRoomInvitation, listRoomInvitations, previewRoomInvitation, revokeRoomInvitation } from '../services/roomInvitationService.js'
import { wsHub } from '../ws/hub.js'

const router = new Hono()
router.post('/invitations/preview', async c => c.json(previewRoomInvitation(requireUser(c), (await c.req.json()).code)))
router.post('/invitations/accept', async c => {
  const user = requireUser(c), result = acceptRoomInvitation(user, (await c.req.json()).code)
  wsHub.subscribeOrganizationMember(result.organization_id, user.publicId)
  await wsHub.broadcastGlobal(result.organization_id, { type: 'team.organization.changed' })
  await wsHub.broadcastGlobal(result.organization_id, { type: 'team.room.member', room_id: result.room_id })
  return c.json(result)
})
router.get('/:id/invitations', c => c.json(listRoomInvitations(requireUser(c), c.req.param('id'))))
router.post('/:id/invitations', async c => {
  const body = await c.req.json<{ join_organization?: boolean }>()
  if (body.join_organization !== undefined && typeof body.join_organization !== 'boolean') throw new HttpError(422, '邀请范围无效。')
  return c.json(createRoomInvitation(requireUser(c), c.req.param('id'), body.join_organization), 201)
})
router.delete('/:id/invitations/:invitationId', c => {
  revokeRoomInvitation(requireUser(c), c.req.param('id'), c.req.param('invitationId'))
  return c.json({ ok: true })
})
export default router
