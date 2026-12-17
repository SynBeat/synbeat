import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { AuthError, HttpError, closeDatabase, getDatabase, initDatabase, organizations, memberships } from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { createAuthRoutes, requireAuth } from './auth.js'
import { createAgentRoutes } from './agents.js'

describe('public account registration', () => {
  let app: Hono, adapter: HubDatabaseAdapter
  beforeEach(() => {
    initDatabase(':memory:')
    adapter = new HubDatabaseAdapter(getDatabase())
    app = new Hono()
    app.onError((error, c) => c.json({ detail: error.message }, (error instanceof AuthError ? error.status : error instanceof HttpError ? error.statusCode : 500) as 403))
    app.route('/auth', createAuthRoutes(adapter))
    app.use('/agents/*', requireAuth(adapter))
    app.route('/agents', createAgentRoutes(adapter))
  })
  afterEach(() => closeDatabase())
  const call = (path: string, token = '', body?: unknown) => app.request(path, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const register = async (username: string) => {
    const result = await call('/auth/register', '', { username, password: 'secret123' })
    expect(result.status).toBe(201)
    return await result.json() as { access_token: string; organization_id: string; role: string; membership_role: string }
  }
  it('immediately authenticates ordinary users in isolated personal spaces', async () => {
    const first = await register('alice'), second = await register('bob')
    expect(first.role).toBe('user'); expect(first.membership_role).toBe('member')
    expect(second.organization_id).not.toBe(first.organization_id)
    expect(first.organization_id).toMatch(/^personal-/)
    expect((await call('/auth/me', first.access_token)).status).toBe(200)
    expect((await call('/auth/users', first.access_token)).status).toBe(200)
    expect(getDatabase().select().from(organizations).all()).toHaveLength(2)
    expect(getDatabase().select().from(memberships).all()).toHaveLength(2)
  })
  it('keeps existing private agents and restricts them to their owning account', async () => {
    const alice = await register('alice'), bob = await register('bob')
    adapter.forOrganization(alice.organization_id).createAgent({ id: 'original-agent', name: 'Original agent', harnessKind: 'pi', createdBy: 'alice' })
    const login = await call('/auth/login', '', { username: 'alice', password: 'secret123' })
    const identity = await login.json() as { access_token: string }
    expect(login.status).toBe(200)
    const list = await (await call('/agents', identity.access_token)).json() as { items: Array<{ id: string }> }
    expect(list.items.map(agent => agent.id)).toEqual(['original-agent'])
    expect(await (await call('/agents', bob.access_token)).json()).toMatchObject({ items: [] })
  })
  it('rejects duplicate accounts and invalid credentials without promoting the first signup', async () => {
    await register('alice')
    expect((await call('/auth/register', '', { username: 'ALICE', password: 'different123' })).status).toBe(400)
    expect((await call('/auth/register', '', { username: '../invalid', password: 'secret123' })).status).toBe(422)
    expect((await call('/auth/register', '', { username: 'short', password: '123' })).status).toBe(400)
    expect((await call('/auth/login', '', { username: 'alice', password: 'different123' })).status).toBe(401)
    expect(adapter.getUserByUsername('alice')?.role).toBe('user')
  })
  it('returns a conflict instead of a server error for concurrent duplicate registration', async () => {
    const results = await Promise.all(Array.from({ length:4 },() => call('/auth/register','',{ username:'parallel',password:'secret123' })))
    expect(results.filter(response => response.status===201)).toHaveLength(1)
    expect(results.every(response => [201,400,409].includes(response.status))).toBe(true)
    expect(getDatabase().select().from(memberships).all()).toHaveLength(1)
  })
})
