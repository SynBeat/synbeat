import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthError, closeDatabase, getDatabase, HttpError, initDatabase, teamContacts, teamDirectMessages, workspaces } from '@synbeat/core'
import { Hono } from 'hono'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { createAuthRoutes, requireAuth } from './auth.js'
import directRoutes from './direct.js'
import createWorkspaceRouter from './workspace.js'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { userFilesRoot } from '../workspacePaths.js'
import { tmpdir } from 'node:os'
import { wsHub } from '../ws/hub.js'
import { initAdmin } from '@synbeat/core'
import { acceptInvitation, createInvitation } from '../services/organizationInvitationService.js'
import { eq } from 'drizzle-orm'

async function colleagueToken(db: HubDatabaseAdapter, username: string) {
  initAdmin(db)
  const org = process.env.HUB_ORGANIZATION_ID || 'org-default'
  const user = db.getUserByUsername(username)!
  const owner = db.getUserByUsername(process.env.HUB_ADMIN_USERNAME || 'admin')!
  const invite = createInvitation(owner, org, {username})
  acceptInvitation(user, {code:invite.code})
  const {createAccessToken} = await import('@synbeat/core')
  return createAccessToken({sub:user.username,uid:user.publicId,org_id:org,token_use:'user'})
}

describe('Team direct authentication', () => {
  let workspaceRoot = ''
  beforeEach(async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'synbeat-direct-'))
    process.env.SYNBEAT_WORKSPACE_DIR = workspaceRoot
    await initDatabase(':memory:')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    closeDatabase()
    delete process.env.SYNBEAT_WORKSPACE_DIR
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it('persists the current user avatar and returns it with the account identity', async () => {
    const db = new HubDatabaseAdapter(getDatabase())
    const app = new Hono()
    app.onError((error, c) => c.json({ detail: error.message }, error instanceof AuthError ? error.status as 401 : error instanceof HttpError ? error.statusCode as 403 : 500))
    app.route('/api/hub/auth', createAuthRoutes(db))
    await app.request('/api/hub/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'secret123' }) })
    const login = await app.request('/api/hub/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'secret123' }) })
    const token = (await login.json() as { access_token: string }).access_token
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XZZkAAAAASUVORK5CYII='
    const updated = await app.request('/api/hub/auth/me/avatar', { method: 'PATCH', headers, body: JSON.stringify({ avatar_data_url: png }) })
    expect(updated.status).toBe(200)
    expect((await updated.json() as { avatar_data_url: string }).avatar_data_url).toBe(png)
    expect((await (await app.request('/api/hub/auth/me', { headers })).json() as { avatar_data_url: string }).avatar_data_url).toBe(png)
  })

  it('requires a real login and lets organization colleagues exchange messages', async () => {
    const db = new HubDatabaseAdapter(getDatabase())
    const app = new Hono()
    app.onError((error, c) => c.json({ detail: error.message }, error instanceof AuthError ? error.status as 401 : error instanceof HttpError ? error.statusCode as 403 : 500))
    app.route('/api/hub/auth', createAuthRoutes(db))
    app.use('/api/hub/direct/*', requireAuth(db))
    app.use('/api/workspace/*', requireAuth(db))
    app.route('/api/hub/direct', directRoutes)
    app.route('/api/workspace', createWorkspaceRouter())

    const register = async (username: string) => {
      const response = await app.request('/api/hub/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: 'secret123' }) })
      expect(response.status).toBe(201)
      return (await response.json() as { user_id: string }).user_id
    }
    const aliceId = await register('alice')
    const bobId = await register('bob')
    const login = await app.request('/api/hub/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'secret123' }) })
    expect(login.status).toBe(200)
    const token = await colleagueToken(db, 'alice')
    const recipientToken = await colleagueToken(db, 'bob')
    const path = `/api/hub/direct/${bobId}/messages`
    expect((await app.request(path)).status).toBe(401)
    const auth = { Authorization: `Bearer ${token}` }
    expect((await (await app.request('/api/hub/direct/contacts', { headers: auth })).json() as { items: unknown[] }).items).toHaveLength(0)
    const added = await app.request(`/api/hub/direct/contacts/${bobId}`, { method: 'POST', headers: auth })
    expect(added.status).toBe(201)
    expect((await (await app.request('/api/hub/direct/contacts', { headers: auth })).json() as { items: Array<{ user_id: string; username: string }> }).items).toEqual([
      expect.objectContaining({ user_id: bobId, username: 'bob' }),
    ])
    expect(getDatabase().select().from(teamContacts).all()).toHaveLength(1)
    expect((await (await app.request('/api/hub/direct/conversations', { headers: auth })).json() as { items: unknown[] }).items).toHaveLength(0)
    const broadcast = vi.spyOn(wsHub, 'pushGlobalToUser').mockResolvedValue()
    const sent = await app.request(path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: '你好',request_id:'request-0123456789' }) })
    expect(sent.status).toBe(201)
    expect(broadcast).toHaveBeenCalledWith(expect.any(String), bobId, expect.objectContaining({
      type: 'team.direct.message',
      sender_user_id: aliceId,
      recipient_user_id: bobId,
      message: expect.objectContaining({text:'你好',workspace_id:`direct:${aliceId}`}),
      message_id: expect.any(String),
    }))
    expect(broadcast).toHaveBeenCalledTimes(2)
    const retry=await app.request(path,{method:'POST',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({message:'你好',request_id:'request-0123456789'})})
    expect(retry.status).toBe(200)
    expect((await retry.json()).id).toBe((await sent.clone().json()).id)
    expect((await app.request(path,{method:'POST',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({message:'different',request_id:'request-0123456789'})})).status).toBe(409)
    expect(getDatabase().select().from(teamDirectMessages).all()).toHaveLength(1)
    const conversations = await (await app.request('/api/hub/direct/conversations', { headers: auth })).json() as { items: Array<{ peer_user_id: string; latest_message: { text: string } }> }
    expect(conversations.items).toEqual([expect.objectContaining({ peer_user_id: bobId, latest_message: expect.objectContaining({ text: '你好' }) })])
    const history = await app.request(path, { headers: { Authorization: `Bearer ${token}` } })
    expect(history.status).toBe(200)
    expect((await history.json() as { items: Array<{ text: string }> }).items[0].text).toBe('你好')

    const form = new FormData()
    form.append('message', '附件在这里')
    form.append('files', new File(['direct attachment'], 'brief.txt', { type: 'text/plain' }))
    const attachmentResponse = await app.request(path, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form })
    expect(attachmentResponse.status).toBe(201)
    const attachmentMessage = await attachmentResponse.json() as { workspace_id: string; metadata: { attachments: Array<{ name: string; path: string; size: number }> } }
    expect(attachmentMessage.metadata.attachments).toEqual([expect.objectContaining({ name: 'brief.txt', size: 17 })])
    expect(attachmentMessage.workspace_id).toBe(`direct:${bobId}`)
    expect(getDatabase().select().from(workspaces).all()).toHaveLength(0)
    expect(existsSync(join(userFilesRoot('org-default', aliceId), attachmentMessage.metadata.attachments[0].path))).toBe(true)
    expect(existsSync(join(userFilesRoot('org-default', bobId), `私聊-alice-${aliceId.slice(0, 8)}`, 'brief.txt'))).toBe(true)
    const recipientFiles = await app.request(`/api/workspace/workspaces/direct:${aliceId}/files/directory`, { headers: { Authorization: `Bearer ${recipientToken}` } })
    expect((await recipientFiles.json() as { entries: Array<{ name: string }> }).entries).toEqual([expect.objectContaining({ name: 'brief.txt' })])
    const directFiles = await app.request(`/api/workspace/workspaces/direct:${bobId}/files/directory`, { headers: auth })
    expect(directFiles.status).toBe(200)
    expect((await directFiles.json() as { entries: Array<{ name: string }> }).entries).toEqual([expect.objectContaining({ name: 'brief.txt' })])
    const rootFiles = await app.request('/api/workspace/workspaces/user-root/files/directory', { headers: auth })
    const ownFolder = `私聊-bob-${bobId.slice(0, 8)}`
    expect((await rootFiles.json() as { entries: Array<{ name: string; path: string; protected?: boolean; space_kind?: string }> }).entries).toContainEqual(expect.objectContaining({ name: 'bob', path: ownFolder, protected: true, space_kind: 'colleague' }))
    const removeFolder = await app.request(`/api/workspace/workspaces/user-root/files?path=${encodeURIComponent(ownFolder)}`, { method: 'DELETE', headers: auth })
    expect(removeFolder.status).toBe(409)
    const folder = await app.request('/api/workspace/workspaces/user-root/files/directory', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '我的分类' }) })
    expect(folder.status).toBe(201)
    expect(existsSync(join(userFilesRoot('org-default', aliceId), '我的分类'))).toBe(true)

    const attachmentHistory = await (await app.request(path, { headers: { Authorization: `Bearer ${token}` } })).json() as { workspace_id: string; items: Array<{ metadata?: { attachments?: unknown[] } }> }
    expect(attachmentHistory.workspace_id).toBe(attachmentMessage.workspace_id)
    expect(attachmentHistory.items.at(-1)?.metadata?.attachments).toHaveLength(1)

  })

  it('tracks unread direct messages and clears them when the conversation opens', async () => {
    const db = new HubDatabaseAdapter(getDatabase())
    const app = new Hono()
    app.onError((error, c) => c.json({ detail: error.message }, error instanceof AuthError ? error.status as 401 : error instanceof HttpError ? error.statusCode as 403 : 500))
    app.route('/api/hub/auth', createAuthRoutes(db))
    app.use('/api/hub/direct/*', requireAuth(db))
    app.route('/api/hub/direct', directRoutes)

    const register = async (username: string) => {
      const response = await app.request('/api/hub/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: 'secret123' }) })
      return (await response.json() as { user_id: string }).user_id
    }
    const aliceId = await register('alice')
    const bobId = await register('bob')
    const aliceToken = await colleagueToken(db,'alice')
    const bobToken = await colleagueToken(db,'bob')

    expect((await (await app.request('/api/hub/direct/unreads', { headers: { Authorization: `Bearer ${bobToken}` } })).json() as { items: unknown[] }).items).toHaveLength(0)
    for (const message of ['在吗', '看到了回我']) {
      const sent = await app.request(`/api/hub/direct/${bobId}/messages`, { method: 'POST', headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message }) })
      expect(sent.status).toBe(201)
    }

    const before = await (await app.request('/api/hub/direct/unreads', { headers: { Authorization: `Bearer ${bobToken}` } })).json() as { items: Array<{ sender_user_id: string; count: number }> }
    expect(before.items).toEqual([{ sender_user_id: aliceId, count: 2 }])
    const firstId=getDatabase().select().from(teamDirectMessages).all()[0].id
    expect((await app.request(`/api/hub/direct/${aliceId}/read`,{method:'POST',headers:{Authorization:`Bearer ${bobToken}`,'Content-Type':'application/json'},body:JSON.stringify({message_id:firstId})})).status).toBe(200)
    expect((await(await app.request('/api/hub/direct/unreads',{headers:{Authorization:`Bearer ${bobToken}`}})).json()).items).toEqual([{sender_user_id:aliceId,count:1}])

    expect((await app.request(`/api/hub/direct/${aliceId}/messages`, { headers: { Authorization: `Bearer ${bobToken}` } })).status).toBe(200)
    const after = await (await app.request('/api/hub/direct/unreads', { headers: { Authorization: `Bearer ${bobToken}` } })).json() as { items: unknown[] }
    expect(after.items).toHaveLength(0)
  })
})
