import type { DesktopWorkspaceBridge } from '@synbeat/types'

export const WORKSPACE_IPC = Object.freeze({
  bind: 'synbeat:workspace:bind', get: 'synbeat:workspace:get', revoke: 'synbeat:workspace:revoke',
  bindDirectory: 'synbeat:directory:bind', getDirectory: 'synbeat:directory:get', revokeDirectory: 'synbeat:directory:revoke',
})

/** Call only from an isolated desktop preload; never expose ipcRenderer itself. */
export function exposeDesktopWorkspace(options: {
  contextBridge: { exposeInMainWorld(key: string, api: unknown): void }
  ipcRenderer: { invoke(channel: string, ...args: unknown[]): Promise<unknown> }
}): void {
  const api: DesktopWorkspaceBridge = Object.freeze({
    version: 1, platform: process.platform === 'win32' ? 'win32' : 'darwin', executionReady: false,
    bindRoomDirectory: (request: Parameters<DesktopWorkspaceBridge['bindRoomDirectory']>[0]) => options.ipcRenderer.invoke(WORKSPACE_IPC.bind, request) as ReturnType<DesktopWorkspaceBridge['bindRoomDirectory']>,
    getRoomDirectory: (roomId: string) => options.ipcRenderer.invoke(WORKSPACE_IPC.get, roomId) as ReturnType<DesktopWorkspaceBridge['getRoomDirectory']>,
    revokeRoomDirectory: async (roomId: string) => { await options.ipcRenderer.invoke(WORKSPACE_IPC.revoke, roomId) },
    bindDirectory: (request: Parameters<NonNullable<DesktopWorkspaceBridge['bindDirectory']>>[0]) => options.ipcRenderer.invoke(WORKSPACE_IPC.bindDirectory, request) as ReturnType<NonNullable<DesktopWorkspaceBridge['bindDirectory']>>,
    getDirectory: (request: Parameters<NonNullable<DesktopWorkspaceBridge['getDirectory']>>[0]) => options.ipcRenderer.invoke(WORKSPACE_IPC.getDirectory, request) as ReturnType<NonNullable<DesktopWorkspaceBridge['getDirectory']>>,
    revokeDirectory: async (request: Parameters<NonNullable<DesktopWorkspaceBridge['revokeDirectory']>>[0]) => { await options.ipcRenderer.invoke(WORKSPACE_IPC.revokeDirectory, request) },
  })
  options.contextBridge.exposeInMainWorld('synbeatDesktopWorkspace', api)
}
