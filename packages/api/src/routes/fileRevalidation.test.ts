import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { artifacts, blobs, closeDatabase, getDatabase, HttpError, initDatabase, memberships, users, workspaceMembers, workspaces } from '@synbeat/core'
import workspaceRouter from './workspace.js'
import filesRouter from './files.js'
import { workspaceDir } from '../workspacePaths.js'
import { setBlobBackendForTests } from '../storage/blobStore.js'

let root = '', blob = Buffer.from('artifact contents')
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
function app(id = 1, organizationId = 'org') {
  const a = new Hono()
  a.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 403 : 500))
  a.use('*', async (c, next) => { c.set('user', { id, publicId: `u${id}`, username: id === 1 ? 'alice' : 'bob', role: 'user', __jwtPayload: { org_id: organizationId }, __membership: { organizationId, role: 'member' } } as any); await next() })
  a.route('/workspace', workspaceRouter()); a.route('/files', filesRouter); return a
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'synbeat-download-')); vi.stubEnv('SYNBEAT_WORKSPACE_DIR', root)
  const db = initDatabase(':memory:')
  db.insert(users).values([{ id: 1, publicId: 'u1', username: 'alice', passwordHash: 'x' }, { id: 2, publicId: 'u2', username: 'bob', passwordHash: 'x' }]).run()
  db.insert(memberships).values([1, 2].map(id => ({ id: `m${id}`, userId: id, organizationId: 'org', role: 'member' as const }))).run()
  db.insert(workspaces).values({ id: 'ws', organizationId: 'org', slug: 'ws', name: 'Private', visibility: 'members', createdBy: 'alice' }).run()
  db.insert(workspaceMembers).values({ id: 'member', workspaceId: 'ws', organizationId: 'org', userId: 1, role: 'owner', createdBy: 'alice' }).run()
  writeFileSync(join(workspaceDir('ws'), 'image.png'), 'image bytes')
  blob = Buffer.from('artifact contents')
  setBlobBackendForTests({ name: 'local', put: async () => { throw Error('unused') }, get: async () => blob })
  db.insert(blobs).values({ ref: 'delivery/report.txt', organizationId: 'org', sha256: hash(blob), size: blob.length, kind: 'deliverable', path: 'fixture' }).run()
})
afterEach(() => { closeDatabase(); setBlobBackendForTests(null); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) })

it('revalidates workspace permissions before returning 304 and changes the version after a write', async () => {
  const url = '/workspace/workspaces/ws/files/download?path=image.png'
  const first = await app().request(url), etag = first.headers.get('etag')!
  expect(await first.text()).toBe('image bytes')
  expect(first.headers.get('content-length')).toBe('11')
  const unchanged = await app().request(url, { headers: { 'If-None-Match': etag } })
  expect(unchanged.status).toBe(304); expect(await unchanged.text()).toBe('')
  expect((await app(2).request(url, { headers: { 'If-None-Match': etag } })).status).toBe(403)
  writeFileSync(join(workspaceDir('ws'), 'image.png'), 'updated image bytes')
  const changed = await app().request(url, { headers: { 'If-None-Match': etag } })
  expect(changed.status).toBe(200); expect(changed.headers.get('etag')).not.toBe(etag); expect(await changed.text()).toBe('updated image bytes')
})

it('validates tenant ownership and artifact checksum even when the client has a cached copy', async () => {
  const url = '/files/delivery%2Freport.txt/download'
  const first = await app().request(url), etag = first.headers.get('etag')!
  expect(first.status).toBe(200); expect(await first.text()).toBe('artifact contents')
  expect((await app().request(url, { headers: { 'If-None-Match': etag } })).status).toBe(304)
  expect((await app(1, 'another-org').request(url, { headers: { 'If-None-Match': etag } })).status).toBe(404)
  blob = Buffer.from('tampered')
  expect((await app().request(url, { headers: { 'If-None-Match': etag } })).status).toBe(409)
})

it('checks access and immutable content before reusing a workspace-backed deliverable', async () => {
  const data = Buffer.from('image bytes'), ref = 'workspace/delivery'
  getDatabase().insert(artifacts).values({ id: 'artifact', organizationId: 'org', runId: 'run', blobRef: ref, name: 'image.png', kind: 'deliverable', sourceType: 'task', sourceId: 'task', createdBy: 'alice', metadataJson: JSON.stringify({ workspace_id: 'ws', workspace_path: 'image.png', sha256: hash(data) }) }).run()
  const url = '/files/' + encodeURIComponent(ref) + '/download'
  const first = await app().request(url), etag = first.headers.get('etag')!
  expect(first.status).toBe(200)
  expect((await app().request(url, { headers: { 'If-None-Match': etag } })).status).toBe(304)
  expect((await app(2).request(url, { headers: { 'If-None-Match': etag } })).status).toBe(403)
  writeFileSync(join(workspaceDir('ws'), 'image.png'), 'changed after delivery')
  expect((await app().request(url, { headers: { 'If-None-Match': etag } })).status).toBe(409)
})
