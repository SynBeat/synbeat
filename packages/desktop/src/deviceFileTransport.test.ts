import '../../api/src/context.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { Hono } from 'hono'
import { unzipSync } from 'fflate'
import { initDatabase, closeDatabase, getDatabase, getRawDatabase, users, memberships, agents, HttpError, type AuthUserRow } from '../../core/dist/index.js'
import { desktopNodeCapabilities, type DeviceFileRequest, type ExecutionNodeRegistration } from '@synbeat/types'
import { createExecutionNodeRoutes } from '../../api/src/routes/executionNodes.js'
import createWorkspaceRouter from '../../api/src/routes/workspace.js'
import { DeviceWorkspaceService } from '../../api/src/services/deviceWorkspaceService.js'
import { PrivateFiles } from './privateFiles.js'
import { PrivateStore } from './privateStore.js'
import { CloudToolConsent } from './cloudToolConsent.js'
import { privateAgentProfile } from './privateAgents.js'

const fixtures = vi.hoisted(() => new Set<string>())
vi.mock('@synbeat/local-workspace', async original => {
  const actual = await original<typeof import('@synbeat/local-workspace')>()
  const allowed = (path: string) => [...fixtures].some(root => { const p = relative(root, path); return !p || !isAbsolute(p) && p !== '..' && !p.startsWith('..\\') && !p.startsWith('../') })
  return { ...actual, ensurePrivateDirectory: (path: string) => { if (allowed(path)) mkdirSync(path, { recursive: true }); else actual.ensurePrivateDirectory(path) }, assertPrivateStorage: (path: string) => { if (!allowed(path)) actual.assertPrivateStorage(path) } }
})
const cleanups: Array<() => Promise<void>> = []
beforeEach(() => { closeDatabase(); initDatabase(':memory:') })
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
  closeDatabase()
  for (const root of fixtures) rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  fixtures.clear()
})
async function fixture(fileAccess = true, readOnly = false) {
  const now = new Date().toISOString(), db = getDatabase()
  db.insert(users).values([{ id: 1, publicId: 'alice', username: 'alice', passwordHash: 'x', createdAt: now }, { id: 2, publicId: 'bob', username: 'bob', passwordHash: 'x', createdAt: now }]).run()
  db.insert(memberships).values([{ id: 'm1', organizationId: 'org', userId: 1, status: 'active', role: 'member', createdAt: now }, { id: 'm2', organizationId: 'org', userId: 2, status: 'active', role: 'member', createdAt: now }]).run()
  db.insert(agents).values({ id: 'agent', organizationId: 'org', name: 'Agent', createdBy: 'alice', harnessKind: 'pi' }).run()
  const user = { id: 1, username: 'alice', __jwtPayload: { org_id: 'org' } } as unknown as AuthUserRow
  let currentUser = user
  const app = new Hono<{ Variables: { user: AuthUserRow } }>()
  app.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 403 : 500))
  app.use('*', async (c, next) => { c.set('user', currentUser); await next() })
  app.route('/runtime', createExecutionNodeRoutes({} as any))
  app.route('/workspace', createWorkspaceRouter())
  const post = async (path: string, body: unknown, reg?: ExecutionNodeRegistration) => app.request('http://test.invalid/runtime' + path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...(reg ? { 'x-synbeat-node-epoch': reg.epoch, 'x-synbeat-node-token': reg.token } : {}) } })
  const registration = await post('/nodes/register', { version: 2, deviceId: 'desktop-11111111-1111-4111-8111-111111111111', capabilities: desktopNodeCapabilities(['pi'], 'win32', false, true, true, true) })
  expect(registration.status).toBe(200)
  const reg = await registration.json() as ExecutionNodeRegistration
  const root = mkdtempSync(join(tmpdir(), 'ax-files-')); fixtures.add(root)
  const workspace = join(root, 'project'); mkdirSync(workspace); mkdirSync(join(workspace, 'docs'))
  writeFileSync(join(workspace, 'docs', '报告.md'), '# hello 你好')
  writeFileSync(join(root, 'secret.txt'), 'OUTSIDE')
  const store = new PrivateStore(join(root, 'profile'))
  store.saveProfile({ ...privateAgentProfile({ name: 'Fixture' }, 'alice'), id: 'agent' }); store.markSharedAgent('agent')
  const workspaceId = store.workspaceChoices('agent').current_id
  const files = new PrivateFiles(join(root, 'files'), () => workspace)
  let busy = false
  const consent = new CloudToolConsent(store, { organizationId: 'org', userId: 'alice', files, factory: async () => { throw new Error('File browsing must never launch a sandbox') }, workspace: () => workspace, busyAgents: () => busy ? ['agent'] : [] })
  const send = async (suffix: string, body: unknown) => {
    const response = await post('/nodes/' + reg.nodeId + suffix, body, reg), value = await response.json() as any
    if (!response.ok) throw new Error(`${response.status}: ${value.detail}`)
    return value
  }
  consent.peer.connected(reg, send); consent.filePeer!.connected(reg, send)
  const { id } = await consent.grantWorkspace('agent', workspaceId, readOnly, false, fileAccess)
  const poll = async () => {
    const response = await post('/nodes/' + reg.nodeId + '/poll', { commandCursors: {}, file_access: consent.filePeer!.pollInput() }, reg)
    expect(response.status).toBe(200)
    const requests = (await response.json() as { file_requests: DeviceFileRequest[] }).file_requests
    for (const request of requests) expect(request.mutation).toBeUndefined()
    return requests
  }
  const url = (op: string, path = '') => `http://test.invalid/workspace/workspaces/${encodeURIComponent('device-files:' + id)}/files/${op}?path=${encodeURIComponent(path)}`
  const request = async (target: string, init?: RequestInit) => {
    const timer = setInterval(() => void poll().then(requests => consent.filePeer!.accept(requests)), 15)
    try { return await app.request(target, init) } finally { clearInterval(timer) }
  }
  const get = (op: string, path = '') => request(url(op, path))
  const upload = (name: string, content: string, directory = 'docs') => { const body = new FormData(); body.append('file', new File([content], name)); body.append('path', directory); return request(url('').replace('/files/?', '/files?'), { method: 'POST', body }) }
  const edit = (content: string, expected = '# hello 你好', path = 'docs/报告.md') => request(url('content'), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path, content, expected_content: expected }) })
  cleanups.push(async () => { await consent.close(); store.close() })
  return { app, id, user, reg, store, files, workspace, workspaceId, root, get, upload, edit, url, poll, send, consent, setBusy: (value: boolean) => { busy = value }, setUser: (value: AuthUserRow) => { currentUser = value } }
}

describe('same-account device files over the outbound node transport', () => {
  it('uploads without overwriting and edits with a content conflict check', async () => {
    const f = await fixture()
    expect((await f.upload('上传.txt', 'from phone')).status).toBe(200)
    expect(readFileSync(join(f.workspace, 'docs/上传.txt'), 'utf8')).toBe('from phone')
    expect((await f.upload('上传.txt', 'overwrite')).status).toBe(409)
    expect(readFileSync(join(f.workspace, 'docs/上传.txt'), 'utf8')).toBe('from phone')
    expect((await f.edit('updated')).status).toBe(200)
    expect((await f.edit('stale draft')).status).toBe(409)
    expect(readFileSync(join(f.workspace, 'docs/报告.md'), 'utf8')).toBe('updated')
    expect((await f.edit('x'.repeat(256 * 1024 + 1), 'updated')).status).toBe(413)
    writeFileSync(join(f.workspace, 'docs/bom.txt'), '\ufefforiginal')
    const bom = await (await f.get('read', 'docs/bom.txt')).json()
    expect(bom.content).toBe('\ufefforiginal')
    expect((await f.edit('\ufeffsaved', bom.content, 'docs/bom.txt')).status).toBe(200)
    expect(readFileSync(join(f.workspace, 'docs/bom.txt'), 'utf8')).toBe('\ufeffsaved')
    f.setBusy(true)
    expect((await f.edit('busy', 'updated')).status).toBe(409)
    expect((await f.get('read', 'docs/报告.md')).status).toBe(200)
  })
  it('enforces read-only grants independently on the Hub and on the computer', async () => {
    const f = await fixture(true, true)
    expect((await f.upload('readonly.txt', 'no')).status).toBe(403)
    expect((await f.edit('no')).status).toBe(403)
    getRawDatabase().prepare('UPDATE agent_device_workspace_grants SET read_only=0 WHERE id=?').run(f.id)
    expect((await f.upload('readonly.txt', 'no')).status).toBe(403)
    expect((await f.edit('no')).status).toBe(403)
    expect(existsSync(join(f.workspace, 'docs/readonly.txt'))).toBe(false)
    expect(readFileSync(join(f.workspace, 'docs/报告.md'), 'utf8')).toBe('# hello 你好')
  })
  it('keeps polling and browsing responsive while an upload payload is transferring', async () => {
    const f = await fixture()
    let release!: () => void, transferring = false
    const gate = new Promise<void>(resolve => { release = resolve })
    f.consent.filePeer!.connected(f.reg, async (suffix, body) => {
      if (suffix.endsWith('/input')) { transferring = true; await gate }
      return f.send(suffix, body)
    })
    const upload = f.upload('large.txt', 'a'.repeat(1024 * 1024))
    try {
      await vi.waitFor(() => expect(transferring).toBe(true))
      expect(await f.poll()).toEqual([])
      expect((await f.get('directory')).status).toBe(200)
    } finally { release() }
    expect((await upload).status).toBe(200)
    expect(readFileSync(join(f.workspace, 'docs/large.txt')).length).toBe(1024 * 1024)
  })
  it('retries a lost receipt without repeating the write', async () => {
    const f = await fixture(), upload = vi.spyOn(f.files, 'uploadNew')
    let reports = 0
    f.consent.filePeer!.connected(f.reg, async (suffix, body) => { if (suffix.endsWith('/result') && ++reports === 1) throw new Error('lost connection before acknowledgement'); return f.send(suffix, body) })
    expect((await f.upload('once.txt', 'only once')).status).toBe(200)
    expect(reports).toBe(2); expect(upload).toHaveBeenCalledTimes(1)
    const edit = vi.spyOn(f.files, 'updateText'); reports = 0
    expect((await f.edit('edited once')).status).toBe(200)
    expect(reports).toBe(2); expect(edit).toHaveBeenCalledTimes(1)
  })
  it('blocks uploads and edits through links and rechecks revoked local consent before writing', async () => {
    const f = await fixture()
    linkSync(join(f.root, 'secret.txt'), join(f.workspace, 'linked.txt'))
    symlinkSync(f.root, join(f.workspace, 'outside'), 'junction')
    expect((await f.upload('new.txt', 'no', 'outside')).status).toBe(403)
    expect((await f.upload('new.txt', 'no', '..')).status).toBe(422)
    expect((await f.edit('no', 'OUTSIDE', 'linked.txt')).status).toBe(403)
    expect((await f.edit('no', 'OUTSIDE', 'outside/secret.txt')).status).toBe(403)
    expect(readFileSync(join(f.root, 'secret.txt'), 'utf8')).toBe('OUTSIDE')
    expect(existsSync(join(f.root, 'new.txt'))).toBe(false)
    const response = f.app.request(f.url('content'), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'docs/报告.md', content: 'no', expected_content: '# hello 你好' }) })
    let requests: DeviceFileRequest[] = []
    await vi.waitFor(async () => { requests = await f.poll(); expect(requests).toHaveLength(1) })
    f.store.retireWorkspaceGrants('agent', f.workspaceId, f.reg.nodeId, 'replacement')
    f.consent.filePeer!.accept(requests)
    expect((await response).status).toBe(403)
    expect(readFileSync(join(f.workspace, 'docs/报告.md'), 'utf8')).toBe('# hello 你好')
  })
  it('browses, previews and downloads a real authorized directory without executing tools', async () => {
    const f = await fixture()
    expect(new DeviceWorkspaceService().grants(f.user)[0].file_access).toBe(true)
    const directory = await f.get('directory')
    expect(directory.status).toBe(200); expect(directory.headers.get('cache-control')).toBe('no-store')
    expect((await directory.json()).entries).toEqual([{ name: 'docs', path: 'docs', is_dir: true, size: 0 }])
    const text = await f.get('read', 'docs/报告.md')
    expect(text.status).toBe(200); expect((await text.json()).content).toBe('# hello 你好')
    const download = await f.get('download', 'docs/报告.md')
    expect(await download.text()).toBe('# hello 你好')
    expect(download.headers.get('content-disposition')).toContain('filename*=UTF-8')
    const zip = await f.get('download', 'docs')
    expect(Buffer.from(unzipSync(new Uint8Array(await zip.arrayBuffer()))['docs/报告.md']).toString()).toBe('# hello 你好')
    for (const method of ['POST', 'PUT', 'DELETE']) expect((await f.app.request(f.url('read', 'docs/报告.md'), { method })).status).toBe(403)
  })
  it('requires opt-in locally and on the Hub, including older grants', async () => {
    const f = await fixture(false)
    expect((await f.get('directory')).status).toBe(403)
    getRawDatabase().prepare('INSERT INTO device_workspace_file_access VALUES (?)').run(f.id)
    expect((await f.get('read', 'docs/报告.md')).status).toBe(403)
  })
  it('rejects other accounts, workers, removed membership and offline devices', async () => {
    const f = await fixture()
    f.setUser({ ...f.user, id: 2, username: 'bob' }); expect((await f.get('directory')).status).toBe(403)
    f.setUser({ ...f.user, token_use: 'worker' }); expect((await f.get('directory')).status).toBe(403)
    f.setUser(f.user)
    getRawDatabase().prepare("UPDATE memberships SET status='inactive' WHERE id='m1'").run()
    expect((await f.get('directory')).status).toBe(403)
    getRawDatabase().prepare("UPDATE memberships SET status='active' WHERE id='m1'").run()
    getRawDatabase().prepare("UPDATE desktop_execution_nodes SET heartbeat_at='2000-01-01T00:00:00Z'").run()
    expect((await f.get('directory')).status).toBe(503)
  })
  it('rechecks revocation before returning a previously dispatched file', async () => {
    const f = await fixture(), response = f.app.request(f.url('read', 'docs/报告.md'))
    let requests: DeviceFileRequest[] = []
    await vi.waitFor(async () => { requests = await f.poll(); expect(requests).toHaveLength(1) })
    new DeviceWorkspaceService().revoke(f.user, 'agent', f.id)
    await expect(f.send('/files/' + requests[0].id + '/result', { kind: 'read', content: 'secret', size: 6 })).rejects.toThrow('403')
    expect((await response).status).toBe(403)
  })
  it('drops cancelled browser requests and rejects results from an obsolete connection', async () => {
    const f = await fixture(), abort = new AbortController()
    const response = f.app.request(f.url('directory'), { signal: abort.signal })
    let requests: DeviceFileRequest[] = []
    await vi.waitFor(async () => { requests = await f.poll(); expect(requests).toHaveLength(1) })
    abort.abort(); expect((await response).status).toBe(499)
    await expect(f.send('/files/' + requests[0].id + '/result', { kind: 'directory', entries: [] })).rejects.toThrow('404')
    const next = f.app.request(f.url('directory'))
    await vi.waitFor(async () => { requests = await f.poll(); expect(requests).toHaveLength(1) })
    getRawDatabase().prepare("UPDATE desktop_execution_nodes SET epoch='changed'").run()
    // A poll on the new authenticated connection expires old-epoch requests.
    const { DeviceFileService } = await import('../../api/src/services/deviceFileService.js')
    new DeviceFileService().poll(f.user, getRawDatabase().prepare('SELECT * FROM desktop_execution_nodes WHERE id=?').get(f.reg.nodeId) as any)
    expect((await next).status).toBe(409)
  })
  it('blocks traversal, alternate streams, links, oversized files and replaced roots', async () => {
    const f = await fixture()
    for (const path of ['../secret.txt', '/secret.txt', 'docs/../secret.txt', 'C:/secret.txt', 'docs/报告.md:secret', 'docs\\报告.md']) expect((await f.get('read', path)).status).toBe(422)
    linkSync(join(f.root, 'secret.txt'), join(f.workspace, 'linked.txt'))
    symlinkSync(f.root, join(f.workspace, 'outside'), 'junction')
    expect((await f.get('read', 'linked.txt')).status).toBe(403)
    expect((await f.get('read', 'outside/secret.txt')).status).toBe(403)
    const directory = await f.get('directory'); expect((await directory.json()).entries.map((e: { name: string }) => e.name)).toEqual(['docs'])
    writeFileSync(join(f.workspace, 'large.txt'), Buffer.alloc(256 * 1024 + 1))
    expect((await f.get('read', 'large.txt')).status).toBe(413)
    renameSync(f.workspace, f.workspace + '-old'); mkdirSync(f.workspace)
    expect((await f.get('directory')).status).toBe(409)
  })
  it('rejects a device response with paths outside the requested directory', async () => {
    const f = await fixture(), response = f.app.request(f.url('directory', 'docs'))
    let requests: DeviceFileRequest[] = []
    await vi.waitFor(async () => { requests = await f.poll(); expect(requests).toHaveLength(1) })
    await expect(f.send('/files/' + requests[0].id + '/result', { kind: 'directory', entries: [{ name: 'secret.txt', path: '../secret.txt', size: 1, is_dir: false }] })).rejects.toThrow('422')
    expect((await response).status).toBe(422)
  })
})
