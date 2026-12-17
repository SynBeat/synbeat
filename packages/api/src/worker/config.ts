export function requireWorkerToken(rawToken: string | undefined): string {
  const token = String(rawToken || '').trim()
  if (!token) {
    throw new Error('SYNBEAT_WORKER_TOKEN is required. Create a Worker token before starting the Worker.')
  }
  return token
}

export function normalizeWorkerHubUrl(rawUrl: string | undefined): string {
  const raw = String(rawUrl || 'http://127.0.0.1:8000').trim()
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) throw new Error('SYNBEAT_HUB_URL must use http or https.')
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
  const url = new URL(withProtocol)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('SYNBEAT_HUB_URL must use http or https.')
  return url.toString().replace(/\/$/, '')
}

export interface WorkerWorkspaceMount {
  workspaceId: string
  mountKey: string
  label: string
  localPath: string
  kind: 'local' | 'managed' | 'cache'
  accessMode: 'read' | 'write'
  capabilities: string[]
}

export function parseWorkerWorkspaceMounts(rawValue: string | undefined): WorkerWorkspaceMount[] {
  const raw = String(rawValue || '').trim()
  if (!raw) return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new Error('SYNBEAT_WORKSPACE_MOUNTS_JSON must be valid JSON.') }
  if (!Array.isArray(parsed)) throw new Error('SYNBEAT_WORKSPACE_MOUNTS_JSON must be an array.')
  const mounts: WorkerWorkspaceMount[] = []
  for (const item of parsed.slice(0, 64)) {
    if (!item || typeof item !== 'object') throw new Error('Every Workspace mount must be an object.')
    const input = item as Record<string, unknown>
    const workspaceId = String(input.workspace_id || '').trim()
    const mountKey = String(input.mount_key || '').trim()
    const localPath = String(input.local_path || '').trim()
    if (!workspaceId || !mountKey || !localPath) throw new Error('Every Workspace mount requires workspace_id, mount_key and local_path.')
    if (!/^[A-Za-z0-9_.-]+$/.test(mountKey) || mountKey.length > 128) throw new Error(`Invalid Workspace mount_key: ${mountKey}`)
    if (mounts.some((mount) => mount.workspaceId === workspaceId || mount.mountKey === mountKey)) throw new Error(`Duplicate Workspace mount: ${mountKey}`)
    mounts.push({
      workspaceId,
      mountKey,
      localPath,
      label: String(input.label || 'Workspace').trim().slice(0, 120) || 'Workspace',
      kind: input.kind === 'managed' || input.kind === 'cache' ? input.kind : 'local',
      accessMode: input.access_mode === 'read' ? 'read' : 'write',
      capabilities: Array.isArray(input.capabilities) ? input.capabilities.map(String).map((value) => value.trim()).filter(Boolean).slice(0, 64) : ['workspace.files'],
    })
  }
  return mounts
}
