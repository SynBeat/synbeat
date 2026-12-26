/** User-initiated access to an explicitly shared device directory. */
export type DeviceFileOperation = 'directory' | 'read' | 'download' | 'upload' | 'edit'
export type FileBrowseOperation = Extract<DeviceFileOperation, 'directory' | 'read' | 'download'>
export type DeviceFileMutation = { base64: string } | { content: string; expectedContent: string }
export interface DeviceFileRequest {
  version: 1; id: string; organizationId: string; userId: string
  nodeId: string; nodeEpoch: string; agentId: string; grantId: string; workspaceId: string
  operation: DeviceFileOperation; path: string; expiresAt: number
  mutation?: DeviceFileMutation
}
export interface DeviceFileEntry { name: string; path: string; is_dir: boolean; size: number }
export type DeviceFileResult =
  | { kind: 'directory'; entries: DeviceFileEntry[] }
  | { kind: 'read'; content: string; size: number }
  | { kind: 'download'; filename: string; base64: string }
  | { kind: 'upload' | 'edit'; path: string; size: number }
  | { kind: 'error'; status: 403 | 404 | 409 | 413 | 422 | 503; detail: string }
export const DEVICE_FILE_LIMIT = 20 * 1024 * 1024
export const DEVICE_FILE_WORKSPACE_PREFIX = 'device-files:'
/** Project browsing exposes only entries visible in the file tree. */
export function validProjectFilePath(path: unknown): path is string {
  return validDeviceFilePath(path) && !path.split('/').some(part => part.startsWith('.'))
}
export function validDeviceFilePath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 2048 && !/[\\:\x00-\x1f]/.test(path)
    && (path === '' || path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))
}
