import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentCatalogBindings, catalogInstalls, catalogItems, catalogVersions, closeDatabase, getDatabase, initDatabase, memberships, teamRooms, workspaceMembers, workspaces } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import catalogRouter from './catalog.js'

let storageDir: string

function appFor(username: string, organizationId: string, membershipRole: 'owner' | 'admin' | 'member' = 'owner'): Hono {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('user', {
      id: 1,
      publicId: `pub-${username}`,
      username,
      role: 'user',
      __jwtPayload: { org_id: organizationId },
      __membership: { organizationId, role: membershipRole },
    } as any)
    await next()
  })
  app.route('/api/hub/catalog', catalogRouter)
  return app
}

function skillForm(id: string, version: string, body = 'demo skill body'): FormData {
  const form = new FormData()
  form.set('mode', 'folder')
  form.set('manifest', JSON.stringify({ files: [{ path: 'SKILL.md' }, { path: 'scripts/run.js' }] }))
  const skillMd = `---\nid: ${id}\nname: ${id}\nversion: ${version}\ndescription: demo\n---\n# ${id}\n${body}\n`
  form.append('files', new File([skillMd], 'SKILL.md', { type: 'text/markdown' }))
  form.append('files', new File(['console.log("hi")'], 'run.js'))
  return form
}

async function publishSkill(app: Hono, form: FormData): Promise<Response> {
  return app.request('/api/hub/catalog/skills/publish', { method: 'POST', body: form })
}

describe('catalog immutable versions', () => {
  beforeEach(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'synbeat-catalog-'))
    process.env.SYNBEAT_STORAGE_DIR = storageDir
    process.env.SYNBEAT_RUNTIME_CACHE_DIR = join(storageDir, 'runtime')
    await initDatabase(':memory:')
  })

  afterEach(() => {
    closeDatabase()
    delete process.env.SYNBEAT_STORAGE_DIR
    delete process.env.SYNBEAT_RUNTIME_CACHE_DIR
    rmSync(storageDir, { recursive: true, force: true })
  })

  it('publishes a skill, freezes its version, and serves the archived bytes', async () => {
    const app = appFor('alice', 'org-a')

    const first = await publishSkill(app, skillForm('skill-demo', '1.0.0'))
    expect(first.status).toBe(201)
    expect(await first.json()).toMatchObject({ id: 'skill-demo', version: '1.0.0' })

    const conflict = await publishSkill(app, skillForm('skill-demo', '1.0.0', 'mutated content'))
    expect(conflict.status).toBe(409)

    const second = await publishSkill(app, skillForm('skill-demo', '1.1.0'))
    expect(second.status).toBe(201)

    const versions = await app.request('/api/hub/catalog/items/skill-demo/versions')
    expect(versions.status).toBe(200)
    const versionList = (await versions.json()).items as Array<{ version: string; sha256: string }>
    expect(versionList.map((row) => row.version).sort()).toEqual(['1.0.0', '1.1.0'])
    expect(versionList.every((row) => row.sha256.length === 64)).toBe(true)

    const oldDownload = await app.request('/api/hub/catalog/skills/skill-demo/download?version=1.0.0')
    expect(oldDownload.status).toBe(200)
    const unzipped = unzipSync(new Uint8Array(await oldDownload.arrayBuffer()))
    expect(Buffer.from(unzipped['SKILL.md']).toString('utf-8')).toContain('demo skill body')

    const latestDownload = await app.request('/api/hub/catalog/skills/skill-demo/download')
    expect(latestDownload.status).toBe(200)
    expect(latestDownload.headers.get('content-disposition')).toContain('1.1.0')

    const list = await app.request('/api/hub/catalog/skills')
    const page = (await list.json()).items as Array<{ id: string; version: string }>
    expect(page.filter((card) => card.id === 'skill-demo').map((card) => card.version)).toEqual(['1.1.0'])
  })

  it('rejects cross-organization takeover of an existing item', async () => {
    const orgA = appFor('alice', 'org-a')
    const orgB = appFor('bob', 'org-b')

    expect((await publishSkill(orgA, skillForm('skill-owned', '1.0.0'))).status).toBe(201)
    const takeover = await publishSkill(orgB, skillForm('skill-owned', '2.0.0'))
    expect(takeover.status).toBe(409)

    const foreignList = await orgB.request('/api/hub/catalog/skills')
    const cards = (await foreignList.json()).items as Array<{ id: string }>
    expect(cards.some((card) => card.id === 'skill-owned')).toBe(false)
  })

  it('reports an install only after its immutable Skill package is runtime-ready', async () => {
    const db = getDatabase()
    const now = new Date().toISOString()
    db.insert(memberships).values({ id: 'membership-install', organizationId: 'org-a', userId: 1, role: 'owner', status: 'active', createdAt: now }).run()
    db.insert(workspaces).values({ id: 'ws-install', organizationId: 'org-a', slug: 'install', name: 'Install', kind: 'room', visibility: 'members', status: 'active', createdBy: 'owner', createdAt: now, updatedAt: now }).run()
    db.insert(workspaceMembers).values({ id: 'owner-install', organizationId: 'org-a', workspaceId: 'ws-install', userId: 1, role: 'owner', status: 'active', createdBy: 'owner', createdAt: now, updatedAt: now }).run()
    db.insert(teamRooms).values({ id: 'room-install', organizationId: 'org-a', workspaceId: 'ws-install', spaceMode: 'dedicated', name: 'Install group', description: '', status: 'active', createdByUserId: 1, createdBy: 'owner', createdAt: now, updatedAt: now }).run()
    const app = appFor('owner', 'org-a')
    expect((await publishSkill(app, skillForm('runtime-skill', '1.0.0'))).status).toBe(201)

    const install = await app.request('/api/hub/catalog/items/runtime-skill/install', {
      method: 'POST',
      body: JSON.stringify({ room_id: 'room-install', version: '1.0.0' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(install.status).toBe(201)
    const installs = await app.request('/api/hub/catalog/installs')
    expect((await installs.json()).items).toContainEqual(expect.objectContaining({
      workspaceId: 'ws-install', itemId: 'runtime-skill', runtimeReady: true,
    }))
  })

  it('freezes MCP versions the same way', async () => {
    const app = appFor('alice', 'org-a')
    const publish = (version: string) => app.request('/api/hub/catalog/mcps/publish', {
      method: 'POST',
      body: JSON.stringify({ id: 'mcp-demo', name: 'Demo MCP', version, url: 'https://example.invalid/mcp' }),
      headers: { 'Content-Type': 'application/json' },
    })

    expect((await publish('1.0.0')).status).toBe(201)
    expect((await publish('1.0.0')).status).toBe(409)
    expect((await publish('1.1.0')).status).toBe(201)
  })

  it('publishes, reviews and installs MCP entries through the governed market', async () => {
    const db = getDatabase()
    const now = new Date().toISOString()
    db.insert(memberships).values({ id: 'membership-mcp', organizationId: 'org-a', userId: 1, role: 'owner', status: 'active', createdAt: now }).run()
    db.insert(workspaces).values({ id: 'ws-mcp', organizationId: 'org-a', slug: 'mcp', name: 'MCP Workspace', status: 'active', createdBy: 'owner', createdAt: now, updatedAt: now }).run()
    const member = appFor('maker', 'org-a', 'member')
    const owner = appFor('owner', 'org-a', 'owner')

    const publish = await member.request('/api/hub/catalog/mcps/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'mcp-search', name: 'Search MCP', version: '1.0.0', url: 'https://example.invalid/mcp' }),
    })
    expect(publish.status).toBe(201)
    expect(await publish.json()).toMatchObject({ id: 'mcp-search', review_status: 'pending' })
    expect(((await (await member.request('/api/hub/catalog/mcps')).json()).items as Array<any>)).toHaveLength(0)

    const pending = await owner.request('/api/hub/catalog/admin/items?status=pending')
    const pendingItem = ((await pending.json()).items as Array<any>).find((item) => item.id === 'mcp-search')
    expect(pendingItem.kind).toBe('mcp')
    expect((await owner.request(`/api/hub/catalog/versions/${pendingItem.versions[0].id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'approved' }),
    })).status).toBe(200)

    expect(((await (await member.request('/api/hub/catalog/mcps')).json()).items as Array<any>).find((item) => item.id === 'mcp-search')?.version).toBe('1.0.0')
    const install = await owner.request('/api/hub/catalog/items/mcp-search/install', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace_id: 'ws-mcp', version: '1.0.0' }),
    })
    expect(install.status).toBe(201)
    expect(await install.json()).toMatchObject({ itemId: 'mcp-search', workspaceId: 'ws-mcp', enabled: true })
  })

  it('keeps member publications pending until an organization admin approves them', async () => {
    const member = appFor('maker', 'org-a', 'member')
    const owner = appFor('owner', 'org-a', 'owner')
    expect((await publishSkill(member, skillForm('skill-review', '1.0.0'))).status).toBe(201)
    const hidden = await member.request('/api/hub/catalog/skills')
    expect(((await hidden.json()).items as Array<{ id: string }>).some((item) => item.id === 'skill-review')).toBe(false)
    expect((await member.request('/api/hub/catalog/items/skill-review/review', { method: 'POST', body: JSON.stringify({ status: 'approved' }), headers: { 'Content-Type': 'application/json' } })).status).toBe(403)
    expect((await owner.request('/api/hub/catalog/items/skill-review/review', { method: 'POST', body: JSON.stringify({ status: 'approved' }), headers: { 'Content-Type': 'application/json' } })).status).toBe(200)
    const visible = await member.request('/api/hub/catalog/skills')
    expect(((await visible.json()).items as Array<{ id: string }>).some((item) => item.id === 'skill-review')).toBe(true)
  })

  it('keeps the approved version live while a newer version is reviewed', async () => {
    const member = appFor('maker', 'org-a', 'member')
    const owner = appFor('owner', 'org-a', 'owner')

    expect((await publishSkill(member, skillForm('skill-upgrade', '1.0.0'))).status).toBe(201)
    const firstManaged = await member.request('/api/hub/catalog/me/items')
    const firstItem = ((await firstManaged.json()).items as Array<any>)[0]
    const firstVersion = firstItem.versions.find((version: any) => version.version === '1.0.0')
    expect(firstVersion.review_status).toBe('pending')
    expect((await owner.request(`/api/hub/catalog/versions/${firstVersion.id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'approved' }),
    })).status).toBe(200)

    expect((await publishSkill(member, skillForm('skill-upgrade', '1.1.0', 'new pending body'))).status).toBe(201)
    const whilePending = await member.request('/api/hub/catalog/skills')
    expect(((await whilePending.json()).items as Array<any>).find((item) => item.id === 'skill-upgrade')?.version).toBe('1.0.0')

    const pendingAdmin = await owner.request('/api/hub/catalog/admin/items?status=pending')
    const pendingItem = ((await pendingAdmin.json()).items as Array<any>)[0]
    const pendingVersion = pendingItem.versions.find((version: any) => version.version === '1.1.0')
    expect((await owner.request(`/api/hub/catalog/versions/${pendingVersion.id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'rejected', reason: '' }),
    })).status).toBe(422)
    expect((await owner.request(`/api/hub/catalog/versions/${pendingVersion.id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'approved', reason: '通过' }),
    })).status).toBe(200)

    const afterApproval = await member.request('/api/hub/catalog/skills')
    expect(((await afterApproval.json()).items as Array<any>).find((item) => item.id === 'skill-upgrade')?.version).toBe('1.1.0')
  })

  it('supports lightweight publisher unlisting and administrator suspension', async () => {
    const member = appFor('maker', 'org-a', 'member')
    const owner = appFor('owner', 'org-a', 'owner')
    await publishSkill(member, skillForm('skill-lifecycle', '1.0.0'))
    const mine = await member.request('/api/hub/catalog/me/items')
    const item = ((await mine.json()).items as Array<any>)[0]
    const version = item.versions[0]
    await owner.request(`/api/hub/catalog/versions/${version.id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'approved' }),
    })

    expect((await member.request('/api/hub/catalog/items/skill-lifecycle/unlist', { method: 'POST' })).status).toBe(200)
    expect(((await (await member.request('/api/hub/catalog/skills')).json()).items as Array<any>).some((entry) => entry.id === 'skill-lifecycle')).toBe(false)
    expect((await member.request('/api/hub/catalog/items/skill-lifecycle/restore', { method: 'POST' })).status).toBe(200)
    expect(((await (await member.request('/api/hub/catalog/skills')).json()).items as Array<any>).some((entry) => entry.id === 'skill-lifecycle')).toBe(true)

    expect((await owner.request('/api/hub/catalog/admin/items/skill-lifecycle/suspend', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: '安全检查' }),
    })).status).toBe(200)
    expect((await member.request('/api/hub/catalog/items/skill-lifecycle/restore', { method: 'POST' })).status).toBe(409)
    expect((await owner.request('/api/hub/catalog/admin/items/skill-lifecycle/restore', { method: 'POST' })).status).toBe(200)
  })

  it('only revokes bindings in the Workspace being uninstalled', async () => {
    const db = getDatabase()
    const now = new Date().toISOString()
    db.insert(memberships).values({ id: 'membership-owner', organizationId: 'org-a', userId: 1, role: 'owner', status: 'active', createdAt: now }).run()
    for (const workspaceId of ['ws-a', 'ws-b']) {
      db.insert(workspaces).values({ id: workspaceId, organizationId: 'org-a', slug: workspaceId, name: workspaceId, status: 'active', createdBy: 'owner', createdAt: now, updatedAt: now }).run()
    }
    db.insert(catalogItems).values({ id: 'skill-shared', organizationId: 'org-a', scope: 'organization', kind: 'skill', name: 'Shared', version: '1.0.0', reviewStatus: 'approved', publishedBy: 'owner', createdAt: now, updatedAt: now }).run()
    db.insert(catalogVersions).values({ id: 'version-shared', organizationId: 'org-a', itemId: 'skill-shared', kind: 'skill', version: '1.0.0', sha256: '', size: 0, metadataJson: '{}', publishedBy: 'owner', createdAt: now }).run()
    for (const workspaceId of ['ws-a', 'ws-b']) {
      db.insert(catalogInstalls).values({ id: `install-${workspaceId}`, organizationId: 'org-a', workspaceId, itemId: 'skill-shared', version: '1.0.0', installedBy: 'owner', enabled: true, installedAt: now, revokedAt: null, updatedAt: now }).run()
      db.insert(agentCatalogBindings).values({ id: `binding-${workspaceId}`, organizationId: 'org-a', workspaceId, agentId: 'agent-1', itemId: 'skill-shared', version: '1.0.0', enabled: true, boundBy: 'owner', boundAt: now, revokedAt: null, updatedAt: now }).run()
    }
    const app = appFor('owner', 'org-a')
    const response = await app.request('/api/hub/catalog/items/skill-shared/install', { method: 'DELETE', body: JSON.stringify({ workspace_id: 'ws-a' }), headers: { 'Content-Type': 'application/json' } })
    expect(response.status).toBe(200)
    expect(db.select().from(agentCatalogBindings).where(and(eq(agentCatalogBindings.workspaceId, 'ws-a'), eq(agentCatalogBindings.itemId, 'skill-shared'))).get()?.enabled).toBe(false)
    expect(db.select().from(agentCatalogBindings).where(and(eq(agentCatalogBindings.workspaceId, 'ws-b'), eq(agentCatalogBindings.itemId, 'skill-shared'))).get()?.enabled).toBe(true)
  })

  it('deletes an item together with its version history', async () => {
    const app = appFor('alice', 'org-a')
    await publishSkill(app, skillForm('skill-gone', '1.0.0'))
    await publishSkill(app, skillForm('skill-gone', '1.1.0'))

    expect((await app.request('/api/hub/catalog/skills/skill-gone', { method: 'DELETE' })).status).toBe(200)
    expect((await app.request('/api/hub/catalog/skills/skill-gone')).status).toBe(404)
    expect((await app.request('/api/hub/catalog/items/skill-gone/versions')).status).toBe(404)
  })
})
