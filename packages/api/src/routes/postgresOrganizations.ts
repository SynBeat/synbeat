import { Hono } from 'hono'
import { AuthError, createAccessToken, type AuthUserRow } from '@synbeat/core'
import type { PostgresIdentityStore } from '@synbeat/core/postgres'
import { requireAuth } from './auth.js'

/** Account and organization endpoints backed by PostgreSQL. `memberRemoved`
 * runs after a member loses this organization, so work that was admitting them
 * stops at once instead of at its next identity check. */
export function createPostgresOrganizationRoutes(store: PostgresIdentityStore, memberRemoved?: (member: { organizationId: string; userId: number }) => void) {
  const router = new Hono()
  router.use('*', requireAuth(store))
  const scope = (user: AuthUserRow) => (user as any).__membership.organizationId as string
  const invitationInput = (body: unknown): { code?: string; id?: string } => {
    if (!body || typeof body !== 'object') throw new AuthError(422, '邀请格式无效。')
    const { code,id } = body as { code?: unknown; id?: unknown }
    if (code !== undefined && typeof code !== 'string' || id !== undefined && typeof id !== 'string') throw new AuthError(422, '邀请格式无效。')
    return { code: code as string | undefined, id: id as string | undefined }
  }
  router.get('/', async c => c.json({ items: await store.listOrganizations(c.get('user').id) }))
  router.post('/', async c => {
    const body = await c.req.json()
    if (!body || typeof body.name !== 'string' || body.slug !== undefined && typeof body.slug !== 'string') return c.json({ detail: '组织信息无效。' }, 422)
    return c.json(await store.createOrganization(c.get('user').id,body), 201)
  })
  router.get('/current', async c => c.json(await store.organization(c.get('user').id,scope(c.get('user')))))
  router.get('/current/members', async c => {
    const user: AuthUserRow = c.get('user'), organizationId = scope(user)
    const status = c.req.query('status') || 'active', rows = await store.listMembers(user.id,organizationId,status)
    return c.json({ organization_id: organizationId, items: rows.filter(row => row.membership.status === status).map(row => ({
      user_id: row.user.publicId, membership_id: row.membership.id, username: row.user.username, avatar_data_url: row.user.avatarDataUrl || null,
      email: row.user.id === user.id ? row.user.email : undefined, role: row.user.role, membership_role: row.membership.role,
      status: row.membership.status, created_at: row.membership.createdAt,
    })) })
  })
  router.patch('/current/members/:userId', async c => {
    const body = await c.req.json(), user: AuthUserRow = c.get('user')
    if (!body || typeof body.role !== 'string') return c.json({ detail: '请选择组织角色。' }, 422)
    if (body.email !== undefined) return c.json({ detail: '组织管理员不能修改成员账号。' }, 403)
    return c.json(await store.changeMemberRole(user.id,scope(user),c.req.param('userId'),body.role))
  })
  router.delete('/current/members/:userId', async c => {
    const user: AuthUserRow = c.get('user'), organizationId = scope(user), target = c.req.param('userId')
    // Resolve the account before the removal takes it out of the directory.
    const removed = memberRemoved ? (await store.listMembers(user.id,organizationId)).find(row => row.user.publicId === target)?.user.id : undefined
    await store.removeMember(user.id,organizationId,target)
    if (removed !== undefined) memberRemoved!({ organizationId, userId: removed })
    return c.json({ ok: true })
  })
  router.post('/current/members/:userId/reset-password', c => c.json({ detail: 'Organization administrators cannot reset account passwords.' }, 403))
  router.get('/invitations', async c => c.json({ items: await store.listInvitations(c.get('user').id) }))
  router.post('/invitations/preview', async c => c.json(await store.previewInvitation(c.get('user').id,invitationInput(await c.req.json()))))
  router.post('/invitations/accept', async c => c.json(await store.acceptInvitation(c.get('user').id,invitationInput(await c.req.json()))))
  router.post('/invitations/:id/decline', async c => {
    await store.declineInvitation(c.get('user').id,c.req.param('id'))
    return c.json({ ok: true })
  })
  router.get('/:orgId/invitations', async c => c.json({ items: await store.listInvitations(c.get('user').id,c.req.param('orgId')) }))
  router.delete('/:orgId/invitations/:id', async c => {
    await store.revokeInvitation(c.get('user').id,c.req.param('orgId'),c.req.param('id'))
    return c.json({ ok: true })
  })
  router.post('/:orgId/members', async c => {
    const body = await c.req.json()
    if (!body || body.username !== undefined && typeof body.username !== 'string' || body.role !== undefined && typeof body.role !== 'string') return c.json({ detail: '邀请信息无效。' }, 422)
    return c.json(await store.createInvitation(c.get('user').id,c.req.param('orgId'),body), 201)
  })
  router.post('/:orgId/switch', async c => {
    const user: AuthUserRow = c.get('user'), organizationId = c.req.param('orgId')
    const identity = await store.identity(user.id,organizationId)
    const token = await createAccessToken({ sub: user.username, uid: user.publicId, org_id: organizationId, role: identity.role, token_use: 'user', ver: user.tokenVersion ?? 0 })
    return c.json({ ...identity, access_token: token, token_type: 'bearer' })
  })
  router.post('/:orgId/leave', async c => {
    const user: AuthUserRow = c.get('user'), organizationId = c.req.param('orgId')
    await store.leave(user.id,organizationId)
    memberRemoved?.({ organizationId, userId: user.id })
    return c.json({ ok: true, sign_in_required: false })
  })
  return router
}
