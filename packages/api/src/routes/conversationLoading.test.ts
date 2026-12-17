import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { closeDatabase, getDatabase, getRawDatabase, HttpError, initDatabase } from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { createSessionRoutes } from './sessions.js'

describe('conversation read performance and isolation', () => {
  beforeEach(async () => { await initDatabase(':memory:') })
  afterEach(() => closeDatabase())
  function fixture() {
    const db = new HubDatabaseAdapter(getDatabase(), 'org-a')
    const app = new Hono()
    app.onError((e, c) => c.json({ detail: e.message }, e instanceof HttpError ? e.statusCode as 403 : 500))
    app.use('*', async (c, next) => {
      c.set('user', { id: 1, publicId: 'alice', username: 'alice', role: 'user', __jwtPayload: { org_id: 'org-a' } } as any)
      await next()
    })
    app.route('/api/agents', createSessionRoutes(db))
    const runtime = JSON.stringify({ metadata: { execution_location: 'hub-device' } })
    db.createSession('old', 'agent', 1, runtime)
    db.createSession('new', 'agent', 1, runtime)
    db.createSession('foreign', 'agent', 2, runtime)
    db.createRun('old-run', 'old'); db.addMessage('old-run', 'user', 'old message')
    db.createRun('new-run', 'new'); db.addMessage('new-run', 'user', 'new message')
    db.createRun('foreign-run', 'foreign'); db.addMessage('foreign-run', 'user', 'secret')
    getRawDatabase().prepare("UPDATE sessions SET created_at=CASE id WHEN 'old' THEN '2026-01-01' WHEN 'new' THEN '2026-02-01' ELSE '2026-03-01' END").run()
    return { app, db }
  }
  it('returns the latest authorized private session and history together, honoring explicit selection', async () => {
    const { app } = fixture()
    const latest = await (await app.request('/api/agents/agent/conversation')).json()
    expect(latest.items.map((s: any) => s.id)).toEqual(['new', 'old'])
    expect(latest.current.id).toBe('new')
    expect(latest.messages.items.map((m: any) => m.content)).toEqual(['new message'])
    const selected = await (await app.request('/api/agents/agent/conversation?session_id=old')).json()
    expect(selected.current.id).toBe('old')
    expect(selected.messages.items[0].content).toBe('old message')
    expect(JSON.stringify(latest)).not.toContain('secret')
    expect((await app.request('/api/agents/agent/sessions/foreign/messages')).status).toBe(403)
  })
  it('does not repeat per-run message queries and keeps revisions sensitive to edits and completion', async () => {
    const { app, db } = fixture()
    db.createRun('next-run', 'new'); db.addMessage('next-run', 'assistant', 'reply')
    const perRun = vi.spyOn(HubDatabaseAdapter.prototype, 'listMessagesByRun')
    const path = '/api/agents/agent/sessions/new/messages'
    const first = await (await app.request(path)).json()
    expect(first.items.map((m: any) => m.content)).toEqual(['new message', 'reply'])
    expect(perRun).not.toHaveBeenCalled()
    const unchanged = await (await app.request(path + '?revision=' + first.revision)).json()
    expect(unchanged).toEqual({ items: [], revision: first.revision, unchanged: true })
    getRawDatabase().prepare("UPDATE messages SET content='corrected' WHERE run_id='new-run'").run()
    const edited = await (await app.request(path + '?revision=' + first.revision)).json()
    expect(edited.unchanged).toBeUndefined()
    expect(edited.items[0].content).toBe('corrected')
    db.updateSessionRun('next-run', { endedAt: '2026-02-02' })
    const ended = await (await app.request(path + '?revision=' + edited.revision)).json()
    expect(ended.revision).not.toBe(edited.revision)
    expect(new HubDatabaseAdapter(getDatabase(), 'org-b').listMessagesBySession('new')).toEqual([])
    perRun.mockRestore()
  })
})
