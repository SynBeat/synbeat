import {validateDeviceFileResult} from './deviceFileResult.js'
import { randomUUID } from 'node:crypto'
import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { DEVICE_FILE_LIMIT, validDeviceFilePath, type DeviceFileMutation, type DeviceFileOperation, type DeviceFileRequest, type DeviceFileResult } from '@synbeat/types'
import { organizationIdForUser } from '../middleware/auth.js'
import { NODE_LEASE_MS, type ExecutionNode } from './executionNodeService.js'

type Pending = { request: DeviceFileRequest; user: AuthUserRow; resolve(value: DeviceFileResult): void; reject(reason: unknown): void }
// The Hub runs one API process per SQLite database. File bytes never enter the DB,
// history, or a durable queue. Restart/disconnect expires the browser request.
const queues = new WeakMap<object, Map<string, Pending>>()
export class DeviceFileService {
  constructor(private readonly now = () => Date.now()) {}
  private get db() { return getRawDatabase() }
  private get queue() {
    let queue = queues.get(this.db)
    if (!queue) { queue = new Map(); queues.set(this.db, queue) }
    return queue
  }
  private authority(user: AuthUserRow, grantId: string) {
    if (user.token_use === 'worker' || (user as AuthUserRow & { __jwtPayload?: { token_use?: string } }).__jwtPayload?.token_use === 'worker') throw new HttpError(403, '文件访问需要用户身份。')
    const org = organizationIdForUser(user)
    const grant = this.db.prepare(`SELECT g.*, n.epoch, n.heartbeat_at, n.revoked, n.capabilities_json, u.public_id
      FROM agent_device_workspace_grants g
      JOIN device_workspace_file_access f ON f.grant_id=g.id
      JOIN desktop_execution_nodes n ON n.id=g.node_id AND n.user_id=g.user_id AND n.organization_id=g.organization_id
      JOIN agents a ON a.id=g.agent_id AND a.organization_id=g.organization_id AND a.created_by=?
      JOIN users u ON u.id=g.user_id AND u.status='active'
      JOIN memberships m ON m.user_id=g.user_id AND m.organization_id=g.organization_id AND m.status='active'
      WHERE g.id=? AND g.organization_id=? AND g.user_id=?`).get(user.username, grantId, org, user.id) as {
        agent_id: string; node_id: string; workspace_ref: string; read_only: number; epoch: string; heartbeat_at: string; revoked: number; capabilities_json: string; public_id: string
      } | undefined
    if (!grant) throw new HttpError(403, '此目录尚未允许跨端文件访问，或授权已撤销。请在电脑 App 重新授权。')
    if (grant.revoked || Date.parse(grant.heartbeat_at) <= this.now() - NODE_LEASE_MS) throw new HttpError(503, '电脑已离线，请打开电脑 App 后重试。')
    if (JSON.parse(grant.capabilities_json).deviceFiles !== 1) throw new HttpError(503, '请更新电脑 App 后使用文件访问。')
    return { ...grant, organizationId: org }
  }
  private validate(pending: Pending) {
    const r = pending.request, grant = this.authority(pending.user, r.grantId)
    if ((r.operation === 'upload' || r.operation === 'edit') && grant.read_only) throw new HttpError(403, '此文件夹为只读授权。')
    if (r.expiresAt <= this.now() || grant.node_id !== r.nodeId || grant.epoch !== r.nodeEpoch || grant.workspace_ref !== r.workspaceId || grant.agent_id !== r.agentId || grant.public_id !== r.userId) throw new HttpError(409, '电脑连接或目录授权已变化，请重试。')
  }
  checkAccess(user: AuthUserRow, grantId: string, writing = false) {
    const grant = this.authority(user, grantId)
    if (writing && grant.read_only) throw new HttpError(403, '此文件夹为只读授权。')
    return grant
  }
  async request(user: AuthUserRow, grantId: string, operation: DeviceFileOperation, path: string, signal?: AbortSignal, mutation?: DeviceFileMutation): Promise<DeviceFileResult> {
    if (!['directory', 'read', 'download', 'upload', 'edit'].includes(operation) || !validDeviceFilePath(path) || operation !== 'directory' && !path) throw new HttpError(422, '文件路径或操作无效。')
    signal?.throwIfAborted()
    const writing = operation === 'upload' || operation === 'edit'
    const grant = this.checkAccess(user, grantId, writing), queue = this.queue
    if (operation === 'upload') {
      if (!mutation || !('base64' in mutation) || typeof mutation.base64 !== 'string' || mutation.base64.length > Math.ceil(DEVICE_FILE_LIMIT / 3) * 4 || mutation.base64.length % 4 || /[^A-Za-z0-9+/=]/.test(mutation.base64) || Buffer.byteLength(mutation.base64, 'base64') > DEVICE_FILE_LIMIT || Buffer.from(mutation.base64, 'base64').toString('base64') !== mutation.base64) throw new HttpError(413, '上传文件无效或超过 20 MB。')
    } else if (operation === 'edit') {
      if (!mutation || !('content' in mutation) || typeof mutation.content !== 'string' || typeof mutation.expectedContent !== 'string') throw new HttpError(422, '保存需要原始内容以检查冲突。')
      if (Buffer.byteLength(mutation.content) > 256 * 1024 || Buffer.byteLength(mutation.expectedContent) > 256 * 1024) throw new HttpError(413, '编辑文件不能超过 256 KB。')
    } else if (mutation !== undefined) throw new HttpError(422, '文件操作无效。')
    if (writing && [...queue.values()].filter(p => p.request.mutation).length >= 4) throw new HttpError(429, '文件写入请求较多，请稍后重试。')
    if (queue.size >= 128 || [...queue.values()].filter(p => p.user.id === user.id).length >= 8 || operation === 'download' && [...queue.values()].filter(p => p.request.operation === 'download').length >= 8) throw new HttpError(429, '文件请求较多，请稍后重试。')
    const request: DeviceFileRequest = { version: 1, id: randomUUID(), organizationId: grant.organizationId, userId: grant.public_id, nodeId: grant.node_id, nodeEpoch: grant.epoch, agentId: grant.agent_id, grantId, workspaceId: grant.workspace_ref, operation, path, ...(mutation ? { mutation } : {}), expiresAt: this.now() + (operation === 'download' || writing ? 90_000 : 30_000) }
    let timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined
    try {
      return await new Promise<DeviceFileResult>((resolve, reject) => {
        queue.set(request.id, { request, user, resolve, reject })
        timer = setTimeout(() => reject(new HttpError(504, writing ? '尚未确认保存结果，请刷新文件核对后再操作。' : '电脑未及时返回文件，请确认电脑在线后重试。')), request.expiresAt - this.now())
        timer.unref()
        abort = () => reject(new HttpError(499, '文件请求已取消。'))
        signal?.addEventListener('abort', abort, { once: true })
        if (signal?.aborted) abort()
      })
    } finally {
      clearTimeout(timer); if (abort) signal?.removeEventListener('abort', abort)
      queue.delete(request.id)
    }
  }
  poll(user: AuthUserRow, node: ExecutionNode, busy: unknown = []): DeviceFileRequest[] {
    if (!Array.isArray(busy) || busy.length > 8 || busy.some(id => typeof id !== 'string' || id.length > 64)) throw new HttpError(422, '文件请求状态无效。')
    const result: DeviceFileRequest[] = []
    for (const pending of this.queue.values()) {
      if (pending.user.id !== user.id || pending.request.nodeId !== node.id) continue
      try { this.validate(pending) } catch (error) { pending.reject(error); continue }
      if (pending.request.nodeEpoch === node.epoch && !busy.includes(pending.request.id) && result.length < 4) {
        // The shared control poll must remain small even on a slow connection.
        // The device retrieves mutation bytes independently while heartbeats and
        // tool deliveries continue on their usual channel.
        const { mutation: _mutation, ...envelope } = pending.request
        result.push(envelope)
      }
    }
    return result
  }
  input(user: AuthUserRow, node: ExecutionNode, id: string): DeviceFileMutation {
    const pending = this.queue.get(id)
    if (!pending || pending.user.id !== user.id || pending.request.organizationId !== node.organization_id || pending.request.nodeId !== node.id || pending.request.nodeEpoch !== node.epoch || !pending.request.mutation) throw new HttpError(404, '文件请求已结束。')
    this.validate(pending)
    return pending.request.mutation
  }
  report(user: AuthUserRow, node: ExecutionNode, id: string, value: unknown) {
    const pending = this.queue.get(id)
    if (!pending || pending.user.id !== user.id || pending.request.organizationId !== node.organization_id || pending.request.nodeId !== node.id || pending.request.nodeEpoch !== node.epoch) throw new HttpError(404, '文件请求已结束。')
    try {
      this.validate(pending)
      const result = validateDeviceFileResult(pending.request, value)
      if (result.kind === 'error') pending.reject(new HttpError(result.status, result.detail))
      else pending.resolve(result)
      this.queue.delete(id)
      return { ok: true }
    } catch (error) { pending.reject(error); this.queue.delete(id); throw error }
  }
}
