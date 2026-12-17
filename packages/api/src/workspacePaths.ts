import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join, relative, resolve, extname, dirname, basename } from 'node:path'
import { hubDataSubdir } from './config.js'
import { agents, getDatabase, users, workspaces } from '@synbeat/core'
import { eq } from 'drizzle-orm'

/** Canonical filesystem layout for Hub-managed Workspace sandboxes.
 * Explicit env wins; HUB_DATA_DIR/workspace for central deployments; the
 * per-user ~/.synbeat layout is the dev/personal default. */
export function getWorkspaceRoot(): string {
  const configured = process.env.SYNBEAT_WORKSPACE_DIR
  const root = configured
    ? resolve(process.cwd(), configured)
    : hubDataSubdir('workspace') ?? join(process.env.HOME || '/tmp', '.synbeat', 'workspace')
  mkdirSync(root, { recursive: true })
  return root
}

// Keep the historical SynBeat file tree in place. Each other organization
// gets a distinct owner directory, including when two colleagues share teams.
export function fileOwnerDirectory(organizationId: string, userPublicId: string) {
  if (organizationId === (process.env.HUB_ORGANIZATION_ID || 'org-default')) return userPublicId
  return 'account-' + createHash('sha256').update(JSON.stringify([organizationId, userPublicId])).digest('hex')
}

export function userFilesRoot(organizationId: string, userPublicId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(organizationId) || !/^[A-Za-z0-9_-]+$/.test(userPublicId)) throw new Error('User file identity is invalid')
  const root = join(getWorkspaceRoot(), fileOwnerDirectory(organizationId, userPublicId))
  mkdirSync(root, { recursive: true })
  if (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) throw new Error('User file directory is unsafe')
  return root
}

export function projectDirectory(organizationId: string, userPublicId: string, workspaceId: string, name: string, kind: 'agent' | 'room' | 'project' | 'direct'): string {
  const label = (kind === 'agent' ? `私聊-${name}` : kind === 'room' ? `群聊-${name}` : kind === 'direct' ? `同事私聊-${name}` : `项目-${name}`)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/^\.+|\.+$/g, '').trim().slice(0, 48) || '聊天'
  return `${fileOwnerDirectory(organizationId, userPublicId)}/${label}-${workspaceId.slice(0, 8)}`
}

export function directAttachmentDir(organizationId: string, key: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(organizationId) || !/^[A-Za-z0-9_-]+$/.test(key)) throw new Error('Direct attachment identity is invalid')
  return ensureRealDirectories(getWorkspaceRoot(), join('direct-attachments', organizationId, key))
}

export function saveUserRootFile(organizationId: string, userPublicId: string, filename: string, data: Buffer): string {
  const root = userFilesRoot(organizationId, userPublicId)
  const safeName = filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/^\.+|\.+$/g, '').trim() || '附件'
  const extension = extname(safeName)
  const stem = extension ? safeName.slice(0, -extension.length) : safeName
  let name = safeName
  for (let copy = 2; existsSync(join(root, name)); copy += 1) name = `${stem}-${copy}${extension}`
  writeFileSync(join(root, name), data, { flag: 'wx' })
  return name
}

/** Each participant owns a separate copy of a colleague conversation's files. */
export function directChatFolderName(peerPublicId: string, peerName: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(peerPublicId)) throw new Error('Direct chat peer is invalid')
  const safeName = peerName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/^\.+|\.+$/g, '').trim().slice(0, 48) || '同事'
  return `私聊-${safeName}-${peerPublicId.slice(0, 8)}`
}

export function directChatDir(organizationId: string, ownerPublicId: string, peerPublicId: string, peerName: string): string {
  const root = userFilesRoot(organizationId, ownerPublicId)
  const suffix = `-${peerPublicId.slice(0, 8)}`
  const existing = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.name.startsWith('私聊-') && entry.name.endsWith(suffix))
  if (existing.length > 1 || existing.some((entry) => !entry.isDirectory() || entry.isSymbolicLink())) throw new Error('Direct chat directory is unsafe')
  const name = existing[0]?.name || directChatFolderName(peerPublicId, peerName)
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function saveDirectChatFile(organizationId: string, ownerPublicId: string, peerPublicId: string, peerName: string, filename: string, data: Buffer): string {
  const root = userFilesRoot(organizationId, ownerPublicId)
  const folder = basename(directChatDir(organizationId, ownerPublicId, peerPublicId, peerName))
  const safeName = filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/^\.+|\.+$/g, '').trim() || '附件'
  const extension = extname(safeName)
  const stem = extension ? safeName.slice(0, -extension.length) : safeName
  let name = safeName
  for (let copy = 2; existsSync(join(root, folder, name)); copy += 1) name = `${stem}-${copy}${extension}`
  writeFileSync(join(root, folder, name), data, { flag: 'wx' })
  return `${folder}/${name}`
}

export function workspaceDir(workspaceId: string): string {
  // Forward slashes keep the default comparable against stored config values;
  // path.join would emit backslashes on Windows and fail the segment checks.
  let relativeDir = `workspaces/${workspaceId}`
  let row: { storageConfigJson: string; storageKind: string; kind: string; organizationId: string; name: string; slug: string; createdBy: string } | undefined
  try {
    row = getDatabase().select({ storageConfigJson: workspaces.storageConfigJson, storageKind: workspaces.storageKind, kind: workspaces.kind, organizationId: workspaces.organizationId, name: workspaces.name, slug: workspaces.slug, createdBy: workspaces.createdBy }).from(workspaces).where(eq(workspaces.id, workspaceId)).get()
  } catch { /* path-only callers can run before database setup */ }
  if (row) {
    const configured = JSON.parse(row.storageConfigJson || '{}') as { projectDirectory?: unknown; userRootDirectory?: unknown }
    if (row.kind === 'personal' && row.storageKind === 'hub_local') {
      const ownerId = typeof configured.userRootDirectory === 'string' ? configured.userRootDirectory : row.slug.startsWith('personal-') ? row.slug.slice(9) : getDatabase().select({ publicId: users.publicId }).from(users).where(eq(users.username, row.createdBy)).get()?.publicId
      if (!ownerId || !/^[A-Za-z0-9_-]+$/.test(ownerId) || row.slug.startsWith('personal-') && row.slug.slice(9) !== ownerId
        || !getDatabase().select({ id: users.id }).from(users).where(eq(users.publicId, ownerId)).get()) throw new Error('Personal Workspace owner is invalid')
      const root = userFilesRoot(row.organizationId, ownerId)
      return root
    }
    if (row.slug.startsWith('direct-') && row.storageKind === 'hub_local') {
      return directAttachmentDir(row.organizationId, workspaceId)
    }
    if (configured.projectDirectory === undefined && row.createdBy && row.storageKind === 'hub_local') {
      const owner = getDatabase().select({ publicId: users.publicId }).from(users).where(eq(users.username, row.createdBy)).get()
      if (owner) {
        relativeDir = projectDirectory(row.organizationId, owner.publicId, workspaceId, row.name,
          row.slug.startsWith('agent-') ? 'agent' : row.slug.startsWith('room-') ? 'room' : 'project')
        userFilesRoot(row.organizationId, owner.publicId)
        getDatabase().update(workspaces).set({ storageConfigJson: JSON.stringify({ ...configured, projectDirectory: relativeDir }) }).where(eq(workspaces.id, workspaceId)).run()
      }
    }
    if (configured.projectDirectory !== undefined) {
      const segments = typeof configured.projectDirectory === 'string' ? configured.projectDirectory.split('/') : []
      if (segments.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(segments[0])
        || !segments[1].endsWith(`-${workspaceId.slice(0, 8)}`)
        || segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes('\\'))) {
        throw new Error('Workspace project directory is invalid')
      }
      relativeDir = segments.join('/')
    }
  }
  const dir = join(getWorkspaceRoot(), relativeDir)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Stable project folder for a room Agent, shared by all of its sessions and tasks. */
export function roomAgentPath(workspaceId: string, agentId: string): string {
  const root = workspaceDir(workspaceId)
  const suffix = createHash('sha256').update(agentId).digest('hex').slice(0, 8)
  const existing = readdirSync(root, { withFileTypes: true }).find((entry) => entry.isDirectory() && entry.name.includes('的工作区-') && entry.name.endsWith(`-${suffix}`))
  let folder = existing?.name
  if (!folder) {
    let name = agentId
    try { name = getDatabase().select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).get()?.name || agentId } catch { /* path-only tests may run before database setup */ }
    const safeName = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/^\.+|\.+$/g, '').trim().slice(0, 40) || '智能体'
    folder = `${safeName}的工作区-${suffix}`
  }
  return join(root, folder)
}

export function roomAgentDir(workspaceId: string, agentId: string): string {
  const root = workspaceDir(workspaceId)
  const target = ensureRealDirectories(root, basename(roomAgentPath(workspaceId, agentId)))
  return target
}

export function roomSharedDir(workspaceId: string): string {
  return ensureRealDirectories(workspaceDir(workspaceId), 'shared')
}

function ensureRealDirectories(root: string, relativePath: string): string {
  let current = root
  if (lstatSync(current).isSymbolicLink() || !lstatSync(current).isDirectory()) throw new Error('Project directory is unsafe')
  for (const segment of relativePath.split(/[\\/]+/).filter(Boolean)) {
    if (segment === '.' || segment === '..') throw new Error('Project directory path is unsafe')
    current = join(current, segment)
    if (!existsSync(current)) mkdirSync(current)
    const stat = lstatSync(current)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Project directory is unsafe')
  }
  return current
}

export function deliverablesScopeSegment(workItemId: string): string {
  return /^[A-Za-z0-9._-]+$/.test(workItemId) ? workItemId.slice(0, 64) : storageKey(workItemId)
}

/** Publish target for a Work Item's approved change sets, relative to the
 * Team Workspace root: deliverables/<work-item-segment>/<relativePath>. */
export function deliverablesTargetDir(workspaceId: string, workItemId: string): string {
  return join(workspaceDir(workspaceId), 'deliverables', deliverablesScopeSegment(workItemId))
}

export interface AgentTaskSpaceLayout {
  root: string
  outputsRoot: string
  workspaceId: string
  workItemId: string
  agentId: string
}

export interface WorkingCopyBaselineEntry {
  sha256: string
  size: number
}

interface WorkingCopyMarker {
  version: 2
  workspaceId: string
  workItemId: string
  agentId: string
  createdAt: string
  baseline: Record<string, WorkingCopyBaselineEntry>
}

const WORKING_COPY_MARKER = '.synbeat-task-space.json'
const WORKING_COPY_STATE_SUFFIX = '.synbeat-working-copy.json'

function workingCopyStatePath(root: string): string {
  // The state must not live below /workspace: that tree is intentionally
  // writable by the sandbox user. Keep this sibling sidecar Hub-owned.
  return `${root}${WORKING_COPY_STATE_SUFFIX}`
}

function snapshotWorkspaceFiles(root: string): Record<string, WorkingCopyBaselineEntry> {
  const snapshot: Record<string, WorkingCopyBaselineEntry> = {}
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.synbeat' || entry.name === '.git' || entry.name === WORKING_COPY_MARKER) continue
      const path = join(current, entry.name)
      const stats = lstatSync(path)
      if (stats.isSymbolicLink()) continue
      if (stats.isDirectory()) { stack.push(path); continue }
      if (!stats.isFile()) continue
      const relativePath = relative(root, path).replace(/\\/g, '/')
      snapshot[relativePath] = {
        sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
        size: stats.size,
      }
    }
  }
  return snapshot
}

function copyWorkspaceFiles(sourceRoot: string, targetRoot: string): void {
  const stack: Array<{ source: string; target: string }> = [{ source: sourceRoot, target: targetRoot }]
  while (stack.length) {
    const current = stack.pop()!
    if (existsSync(current.target)) {
      const targetStats = lstatSync(current.target)
      if (targetStats.isSymbolicLink() || !targetStats.isDirectory()) throw new Error('Working copy target contains an unsafe directory')
    } else {
      mkdirSync(current.target, { recursive: true })
    }
    for (const entry of readdirSync(current.source, { withFileTypes: true })) {
      if (entry.name === '.synbeat' || entry.name === '.git' || entry.name === WORKING_COPY_MARKER) continue
      const source = join(current.source, entry.name)
      const target = join(current.target, entry.name)
      const stats = lstatSync(source)
      if (stats.isSymbolicLink()) continue
      if (stats.isDirectory()) { stack.push({ source, target }); continue }
      if (stats.isFile() && !existsSync(target)) copyFileSync(source, target)
    }
  }
}

export function workingCopyBaseline(root: string): Record<string, WorkingCopyBaselineEntry> {
  try {
    const marker = JSON.parse(readFileSync(workingCopyStatePath(root), 'utf8')) as Partial<WorkingCopyMarker>
    if (marker.version !== 2 || !marker.baseline || typeof marker.baseline !== 'object') return {}
    return Object.fromEntries(Object.entries(marker.baseline).filter(([path, entry]) => {
      const segments = path.split('/')
      return Boolean(path)
        && !path.includes('\\')
        && segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..')
        && segments[0] !== '.synbeat'
        && segments[0] !== '.git'
        && path !== WORKING_COPY_MARKER
        && typeof entry?.sha256 === 'string'
        && /^[a-f0-9]{64}$/.test(entry.sha256)
        && Number.isSafeInteger(entry.size)
        && entry.size >= 0
    }))
  } catch {
    return {}
  }
}

export function updateWorkingCopyBaseline(root: string, updates: Record<string, WorkingCopyBaselineEntry | null>): void {
  const markerPath = workingCopyStatePath(root)
  const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as WorkingCopyMarker
  if (marker.version !== 2 || !marker.baseline) throw new Error('Working copy baseline is unavailable')
  for (const [path, entry] of Object.entries(updates)) {
    if (entry) marker.baseline[path] = entry
    else delete marker.baseline[path]
  }
  const temporary = `${markerPath}.tmp`
  writeFileSync(temporary, JSON.stringify(marker, null, 2))
  renameSync(temporary, markerPath)
}

function storageKey(value: string): string {
  const readable = value.normalize('NFC').replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'item'
  const digest = createHash('sha256').update(value).digest('hex').slice(0, 12)
  return `${readable}-${digest}`
}

/**
 * Persistent writable working copy for one Agent assigned to one Work Item.
 * Its physical storage stays outside the canonical Workspace so parallel
 * writers cannot corrupt each other, while the session-scoped file API exposes
 * this root as the user's logical Workspace. The initial full-tree snapshot is
 * the immutable base used to collect reviewable changes later.
 */
export function agentTaskSpaceDir(workspaceId: string, workItemId: string, agentId: string): AgentTaskSpaceLayout {
  const configured = String(process.env.SYNBEAT_TASK_SPACE_DIR || '').trim()
  const rootBase = configured
    ? resolve(process.cwd(), configured)
    : hubDataSubdir('task-spaces') ?? join(getWorkspaceRoot(), 'task-spaces')
  const root = join(rootBase, storageKey(workspaceId), storageKey(workItemId), storageKey(agentId))
  const outputsRoot = join(root, 'outputs')
  const markerPath = workingCopyStatePath(root)
  let initialized = false
  try {
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Partial<WorkingCopyMarker>
    initialized = marker.version === 2 && marker.workspaceId === workspaceId && marker.workItemId === workItemId && marker.agentId === agentId
  } catch { /* first use or legacy v1 task space */ }
  if (!initialized) {
    const canonicalRoot = workspaceDir(workspaceId)
    mkdirSync(root, { recursive: true })
    const baseline = snapshotWorkspaceFiles(canonicalRoot)
    copyWorkspaceFiles(canonicalRoot, root)
    const marker: WorkingCopyMarker = { version: 2, workspaceId, workItemId, agentId, createdAt: new Date().toISOString(), baseline }
    const temporary = `${markerPath}.tmp`
    writeFileSync(temporary, JSON.stringify(marker, null, 2))
    renameSync(temporary, markerPath)
    // This marker is informational only. Security-sensitive baseline state is
    // the Hub-owned sibling sidecar above, outside the sandbox mount.
    const publicMarker = join(root, WORKING_COPY_MARKER)
    const publicTemporary = `${publicMarker}.${randomUUID()}.tmp`
    writeFileSync(publicTemporary, JSON.stringify({ version: 2, workspaceId, workItemId, agentId, createdAt: marker.createdAt }, null, 2), { flag: 'wx' })
    renameSync(publicTemporary, publicMarker)
  }
  mkdirSync(outputsRoot, { recursive: true })
  return { root, outputsRoot, workspaceId, workItemId, agentId }
}

const STATION_MARKER = '.synbeat-workstation.json'
const PROVENANCE_FILE = '.synbeat-provenance.json'

export interface TaskSpaceLayout {
  workspaceRoot: string
  stationRoot: string
  stationFolder: string
  stationName: string
  sharedRoot: string
  otherStations: Array<{ stationId: string; name: string; folder: string }>
}

function safeStationFolderName(value: string, stationId: string): string {
  const cleaned = value
    .normalize('NFC')
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 80)
  const fallback = `工位-${stationId.slice(0, 8) || '未命名'}`
  const name = cleaned || fallback
  return name.toLocaleLowerCase() === 'shared' ? `${name}-工位` : name
}

function isDirectAgentConversation(stationId: string): boolean {
  return /^self:[a-z0-9-]+:self-work$/i.test(stationId)
}

function directConversationFolder(stationId: string): string {
  return join('.synbeat', 'sessions', createHash('sha256').update(stationId).digest('hex'))
}

function readStationMarker(dir: string): { stationId: string; name: string } | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, STATION_MARKER), 'utf8')) as { stationId?: unknown; name?: unknown }
    const stationId = String(parsed.stationId || '').trim()
    if (!stationId) return null
    return { stationId, name: String(parsed.name || '').trim() }
  } catch {
    return null
  }
}

/**
 * Materialize the user-facing "one station, one folder" layout. The hidden
 * marker keeps the folder bound to the stable station id when a display name
 * changes, while normal files remain entirely user-managed.
 */
export function taskSpaceDir(workspaceId: string, stationId: string, stationName: string): TaskSpaceLayout {
  return taskSpaceDirAtRoot(workspaceDir(workspaceId), stationId, stationName)
}

/** Same layout for a worker-provided mount whose path is already the project root. */
export function taskSpaceDirAtRoot(workspaceRoot: string, stationId: string, stationName: string): TaskSpaceLayout {
  mkdirSync(workspaceRoot, { recursive: true })
  const sharedRoot = join(workspaceRoot, 'shared')
  mkdirSync(sharedRoot, { recursive: true })

  const markedStations: Array<{ stationId: string; name: string; folder: string }> = []
  for (const entry of readdirSync(workspaceRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'shared') continue
    const marker = readStationMarker(join(workspaceRoot, entry.name))
    if (marker) markedStations.push({ ...marker, folder: entry.name })
  }

  const existing = markedStations.find((item) => item.stationId === stationId)
  const privateFolder = isDirectAgentConversation(stationId) ? directConversationFolder(stationId) : null
  const privateMarker = privateFolder ? readStationMarker(join(workspaceRoot, privateFolder)) : null
  if (privateFolder && existsSync(join(workspaceRoot, privateFolder)) && !privateMarker) throw new Error('Direct Agent conversation folder is unclaimed')
  if (privateMarker && privateMarker.stationId !== stationId) throw new Error('Direct Agent conversation folder identity mismatch')
  let stationFolder = existing?.folder || privateFolder || safeStationFolderName(stationName, stationId)
  if (!existing && !privateFolder && existsSync(join(workspaceRoot, stationFolder))) {
    stationFolder = `${stationFolder}-${createHash('sha256').update(stationId).digest('hex').slice(0, 8)}`
  }
  const stationRoot = join(workspaceRoot, stationFolder)
  mkdirSync(join(stationRoot, 'outputs'), { recursive: true })
  writeFileSync(join(stationRoot, STATION_MARKER), JSON.stringify({ stationId, name: stationName }, null, 2))

  return {
    workspaceRoot,
    stationRoot,
    stationFolder,
    stationName,
    sharedRoot,
    otherStations: markedStations.filter((item) => item.stationId !== stationId),
  }
}

export function stationNameFromSnapshot(snapshotJson: string | null | undefined, stationId: string): string {
  try {
    const graph = JSON.parse(snapshotJson || '{}') as { stations?: Array<{ id?: unknown; name?: unknown }> }
    const station = graph.stations?.find((item) => String(item.id) === stationId)
    return String(station?.name || '').trim() || `工位-${stationId.slice(0, 8)}`
  } catch {
    return `工位-${stationId.slice(0, 8)}`
  }
}

export interface StationFileProvenance {
  sourcePath: string
  copiedByTaskId: string
  copiedAt: string
}

function readProvenanceMap(stationRoot: string): Record<string, StationFileProvenance> {
  try {
    const parsed = JSON.parse(readFileSync(join(stationRoot, PROVENANCE_FILE), 'utf8')) as { files?: Record<string, StationFileProvenance> }
    return parsed.files && typeof parsed.files === 'object' ? parsed.files : {}
  } catch {
    return {}
  }
}

export function stationFileProvenance(stationRoot: string, filePath: string): StationFileProvenance | null {
  const key = relative(stationRoot, filePath).replace(/\\/g, '/')
  return readProvenanceMap(stationRoot)[key] || null
}

export function recordStationFileCopy(stationRoot: string, targetPath: string, provenance: StationFileProvenance): void {
  const files = readProvenanceMap(stationRoot)
  const key = relative(stationRoot, targetPath).replace(/\\/g, '/')
  files[key] = provenance
  const target = join(stationRoot, PROVENANCE_FILE)
  const temporary = `${target}.tmp`
  writeFileSync(temporary, JSON.stringify({ version: 1, files }, null, 2))
  renameSync(temporary, target)
}
