import type { DesktopWorkspaceBridge, RoomLocalWorkspace, LocalWorkspaceDirectory, WorkspaceDirectoryRequest } from '@synbeat/types'
import { matchesDirectoryContext, type LocalWorkspaceBinding } from './workspaceAuthority.js'
import type { LocalDirectoryRuntime } from './directoryRuntime.js'
import { normalizeHubOrigin } from './hubOrigin.js'

type Selection = WorkspaceDirectoryRequest & { mode: 'managed' | 'existing'; access?: 'read' | 'write' }
const keyFor = (request: WorkspaceDirectoryRequest) => JSON.stringify([request.context.kind, request.context.id, request.workspaceId])
function validate(request: WorkspaceDirectoryRequest, selecting = false): void {
  const keys = selecting ? ['context', 'workspaceId', 'mode', 'access'] : ['context', 'workspaceId']
  if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some(key => !keys.includes(key)) || !request.context || Object.keys(request.context).some(key => !['kind', 'id'].includes(key)) || !['room', 'agent'].includes(request.context.kind) || typeof request.context.id !== 'string' || !request.context.id || request.context.id.length > 128 || typeof request.workspaceId !== 'string' || !request.workspaceId || request.workspaceId.length > 128) throw new Error('Invalid workspace context.')
}
const asRoom = (value: LocalWorkspaceDirectory | null): RoomLocalWorkspace | null => {
  if (!value) return null
  const { context, ...rest } = value
  return { ...rest, roomId: context.id }
}
interface Connection { public: LocalWorkspaceDirectory; binding: LocalWorkspaceBinding }
/** Private desktop host -> Hub directory registration. No local execution port or renderer token API. */
export class WorkspaceDirectoryBridge {
  private readonly origin: string
  private workerToken = ''
  private userSession = ''
  private readonly pendingRevocations = new Set<string>()
  private connecting?: Promise<void>
  private closed = false
  private closing?: Promise<void>
  private readonly connections = new Map<string, Connection>()
  private readonly pending = new Map<string, Promise<LocalWorkspaceDirectory | null>>()
  private readonly fetchImpl: typeof fetch
  constructor(private readonly options: {
    hubUrl: string
    trustedHttpOrigins?: readonly string[]
    identity: { deviceId: string; organizationId: string; userId: string }
    runtime: Pick<LocalDirectoryRuntime, 'selectWorkspace' | 'revokeWorkspace'> & Partial<Pick<LocalDirectoryRuntime, 'restoreWorkspace' | 'restoreRoomWorkspace' | 'workspaceStatus' | 'suspendWorkspace'>>
    /** Trusted desktop credential store; never supplied by an agent message. */
    userToken: () => string
    fetch?: typeof fetch
  }) {
    this.origin = normalizeHubOrigin(options.hubUrl, options.trustedHttpOrigins)
    this.fetchImpl = options.fetch ?? fetch
  }
  private async request<T>(path: string, token: string, method = 'GET', body?: unknown): Promise<T> {
    if (!token) throw new Error('Sign in on this device before connecting a workspace.')
    const response = await this.fetchImpl(this.origin + path, { method, redirect: 'error', signal: AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    if (method === 'DELETE' && response.status === 404) return {} as T
    if (!response.ok) throw new Error(`Workspace connection request failed (${response.status}).`)
    return await response.json() as T
  }
  private assertOpen(): void {
    if (this.closed) throw new Error('Local workspace connection is closed.')
    if (this.userSession && this.options.userToken() !== this.userSession) throw new Error('Desktop sign-in changed; close this connection and reconnect.')
  }
  private async connect(): Promise<void> {
    this.assertOpen()
    if (this.workerToken) return
    if (this.connecting) return this.connecting
    const operation = (async () => {
      const token = this.options.userToken()
      const identity = await this.request<{ user_id: string; organization_id: string }>('/api/hub/auth/me', token)
      if (identity.user_id !== this.options.identity.userId || identity.organization_id !== this.options.identity.organizationId) throw new Error('Desktop identity does not match the signed-in Hub account.')
      this.assertOpen()
      const registration = await this.request<{ workstation_id: string; organization_id: string; worker_access_token: string }>('/api/hub/roster/workstations', token, 'POST', {
        workstation_id: this.options.identity.deviceId, name: '本机工作环境', platform: process.platform === 'win32' ? 'win32' : 'darwin', device_type: 'desktop',
        capabilities: ['workspace.local', process.platform === 'win32' ? 'sandbox.appcontainer' : 'sandbox.seatbelt', 'sandbox.offline'], remote_dispatch_enabled: false,
      })
      this.assertOpen()
      if (registration.workstation_id !== this.options.identity.deviceId || registration.organization_id !== this.options.identity.organizationId || !registration.worker_access_token) throw new Error('Unexpected Hub device registration identity.')
      if (this.options.userToken() !== token) throw new Error('Desktop sign-in changed during registration.')
      this.userSession = token
      this.workerToken = registration.worker_access_token
    })()
    this.connecting = operation
    try { await operation } finally { this.connecting = undefined }
  }
  bindRoomDirectory(request: { roomId: string; workspaceId: string; mode: 'managed' | 'existing'; access?: 'read' | 'write' }): Promise<RoomLocalWorkspace | null> {
    this.assertOpen()
    if (!request || Object.keys(request).some(key => !['roomId', 'workspaceId', 'mode', 'access'].includes(key))) return Promise.reject(new Error('Invalid room workspace selection.'))
    return this.bindDirectory({ context: { kind: 'room', id: request.roomId }, workspaceId: request.workspaceId, mode: request.mode, ...(request.access !== undefined ? { access: request.access } : {}) }).then(asRoom)
  }
  bindDirectory(request: Selection): Promise<LocalWorkspaceDirectory | null> {
    this.assertOpen()
    try { validate(request, true) } catch (error) { return Promise.reject(error) }
    if (!['managed', 'existing'].includes(request.mode) || (request.access !== undefined && !['read', 'write'].includes(request.access))) return Promise.reject(new Error('Invalid directory selection.'))
    // Snapshot before awaiting native UI or network; renderer input is untrusted.
    request = { ...request, context: { ...request.context } }
    const key = keyFor(request)
    if (this.pending.has(key)) return Promise.reject(new Error('A directory selection is already in progress.'))
    const existing = this.connections.get(key)
    if (existing) return existing.public.mode === request.mode && existing.public.access === (request.access ?? 'write') ? this.getDirectory({ context: request.context, workspaceId: request.workspaceId }) : Promise.reject(new Error('Workspace selection changed; revoke the previous binding before changing it.'))
    const operation = this.bind(request)
    this.pending.set(key, operation)
    void operation.finally(() => this.pending.delete(key)).catch(() => undefined)
    return operation
  }
  private async authorize(request: WorkspaceDirectoryRequest, access: 'read' | 'write'): Promise<void> {
    if (request.context.kind === 'room') {
      const room = await this.request<{ id: string; workspace_id: string }>(`/api/hub/rooms/${encodeURIComponent(request.context.id)}`, this.options.userToken())
      this.assertOpen()
      if (room.id !== request.context.id || room.workspace_id !== request.workspaceId) throw new Error('Room does not match the authorized workspace.')
    }
    const query = new URLSearchParams({ kind: request.context.kind, id: request.context.id, workspace_id: request.workspaceId, access })
    const result = await this.request<{ context: WorkspaceDirectoryRequest['context']; workspace_id: string }>(`/api/hub/runtime/directory-context?${query}`, this.options.userToken())
    this.assertOpen()
    if (result.context?.kind !== request.context.kind || result.context.id !== request.context.id || result.workspace_id !== request.workspaceId) throw new Error('Unexpected authorized directory context.')
  }
  private async bind(request: Selection): Promise<LocalWorkspaceDirectory | null> {
    await this.connect()
    await this.authorize(request, request.access ?? 'write')
    const binding = await this.options.runtime.selectWorkspace(request.workspaceId, request.mode, request.access ?? 'write', request.context.kind === 'room' ? request.context.id : request.context)
    if (!binding) return null
    let mountId: string | undefined
    try {
      this.assertOpen()
      await this.authorize(request, request.access ?? 'write')
      if (!matchesDirectoryContext(binding, request.context)) throw new Error('Local directory context mismatch.')
      if (binding.deviceId !== this.options.identity.deviceId || binding.organizationId !== this.options.identity.organizationId || binding.userId !== this.options.identity.userId || binding.workspaceId !== request.workspaceId || binding.mode !== request.mode || binding.access !== (request.access ?? 'write')) throw new Error('Local directory consent identity mismatch.')
      const mount = await this.request<{ mount_id: string; mount_key: string; workspace_id: string; runtime_host_id: string }>(`/api/hub/runtime/hosts/${encodeURIComponent(this.options.identity.deviceId)}/mounts`, this.workerToken, 'POST', {
        ...(request.context.kind === 'room' ? { room_id: request.context.id } : {}), workspace_id: request.workspaceId, mount_key: binding.id,
        label: '本机工作目录', kind: binding.mode === 'managed' ? 'managed' : 'local', access_mode: binding.access, capabilities: ['workspace.local', 'sandbox.offline'],
      })
      mountId = mount.mount_id
      if (!mountId || mount.mount_key !== binding.id || mount.workspace_id !== request.workspaceId || mount.runtime_host_id !== this.options.identity.deviceId) throw new Error('Unexpected Hub workspace registration identity.')
      this.assertOpen()
      const result: LocalWorkspaceDirectory = { context: { ...request.context }, workspaceId: request.workspaceId, runtimeHostId: this.options.identity.deviceId, mountId, mode: binding.mode, access: binding.access, directoryStatus: 'available', executionReady: false }
      this.connections.set(keyFor(request), { public: result, binding })
      return { ...result, context: { ...result.context } }
    } catch (error) {
      this.options.runtime.revokeWorkspace(request.workspaceId, binding.id)
      // The POST may have succeeded before the response was lost. Reconcile by opaque mount_key.
      if (!mountId) {
        try {
          const mounts = await this.request<{ items: Array<{ mount_id: string; mount_key: string }> }>(`/api/hub/runtime/hosts/${encodeURIComponent(this.options.identity.deviceId)}/mounts`, this.workerToken)
          const matches = mounts.items.filter(item => item.mount_key === binding.id)
          if (matches.length === 1) mountId = matches[0]!.mount_id
        } catch { /* No active local consent remains; Hub liveness expires without heartbeat. */ }
      }
      if (mountId) await this.removeMount(mountId).catch(() => undefined)
      throw error
    }
  }
  private async removeMount(mountId: string): Promise<void> {
    if (!mountId) return
    this.pendingRevocations.add(mountId)
    await this.request(`/api/hub/runtime/hosts/${encodeURIComponent(this.options.identity.deviceId)}/mounts/${encodeURIComponent(mountId)}`, this.workerToken, 'DELETE')
    this.pendingRevocations.delete(mountId)
  }
  private async roomRequest(roomId: string): Promise<WorkspaceDirectoryRequest> {
    this.assertOpen()
    if (typeof roomId !== 'string' || !roomId || roomId.length > 128) throw new Error('Invalid room identity.')
    const room = await this.request<{ id: string; workspace_id: string }>(`/api/hub/rooms/${encodeURIComponent(roomId)}`, this.options.userToken())
    this.assertOpen()
    if (room.id !== roomId || !room.workspace_id) throw new Error('Unexpected room identity.')
    return { context: { kind: 'room', id: roomId }, workspaceId: room.workspace_id }
  }
  async getRoomDirectory(roomId: string): Promise<RoomLocalWorkspace | null> {
    const existing = [...this.connections.values()].find(value => value.public.context.kind === 'room' && value.public.context.id === roomId)
    return asRoom(await this.getDirectory(existing ? { context: existing.public.context, workspaceId: existing.public.workspaceId } : await this.roomRequest(roomId)))
  }
  async getDirectory(request: WorkspaceDirectoryRequest): Promise<LocalWorkspaceDirectory | null> {
    this.assertOpen(); validate(request)
    request = { ...request, context: { ...request.context } }
    const key = keyFor(request)
    if (this.pending.has(key)) return this.pending.get(key)!
    const operation = this.restoreAndRefresh(request)
    this.pending.set(key, operation)
    try { return await operation } finally { this.pending.delete(key) }
  }
  private async restoreAndRefresh(request: WorkspaceDirectoryRequest): Promise<LocalWorkspaceDirectory | null> {
    const key = keyFor(request)
    let connection = this.connections.get(key)
    try {
      await this.authorize(request, connection?.public.access ?? 'read')
    } catch (error) {
      if (connection) {
        try {
          if (this.options.runtime.suspendWorkspace) this.options.runtime.suspendWorkspace(connection.public.workspaceId, connection.binding.id)
          else this.options.runtime.revokeWorkspace(connection.public.workspaceId, connection.binding.id)
        } finally {
          this.connections.delete(key)
          await this.removeMount(connection.public.mountId).catch(() => undefined)
        }
      }
      throw error
    }
    if (!connection) {
      await this.connect()
      const binding = this.options.runtime.restoreWorkspace?.(request.context, request.workspaceId)
        ?? (request.context.kind === 'room' ? this.options.runtime.restoreRoomWorkspace?.(request.context.id, request.workspaceId) : null)
      if (!binding) return null
      if (binding.deviceId !== this.options.identity.deviceId || binding.organizationId !== this.options.identity.organizationId || binding.userId !== this.options.identity.userId || binding.workspaceId !== request.workspaceId || !matchesDirectoryContext(binding, request.context)) throw new Error('Saved directory consent identity mismatch.')
      try { await this.authorize(request, binding.access) }
      catch (error) {
        if (this.options.runtime.suspendWorkspace) this.options.runtime.suspendWorkspace(request.workspaceId, binding.id)
        else this.options.runtime.revokeWorkspace(request.workspaceId, binding.id)
        throw error
      }
      connection = { binding, public: { context: { ...request.context }, workspaceId: request.workspaceId, runtimeHostId: this.options.identity.deviceId, mountId: '', mode: binding.mode, access: binding.access, executionReady: false } }
      this.connections.set(key, connection)
    }
    connection.public.directoryStatus = 'unavailable'
    const status = await this.options.runtime.workspaceStatus?.(connection.public.workspaceId, connection.binding.id) ?? 'available'
    this.assertOpen()
    connection.public.directoryStatus = status
    if (status !== 'available') {
      if (connection.public.mountId) {
        const oldMount = connection.public.mountId
        connection.public.mountId = ''
        await this.removeMount(oldMount).catch(() => undefined)
      }
      // A prior process may have left a mount alive before it lost the folder.
      if (this.workerToken) {
        const mounts = await this.request<{ items: Array<{ mount_id: string; mount_key: string }> }>(`/api/hub/runtime/hosts/${encodeURIComponent(this.options.identity.deviceId)}/mounts`, this.workerToken)
        for (const mount of mounts.items.filter(item => item.mount_key === connection!.binding.id)) await this.removeMount(mount.mount_id).catch(() => undefined)
      }
    } else if (!connection.public.mountId) {
      // Do not reactivate a mount while a failed deletion of it is still queued.
      for (const mountId of this.pendingRevocations) await this.removeMount(mountId)
      const mount = await this.request<{ mount_id: string; mount_key: string; workspace_id: string; runtime_host_id: string }>(`/api/hub/runtime/hosts/${encodeURIComponent(this.options.identity.deviceId)}/mounts`, this.workerToken, 'POST', {
        ...(request.context.kind === 'room' ? { room_id: request.context.id } : {}), workspace_id: connection.public.workspaceId, mount_key: connection.binding.id,
        label: '本机工作目录', kind: connection.binding.mode === 'managed' ? 'managed' : 'local', access_mode: connection.binding.access, capabilities: ['workspace.local', 'sandbox.offline'],
      })
      if (!mount.mount_id || mount.mount_key !== connection.binding.id || mount.workspace_id !== connection.public.workspaceId || mount.runtime_host_id !== this.options.identity.deviceId) throw new Error('Unexpected Hub workspace registration identity.')
      connection.public.mountId = mount.mount_id
    }
    this.assertOpen()
    return { ...connection.public, context: { ...connection.public.context } }
  }
  async revokeRoomDirectory(roomId: string): Promise<void> {
    // Already-authorized live consent can be revoked even after membership loss.
    const existing = [...this.connections.values()].find(value => value.public.context.kind === 'room' && value.public.context.id === roomId)
    await this.revokeDirectory(existing ? { context: existing.public.context, workspaceId: existing.public.workspaceId } : await this.roomRequest(roomId))
  }
  async revokeDirectory(request: WorkspaceDirectoryRequest): Promise<void> {
    this.assertOpen(); validate(request)
    const key = keyFor(request)
    if (this.pending.has(key)) throw new Error('Wait for directory selection to finish before revoking it.')
    const connection = this.connections.get(key)
    if (!connection) {
      // Unlink is a local consent withdrawal, not permission to read files.
      // It must remain possible after the Agent was deleted or access was lost.
      await this.connect()
      const binding = this.options.runtime.restoreWorkspace?.(request.context, request.workspaceId)
        ?? (request.context.kind === 'room' ? this.options.runtime.restoreRoomWorkspace?.(request.context.id, request.workspaceId) : null)
      if (!binding) return
      if (binding.deviceId !== this.options.identity.deviceId || binding.organizationId !== this.options.identity.organizationId || binding.userId !== this.options.identity.userId || binding.workspaceId !== request.workspaceId || !matchesDirectoryContext(binding, request.context)) throw new Error('Saved directory consent identity mismatch.')
      this.options.runtime.revokeWorkspace(request.workspaceId, binding.id)
      const mounts = await this.request<{ items: Array<{ mount_id: string; mount_key: string }> }>(`/api/hub/runtime/hosts/${encodeURIComponent(this.options.identity.deviceId)}/mounts`, this.workerToken)
      for (const mount of mounts.items.filter(item => item.mount_key === binding.id)) await this.removeMount(mount.mount_id)
      return
    }
    this.options.runtime.revokeWorkspace(connection.public.workspaceId, connection.binding.id)
    this.connections.delete(key)
    await this.removeMount(connection.public.mountId)
  }
  async heartbeat(): Promise<void> {
    this.assertOpen()
    if (!this.workerToken) return
    const errors: unknown[] = []
    for (const connection of [...this.connections.values()]) {
      try { await this.getDirectory({ context: connection.public.context, workspaceId: connection.public.workspaceId }) }
      catch (error) { errors.push(error) }
    }
    for (const mountId of this.pendingRevocations) await this.removeMount(mountId).catch(() => undefined)
    await this.request(`/api/hub/runtime/hosts/${encodeURIComponent(this.options.identity.deviceId)}/heartbeat`, this.workerToken, 'POST', { mount_keys: [...this.connections.values()].filter(connection => connection.public.directoryStatus === 'available').map(connection => connection.binding.id) })
    if (errors.length) throw new AggregateError(errors, 'Some workspace permissions require attention.')
  }
  rendererApi(): DesktopWorkspaceBridge {
    return Object.freeze({ version: 1 as const, platform: process.platform === 'win32' ? 'win32' as const : 'darwin' as const, executionReady: false as const, bindRoomDirectory: this.bindRoomDirectory.bind(this), getRoomDirectory: this.getRoomDirectory.bind(this), revokeRoomDirectory: this.revokeRoomDirectory.bind(this), bindDirectory: this.bindDirectory.bind(this), getDirectory: this.getDirectory.bind(this), revokeDirectory: this.revokeDirectory.bind(this) })
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.closing = (async () => {
      await Promise.allSettled([...this.pending.values()])
      await this.connecting?.catch(() => undefined)
      const errors: unknown[] = []
      try {
        for (const connection of this.connections.values()) {
          try {
            if (this.options.runtime.suspendWorkspace) this.options.runtime.suspendWorkspace(connection.public.workspaceId, connection.binding.id)
            else this.options.runtime.revokeWorkspace(connection.public.workspaceId, connection.binding.id)
          }
          catch (error) { errors.push(error) }
          await this.removeMount(connection.public.mountId).catch(() => undefined)
        }
      } finally { this.connections.clear(); this.workerToken = ''; this.userSession = '' }
      if (errors.length) throw new AggregateError(errors, 'Some local workspace revocations require cleanup.')
    })()
    return this.closing
  }
}

/** Compatibility name for existing group-only callers. */
export { WorkspaceDirectoryBridge as RoomWorkspaceBridge }
