import { DEVICE_FILE_LIMIT, validDeviceFilePath, type DeviceFileMutation, type DeviceFileRequest, type DeviceFileResult, type ExecutionNodeRegistration } from '@synbeat/types'
import { LocalDataError } from './privateStore.js'
import type { PrivateFiles } from './privateFiles.js'

/** Only explicit local file consent can grant access; Hub claims are not authority. */
export class DesktopDeviceFilePeer {
  private registration?: ExecutionNodeRegistration
  private send?: (suffix: string, body: unknown, signal: AbortSignal) => Promise<unknown>
  private readonly controller = new AbortController()
  private readonly active = new Map<string, Promise<void>>()
  private readonly completed = new Map<string, number>()
  // Retain mutation receipts before sending: a lost acknowledgement must never
  // cause an upload/edit to execute again on the next poll.
  private readonly receipts = new Map<string, { expires: number; result: DeviceFileResult }>()
  constructor(private readonly input: { organizationId: string; userId: string; files: PrivateFiles; authorize(request: DeviceFileRequest): void }) {}
  connected(registration: ExecutionNodeRegistration, send: NonNullable<DesktopDeviceFilePeer['send']>) { this.registration = registration; this.send = send }
  pollInput() { return { version: 1 as const, busy: [...this.active.keys()] } }
  accept(requests: DeviceFileRequest[]) {
    if (this.controller.signal.aborted) return
    for (const [id, expires] of this.completed) if (expires <= Date.now()) this.completed.delete(id)
    for (const [id, receipt] of this.receipts) if (receipt.expires <= Date.now()) this.receipts.delete(id)
    for (const request of requests) {
      if (this.active.size >= 2 || !request || this.active.has(request.id) || this.completed.has(request.id)) continue
      const job = Promise.resolve().then(() => this.execute(request)).catch(() => undefined).finally(() => this.active.delete(request.id))
      this.active.set(request.id, job)
    }
  }
  private validate(r: DeviceFileRequest) {
    this.controller.signal.throwIfAborted()
    if (!this.registration || r.version !== 1 || !/^[a-f0-9-]{36}$/.test(r.id) || r.organizationId !== this.input.organizationId || r.userId !== this.input.userId || r.nodeId !== this.registration.nodeId || r.nodeEpoch !== this.registration.epoch || !Number.isSafeInteger(r.expiresAt) || r.expiresAt <= Date.now() || r.expiresAt > Date.now() + 95_000 || !['directory', 'read', 'download', 'upload', 'edit'].includes(r.operation) || !validDeviceFilePath(r.path) || r.operation !== 'directory' && !r.path) throw new LocalDataError(403, '文件请求未获授权。')
    this.input.authorize(r)
  }
  private async execute(r: DeviceFileRequest) {
    let result: DeviceFileResult
    let mutationAttempted = false
    try {
      this.validate(r)
      const receipt = this.receipts.get(r.id)
      const writing = r.operation === 'upload' || r.operation === 'edit'
      // Fetch outside the control poll; recheck local consent after the transfer.
      const mutation = writing && !receipt ? await this.send?.(`/files/${encodeURIComponent(r.id)}/input`, {}, this.controller.signal) as DeviceFileMutation : undefined
      this.validate(r)
      if (receipt) result = receipt.result
      else if ((r.operation === 'upload' || r.operation === 'edit') && this.receipts.size >= 128) throw new LocalDataError(503, '文件服务繁忙。')
      else if (r.operation === 'upload') {
        const value = mutation && 'base64' in mutation ? mutation.base64 : undefined
        if (typeof value !== 'string' || value.length > Math.ceil(DEVICE_FILE_LIMIT / 3) * 4 || value.length % 4 || /[^A-Za-z0-9+/=]/.test(value)) throw new LocalDataError(413, '上传文件无效或过大。')
        const bytes = Buffer.from(value, 'base64')
        if (bytes.length > DEVICE_FILE_LIMIT || bytes.toString('base64') !== value) throw new LocalDataError(413, '上传文件无效或过大。')
        mutationAttempted = true
        this.input.files.uploadNew(r.workspaceId, r.path, bytes)
        result = { kind: 'upload', path: r.path, size: bytes.length }
      } else if (r.operation === 'edit') {
        const value = mutation && 'content' in mutation ? mutation : undefined
        if (!value || typeof value.content !== 'string' || typeof value.expectedContent !== 'string') throw new LocalDataError(422, '保存需要原始内容。')
        mutationAttempted = true
        this.input.files.updateText(r.workspaceId, r.path, value.content, value.expectedContent)
        result = { kind: 'edit', path: r.path, size: Buffer.byteLength(value.content) }
      } else if (r.operation === 'directory') result = { kind: 'directory', entries: this.input.files.list(r.workspaceId, r.path).filter(entry => validDeviceFilePath(entry.path)) }
      else if (r.operation === 'read') {
        const bytes = this.input.files.read(r.workspaceId, r.path)
        const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        if (content.includes('\0')) throw new LocalDataError(422, '请下载此文件后打开。')
        result = { kind: 'read', content, size: bytes.length }
      } else {
        const file = this.input.files.download(r.workspaceId, r.path, DEVICE_FILE_LIMIT)
        if (file.bytes.length > DEVICE_FILE_LIMIT) throw new LocalDataError(413, '文件过大。')
        result = { kind: 'download', filename: file.filename, base64: Buffer.from(file.bytes).toString('base64') }
      }
      this.validate(r)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      const status = error instanceof LocalDataError && [403, 404, 409, 413, 422, 503].includes(error.status) ? error.status : code === 'ENOENT' ? 404 : code === 'EACCES' || code === 'EPERM' ? 403 : 422
      result = { kind: 'error', status: status as Extract<DeviceFileResult, { kind: 'error' }>['status'], detail: '无法完成文件操作。' }
    }
    if (mutationAttempted) this.receipts.set(r.id, { expires: Math.min(r.expiresAt, Date.now() + 95_000), result })
    this.controller.signal.throwIfAborted()
    await this.send?.(`/files/${encodeURIComponent(r.id)}/result`, result, this.controller.signal)
    this.completed.set(r.id, Math.min(r.expiresAt, Date.now() + 95_000))
  }
  async close() { this.controller.abort(); await Promise.allSettled(this.active.values()); this.completed.clear(); this.receipts.clear() }
}
