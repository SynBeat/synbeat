import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installDesktopWorkspaceHost } from '@synbeat/local-workspace/desktopWorkspaceHost'
import { exposeDesktopWorkspace, WORKSPACE_IPC } from '@synbeat/local-workspace/desktopWorkspacePreload'
import type { DesktopWorkspaceBridge } from '@synbeat/types'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); vi.useRealTimers() })
function fixture(generic = false) {
  const contents = Object.assign(new EventEmitter(), { mainFrame: { url: 'file:///Applications/SynBeat/team/index.html#room' }, isDestroyed: () => false })
  type Event = { sender: typeof contents; senderFrame: { url: string } | null }
  const handlers = new Map<string, (event: Event, ...args: unknown[]) => Promise<unknown>>()
  const ipc = {
    handle(channel: string, listener: (event: Event, ...args: unknown[]) => Promise<unknown>) {
      if (handlers.has(channel)) throw new Error('Handler exists')
      handlers.set(channel, listener)
    },
    removeHandler: (channel: string) => { handlers.delete(channel) },
  }
  const result = { roomId: 'room', workspaceId: 'workspace', runtimeHostId: 'device', mountId: 'mount', mode: 'existing' as const, access: 'write' as const, executionReady: false as const }
  const bridge = {
    version: 1 as const, platform: 'darwin' as const, executionReady: false as const,
    bindRoomDirectory: vi.fn(async () => result), getRoomDirectory: vi.fn(async () => result), revokeRoomDirectory: vi.fn(async () => {}),
    ...(generic ? {
      bindDirectory: vi.fn(async () => ({ ...result, context: { kind: 'agent' as const, id: 'agent' }, path: '/private/project', token: 'secret' })),
      getDirectory: vi.fn(async () => ({ ...result, context: { kind: 'agent' as const, id: 'agent' } })),
      revokeDirectory: vi.fn(async () => {}),
    } : {}),
    heartbeat: vi.fn(async () => {}), close: vi.fn(async () => {}),
  }
  let endSession: () => void = () => {}
  const unsubscribe = vi.fn(), backgroundError = vi.fn()
  const install = () => installDesktopWorkspaceHost({ ipcMain: ipc, webContents: contents, documentUrl: 'file:///Applications/SynBeat/team/index.html', bridge,
    onSessionEnd: listener => { endSession = listener; return unsubscribe }, onBackgroundError: backgroundError, heartbeatMs: 1000 })
  const host = install(); cleanup.push(host.close)
  const event = { sender: contents, senderFrame: contents.mainFrame }
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args)
  return { contents, handlers, ipc, bridge, host, event, invoke, install, endSession: () => endSession(), unsubscribe, backgroundError, result }
}

describe('trusted desktop workspace IPC and lifecycle', () => {
  it('validates private directory requests and projects only public fields through real preload adapter calls', async () => {
    const f = fixture(true)
    let api: DesktopWorkspaceBridge | undefined
    exposeDesktopWorkspace({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value as DesktopWorkspaceBridge } }, ipcRenderer: { invoke: (channel, ...args) => f.invoke(channel, ...args) } })
    const request = { context: { kind: 'agent' as const, id: 'agent' }, workspaceId: 'workspace' }
    const binding = await api!.bindDirectory!({ ...request, mode: 'existing' })
    expect(binding).toMatchObject({ context: request.context, workspaceId: 'workspace', executionReady: false })
    expect(binding).not.toHaveProperty('path')
    expect(binding).not.toHaveProperty('token')
    expect(binding).not.toHaveProperty('roomId')
    await api!.getDirectory!(request)
    await api!.revokeDirectory!(request)
    for (const invalid of [{ ...request, path: '/tmp' }, { ...request, context: { kind: 'agent', id: 'agent', command: 'sh' } }, { ...request, context: { kind: 'session', id: 'agent' } }]) {
      await expect(f.invoke(WORKSPACE_IPC.bindDirectory, { ...invalid, mode: 'existing' })).rejects.toThrow()
    }
    const saved = f.handlers.get(WORKSPACE_IPC.getDirectory)!
    await f.host.close()
    await expect(saved(f.event, request)).rejects.toThrow()
  })
  it('round-trips through the narrow preload and strips host-only fields', async () => {
    const f = fixture()
    f.bridge.bindRoomDirectory.mockResolvedValue({ ...f.result, path: '/Users/private', token: 'secret' } as typeof f.result)
    let exposed: DesktopWorkspaceBridge | undefined
    exposeDesktopWorkspace({ contextBridge: { exposeInMainWorld: (name, api) => { expect(name).toBe('synbeatDesktopWorkspace'); exposed = api as DesktopWorkspaceBridge } }, ipcRenderer: { invoke: (channel, ...args) => f.invoke(channel, ...args) } })
    expect(Object.keys(exposed!)).toEqual(['version', 'platform', 'executionReady', 'bindRoomDirectory', 'getRoomDirectory', 'revokeRoomDirectory', 'bindDirectory', 'getDirectory', 'revokeDirectory'])
    expect(await exposed!.bindRoomDirectory({ roomId: 'room', workspaceId: 'workspace', mode: 'existing' })).toEqual(f.result)
    expect(await exposed!.getRoomDirectory('room')).toEqual(f.result)
    expect(await exposed!.revokeRoomDirectory('room')).toBeUndefined()
    expect(f.bridge.revokeRoomDirectory).toHaveBeenCalledWith('room')
  })
  it('rejects another window, child frames, missing frames and unexpected documents before consent', async () => {
    const f = fixture(), handler = f.handlers.get(WORKSPACE_IPC.bind)!
    const request = { roomId: 'room', workspaceId: 'workspace', mode: 'managed' }
    for (const event of [
      { ...f.event, sender: Object.assign(new EventEmitter(), { mainFrame: f.contents.mainFrame, isDestroyed: () => false }) },
      { ...f.event, senderFrame: { url: f.contents.mainFrame.url } },
      { ...f.event, senderFrame: null },
    ]) await expect(handler(event, request)).rejects.toThrow('本机目录操作未完成')
    f.contents.mainFrame.url = 'file:///Applications/SynBeat/team/other.html'
    await expect(handler(f.event, request)).rejects.toThrow()
    expect(f.bridge.bindRoomDirectory).not.toHaveBeenCalled()
  })
  it('rejects arbitrary paths, commands, invalid identifiers and extra IPC arguments', async () => {
    const f = fixture()
    for (const request of [null, [], { roomId: 'room', workspaceId: 'workspace', mode: 'managed', path: '/tmp' }, { roomId: 'room', workspaceId: 'workspace', mode: 'managed', command: 'sh' }, { roomId: '', workspaceId: 'workspace', mode: 'managed' }, { roomId: 'room', workspaceId: 'workspace', mode: 'managed', access: 'root' }]) {
      await expect(f.invoke(WORKSPACE_IPC.bind, request)).rejects.toThrow()
    }
    await expect(f.invoke(WORKSPACE_IPC.get, 'room', 'extra')).rejects.toThrow()
    expect(f.bridge.bindRoomDirectory).not.toHaveBeenCalled()
    expect(f.bridge.getRoomDirectory).not.toHaveBeenCalled()
  })
  it('does not reveal native errors or paths across IPC', async () => {
    const f = fixture()
    f.bridge.getRoomDirectory.mockRejectedValue(new Error('/Users/alice/private secret-token'))
    await expect(f.invoke(WORKSPACE_IPC.get, 'room')).rejects.toThrow(/^本机目录操作未完成，请确认登录状态、目录授权或连接后重试。$/)
  })
  it('pins the exact trusted document, allowing only fragment changes', async () => {
    const f = fixture()
    f.contents.mainFrame.url = 'file:///Applications/SynBeat/team/index.html#another-room'
    expect(await f.invoke(WORKSPACE_IPC.get, 'room')).toEqual(f.result)
    for (const url of ['https://untrusted.example/index.html', 'file:///Applications/SynBeat/team/index.html?other-app', 'file:///Applications/SynBeat/team/index.html/evil', 'file:///Applications/Other/index.html']) {
      f.contents.mainFrame.url = url
      await expect(f.invoke(WORKSPACE_IPC.get, 'room')).rejects.toThrow()
    }
    expect(f.bridge.getRoomDirectory).toHaveBeenCalledOnce()
  })
  it('closes immediately on sign-out and makes stale saved handlers unusable', async () => {
    const f = fixture(), saved = f.handlers.get(WORKSPACE_IPC.get)!
    f.endSession()
    expect(f.bridge.close).toHaveBeenCalledOnce()
    expect(f.handlers.size).toBe(0)
    await expect(saved(f.event, 'room')).rejects.toThrow()
    await Promise.all([f.host.close(), f.host.close()])
    expect(f.bridge.close).toHaveBeenCalledOnce()
    expect(f.unsubscribe).toHaveBeenCalledOnce()
  })
  it.each(['destroyed', 'render-process-gone'])('revokes on %s', async event => {
    const f = fixture(); f.contents.emit(event)
    expect(f.bridge.close).toHaveBeenCalledOnce()
    await f.host.close()
    expect(f.contents.listenerCount(event)).toBe(0)
  })
  it('allows in-document changes but closes on main-document navigation or reload', async () => {
    const f = fixture()
    f.contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    f.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(f.bridge.close).not.toHaveBeenCalled()
    f.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(f.bridge.close).toHaveBeenCalledOnce()
    await f.host.close()
  })
  it('withholds a pending result after the window changes', async () => {
    const f = fixture()
    let complete!: (value: typeof f.result) => void
    f.bridge.bindRoomDirectory.mockImplementation(() => new Promise(resolve => { complete = resolve }))
    const pending = f.invoke(WORKSPACE_IPC.bind, { roomId: 'room', workspaceId: 'workspace', mode: 'existing' })
    f.contents.emit('destroyed')
    complete(f.result)
    await expect(pending).rejects.toThrow()
  })
  it('serializes heartbeat attempts, reports failures privately and stops after closing', async () => {
    vi.useFakeTimers()
    const f = fixture()
    let reject!: (error: Error) => void
    f.bridge.heartbeat.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    await vi.advanceTimersByTimeAsync(4000)
    expect(f.bridge.heartbeat).toHaveBeenCalledOnce()
    reject(new Error('private error')); await vi.advanceTimersByTimeAsync(1000)
    expect(f.backgroundError).toHaveBeenCalledWith()
    expect(f.bridge.heartbeat).toHaveBeenCalledTimes(2)
    await f.host.close(); await vi.advanceTimersByTimeAsync(5000)
    expect(f.bridge.heartbeat).toHaveBeenCalledTimes(2)
  })
  it('prevents replacing a live IPC owner and allows replacement after cleanup', async () => {
    const f = fixture()
    expect(f.install).toThrow('already owns')
    await f.host.close()
    const replacement = f.install(); cleanup.push(replacement.close)
    expect(f.handlers.size).toBe(3)
  })
})
