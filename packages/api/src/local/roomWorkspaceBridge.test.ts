import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agents, AuthError, closeDatabase, getDatabase, HttpError, initDatabase } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { createAuthRoutes, requireAuth } from '../routes/auth.js'
import roster from '../routes/roster.js'
import runtimeRoutes from '../routes/runtime.js'
import roomRoutes from '../routes/rooms.js'
import { MacLocalRuntime } from './macLocalRuntime.js'
import { RoomWorkspaceBridge } from '@synbeat/local-workspace/roomWorkspaceBridge'
import { EventEmitter } from 'node:events'
import { installDesktopWorkspaceHost } from '@synbeat/local-workspace/desktopWorkspaceHost'
import { exposeDesktopWorkspace } from '@synbeat/local-workspace/desktopWorkspacePreload'
import type { DesktopWorkspaceBridge } from '@synbeat/types'

let root: string
const bridges: RoomWorkspaceBridge[] = []
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'synbeat-room-local-')))
  await mkdir(join(root, 'chosen')); await mkdir(join(root, 'runtime'))
  vi.stubEnv('SYNBEAT_WORKSPACE_DIR', join(root, 'hub-workspaces'))
  await initDatabase(':memory:')
})
afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.close()
  closeDatabase(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true })
})
async function fixture(picker = vi.fn(async (): Promise<string | null> => join(root, 'chosen'))) {
  const adapter = new HubDatabaseAdapter(getDatabase()) as any
  const app = new Hono()
  app.onError((error: any, c) => {
    if (error instanceof HttpError) return c.json({ detail: error.message }, error.statusCode as 403)
    if (error instanceof AuthError) return c.json({ detail: error.message }, error.status as 403)
    throw error
  })
  app.route('/api/hub/auth', createAuthRoutes(adapter))
  for (const [path, router, allowWorker] of [['roster', roster, true], ['runtime', runtimeRoutes, true], ['rooms', roomRoutes, false]] as const) {
    app.use(`/api/hub/${path}/*`, requireAuth(adapter, { allowWorker }))
    app.route(`/api/hub/${path}`, router)
  }
  const post = (path: string, body: unknown, token?: string) => app.request(path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } })
  await post('/api/hub/auth/register', { username: 'alice', password: 'secret123' })
  const login = await (await post('/api/hub/auth/login', { username: 'alice', password: 'secret123' })).json() as { access_token: string; user_id: string; organization_id: string }
  let token = login.access_token
  const roomResponse = await post('/api/hub/rooms', { name: 'Local room' }, token)
  expect(roomResponse.status).toBe(201)
  const room = await roomResponse.json() as { id: string; workspace_id: string }
  const identity = { deviceId: 'mac-alice', organizationId: login.organization_id, userId: login.user_id }
  getDatabase().insert(agents).values({ id: 'private-agent', organizationId: login.organization_id, name: 'Private agent', harnessKind: 'pi', createdBy: 'alice' }).run()
  getDatabase().insert(agents).values({ id: 'other-agent', organizationId: login.organization_id, name: 'Other agent', harnessKind: 'pi', createdBy: 'bob' }).run()
  const makeNative = () => new MacLocalRuntime({ identity, managedRoot: join(root, 'managed'), stateRoot: join(root, 'state'), runtimeReadRoots: [join(root, 'runtime')], protectedRoots: [], executable: '/usr/bin/node', executorEntrypoint: join(root, 'runtime', 'executor.js'), runGrantPublicKey: 'unused-in-directory-only-test', pickDirectory: picker })
  const native = makeNative()
  const calls: Array<{ path: string; method: string; body: string }> = []
  const transport: typeof fetch = async (input, init) => {
    const url = String(input)
    calls.push({ path: new URL(url).pathname, method: init?.method ?? 'GET', body: String(init?.body ?? '') })
    return app.request(new Request(url, init))
  }
  const build = (fetchImpl: typeof fetch = transport, overrides: Partial<typeof identity> = {}, host = native) => {
    const bridge = new RoomWorkspaceBridge({ hubUrl: 'https://hub.fixture', identity: { ...identity, ...overrides }, runtime: host, userToken: () => token, fetch: fetchImpl })
    bridges.push(bridge); return bridge
  }
  return { app, identity, native, makeNative, picker, room, calls, transport, build, setToken: (next: string) => { token = next } }
}

describe('local directory <-> real Hub room control plane', () => {
  it('binds private-agent consent separately from a room and restores/unlinks it in a fresh host', async () => {
    const f = await fixture(), first = f.build()
    const request = { context: { kind: 'agent' as const, id: 'private-agent' }, workspaceId: f.room.workspace_id }
    await writeFile(join(root, 'chosen', 'private.txt'), 'private work')
    const binding = await first.bindDirectory({ ...request, mode: 'existing', access: 'read' })
    expect(binding).toMatchObject({ context: request.context, directoryStatus: 'available', access: 'read', executionReady: false })
    expect(await first.getRoomDirectory(f.room.id)).toBeNull()
    await first.close()
    const second = f.build(undefined, {}, f.makeNative())
    expect(await second.getDirectory(request)).toEqual(binding)
    expect(f.picker).toHaveBeenCalledOnce()
    for (const call of f.calls) expect(call.body).not.toContain(root)
    await second.revokeDirectory(request)
    expect(await f.build(undefined, {}, f.makeNative()).getDirectory(request)).toBeNull()
    expect(await readFile(join(root, 'chosen', 'private.txt'), 'utf8')).toBe('private work')
  })
  it('denies another owner agent before opening the directory picker', async () => {
    const f = await fixture(), bridge = f.build()
    await expect(bridge.bindDirectory({ context: { kind: 'agent', id: 'other-agent' }, workspaceId: f.room.workspace_id, mode: 'existing' })).rejects.toThrow('404')
    expect(f.picker).not.toHaveBeenCalled()
  })
  it('rechecks private-agent authorization after the picker and revokes saved consent on denial', async () => {
    const picker = vi.fn(async () => {
      getDatabase().update(agents).set({ createdBy: 'bob' }).where(eq(agents.id, 'private-agent')).run()
      return join(root, 'chosen')
    })
    const f = await fixture(picker), bridge = f.build()
    const request = { context: { kind: 'agent' as const, id: 'private-agent' }, workspaceId: f.room.workspace_id }
    await expect(bridge.bindDirectory({ ...request, mode: 'existing' })).rejects.toThrow('404')
    expect(f.native.restoreWorkspace(request.context, request.workspaceId)).toBeNull()
    expect(f.calls.some(call => call.method === 'POST' && call.path.endsWith('/mounts'))).toBe(false)
  })
  it('suspends private consent and removes the Hub mount when Agent access is lost', async () => {
    const f = await fixture(), bridge = f.build()
    const request = { context: { kind: 'agent' as const, id: 'private-agent' }, workspaceId: f.room.workspace_id }
    const binding = await bridge.bindDirectory({ ...request, mode: 'existing' })
    getDatabase().update(agents).set({ createdBy: 'bob' }).where(eq(agents.id, 'private-agent')).run()
    await expect(bridge.getDirectory(request)).rejects.toThrow('404')
    expect(f.calls.some(call => call.method === 'DELETE' && call.path.endsWith(binding!.mountId))).toBe(true)
    // Consent withdrawal must work even though restoring access would be denied.
    await bridge.revokeDirectory(request)
    expect(f.native.restoreWorkspace(request.context, request.workspaceId)).toBeNull()
  })
  it('restores directory consent after replacing both host objects, without reopening the picker', async () => {
    const f = await fixture(), first = f.build()
    await writeFile(join(root, 'chosen', 'report.md'), 'user work')
    const initial = await first.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing', access: 'read' })
    await first.close()
    const second = f.build(undefined, {}, f.makeNative())
    const restored = await second.getRoomDirectory(f.room.id)
    expect(restored).toEqual(initial)
    expect(restored).toMatchObject({ access: 'read', directoryStatus: 'available', executionReady: false })
    expect(f.picker).toHaveBeenCalledOnce()
    for (const call of f.calls) expect(call.body).not.toContain(root)
    await second.revokeRoomDirectory(f.room.id)
    await second.close()
    expect(await f.build(undefined, {}, f.makeNative()).getRoomDirectory(f.room.id)).toBeNull()
    expect(await readFile(join(root, 'chosen', 'report.md'), 'utf8')).toBe('user work')
  })
  it('keeps missing/replaced directories visible, withholds heartbeats and requires explicit rebind', async () => {
    const f = await fixture(), bridge = f.build()
    await bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' })
    await rename(join(root, 'chosen'), join(root, 'disconnected'))
    expect(await bridge.getRoomDirectory(f.room.id)).toMatchObject({ directoryStatus: 'missing', mountId: '', executionReady: false })
    await bridge.heartbeat()
    const heartbeat = f.calls.filter(call => call.path.endsWith('/heartbeat')).at(-1)!
    expect(JSON.parse(heartbeat.body).mount_keys).toEqual([])
    await mkdir(join(root, 'chosen'))
    expect(await bridge.getRoomDirectory(f.room.id)).toMatchObject({ directoryStatus: 'changed', mountId: '' })
    await bridge.revokeRoomDirectory(f.room.id)
    expect(await bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' })).toMatchObject({ directoryStatus: 'available' })
    expect(f.picker).toHaveBeenCalledTimes(2)
  })
  it('restores the same directory when an unavailable drive returns with its original identity', async () => {
    const f = await fixture(), bridge = f.build()
    const first = await bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' })
    await rename(join(root, 'chosen'), join(root, 'disconnected'))
    await bridge.getRoomDirectory(f.room.id)
    await bridge.close()
    const next = f.build(undefined, {}, f.makeNative())
    expect(await next.getRoomDirectory(f.room.id)).toMatchObject({ directoryStatus: 'missing', mountId: '' })
    await rename(join(root, 'disconnected'), join(root, 'chosen'))
    expect(await next.getRoomDirectory(f.room.id)).toEqual(first)
    expect(f.picker).toHaveBeenCalledOnce()
  })
  it('rechecks room access before restoring consent and suspends an existing binding on denial', async () => {
    const f = await fixture()
    let denied = false
    const bridge = f.build((input, init) => denied && String(input).endsWith(`/rooms/${f.room.id}`)
      ? Promise.resolve(new Response('{}', { status: 403 })) : f.transport(input, init))
    await bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' })
    const suspend = vi.spyOn(f.native, 'suspendWorkspace')
    denied = true
    await expect(bridge.getRoomDirectory(f.room.id)).rejects.toThrow('403')
    expect(suspend).toHaveBeenCalledOnce()
    await expect(bridge.getRoomDirectory(f.room.id)).rejects.toThrow('403')
    await bridge.close()
    const next = f.build((input, init) => String(input).endsWith(`/rooms/${f.room.id}`)
      ? Promise.resolve(new Response('{}', { status: 403 })) : f.transport(input, init), {}, f.makeNative())
    await expect(next.getRoomDirectory(f.room.id)).rejects.toThrow('403')
    expect(f.picker).toHaveBeenCalledOnce()
  })
  it('connects isolated preload -> host -> native consent -> real Hub, then revokes on sign-out', async () => {
    const f = await fixture(), bridge = f.build()
    const revoke = vi.spyOn(f.native, 'suspendWorkspace')
    const contents = Object.assign(new EventEmitter(), { mainFrame: { url: 'file:///Applications/SynBeat/index.html' }, isDestroyed: () => false })
    const handlers = new Map<string, (event: any, ...args: unknown[]) => Promise<unknown>>()
    let endSession = () => {}
    const host = installDesktopWorkspaceHost({
      ipcMain: { handle: (channel, handler) => { handlers.set(channel, handler) }, removeHandler: channel => { handlers.delete(channel) } },
      webContents: contents, documentUrl: contents.mainFrame.url,
      bridge: { ...bridge.rendererApi(), heartbeat: () => bridge.heartbeat(), close: () => bridge.close() },
      onSessionEnd: listener => { endSession = listener; return () => {} },
    })
    try {
      let preload!: DesktopWorkspaceBridge
      exposeDesktopWorkspace({ contextBridge: { exposeInMainWorld: (_name, api) => { preload = api as DesktopWorkspaceBridge } },
        ipcRenderer: { invoke: (channel, ...args) => handlers.get(channel)!({ sender: contents, senderFrame: contents.mainFrame }, ...args) } })
      const binding = await preload.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' })
      expect(binding).toMatchObject({ mode: 'existing', executionReady: false })
      expect(JSON.stringify(binding)).not.toContain(root)
      expect(f.picker).toHaveBeenCalledOnce()
      endSession(); await host.close()
      expect(revoke).toHaveBeenCalledOnce()
      expect(f.calls.some(call => call.method === 'DELETE' && call.path.endsWith(binding!.mountId))).toBe(true)
      expect(handlers.size).toBe(0)
    } finally { await host.close() }
  })
  it('registers only opaque binding metadata and keeps execution disabled', async () => {
    const f = await fixture(), bridge = f.build()
    const revoke = vi.spyOn(f.native, 'revokeWorkspace')
    const binding = await bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' })
    expect(binding).toMatchObject({ roomId: f.room.id, runtimeHostId: 'mac-alice', mode: 'existing', executionReady: false })
    expect(JSON.stringify(binding)).not.toContain(root)
    for (const call of f.calls) expect(call.body).not.toContain(root)
    const device = f.calls.find(call => call.path.endsWith('/workstations'))!
    expect(JSON.parse(device.body)).toMatchObject({ remote_dispatch_enabled: false })
    expect(JSON.parse(device.body).capabilities).not.toContain('agent.execute')
    expect(Object.keys(bridge.rendererApi())).not.toContain('workerToken')
    await bridge.heartbeat()
    expect(await bridge.getRoomDirectory(f.room.id)).toEqual(binding)
    const mountCall = f.calls.find(call => call.method === 'POST' && call.path.endsWith('/mounts'))!
    const mountKey = JSON.parse(mountCall.body).mount_key
    expect((await bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' }))?.mountId).toBe(binding!.mountId)
    expect(f.picker).toHaveBeenCalledOnce()
    await bridge.revokeRoomDirectory(f.room.id)
    expect(await bridge.getRoomDirectory(f.room.id)).toBeNull()
    expect(revoke).toHaveBeenCalledWith(f.room.workspace_id, mountKey)
    expect(f.calls.some(call => call.method === 'DELETE' && call.path.endsWith(binding!.mountId))).toBe(true)
  })
  it('rejects renderer-supplied paths and explicit permission changes', async () => {
    const f = await fixture(), bridge = f.build()
    await expect(bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing', path: '/private' } as any)).rejects.toThrow('Invalid')
    expect(f.picker).not.toHaveBeenCalled()
    await bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'managed', access: 'read' })
    await expect(bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'managed', access: 'write' })).rejects.toThrow('revoke')
  })
  it('cancelling the native chooser creates no mount', async () => {
    const f = await fixture(vi.fn(async () => null)), bridge = f.build()
    expect(await bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' })).toBeNull()
    expect(f.calls.some(call => call.path.endsWith('/mounts') && call.method === 'POST')).toBe(false)
  })
  it('checks account and room identities before opening the chooser', async () => {
    const f = await fixture()
    await expect(f.build(undefined, { userId: 'other' }).bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' })).rejects.toThrow('identity')
    await expect(f.build().bindRoomDirectory({ roomId: f.room.id, workspaceId: 'wrong-workspace', mode: 'existing' })).rejects.toThrow('Room does not match')
    expect(f.picker).not.toHaveBeenCalled()
  })
  it('reconciles and revokes a mount after the create response is lost', async () => {
    const f = await fixture()
    const bridge = f.build(async (input, init) => {
      const response = await f.transport(input, init)
      if (init?.method === 'POST' && String(input).endsWith('/mounts')) throw new Error('response lost')
      return response
    })
    await expect(bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' })).rejects.toThrow('response lost')
    expect(await bridge.getRoomDirectory(f.room.id)).toBeNull()
    expect(f.calls.some(call => call.method === 'DELETE' && call.path.includes('/mounts/'))).toBe(true)
  })
  it('rejects access after sign-out and revokes old mounts on close', async () => {
    const f = await fixture(), bridge = f.build()
    const result = await bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'managed' })
    f.setToken('')
    await expect(bridge.getRoomDirectory(f.room.id)).rejects.toThrow('sign-in changed')
    await expect(bridge.heartbeat()).rejects.toThrow('sign-in changed')
    await bridge.close()
    expect(f.calls.some(call => call.method === 'DELETE' && call.path.endsWith(result!.mountId))).toBe(true)
    expect(() => bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' })).toThrow('closed')
  })
  it('revokes late consent when the host closes during selection', async () => {
    let selected!: (path: string) => void
    const picker = vi.fn(() => new Promise<string>(resolve => { selected = resolve }))
    const f = await fixture(picker), bridge = f.build()
    const operation = bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'existing' })
    const rejected = expect(operation).rejects.toThrow('closed')
    await vi.waitFor(() => expect(picker).toHaveBeenCalledOnce())
    const revoke = vi.spyOn(f.native, 'revokeWorkspace')
    const closing = bridge.close()
    selected(join(root, 'chosen'))
    await rejected; await closing
    expect(revoke).toHaveBeenCalledOnce()
    expect(f.calls.some(call => call.method === 'POST' && call.path.endsWith('/mounts'))).toBe(false)
  })
  it('retries Hub revocation without restoring local consent', async () => {
    const f = await fixture()
    let first = true
    const bridge = f.build(async (input, init) => {
      if (init?.method === 'DELETE' && first) { first = false; return new Response('{}', { status: 503 }) }
      return f.transport(input, init)
    })
    const result = await bridge.bindRoomDirectory({ roomId: f.room.id, workspaceId: f.room.workspace_id, mode: 'managed' })
    await expect(bridge.revokeRoomDirectory(f.room.id)).rejects.toThrow('503')
    expect(await bridge.getRoomDirectory(f.room.id)).toBeNull()
    await bridge.heartbeat()
    expect(f.calls.some(call => call.method === 'DELETE' && call.path.endsWith(result!.mountId))).toBe(true)
  })

})
