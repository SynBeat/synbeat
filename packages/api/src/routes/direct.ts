import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { and, desc, eq, isNull, or, sql, getTableColumns } from 'drizzle-orm'
import { getDatabase, HttpError, memberships, newId, notifications, nowIso, teamContacts, teamDirectMessages, users } from '@synbeat/core'
import { organizationIdForUser, requireUser } from '../middleware/auth.js'
import { wsHub } from '../ws/hub.js'
import { directChatDir, saveDirectChatFile } from '../workspacePaths.js'
import { basename } from 'node:path'

const router = new Hono()

function peerFor(userId: string, organizationId: string) {
  const db = getDatabase()
  const person = db.select().from(users).where(eq(users.publicId, userId)).get()
  if (!person || !db.select().from(memberships).where(and(
    eq(memberships.organizationId, organizationId), eq(memberships.userId, person.id), eq(memberships.status, 'active'),
  )).get()) throw new HttpError(404, '组织成员不存在。')
  return person
}

function metadata(raw: string): Record<string, unknown> {
  try { return JSON.parse(raw || '{}') as Record<string, unknown> } catch { return {} }
}

function viewMetadata(raw: string, userPublicId: string): Record<string, unknown> {
  const meta = metadata(raw)
  const { attachments_by_user, ...shared } = meta
  const byUser = attachments_by_user as Record<string, unknown> | undefined
  return byUser?.[userPublicId] ? { ...shared, attachments: byUser[userPublicId], workspace_id: 'user-root' } : shared
}

/** Unread direct-message badge counts per peer, sourced from the same
 * notifications the bell uses — opening a conversation marks them read. */
router.get('/unreads', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const items = db.select({ sender_user_id: notifications.sourceId, count: sql<number>`count(*)` })
    .from(notifications).where(and(
      eq(notifications.organizationId, organizationId), eq(notifications.userId, user.id),
      eq(notifications.kind, 'direct_message'), isNull(notifications.readAt),
    )).groupBy(notifications.sourceId).all()
  return c.json({ items })
})

router.get('/contacts', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const items = db.select({ user_id: users.publicId, username: users.username,
    avatar_data_url: users.avatarDataUrl, role: users.role,
    membership_role: memberships.role, status: memberships.status, added_at: teamContacts.createdAt,
  }).from(teamContacts).innerJoin(users, eq(users.id, teamContacts.contactUserId))
    .innerJoin(memberships, and(eq(memberships.userId, users.id), eq(memberships.organizationId, organizationId), eq(memberships.status, 'active')))
    .where(and(eq(teamContacts.organizationId, organizationId), eq(teamContacts.ownerUserId, user.id)))
    .orderBy(desc(teamContacts.createdAt)).all()
  return c.json({ items })
})

router.post('/contacts/:userId', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const peer = peerFor(c.req.param('userId'), organizationId)
  if (peer.id === user.id) throw new HttpError(422, '不能把自己添加为联系人。')
  const now = nowIso()
  getDatabase().insert(teamContacts).values({
    id: newId(), organizationId, ownerUserId: user.id, contactUserId: peer.id, createdAt: now,
  }).onConflictDoNothing().run()
  return c.json({ user_id: peer.publicId, username: peer.username, added_at: now }, 201)
})

router.delete('/contacts/:userId', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const peer = peerFor(c.req.param('userId'), organizationId)
  getDatabase().delete(teamContacts).where(and(
    eq(teamContacts.organizationId, organizationId),
    eq(teamContacts.ownerUserId, user.id),
    eq(teamContacts.contactUserId, peer.id),
  )).run()
  return c.json({ ok: true })
})

router.get('/conversations', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const peerId = sql<number>`case when ${teamDirectMessages.senderUserId} = ${user.id} then ${teamDirectMessages.recipientUserId} else ${teamDirectMessages.senderUserId} end`
  const ranked = db.select({ ...getTableColumns(teamDirectMessages), peerId: peerId.as('peer_id'),
    rank: sql<number>`row_number() over (partition by ${peerId} order by ${teamDirectMessages.createdAt} desc, ${teamDirectMessages.id} desc)`.as('message_rank'),
  }).from(teamDirectMessages).where(and(eq(teamDirectMessages.organizationId, organizationId),
    or(eq(teamDirectMessages.senderUserId, user.id), eq(teamDirectMessages.recipientUserId, user.id)))).as('latest_direct')
  const rows = db.select({ message: { id: ranked.id, senderUserId: ranked.senderUserId, body: ranked.body, createdAt: ranked.createdAt, metadataJson: ranked.metadataJson }, peer: { publicId: users.publicId, username: users.username } })
    .from(ranked).innerJoin(users, eq(users.id, ranked.peerId))
    .innerJoin(memberships, and(eq(memberships.userId, users.id), eq(memberships.organizationId, organizationId), eq(memberships.status, 'active')))
    .where(eq(ranked.rank, 1)).orderBy(desc(ranked.createdAt), desc(ranked.id)).all()
  const items = rows.map(({ message: row, peer }) => ({
    peer_user_id: peer.publicId, username: peer.username,
    latest_message: { id: row.id, user: row.senderUserId === user.id ? user.username : peer.username,
      text: row.body, ts: row.createdAt, sender_type: 'human', metadata: viewMetadata(row.metadataJson, user.publicId) },
  }))
  return c.json({ items })
})

router.get('/:userId/messages', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const peer = peerFor(c.req.param('userId'), organizationId)
  if (peer.id === user.id) throw new HttpError(422, '不能给自己发送私聊。')
  const db = getDatabase()
  const rows = db.select().from(teamDirectMessages).where(and(
    eq(teamDirectMessages.organizationId, organizationId),
    or(
      and(eq(teamDirectMessages.senderUserId, user.id), eq(teamDirectMessages.recipientUserId, peer.id)),
      and(eq(teamDirectMessages.senderUserId, peer.id), eq(teamDirectMessages.recipientUserId, user.id)),
    ),
  )).orderBy(desc(teamDirectMessages.createdAt)).limit(200).all().reverse()
  // Reading the conversation consumes its unread badge (and bell entries).
  db.update(notifications).set({ readAt: nowIso() }).where(and(
    eq(notifications.organizationId, organizationId),
    eq(notifications.userId, user.id),
    eq(notifications.kind, 'direct_message'),
    eq(notifications.sourceId, peer.publicId),
    isNull(notifications.readAt),
  )).run()
  directChatDir(organizationId, user.publicId, peer.publicId, peer.username)
  return c.json({ workspace_id: `direct:${peer.publicId}`, items: rows.map((row) => ({ id: row.id, user: row.senderUserId === user.id ? user.username : peer.username, text: row.body, ts: row.createdAt, sender_type: 'human', metadata: viewMetadata(row.metadataJson, user.publicId) })) })
})

router.post('/:userId/read', async c => {
  const user=requireUser(c), organizationId=organizationIdForUser(user)
  const peer=peerFor(c.req.param('userId'),organizationId)
  const body=await c.req.json<{message_id?:string}>().catch(()=>({message_id:undefined}))
  if(typeof body.message_id!=='string'||!body.message_id||body.message_id.length>100)throw new HttpError(422,'无效的消息标识。')
  getDatabase().update(notifications).set({readAt:nowIso()}).where(and(eq(notifications.organizationId,organizationId),eq(notifications.userId,user.id),eq(notifications.kind,'direct_message'),eq(notifications.sourceId,peer.publicId),sql`json_extract(${notifications.metadataJson}, '$.message_id') = ${body.message_id}`)).run()
  return c.json({ok:true})
})

router.post('/:userId/messages', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const peer = peerFor(c.req.param('userId'), organizationId)
  if (peer.id === user.id) throw new HttpError(422, '不能给自己发送私聊。')
  const contentType = c.req.header('content-type') || ''
  let body: { message?: string; request_id?: string }
  let uploadedFiles: File[] = []
  if (contentType.includes('multipart/form-data')) {
    const form = await c.req.formData()
    body = { message: String(form.get('message') || '') }
    uploadedFiles = form.getAll('files').filter((entry): entry is File => entry instanceof File)
  } else body = await c.req.json<{ message?: string; request_id?: string }>().catch(() => ({} as { message?: string }))
  const message = String(body.message || '').trim()
  if ((!message && !uploadedFiles.length) || message.length > 20000) throw new HttpError(422, '消息或附件不能为空，文字不能超过 20000 字。')
  if (uploadedFiles.length > 10) throw new HttpError(413, '单条消息最多上传 10 个附件。')
  const db = getDatabase()
  if (body.request_id !== undefined && (uploadedFiles.length || typeof body.request_id !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(body.request_id))) throw new HttpError(422, '无效的消息请求标识。')
  const id = body.request_id ? 'dm-' + createHash('sha256').update(JSON.stringify([organizationId,user.id,peer.id,body.request_id])).digest('hex') : newId()
  const existing = db.select().from(teamDirectMessages).where(eq(teamDirectMessages.id,id)).get()
  if (existing) {
    if (existing.body !== message) throw new HttpError(409, '此请求标识已用于另一条消息。')
    return c.json({id,user:user.username,text:existing.body,ts:existing.createdAt,sender_type:'human',metadata:viewMetadata(existing.metadataJson,user.publicId),workspace_id:`direct:${peer.publicId}`},200)
  }
  const now = nowIso()
  const attachments: Array<{ name: string; path: string; size: number; type: string }> = []
  const recipientAttachments: typeof attachments = []
  directChatDir(organizationId, user.publicId, peer.publicId, peer.username)
  directChatDir(organizationId, peer.publicId, user.publicId, user.username)
  for (const file of uploadedFiles) {
    if (file.size > 20 * 1024 * 1024) throw new HttpError(413, `附件 ${file.name} 超过 20MB。`)
    const requestedName = basename(file.name || 'attachment.bin')
    const name = !requestedName || requestedName === '.' || requestedName === '..' ? 'attachment.bin' : requestedName
    const data = Buffer.from(await file.arrayBuffer())
    attachments.push({ name, path: saveDirectChatFile(organizationId, user.publicId, peer.publicId, peer.username, name, data), size: data.length, type: file.type || 'application/octet-stream' })
    recipientAttachments.push({ name, path: saveDirectChatFile(organizationId, peer.publicId, user.publicId, user.username, name, data), size: data.length, type: file.type || 'application/octet-stream' })
  }
  db.transaction((tx) => {
    tx.insert(teamDirectMessages).values({ id, organizationId, senderUserId: user.id, recipientUserId: peer.id, body: message, metadataJson: JSON.stringify({ attachments_by_user: { [user.publicId]: attachments, [peer.publicId]: recipientAttachments } }), createdAt: now }).run()
    tx.insert(notifications).values({ id: newId(), organizationId, userId: peer.id, kind: 'direct_message', title: `${user.username} 发来消息`, body: (message || `发送了 ${attachments.length} 个附件`).slice(0, 200), sourceType: 'direct', sourceId: user.publicId, metadataJson: JSON.stringify({ sender_user_id: user.publicId, message_id: id, workspace_id: 'user-root' }), createdAt: now }).run()
  })
  const event = { type:'team.direct.message', message_id:id, sender_user_id:user.publicId, recipient_user_id:peer.publicId, client_request_id:body.request_id }
  await Promise.all([[user.publicId,peer.publicId,attachments],[peer.publicId,user.publicId,recipientAttachments]].map(([recipient,other,files]) =>
    wsHub.pushGlobalToUser(organizationId, recipient as string, {...event, message:{id,user:user.username,text:message,ts:now,sender_type:'human',metadata:{attachments:files,workspace_id:`direct:${other}`},workspace_id:`direct:${other}`}})))
  return c.json({ id, user: user.username, text: message, ts: now, sender_type: 'human', metadata: { attachments, workspace_id: 'user-root' }, workspace_id: `direct:${peer.publicId}` }, 201)
})

export default router
