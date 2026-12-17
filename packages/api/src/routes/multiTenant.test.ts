import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase, initDatabase, AuthError, HttpError, pipelineRuns, sessions, workItems } from '@synbeat/core'
import { Hono } from 'hono'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuthRoutes, requireAuth } from './auth.js'
import { createOrganizationRoutes } from './organizations.js'
import createWorkspaceRouter from './workspace.js'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { roomAgentDir, workspaceDir as canonicalWorkspaceDir } from '../workspacePaths.js'

let workspaceDir: string

function buildApp(): Hono {
  const adapter = new HubDatabaseAdapter(getDatabase()) as any
  const app = new Hono()
  app.onError((error: any, c) => {
    if (error instanceof HttpError) return c.json({ detail: error.message }, error.statusCode as 403)
    if (error instanceof AuthError) return c.json({ detail: error.message }, error.status as 403)
    throw error
  })
  app.route('/api/hub/auth', createAuthRoutes(adapter))
  app.use('/api/hub/organizations/*', requireAuth(adapter))
  app.route('/api/hub/organizations', createOrganizationRoutes(adapter))
  app.use('/api/workspace/*', requireAuth(adapter))
  app.route('/api/workspace', createWorkspaceRouter())
  return app
}

async function register(app: Hono, username: string): Promise<{ user_id: string }> {
  const res = await app.request('/api/hub/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username, password: 'secret123' }),
    headers: { 'Content-Type': 'application/json' },
  })
  expect(res.status).toBe(201)
  return (await res.json()) as { user_id: string }
}

async function loginToken(app: Hono, username: string): Promise<string> {
  const res = await app.request('/api/hub/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password: 'secret123' }),
    headers: { 'Content-Type': 'application/json' },
  })
  expect(res.status).toBe(200)
  return ((await res.json()) as { access_token: string }).access_token
}

async function switchToken(app: Hono, token: string, organizationId: string): Promise<string> {
  const res = await app.request(`/api/hub/organizations/${organizationId}/switch`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  })
  expect(res.status).toBe(200)
  return ((await res.json()) as { access_token: string }).access_token
}

async function createOrganization(app: Hono, token: string, slug: string): Promise<string> {
  const res = await app.request('/api/hub/organizations', {
    method: 'POST',
    body: JSON.stringify({ slug, name: slug }),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  })
  expect(res.status).toBe(201)
  return ((await res.json()) as { id: string }).id
}

async function addOrgMember(app: Hono, token: string, organizationId: string, username: string): Promise<void> {
  const res = await app.request(`/api/hub/organizations/${organizationId}/members`, {
    method: 'POST',
    body: JSON.stringify({ username, role: 'member' }),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  })
  expect(res.status).toBe(201)
  const invite = await res.json() as { id: string }
  const accepted = await app.request('/api/hub/organizations/invitations/accept', { method: 'POST', headers: { Authorization: `Bearer ${await loginToken(app, username)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: invite.id }) })
  expect(accepted.status).toBe(200)
}

async function createWorkspace(app: Hono, token: string, slug: string): Promise<string> {
  const res = await app.request('/api/hub/organizations/current/workspaces', {
    method: 'POST',
    body: JSON.stringify({ slug, name: slug }),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  })
  expect(res.status).toBe(201)
  return ((await res.json()) as { id: string }).id
}

async function assignWorkspaceRole(app: Hono, token: string, workspaceId: string, userId: string, role: string): Promise<void> {
  const res = await app.request(`/api/hub/organizations/current/workspaces/${workspaceId}/members`, {
    method: 'POST',
    body: JSON.stringify({ user_id: userId, role }),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  })
  expect(res.status).toBe(201)
}

async function upload(app: Hono, token: string, workspaceId: string, filename = 'probe.txt'): Promise<Response> {
  const form = new FormData()
  form.set('path', '')
  form.set('file', new File([`content of ${filename}`], filename, { type: 'text/plain' }))
  return app.request(`/api/workspace/workspaces/${workspaceId}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  })
}

interface Matrix {
  app: Hono
  orgA: string
  orgB: string
  ws1: string
  ws2: string
  wsB: string
  tokens: Record<string, string>
  users: Record<string, string>
}

async function setupMatrix(): Promise<Matrix> {
  const app = buildApp()

  // The first registered user absorbs the platform-admin auto-promotion so
  // every matrix participant below is a regular platform user.
  await register(app, 'root')
  const users: Record<string, string> = {}
  for (const username of ['owner-a', 'manager-a', 'member-a', 'viewer-a', 'owner-b']) {
    users[username] = (await register(app, username)).user_id
  }

  const ownerAToken = await loginToken(app, 'owner-a')
  const orgA = await createOrganization(app, ownerAToken, 'acme')
  for (const username of ['manager-a', 'member-a', 'viewer-a']) {
    await addOrgMember(app, ownerAToken, orgA, username)
  }

  const ownerBToken = await loginToken(app, 'owner-b')
  const orgB = await createOrganization(app, ownerBToken, 'globex')

  const tokens: Record<string, string> = {
    'owner-a': await switchToken(app, ownerAToken, orgA),
    'manager-a': await switchToken(app, await loginToken(app, 'manager-a'), orgA),
    'member-a': await switchToken(app, await loginToken(app, 'member-a'), orgA),
    'viewer-a': await switchToken(app, await loginToken(app, 'viewer-a'), orgA),
    'owner-b': await switchToken(app, ownerBToken, orgB),
  }

  const ws1 = await createWorkspace(app, tokens['owner-a'], 'alpha')
  const ws2 = await createWorkspace(app, tokens['owner-a'], 'beta')
  await assignWorkspaceRole(app, tokens['owner-a'], ws1, users['manager-a'], 'manager')
  await assignWorkspaceRole(app, tokens['owner-a'], ws1, users['member-a'], 'member')
  await assignWorkspaceRole(app, tokens['owner-a'], ws1, users['viewer-a'], 'viewer')
  const wsB = await createWorkspace(app, tokens['owner-b'], 'omega')

  return { app, orgA, orgB, ws1, ws2, wsB, tokens, users }
}

describe('multi-tenant organization and workspace role matrix', () => {
  it('keeps the transitional space memory API permission-scoped and rejects stale edits',async()=>{
    const {app,ws1,tokens}=await setupMatrix(),path=`/api/workspace/workspaces/${ws1}/memory`
    const request=(who:string,body?:unknown)=>app.request(path,{method:body===undefined?'GET':'PUT',headers:{Authorization:`Bearer ${tokens[who]}`,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})})
    const first=await request('owner-a');expect(first.status).toBe(200)
    const initial=await first.json() as {content:string;version:string};expect(initial.content).toBe('')
    const saved=await request('owner-a',{content:'A durable workspace fact',expected_version:initial.version});expect(saved.status).toBe(200)
    expect(await (await request('viewer-a')).json()).toMatchObject({content:'A durable workspace fact'})
    expect((await request('owner-a',{content:'stale',expected_version:initial.version})).status).toBe(409)
    expect((await request('viewer-a',{content:'forged',expected_version:initial.version})).status).toBe(403)
    expect((await request('owner-b')).status).toBe(403)
    expect(await (await request('owner-a')).json()).toMatchObject({content:'A durable workspace fact'})
  })
  beforeEach(async () => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'synbeat-mt-'))
    process.env.SYNBEAT_WORKSPACE_DIR = workspaceDir
    process.env.SYNBEAT_TASK_SPACE_DIR = join(workspaceDir, 'task-spaces')
    await initDatabase(':memory:')
  })

  afterEach(() => {
    closeDatabase()
    delete process.env.SYNBEAT_WORKSPACE_DIR
    delete process.env.SYNBEAT_TASK_SPACE_DIR
    rmSync(workspaceDir, { recursive: true, force: true })
  })

  it('enforces the read/write/manage matrix across workspace roles', async () => {
    const { app, tokens, users, ws1 } = await setupMatrix()

    // viewer: read-only
    expect((await app.request(`/api/workspace/workspaces/${ws1}/files/directory`, { headers: { Authorization: `Bearer ${tokens['viewer-a']}` } })).status).toBe(200)
    expect((await upload(app, tokens['viewer-a'], ws1)).status).toBe(403)
    expect((await app.request(`/api/hub/organizations/current/workspaces/${ws1}/policy`, {
      method: 'PATCH',
      body: JSON.stringify({ max_run_seconds: 3600 }),
      headers: { Authorization: `Bearer ${tokens['viewer-a']}`, 'Content-Type': 'application/json' },
    })).status).toBe(403)

    // member: workspace-level write, no management
    expect((await upload(app, tokens['member-a'], ws1)).status).toBe(201)
    const moved = await app.request(`/api/workspace/workspaces/${ws1}/files`, {
      method: 'PATCH',
      body: JSON.stringify({ from_path: 'probe.txt', to_path: 'docs/moved.txt' }),
      headers: { Authorization: `Bearer ${tokens['member-a']}`, 'Content-Type': 'application/json' },
    })
    expect(moved.status).toBe(200)
    expect(await moved.json()).toMatchObject({ from_path: 'probe.txt', path: 'docs/moved.txt' })
    expect((await app.request(`/api/workspace/workspaces/${ws1}/files?path=docs%2Fmoved.txt`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokens['member-a']}` },
    })).status).toBe(200)
    expect((await app.request(`/api/hub/organizations/current/workspaces/${ws1}/policy`, {
      method: 'PATCH',
      body: JSON.stringify({ max_run_seconds: 3600 }),
      headers: { Authorization: `Bearer ${tokens['member-a']}`, 'Content-Type': 'application/json' },
    })).status).toBe(403)

    // manager: management inside the workspace, including changing roles —
    // demoting the member to viewer immediately revokes their write access
    expect((await app.request(`/api/hub/organizations/current/workspaces/${ws1}/policy`, {
      method: 'PATCH',
      body: JSON.stringify({ max_run_seconds: 3600 }),
      headers: { Authorization: `Bearer ${tokens['manager-a']}`, 'Content-Type': 'application/json' },
    })).status).toBe(200)
    expect((await app.request(`/api/hub/organizations/current/workspaces/${ws1}/members`, {
      method: 'POST',
      body: JSON.stringify({ user_id: users['member-a'], role: 'viewer' }),
      headers: { Authorization: `Bearer ${tokens['manager-a']}`, 'Content-Type': 'application/json' },
    })).status).toBe(201)
    expect((await upload(app, tokens['member-a'], ws1, 'after-demotion.txt')).status).toBe(403)

    // organization owner: manage everywhere in the organization
    expect((await app.request(`/api/hub/organizations/current/workspaces/${ws1}/policy`, {
      method: 'PATCH',
      body: JSON.stringify({ max_run_seconds: 7200 }),
      headers: { Authorization: `Bearer ${tokens['owner-a']}`, 'Content-Type': 'application/json' },
    })).status).toBe(200)
  })

  it('isolates organizations from each other', async () => {
    const { app, tokens, orgA, ws1, ws2, wsB } = await setupMatrix()

    // org-b cannot touch org-a workspaces even with a workspace id in hand
    expect((await app.request(`/api/workspace/workspaces/${ws1}/files/directory`, { headers: { Authorization: `Bearer ${tokens['owner-b']}` } })).status).toBe(403)
    expect((await upload(app, tokens['owner-b'], ws1)).status).toBe(403)

    // each organization only lists its own workspaces (auto-created personal
    // workspaces are excluded from the comparison)
    const visibleSlugs = async (token: string): Promise<string[]> => {
      const list = await (await app.request('/api/hub/organizations/current/workspaces', { headers: { Authorization: `Bearer ${token}` } })).json() as { items: Array<{ id: string; slug: string }> }
      return list.items.filter((item) => !item.slug.startsWith('personal-')).map((item) => item.id).sort()
    }
    expect(await visibleSlugs(tokens['owner-b'])).toEqual([wsB])
    expect(await visibleSlugs(tokens['owner-a'])).toEqual([ws1, ws2].sort())

    // non-members cannot switch into an organization
    expect((await app.request(`/api/hub/organizations/${orgA}/switch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokens['owner-b']}` },
    })).status).toBe(403)

    // /me reflects the active organization context of the token
    const me = await (await app.request('/api/hub/auth/me', { headers: { Authorization: `Bearer ${tokens['owner-b']}` } })).json() as { organization_id: string }
    expect(me.organization_id).not.toBe('')
  })

  it('locks a member out after workspace removal', async () => {
    const { app, tokens, users, ws1 } = await setupMatrix()

    expect((await app.request(`/api/workspace/workspaces/${ws1}/files/directory`, { headers: { Authorization: `Bearer ${tokens['viewer-a']}` } })).status).toBe(200)

    const removed = await app.request(`/api/hub/organizations/current/workspaces/${ws1}/members/${users['viewer-a']}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokens['owner-a']}` },
    })
    expect(removed.status).toBe(200)

    expect((await app.request(`/api/workspace/workspaces/${ws1}/files/directory`, { headers: { Authorization: `Bearer ${tokens['viewer-a']}` } })).status).toBe(403)
  })

  it('lets an organization member create a private project Workspace', async () => {
    const { app, tokens } = await setupMatrix()
    const created = await app.request('/api/hub/organizations/current/workspaces', {
      method: 'POST',
      body: JSON.stringify({ slug: 'member-space', name: 'Member Space' }),
      headers: { Authorization: `Bearer ${tokens['member-a']}`, 'Content-Type': 'application/json' },
    })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ slug: 'member-space', kind: 'project', visibility: 'members', my_role: 'owner' })
  })

  it('shows the exact Agent Working Copy when the file API is scoped to a session', async () => {
    const { app, tokens, users, orgA, ws1 } = await setupMatrix()
    const now = new Date().toISOString()
    const canonical = canonicalWorkspaceDir(ws1)
    mkdirSync(join(canonical, 'src'), { recursive: true })
    writeFileSync(join(canonical, 'src', 'base.txt'), 'base')
    getDatabase().insert(pipelineRuns).values({
      id: 'working-copy-run', organizationId: orgA, workspaceId: ws1, defId: 'working-copy-def', defVersion: 1,
      name: 'Working Copy Run', creator: 'owner-a', status: 'running', snapshotJson: '{}', runVersion: 1,
      variablesJson: '{}', createdAt: now, updatedAt: now,
    }).run()
    getDatabase().insert(workItems).values({
      id: 'working-copy-item', organizationId: orgA, workspaceId: ws1, processRunId: 'working-copy-run',
      source: 'self_created', title: 'Working Copy', description: '', state: 'active', creatorUserId: Number(users['owner-a']),
      creator: 'owner-a', createdAt: now, updatedAt: now,
    }).run()
    getDatabase().insert(sessions).values({
      id: 'working-copy-session', organizationId: orgA, agentId: 'agent-a', userId: Number(users['owner-a']),
      workspaceId: ws1, workItemId: 'working-copy-item', scope: 'group', createdAt: now,
    }).run()
    const workingCopy = { root: roomAgentDir(ws1, 'agent-a') }
    mkdirSync(join(workingCopy.root, 'src'), { recursive: true })
    writeFileSync(join(workingCopy.root, 'src', 'base.txt'), 'base')
    writeFileSync(join(workingCopy.root, 'agent-note.txt'), 'only in the Agent Working Copy')

    const scoped = await app.request(`/api/workspace/workspaces/${ws1}/files/directory?session_id=working-copy-session`, {
      headers: { Authorization: `Bearer ${tokens['owner-a']}` },
    })
    expect(scoped.status).toBe(200)
    expect(await scoped.json()).toMatchObject({
      path: '',
      entries: expect.arrayContaining([
        expect.objectContaining({ name: 'src', is_dir: true }),
        expect.objectContaining({ name: 'agent-note.txt', is_dir: false }),
      ]),
    })

    const baseline = await app.request(`/api/workspace/workspaces/${ws1}/files/directory`, {
      headers: { Authorization: `Bearer ${tokens['owner-a']}` },
    })
    expect((await baseline.json() as { entries: Array<{ name: string }> }).entries.some((entry) => entry.name === 'agent-note.txt')).toBe(false)
  })
})
