import {HttpError} from '@synbeat/core'
import {DEVICE_FILE_LIMIT,validDeviceFilePath,type DeviceFileRequest,type DeviceFileResult} from '@synbeat/types'

export function validateDeviceFileResult(request: Pick<DeviceFileRequest,'operation'|'path'>, value: unknown): DeviceFileResult {
    const result = value as DeviceFileResult
    const invalid = () => { throw new HttpError(422, '电脑返回的文件数据无效。') }
    if (!result || typeof result !== 'object') return invalid()
    if (result.kind === 'error') {
      const details = { 403: '电脑未允许此操作，请检查文件夹授权。', 404: '文件不存在，请刷新目录。', 409: '文件已变化、同名文件已存在或目录正在执行任务，请核对后重试。', 413: '文件或目录过大：编辑和预览上限 256 KB，上传和下载上限 20 MB。', 422: '无法完成此文件操作。', 503: '电脑文件服务暂时不可用，请重试。' }
      if (!Object.hasOwn(details, result.status)) return invalid()
      return { kind: 'error', status: result.status, detail: details[result.status] }
    }
    if (result.kind !== request.operation) return invalid()
    if (result.kind === 'upload' || result.kind === 'edit') {
      if (result.path !== request.path || !Number.isSafeInteger(result.size) || result.size < 0 || result.size > DEVICE_FILE_LIMIT) return invalid()
      return { kind: result.kind, path: result.path, size: result.size }
    }
    if (result.kind === 'directory') {
      if (!Array.isArray(result.entries) || result.entries.length > 5000) return invalid()
      const names = new Set<string>()
      return { kind: 'directory', entries: result.entries.map(entry => {
        if (!entry || typeof entry.name !== 'string' || !entry.name || entry.name.includes('/') || !validDeviceFilePath(entry.path) || entry.path !== (request.path ? request.path + '/' : '') + entry.name || typeof entry.is_dir !== 'boolean' || !Number.isSafeInteger(entry.size) || entry.size < 0 || names.has(entry.name)) return invalid()
        names.add(entry.name)
        return { name: entry.name, path: entry.path, is_dir: entry.is_dir, size: entry.size }
      }) }
    }
    if (result.kind === 'read') {
      if (typeof result.content !== 'string' || Buffer.byteLength(result.content) > 256 * 1024 || !Number.isSafeInteger(result.size) || result.size < 0 || result.size > 256 * 1024) return invalid()
      return { kind: 'read', content: result.content, size: result.size }
    }
    if (result.kind === 'download') {
      if (typeof result.filename !== 'string' || !validDeviceFilePath(result.filename) || !result.filename || result.filename.includes('/') || result.filename.length > 255 || typeof result.base64 !== 'string' || result.base64.length > Math.ceil(DEVICE_FILE_LIMIT / 3) * 4 || result.base64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(result.base64)) return invalid()
      if (Buffer.byteLength(result.base64, 'base64') > DEVICE_FILE_LIMIT || Buffer.from(result.base64, 'base64').toString('base64') !== result.base64) return invalid()
      return { kind: 'download', filename: result.filename, base64: result.base64 }
    }
    return invalid()
  }
