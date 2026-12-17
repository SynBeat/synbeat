import type { DesktopWorkspaceBridge, RoomLocalWorkspace, LocalWorkspaceDirectory, WorkspaceDirectoryRequest } from '@synbeat/types'
import { WORKSPACE_IPC } from './desktopWorkspacePreload.js'

interface Frame { url: string }
interface Contents {
  readonly mainFrame: Frame
  isDestroyed(): boolean
  on(event: string, listener: (...args: any[]) => void): unknown
  removeListener(event: string, listener: (...args: any[]) => void): unknown
}
interface Invocation { sender: Contents; senderFrame: Frame | null }
interface MainIpc {
  handle(channel: string, listener: (event: Invocation, ...args: unknown[]) => Promise<unknown>): void
  removeHandler(channel: string): void
}
type HostBridge = DesktopWorkspaceBridge & { heartbeat(): Promise<void>; close(): Promise<void> }
const owners = new WeakSet<object>()

function documentUrl(value: string): string {
  const url = new URL(value)
  const packagedTeam = url.protocol === 'synbeat:' && url.hostname === 'team' && url.pathname === '/index.html' && !url.search && !url.port
  if (url.username || url.password || (url.protocol !== 'https:' && url.protocol !== 'file:' && !packagedTeam && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('Untrusted desktop document URL.')
  if (url.protocol === 'file:' && (url.hostname || !url.pathname.endsWith('.html'))) throw new Error('Desktop file URL must name a local HTML document.')
  url.hash = ''
  return url.href
}
function roomId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128) throw new Error('Invalid room identity.')
  return value
}
function selection(value: unknown): Parameters<DesktopWorkspaceBridge['bindRoomDirectory']>[0] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid directory selection.')
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => !['roomId', 'workspaceId', 'mode', 'access'].includes(key)) || typeof input.mode !== 'string' || !['managed', 'existing'].includes(input.mode) || (input.access !== undefined && (typeof input.access !== 'string' || !['read', 'write'].includes(input.access)))) throw new Error('Invalid directory selection.')
  return { roomId: roomId(input.roomId), workspaceId: roomId(input.workspaceId), mode: input.mode as 'managed' | 'existing', ...(input.access === undefined ? {} : { access: input.access as 'read' | 'write' }) }
}
/** Explicit projection prevents accidental host fields/paths/tokens from crossing IPC. */
function publicBinding(binding: RoomLocalWorkspace | null): RoomLocalWorkspace | null {
  if (!binding) return null
  return { roomId: binding.roomId, workspaceId: binding.workspaceId, runtimeHostId: binding.runtimeHostId, mountId: binding.mountId, mode: binding.mode, access: binding.access, ...(binding.directoryStatus ? { directoryStatus: binding.directoryStatus } : {}), executionReady: false }
}
function directoryRequest(value: unknown, selecting = false): WorkspaceDirectoryRequest & { mode?: 'managed' | 'existing'; access?: 'read' | 'write' } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid directory request.')
  const input = value as Record<string, unknown>
  const keys = selecting ? ['context', 'workspaceId', 'mode', 'access'] : ['context', 'workspaceId']
  const context = input.context as Record<string, unknown> | undefined
  if (Object.keys(input).some(key => !keys.includes(key)) || !context || typeof context !== 'object' || Array.isArray(context) || Object.keys(context).some(key => !['kind', 'id'].includes(key)) || !['room', 'agent'].includes(String(context.kind))) throw new Error('Invalid directory context.')
  const request: WorkspaceDirectoryRequest & { mode?: 'managed' | 'existing'; access?: 'read' | 'write' } = { context: { kind: context.kind as 'room' | 'agent', id: roomId(context.id) }, workspaceId: roomId(input.workspaceId) }
  if (selecting) {
    if (!['managed', 'existing'].includes(String(input.mode)) || (input.access !== undefined && !['read', 'write'].includes(String(input.access)))) throw new Error('Invalid directory selection.')
    request.mode = input.mode as 'managed' | 'existing'
    if (input.access !== undefined) request.access = input.access as 'read' | 'write'
  }
  return request
}
function publicDirectory(binding: LocalWorkspaceDirectory | null): LocalWorkspaceDirectory | null {
  if (!binding) return null
  return { context: { kind: binding.context.kind, id: binding.context.id }, workspaceId: binding.workspaceId, runtimeHostId: binding.runtimeHostId, mountId: binding.mountId, mode: binding.mode, access: binding.access, ...(binding.directoryStatus ? { directoryStatus: binding.directoryStatus } : {}), executionReady: false }
}

/** Electron-compatible main-process adapter, with no dependency on a desktop binary.
 * One signed-in window per ipcMain instance. Install after loading the trusted document.
 * The authentication subscription must fire before replacing/clearing credentials.
 */
export function installDesktopWorkspaceHost(options: {
  ipcMain: MainIpc
  webContents: Contents
  documentUrl: string
  bridge: HostBridge
  onSessionEnd(listener: () => void): () => void
  onBackgroundError?: () => void
  heartbeatMs?: number
}): { close(): Promise<void> } {
  const expected = documentUrl(options.documentUrl)
  const interval = options.heartbeatMs ?? 15_000
  if (!Number.isSafeInteger(interval) || interval < 1000) throw new Error('Invalid desktop heartbeat interval.')
  if (options.webContents.isDestroyed() || documentUrl(options.webContents.mainFrame.url) !== expected) throw new Error('Load the trusted desktop document before installing its workspace host.')
  if (owners.has(options.ipcMain)) throw new Error('A workspace host already owns this IPC instance.')
  owners.add(options.ipcMain)
  let closed = false
  let closing: Promise<void> | undefined
  let heartbeat: Promise<void> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let unsubscribe: (() => void) | undefined
  const installed: string[] = []
  const report = () => { try { options.onBackgroundError?.() } catch { /* Never leak host error details into the renderer. */ } }
  const onNavigation = (details: { isMainFrame?: boolean; isSameDocument?: boolean }) => {
    if (details.isMainFrame && !details.isSameDocument) void close().catch(report)
  }
  const onDestroyed = () => { void close().catch(report) }
  function allowed(event: Invocation): void {
    if (closed || event.sender !== options.webContents || options.webContents.isDestroyed() || !event.senderFrame || event.senderFrame !== options.webContents.mainFrame || documentUrl(event.senderFrame.url) !== expected) throw new Error('Untrusted desktop workspace caller.')
  }
  function close(): Promise<void> {
    if (closing) return closing
    closed = true
    if (timer) clearInterval(timer)
    try { unsubscribe?.() } catch { report() }
    for (const channel of installed) options.ipcMain.removeHandler(channel)
    options.webContents.removeListener('did-start-navigation', onNavigation)
    options.webContents.removeListener('destroyed', onDestroyed)
    options.webContents.removeListener('render-process-gone', onDestroyed)
    // Mark bridge closed immediately, including while the native picker is pending.
    let revoked: Promise<void>
    try { revoked = options.bridge.close() } catch (error) { revoked = Promise.reject(error) }
    closing = revoked.finally(async () => {
      await heartbeat?.catch(() => undefined)
      owners.delete(options.ipcMain)
    })
    return closing
  }
  function handle(channel: string, action: (arg: unknown) => Promise<unknown>): void {
    options.ipcMain.handle(channel, async (event, ...args) => {
      try {
        allowed(event)
        if (args.length !== 1) throw new Error('Invalid workspace IPC arguments.')
        const result = await action(args[0])
        allowed(event)
        return result
      } catch { throw new Error('本机目录操作未完成，请确认登录状态、目录授权或连接后重试。') }
    })
    installed.push(channel)
  }
  try {
    handle(WORKSPACE_IPC.bind, async value => publicBinding(await options.bridge.bindRoomDirectory(selection(value))))
    handle(WORKSPACE_IPC.get, async value => publicBinding(await options.bridge.getRoomDirectory(roomId(value))))
    handle(WORKSPACE_IPC.revoke, async value => { await options.bridge.revokeRoomDirectory(roomId(value)) })
    if (options.bridge.bindDirectory && options.bridge.getDirectory && options.bridge.revokeDirectory) {
      handle(WORKSPACE_IPC.bindDirectory, async value => publicDirectory(await options.bridge.bindDirectory!(directoryRequest(value, true) as Parameters<NonNullable<DesktopWorkspaceBridge['bindDirectory']>>[0])))
      handle(WORKSPACE_IPC.getDirectory, async value => publicDirectory(await options.bridge.getDirectory!(directoryRequest(value))))
      handle(WORKSPACE_IPC.revokeDirectory, async value => { await options.bridge.revokeDirectory!(directoryRequest(value)) })
    }
    options.webContents.on('did-start-navigation', onNavigation)
    options.webContents.on('destroyed', onDestroyed)
    options.webContents.on('render-process-gone', onDestroyed)
    unsubscribe = options.onSessionEnd(onDestroyed)
    if (!closed) {
      timer = setInterval(() => {
        if (closed || heartbeat) return
        heartbeat = Promise.resolve().then(() => closed ? undefined : options.bridge.heartbeat()).catch(report).finally(() => { heartbeat = undefined })
      }, interval)
      timer.unref?.()
    } else unsubscribe()
  } catch (error) { void close().catch(report); throw error }
  return { close }
}
