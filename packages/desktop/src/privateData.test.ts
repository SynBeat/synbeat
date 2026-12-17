import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, linkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { DesktopPrivateData } from './privateData.js'
import { DesktopHubClient } from './hubClient.js'
import { PrivateStore } from './privateStore.js'

const roots: string[] = [], services: DesktopPrivateData[] = []
const user = { user_id: 'alice', username: 'alice', organization_id: 'org', role: 'user', membership_role: 'member', email: '' }
const agent = { id: 'a', name: '助手' }
const request = (path: string, method = 'GET', data?: unknown) => new Request(`synbeat://team${path}`, { method, ...(data ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {}) })
const base = '/api/desktop/private/agents/a'
const files = '/api/workspace/workspaces/local-agent%3Aa/files'
const memory = '/api/desktop/private/workspaces/local-agent%3Aa/memory'
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'synbeat-private-'))); roots.push(root)
  const calls: string[] = []
  const readHub = async (path: string) => {
    calls.push(path)
    if (path === '/api/agents') return Response.json({ items: [agent] })
    if (path === '/api/agents/a') return Response.json(agent)
    if (path === '/api/agents/a/sessions') return Response.json({ items: [{ id: 'old-private', agent_id: 'a', scope: 'private', title: '旧私聊' }, { id: 'old-group', scope: 'group' }] })
    if (path === '/api/agents/a/sessions/old-private/messages') return Response.json({ items: [{ content: '旧云端内容' }] })
    return Response.json({ detail: 'not found' }, { status: 404 })
  }
  const config = { stateRoot: join(root, 'profile'), filesRoot: join(root, 'files'), user, readHub }
  const service = new DesktopPrivateData(config); services.push(service)
  const call = async (path: string, method = 'GET', data?: unknown) => {
    const response = await service.handle(request(path, method, data))
    if (!response) throw new Error('unhandled fixture request')
    return response
  }
  async function session() {
    expect((await call(base)).status).toBe(200)
    return service.store.importHubConversation('a', {
      id: 'hub-' + randomUUID(), title: null, created_at: new Date().toISOString(),
      workspace_id: 'hub-workspace', execution_kind: 'hub-device',
    }).id
  }
  function importReply(sessionId: string, content: string, runId?: string) {
    const local = service.store.session('a', sessionId)
    const now = new Date().toISOString(), id = runId || 'local-' + randomUUID()
    service.store.importSharedConversation('a', local, [{
      id, state: 'completed', started_at: now, ended_at: now, failure_message: '',
      messages: [{ role: 'assistant', content, created_at: now }],
    }])
    return service.store.messages('a', sessionId).find(message => message.run_id === id)!.id
  }
  return { service, call, session, importReply, calls, root, config }
}
afterEach(() => { for (const service of services.splice(0)) service.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('desktop private data authority', () => {
  it('keeps silent follow-ups out of unread counts until the Hub confirms a notification',async()=>{
    const f=fixture(),sessionId=await f.session(),id='local-'+randomUUID()
    f.service.store.claimRemoteTask({id,agent_id:'a',session_id:sessionId,node_id:'node',consent_id:'consent',workspace_ref:'local-agent:a',message:'后台检查',state:'running',created_at:new Date().toISOString(),ended_at:null,error:'',snapshot:{phase:'working',output:'',approvals:[]},automation:'followup'})
    f.importReply(sessionId,'后台检查原始结果',id)
    expect(f.service.store.activityUnread()).toEqual([])
    f.service.store.ackRemoteReport(id,1,true,false)
    expect(f.service.store.activityUnread()).toEqual([])
    f.service.store.ackRemoteReport(id,2,true,true)
    expect(f.service.store.activityUnread()).toEqual([{agent_id:'a',unread_count:1}])
  })

  it('saves text without replacing a newer on-disk version', async () => {
    const f=fixture(); await f.session()
    expect((await f.call(files+'/new','POST',{path:'draft.md',content:'original'})).status).toBe(201)
    expect((await f.call(files+'/content','PUT',{path:'draft.md',content:'edited',expected_content:'original'})).status).toBe(200)
    expect((await f.call(files+'/content','PUT',{path:'draft.md',content:'stale',expected_content:'original'})).status).toBe(409)
    expect((await (await f.call(files+'/read?path=draft.md')).json()).content).toBe('edited')
  })

  it('persists private unread cursors per session without consuming newer replies',async()=>{
    const f=fixture(),first=await f.session(),second=await f.session()
    const shown = f.importReply(first, 'first reply')
    f.importReply(second, 'another session reply')
    const activity=async()=>await(await f.call('/api/desktop/private/activity')).json() as any
    expect((await activity()).unreads).toEqual([{agent_id:'a',unread_count:2}])
    const grouped=await (await f.call('/api/desktop/private/activity?group_by=session')).json() as any
    expect(grouped.unreads).toEqual(expect.arrayContaining([
      {agent_id:'a',session_id:first,unread_count:1},{agent_id:'a',session_id:second,unread_count:1},
    ]))
    f.importReply(first, 'arrived after displayed watermark')
    expect((await f.call(`${base}/sessions/${first}/read`,'POST',{through_id:shown})).status).toBe(200)
    expect((await activity()).unreads).toEqual([{agent_id:'a',unread_count:2}])
    await f.service.close()
    const reopened=new DesktopPrivateData(f.config);services.push(reopened)
    expect(reopened.store.activityUnread()).toEqual([{agent_id:'a',unread_count:2}])
  })

  it('keeps space memory on disk across reopen and rejects direct local private execution', async () => {
    const f = fixture(), id = await f.session()
    expect((await f.call(`${base}/sessions/${id}/submit`, 'POST', { message: 'private query', workspace_id: 'local-agent:a' })).status).toBe(409)
    const before = await (await f.call(memory)).json()
    expect(await (await f.call(memory, 'PUT', { content: 'space memory', expected_sha256: before.sha256 })).json()).toMatchObject({ content: 'space memory' })
    f.service.close()
    const reopened = new DesktopPrivateData(f.config); services.push(reopened)
    expect(await (await reopened.handle(request(memory)))!.json()).toMatchObject({ content: 'space memory' })
    expect(reopened.store.messages('a', id)).toEqual([])
    expect(f.calls.every(path => path === '/api/agents/a')).toBe(true)
    // Windows stat mode does not represent the file's ACL.
    if(process.platform!=='win32')expect(statSync(join(f.root, 'profile', 'private.sqlite')).mode & 0o077).toBe(0)
  })
  it('lists the same Agent resource in My Space and uses its real files for both views', async () => {
    const f = fixture()
    const root = await (await f.call('/api/workspace/workspaces/user-root/files/directory')).json()
    expect(root.entries).toContainEqual(expect.objectContaining({ workspace_id: 'local-agent:a', storage: 'local', space_kind: 'agent' }))
    expect(root.entries.every((entry: { storage?: string }) => !entry.storage || entry.storage === 'local')).toBe(true)
    expect(f.calls).not.toContain('/api/hub/rooms')
    const form = new FormData(); form.append('file', new File(['first'], 'report.md')); form.append('path', '')
    expect((await f.service.handle(new Request(`synbeat://team${files}`, { method: 'POST', body: form })))!.status).toBe(201)
    const resourceId = root.entries.find((entry: { storage: string }) => entry.storage === 'local').workspace_id
    const fromCenter = `/api/workspace/workspaces/${encodeURIComponent(resourceId)}/files`
    expect(await (await f.call(`${fromCenter}/read?path=report.md`)).json()).toMatchObject({ content: 'first' })
    await f.call(fromCenter, 'PATCH', { from_path: 'report.md', to_path: 'renamed.md' })
    expect(await (await f.call(`${files}/directory`)).json()).toMatchObject({ entries: [{ path: 'renamed.md' }] })
    await f.call(`${fromCenter}?path=renamed.md`, 'DELETE')
    expect(await (await f.call(`${files}/directory`)).json()).toMatchObject({ entries: [] })
    expect(f.calls.filter(path => path.includes('files'))).toEqual([])
  })
  it('does not intercept shared group files or room messages', async () => {
    const f = fixture()
    expect(await f.service.handle(request('/api/workspace/workspaces/group-w/files/directory'))).toBeUndefined()
    expect(await f.service.handle(request('/api/hub/rooms/r/messages', 'POST', { message: 'shared' }))).toBeUndefined()
  })
  it('does not expose the retired cloud history endpoint', async () => {
    const f = fixture()
    expect((await f.call(`${base}/legacy-sessions`)).status).toBe(404)
    expect(f.calls).toHaveLength(0)
  })
  it('rejects standalone creation, mismatched file access and stale workspace memory edits', async () => {
    const f = fixture()
    expect((await f.call(`${base}/sessions`, 'POST', { workspace_id: 'local-agent:a' })).status).toBe(404)
    expect((await f.call(`${files}/directory?session_id=another`)).status).toBe(404)
    expect((await f.call(`${base}/sessions/not-mine/messages`)).status).toBe(404)
    const before = await (await f.call(memory)).json()
    expect((await f.call(memory, 'PUT', { content: 'v1', expected_sha256: before.sha256 })).status).toBe(200)
    expect((await f.call(memory, 'PUT', { content: 'overwrite', expected_sha256: before.sha256 })).status).toBe(409)
    expect(await (await f.call(memory)).json()).toMatchObject({ content: 'v1' })
  })
  it('deletes only the selected conversation and retains its work files', async () => {
    const f = fixture(), first = await f.session(), second = await f.session()
    f.importReply(first, 'first')
    await f.call(`${files}/directory`, 'POST', { path: 'keep' })
    await f.call(`${base}/sessions/${first}`, 'DELETE')
    expect(await (await f.call(`${base}/sessions`)).json()).toMatchObject({ items: [{ id: second }] })
    expect((await f.call(`${base}/sessions/${first}/messages`)).status).toBe(404)
    expect(await (await f.call(`${files}/directory`)).json()).toMatchObject({ entries: [{ name: 'keep' }] })
  })
  it('rejects traversal, symlinks, hardlinks, root deletion, and exposes no profile database', async () => {
    const f = fixture(); await f.call(`${files}/directory`)
    const area = join(f.root, 'files', createHash('sha256').update('local-agent:a').digest('hex'))
    const outside = join(f.root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'secret'), 'outside')
    symlinkSync(outside, join(area, 'escape'),process.platform==='win32'?'junction':'dir'); linkSync(join(outside, 'secret'), join(area, 'linked'))
    for (const path of ['../profile/private.sqlite', '/etc/passwd', 'escape/secret', 'linked', 'a/../../outside/secret']) {
      expect((await f.call(`${files}/read?path=${encodeURIComponent(path)}`)).status).toBe(403)
    }
    expect((await f.call(files, 'DELETE')).status).toBe(403)
    expect(await (await f.call(`${files}/directory`)).json()).toMatchObject({ entries: [] })
    expect(readFileSync(join(outside, 'secret'), 'utf8')).toBe('outside')
  })
  it('isolates two profiles and locks the old profile on logout', async () => {
    const a = fixture(), b = fixture(), id = await a.session()
    a.importReply(id, 'alice')
    expect(await (await b.call(`${base}/sessions`)).json()).toEqual({ items: [] })
    a.service.close()
    expect((await a.call(`${base}/sessions/${id}/messages`)).status).toBe(401)
  })
  it('never sends local namespaces to Hub when the local service is missing or returns an error', async () => {
    const network: string[] = []
    const client = new DesktopHubClient('https://hub.fixture', { startSession: async () => {}, endSession: async () => {}, fetch: async input => {
      network.push(String(input)); return Response.json(String(input).endsWith('/login') ? { access_token: 'temporary' } : user)
    } })
    await client.proxy(request('/api/hub/auth/login', 'POST', { username: 'a', password: 'fixture' }))
    for (const path of [`${base}/sessions`, `${files}/directory`, '/api/workspace/workspaces/user-root/files/directory']) expect((await client.proxy(request(path))).status).toBe(503)
    expect(network).toHaveLength(2)
  })
  it('fails closed on unsupported database versions and linked profile paths', () => {
    const f = fixture(); f.service.close()
    const profile = join(f.root, 'profile')
    const link = join(f.root, 'linked-profile'); symlinkSync(profile, link,process.platform==='win32'?'junction':'dir')
    expect(() => new PrivateStore(link)).toThrow('linked profile')
    expect(readdirSync(profile)).toContain('private.sqlite')
    const db = new DatabaseSync(join(profile, 'private.sqlite')); db.exec('PRAGMA user_version=99'); db.close()
    expect(() => new PrivateStore(profile)).toThrow('Unsupported local database version')
  })
  it('does not write a workspace memory edit that finishes arriving after profile lock', async () => {
    const f = fixture()
    await f.session()
    const before = await (await f.call(memory)).json()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const streaming = new Request(`synbeat://team${memory}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: new ReadableStream({ start(value) { controller = value } }), duplex: 'half' } as RequestInit)
    const pending = f.service.handle(streaming)
    await Promise.resolve()
    f.service.close()
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ content: 'late', expected_sha256: before.sha256 }))); controller.close()
    expect((await pending)!.status).toBe(401)
    const reopened = new DesktopPrivateData(f.config); services.push(reopened)
    expect(await (await reopened.handle(request(memory)))!.json()).toEqual(before)
  })
})
