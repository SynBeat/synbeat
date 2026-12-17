/** Workspace-scoped file management routes. */

import { DeviceFileService } from '../services/deviceFileService.js'
import { DEVICE_FILE_WORKSPACE_PREFIX, validDeviceFilePath, memoryHasSecrets, type DeviceFileOperation, type DeviceFileMutation } from '@synbeat/types'
import { authorizeGroupFileShare, groupFileScope, roomFileSpaces } from '../services/groupFileSpaces.js'
import { shareAgentFiles, type ShareFile } from '../services/nodeArtifactService.js'
import { workspaceDisplayName } from '../services/workspaceDisplayName.js'
import { createHash, randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zipSync } from 'fflate'
import { organizationIdForUser, requireRoomPermission, requireSessionPermission, requireTaskPermission, requireUser, requireWorkspacePermission } from '../middleware/auth.js'
import { agents, getDatabase, getRawDatabase, HttpError, memberships, recordEvent, sessions, teamRoomMembers, teamRooms, users, workspaces, roomWorkspaceResources } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { closeSync, constants, fstatSync, lstatSync, openSync, copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, rmSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { moveWorkspaceEntry } from '../workspaceMove.js'
import { directChatDir, getWorkspaceRoot, roomAgentPath, recordStationFileCopy, stationFileProvenance, stationNameFromSnapshot, taskSpaceDir, userFilesRoot, workspaceDir } from '../workspacePaths.js'

const MAX_PREVIEW_BYTES = 256 * 1024
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024

const DOWNLOAD_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

/** RFC 5987-compatible disposition. The fallback remains ASCII-only because
 * Node rejects non-Latin-1 response-header values before the body is sent. */
export function downloadContentDisposition(filename: string): string {
  const fallback = filename
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\]/g, '_') || 'download'
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

function downloadMimeType(path: string): string {
  return DOWNLOAD_MIME_TYPES[extname(path).toLowerCase()] || 'application/octet-stream'
}

function jsonError(c: any, status: number, detail: string) {
  return c.json({ detail }, status)
}

function isOutside(base: string, target: string): boolean {
  const rel = relative(base, target)
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}

/** Resolve lexical traversal and existing symlink traversal on every platform. */
export function resolveWorkspacePath(base: string, requestedPath: string): string {
  const root = resolve(base)
  const normalized = requestedPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const target = resolve(root, normalized)
  if (isOutside(root, target)) throw new HttpError(403, 'Path traversal is forbidden.')
  const realRoot = realpathSync(root)
  let existingAncestor = target
  while (!existsSync(existingAncestor) && existingAncestor !== root) existingAncestor = dirname(existingAncestor)
  const realAncestor = realpathSync(existingAncestor)
  if (isOutside(realRoot, realAncestor)) throw new HttpError(403, 'Symlink traversal is forbidden.')
  return target
}

function scanDir(dir: string, base: string): any[] {
  const entries: any[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = resolveWorkspacePath(base, relative(base, resolve(dir, entry.name)))
    try {
      const st = statSync(full)
      const rel = relative(base, full).replace(/\\/g, '/')
      const top = rel.split('/')[0]
      const provenance = entry.isDirectory() ? null : stationFileProvenance(resolveWorkspacePath(base, top), full)
      entries.push({
        path: rel,
        name: entry.name,
        is_dir: entry.isDirectory(),
        size: entry.isDirectory() ? 0 : st.size,
        mtime: Math.floor(st.mtimeMs / 1000),
        ...(provenance ? { source_path: provenance.sourcePath, copied_by_task_id: provenance.copiedByTaskId } : {}),
      })
    } catch { continue }
  }
  entries.sort((a: any, b: any) => (a.is_dir === b.is_dir ? a.name.localeCompare(b.name) : a.is_dir ? -1 : 1))
  return entries
}

function walkTree(dir: string, base: string, includeAll: boolean): any[] {
  const files: any[] = []
  const stack = [dir]
  while (stack.length) {
    const current = stack.pop()!
    const rel = relative(base, current).replace(/\\/g, '/')
    if (rel && !includeAll) {
      const top = rel.split('/')[0]
      if (top === '.git' || top === '__pycache__') continue
    }
    try {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        if (!includeAll && entry.name.startsWith('.')) continue
        const full = resolveWorkspacePath(base, relative(base, resolve(current, entry.name)))
        try {
          if (entry.isDirectory()) { stack.push(full); continue }
          const st = statSync(full)
          files.push({ path: relative(base, full).replace(/\\/g, '/'), size: st.size, mtime: Math.floor(st.mtimeMs / 1000) })
        } catch { continue }
      }
    } catch { continue }
  }
  return files
}

/** Directory exports follow the visible file browser, excluding links and hidden files. */
function directoryZip(root: string, path: string): Uint8Array {
  const base = resolveWorkspacePath(root, path), name = basename(base), files: Record<string, Uint8Array> = Object.create(null)
  let count = 0, size = 0
  const visit = (directory: string, prefix: string, depth: number) => {
    if (depth > 64) throw new HttpError(413, '文件夹层级过深，请分批下载。')
    files[prefix + '/'] = new Uint8Array()
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      if (++count > 2000) throw new HttpError(413, '文件夹条目过多，请分批下载。')
      const stat = lstatSync(resolve(directory, entry.name))
      if (stat.isSymbolicLink()) continue
      const target = resolveWorkspacePath(root, relative(root, resolve(directory, entry.name)))
      const key = prefix + '/' + entry.name
      if (stat.isDirectory()) visit(target, key, depth + 1)
      else if (stat.isFile() && stat.nlink === 1) {
        const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const actual = fstatSync(fd)
          if (!actual.isFile() || actual.nlink !== 1) continue
          size += actual.size
          if (size > MAX_UPLOAD_BYTES) throw new HttpError(413, '文件夹超过 20 MB，请分批下载。')
          files[key] = new Uint8Array(readFileSync(fd))
        } finally { closeSync(fd) }
      }
    }
  }
  visit(base, name, 0)
  return zipSync(files, { level: 1 })
}

export default function createWorkspaceRouter() {
  const router = new Hono()
  const deviceFiles = new DeviceFileService()
  router.use('/workspaces/:workspaceId/*', async (c, next) => {
    const workspace = c.req.param('workspaceId') || ''
    if (!workspace.startsWith(DEVICE_FILE_WORKSPACE_PREFIX)) return next()
    const user = requireUser(c), grantId = workspace.slice(DEVICE_FILE_WORKSPACE_PREFIX.length)
    const suffix = c.req.path.slice(c.req.path.lastIndexOf('/files'))
    let operation: DeviceFileOperation, path = c.req.query('path') || '', mutation: DeviceFileMutation | undefined
    if (c.req.method === 'GET' && ['/files/directory', '/files/read', '/files/download'].includes(suffix)) operation = suffix.slice(7) as DeviceFileOperation
    else if (c.req.method === 'POST' && suffix === '/files') operation = 'upload'
    else if (c.req.method === 'PUT' && suffix === '/files/content') operation = 'edit'
    else throw new HttpError(403, '此文件操作暂不支持跨端访问。')
    const writing = operation === 'upload' || operation === 'edit'
    deviceFiles.checkAccess(user, grantId, writing)
    if (writing) {
      const limit = operation === 'upload' ? MAX_UPLOAD_BYTES + 1024 * 1024 : 4 * 1024 * 1024
      if (Number(c.req.header('Content-Length')) > limit) throw new HttpError(413, '文件请求过大。')
      const reader = c.req.raw.body?.getReader(), chunks: Uint8Array[] = []; let size = 0
      if (!reader) throw new HttpError(422, '缺少文件内容。')
      try {
        while (true) { const item = await reader.read(); if (item.done) break; size += item.value.length; if (size > limit) { await reader.cancel(); throw new HttpError(413, '文件请求过大。') }; chunks.push(item.value) }
      } finally { reader.releaseLock() }
      const body = new Response(Buffer.concat(chunks), { headers: { 'Content-Type': c.req.header('Content-Type') || '' } })
      if (operation === 'upload') {
        let form: FormData
        try { form = await body.formData() } catch { throw new HttpError(422, '上传格式无效。') }
        const file = form.get('file'), directory = form.get('path') ?? ''
        if (!file || typeof file === 'string' || !validDeviceFilePath(file.name) || !file.name || file.name.includes('/') || !validDeviceFilePath(directory) || form.getAll('file').length !== 1) throw new HttpError(422, '上传文件名或路径无效。')
        if (file.size > MAX_UPLOAD_BYTES) throw new HttpError(413, '上传文件不能超过 20 MB。')
        path = (directory ? directory + '/' : '') + file.name
        mutation = { base64: Buffer.from(await file.arrayBuffer()).toString('base64') }
      } else {
        let value: any
        try { value = await body.json() } catch { throw new HttpError(422, '文件内容格式无效。') }
        if (!value || typeof value.path !== 'string' || typeof value.content !== 'string' || typeof value.expected_content !== 'string') throw new HttpError(422, '保存需要文件路径、内容和原始内容。')
        path = value.path; mutation = { content: value.content, expectedContent: value.expected_content }
      }
    }
    const result = await deviceFiles.request(user, grantId, operation, path, c.req.raw.signal, mutation)
    c.header('Cache-Control', 'no-store'); c.header('X-Content-Type-Options', 'nosniff')
    if (result.kind === 'download') return new Response(new Uint8Array(Buffer.from(result.base64, 'base64')), { headers: { 'Content-Type': downloadMimeType(result.filename), 'Content-Disposition': downloadContentDisposition(result.filename), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } })
    return c.json({ workspace_id: workspace, path, ...result })
  })

  function accessibleWorkspace(c: any, workspaceId: string): { root: string } | null {
    const user = requireUser(c)
    const group = groupFileScope(user, workspaceId)
    if (group) return { root: group.root }
    if (workspaceId.startsWith('direct:')) {
      const peerPublicId = workspaceId.slice(7)
      if (!peerPublicId || peerPublicId === user.publicId) return null
      const peer = getDatabase().select({ id: users.id, username: users.username }).from(users).where(eq(users.publicId, peerPublicId)).get()
      if (!peer || !getDatabase().select({ id: memberships.id }).from(memberships).where(and(eq(memberships.organizationId, organizationIdForUser(user)), eq(memberships.userId, peer.id), eq(memberships.status, 'active'))).get()) return null
      return { root: directChatDir(organizationIdForUser(user), user.publicId, peerPublicId, peer.username) }
    }
    if (workspaceId === 'user-root') {
      const root = userFilesRoot(organizationIdForUser(user), user.publicId)
      const ownedPrefixes = [`${user.publicId}/`, `organizations/${organizationIdForUser(user)}/users/${user.publicId}/`]
      for (const row of getDatabase().select({ id: workspaces.id, createdBy: workspaces.createdBy, storageConfigJson: workspaces.storageConfigJson }).from(workspaces).where(eq(workspaces.organizationId, organizationIdForUser(user))).all()) {
        const configured = (JSON.parse(row.storageConfigJson || '{}') as { projectDirectory?: string }).projectDirectory
        if (row.createdBy === user.username || ownedPrefixes.some((prefix) => configured?.startsWith(prefix))) workspaceDir(row.id)
      }
      return { root }
    }
    try { requireWorkspacePermission(user, workspaceId, 'read') } catch { return null }
    for (const oldSession of getDatabase().select({ workItemId: sessions.workItemId, agentId: sessions.agentId }).from(sessions).where(and(
      eq(sessions.organizationId, organizationIdForUser(user)), eq(sessions.workspaceId, workspaceId), eq(sessions.scope, 'group'),
    )).all()) {
    }
    return { root: workspaceDir(workspaceId) }
  }

  /** Resolve the logical file root shown to a conversation. A session-scoped
   * request must see the exact directory mounted as /workspace, without
   * exposing Hub-internal task-space paths to the client. */
  function accessibleFileRoot(c: any, workspaceId: string): { root: string; sessionId: string | null } | null {
    const workspace = accessibleWorkspace(c, workspaceId)
    if (!workspace) return null
    const sessionId = String(c.req.query('session_id') || '').trim()
    if (!sessionId) return { ...workspace, sessionId: null }
    if (workspaceId === 'user-root' || workspaceId.startsWith('direct:')) return null

    const user = requireUser(c)
    const organizationId = organizationIdForUser(user)
    const session = getDatabase().select().from(sessions).where(and(
      eq(sessions.organizationId, organizationId),
      eq(sessions.id, sessionId),
    )).get()
    if (!session) return null
    requireSessionPermission(user, session)
    if(session.workspaceId!==workspaceId){
      const cloud=session.scope==='private'&&session.userId===user.id&&!session.roomId&&!session.workItemId&&!session.taskId
        &&getRawDatabase().prepare('SELECT 1 FROM cloud_sandbox_bindings WHERE session_id=? AND organization_id=? AND user_id=? AND agent_id=? AND workspace_id=? AND enabled=1')
          .get(sessionId,organizationId,user.id,session.agentId,workspaceId)
      if(!cloud)return null
    }

    if (session.scope === 'group') {
      return {
        root: roomAgentPath(workspaceId, session.agentId),
        sessionId,
      }
    }
    return { ...workspace, sessionId }
  }

  function canWriteWorkspaceFiles(c: any, workspaceId: string): boolean {
    const user = requireUser(c)
    if (workspaceId.startsWith('group-shared:') || workspaceId.startsWith('group-agent:')) return Boolean(groupFileScope(user, workspaceId, true))
    if (workspaceId === 'user-root') return true
    if (workspaceId.startsWith('direct:')) return Boolean(accessibleWorkspace(c, workspaceId))
    try { requireWorkspacePermission(user, workspaceId, 'write'); return true } catch { return false }
  }

  function managedProjectForFolder(c: any, path: string): { id: string; slug: string; name: string } | undefined {
    const user = requireUser(c)
    const root = userFilesRoot(organizationIdForUser(user), user.publicId)
    const target = resolveWorkspacePath(root, path)
    return getDatabase().select({ id: workspaces.id, slug: workspaces.slug, name: workspaces.name, storageConfigJson: workspaces.storageConfigJson }).from(workspaces)
      .where(eq(workspaces.organizationId, organizationIdForUser(user))).all()
      .find((row) => {
        const configured = (JSON.parse(row.storageConfigJson || '{}') as { projectDirectory?: string }).projectDirectory
        return configured && resolve(getWorkspaceRoot(), configured) === target
      })
  }

  function isManagedProjectFolder(c: any, path: string): boolean {
    return Boolean(managedProjectForFolder(c, path))
  }

  function isManagedDirectFolder(c: any, path: string): boolean {
    const user = requireUser(c)
    const root = userFilesRoot(organizationIdForUser(user), user.publicId)
    const target = resolveWorkspacePath(root, path)
    if (dirname(target) !== root || !basename(target).startsWith('私聊-')) return false
    const suffix = basename(target).match(/-([A-Za-z0-9_-]{8})$/)?.[1]
    if (!suffix) return false
    return getDatabase().select({ publicId: users.publicId }).from(users).all().some((peer) => peer.publicId !== user.publicId && peer.publicId.slice(0, 8) === suffix)
  }

  function directFolderDisplayName(c: any, path: string): string | null {
    if (!isManagedDirectFolder(c, path)) return null
    const suffix = basename(path).slice(-8)
    const user = requireUser(c)
    const peer = getDatabase().select({ publicId: users.publicId, username: users.username }).from(users).all()
      .find((person) => person.publicId !== user.publicId && person.publicId.slice(0, 8) === suffix)
    return peer?.username || null
  }

  function managedProjectDisplayName(c: any, path: string): string {
    const project = managedProjectForFolder(c, path)
    if (!project) return basename(path)
    return workspaceDisplayName(requireUser(c), project)
  }

  function managedSpaceKind(c: any, path: string): 'colleague' | 'group' | 'agent' | 'agent_team' | undefined {
    if (isManagedDirectFolder(c, path)) return 'colleague'
    const project = managedProjectForFolder(c, path)
    if (!project) return undefined
    if (project.slug.startsWith('agent-')) return 'agent'
    if (!project.slug.startsWith('room-')) return undefined
    const room = groupForWorkspace(project.id)
    if (!room) return undefined
    return room.conversationKind === 'agent_team' ? 'agent_team' : 'group'
  }

  function groupForWorkspace(workspaceId: string) {
    const db = getDatabase(), resource = db.select().from(roomWorkspaceResources).where(eq(roomWorkspaceResources.workspaceId, workspaceId)).get()
    return db.select().from(teamRooms).where(resource ? eq(teamRooms.id, resource.roomId) : eq(teamRooms.workspaceId, workspaceId)).get()
  }

  function visibleGroupFile(c: any, workspaceId: string, path: string): boolean {
    const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
    if (workspaceId === 'user-root') {
      const project = parts.length > 1 ? managedProjectForFolder(c, parts[0]) : undefined
      if (!project || !groupForWorkspace(project.id)) return true
      parts.shift()
    } else if (!groupForWorkspace(workspaceId)) return true
    return parts[0] !== 'agents' && !/的工作区-[a-f0-9]{8}$/.test(parts[0] || '')
  }

  function isProtectedGroupFolder(workspaceId: string, path: string): boolean {
    const room = groupForWorkspace(workspaceId)
    if (!room) return false
    const parts = relative('/', resolve('/', path.replace(/\\/g, '/'))).split('/').filter(Boolean)
    if (parts.length === 1 && (parts[0] === 'agents' || parts[0] === 'shared')) return true
    if (parts.length === 2 && parts[0] === 'agents') return true
    if (parts.length !== 1) return false
    return getDatabase().select({ subjectId: teamRoomMembers.subjectId, subjectType: teamRoomMembers.subjectType }).from(teamRoomMembers).where(eq(teamRoomMembers.roomId, room.id)).all()
      .some((member) => member.subjectType === 'agent' && basename(roomAgentPath(workspaceId, member.subjectId)) === parts[0])
  }

  function groupAgentDisplayName(workspaceId: string, path: string): string | null {
    const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
    if (parts.length !== 1) return null
    const room = groupForWorkspace(workspaceId)
    if (!room) return null
    for (const member of getDatabase().select({ subjectId: teamRoomMembers.subjectId, subjectType: teamRoomMembers.subjectType }).from(teamRoomMembers).where(eq(teamRoomMembers.roomId, room.id)).all()) {
      if (member.subjectType !== 'agent' || basename(roomAgentPath(workspaceId, member.subjectId)) !== parts[0]) continue
      const agent = getDatabase().select({ name: agents.name }).from(agents).where(and(
        eq(agents.organizationId, room.organizationId), eq(agents.id, member.subjectId),
      )).get()
      return agent ? `${agent.name}的工作区` : parts[0].replace(/-[a-f0-9]{8}$/, '')
    }
    return null
  }

  function isProtectedUserRootGroupFolder(c: any, path: string): boolean {
    const user = requireUser(c)
    const root = userFilesRoot(organizationIdForUser(user), user.publicId)
    const target = resolveWorkspacePath(root, path)
    for (const row of getDatabase().select({ id: workspaces.id, storageConfigJson: workspaces.storageConfigJson }).from(workspaces).where(eq(workspaces.organizationId, organizationIdForUser(user))).all()) {
      const configured = (JSON.parse(row.storageConfigJson || '{}') as { projectDirectory?: string }).projectDirectory
      if (!configured) continue
      const projectRoot = resolve(getWorkspaceRoot(), configured)
      const inside = relative(projectRoot, target)
      if (inside && !inside.startsWith('..') && !isAbsolute(inside) && isProtectedGroupFolder(row.id, inside)) return true
    }
    return false
  }

  function userRootGroupAgentDisplayName(c: any, path: string): string | null {
    const user = requireUser(c)
    const root = userFilesRoot(organizationIdForUser(user), user.publicId)
    const target = resolveWorkspacePath(root, path)
    for (const row of getDatabase().select({ id: workspaces.id, storageConfigJson: workspaces.storageConfigJson }).from(workspaces).where(eq(workspaces.organizationId, organizationIdForUser(user))).all()) {
      const configured = (JSON.parse(row.storageConfigJson || '{}') as { projectDirectory?: string }).projectDirectory
      if (!configured) continue
      const projectRoot = resolve(getWorkspaceRoot(), configured)
      const inside = relative(projectRoot, target)
      if (inside && !inside.startsWith('..') && !isAbsolute(inside)) {
        const name = groupAgentDisplayName(row.id, inside)
        if (name) return name
      }
    }
    return null
  }

  function audit(c: any, workspaceId: string, action: string, payload: Record<string, unknown>): void {
    const user = requireUser(c)
    const organizationId = organizationIdForUser(user)
    recordEvent(new HubDatabaseAdapter(getDatabase(), organizationId), user.username, '', action, 'workspace', groupFileScope(user, workspaceId)?.workspaceId || workspaceId, payload)
  }

  function visibleGroupEntries(c: any, userRoot: string): Array<Record<string, unknown>> {
    const user = requireUser(c), organizationId = organizationIdForUser(user), db = getDatabase()
    return db.select().from(teamRooms).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.status, 'active'))).all().flatMap(room => {
      try { requireRoomPermission(user, room.id, 'read') } catch { return [] }
      const resources = [{ id: room.workspaceId, name: room.name }, ...db.select().from(roomWorkspaceResources).where(and(eq(roomWorkspaceResources.organizationId, organizationId), eq(roomWorkspaceResources.roomId, room.id))).all().flatMap(resource => {
        const space = db.select().from(workspaces).where(and(eq(workspaces.id, resource.workspaceId), eq(workspaces.status, 'active'))).get()
        return space ? [{ id: space.id, name: `${room.name} · ${space.name}` }] : []
      })]
      return resources.flatMap(space => {
        const physical = workspaceDir(space.id)
        if (dirname(physical) === userRoot) return []
        return [{ path: `workspace:${space.id}`, name: space.name, is_dir: true, size: 0, mtime: 0, protected: true, workspace_id: space.id, space_kind: room.conversationKind === 'agent_team' ? 'agent_team' : 'group' }]
      })
    })
  }

  router.post('/rooms/:roomId/files/share', async c => {
    const user = requireUser(c), roomId = c.req.param('roomId')
    const reader = c.req.raw.body?.getReader(), chunks: Uint8Array[] = []
    let size = 0
    if (reader) try {
      while (true) { const next = await reader.read(); if (next.done) break; size += next.value.byteLength; if (size > 15 * 1024 * 1024) throw new HttpError(413, '共享文件过大。'); chunks.push(next.value) }
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
    let input: { workspace_id?: string; agent_id?: string; path?: string; file?: ShareFile }
    try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new HttpError(422, '共享请求无效。') }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(422, '共享请求无效。')
    const authorize = () => authorizeGroupFileShare(user, roomId, String(input.workspace_id || ''), String(input.agent_id || ''))
    const context = authorize()
    let file = input.file
    if (!file) {
      const path = input.path
      if (typeof path !== 'string' || !path || path.split('/').some(part => !part || part.startsWith('.'))) throw new HttpError(422, '文件路径无效。')
      const scope = groupFileScope(user, `group-agent:${context.workspaceId}:${context.agentId}`, true)!
      const fd = openSync(resolveWorkspacePath(scope.root, path), constants.O_RDONLY | constants.O_NOFOLLOW)
      let bytes: Buffer
      try {
        const before = fstatSync(fd)
        if (!before.isFile() || before.nlink !== 1) throw new HttpError(422, '只能共享普通文件。')
        if (before.size > 10 * 1024 * 1024) throw new HttpError(413, '文件不能超过 10 MB。')
        bytes = readFileSync(fd)
        const after = fstatSync(fd)
        if (before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || bytes.length !== after.size) throw new HttpError(409, '文件正在变化，请稍后再共享。')
      } finally { closeSync(fd) }
      file = { path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), data: bytes.toString('base64') }
    }
    return c.json(await shareAgentFiles(user, { ...context, authorize }, [file]))
  })

  router.get('/rooms/:roomId/file-spaces', c => c.json({ items: roomFileSpaces(requireUser(c), c.req.param('roomId'), c.req.query('workspace_id')) }))

  // Transitional SQLite entry point implements the same memory API as SQL.
  // Desktop-local storage remains local; the PostgreSQL app registers its own
  // SQL-only router and never calls this file-backed implementation.
  function legacySpaceMemory(workspaceId:string) {
    const target=resolveWorkspacePath(workspaceDir(workspaceId),'AGENTS.md')
    let content=''
    try {
      const fd=openSync(target,constants.O_RDONLY|constants.O_NOFOLLOW)
      try {
        const stat=fstatSync(fd)
        if(!stat.isFile()||stat.nlink!==1||stat.size>128*1024)throw new HttpError(422,'空间记忆不是有效文本或已超过 128 KiB。')
        content=readFileSync(fd,'utf8')
      }finally{closeSync(fd)}
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
    return {target,content,version:createHash('sha256').update(content).digest('hex')}
  }
  router.use('/workspaces/:workspaceId/memory',bodyLimit({maxSize:1024*1024,onError:c=>c.json({detail:'空间记忆请求过大。'},413)}))
  router.get('/workspaces/:workspaceId/memory',c=>{
    const workspaceId=c.req.param('workspaceId');requireWorkspacePermission(requireUser(c),workspaceId,'read')
    const memory=legacySpaceMemory(workspaceId);c.header('Cache-Control','no-store')
    return c.json({workspace_id:workspaceId,content:memory.content,version:memory.version})
  })
  router.put('/workspaces/:workspaceId/memory',async c=>{
    const workspaceId=c.req.param('workspaceId'),input=await c.req.json()
    requireWorkspacePermission(requireUser(c),workspaceId,'write')
    if(groupForWorkspace(workspaceId))throw new HttpError(409,'群空间记忆请通过提案审核保存。')
    if(!input||typeof input!=='object'||Object.keys(input).some(key=>!['content','expected_version'].includes(key))||typeof input.content!=='string'
      ||input.content.includes('\0')||Buffer.byteLength(input.content)>128*1024||memoryHasSecrets(input.content)||typeof input.expected_version!=='string'||!/^[a-f0-9]{64}$/.test(input.expected_version))throw new HttpError(422,'空间记忆内容或版本无效。')
    const current=legacySpaceMemory(workspaceId)
    if(current.version!==input.expected_version)throw new HttpError(409,'空间记忆已变化，请重新读取后保存。')
    const temp=resolve(dirname(current.target),'.'+randomUUID()+'.tmp')
    try{writeFileSync(temp,input.content,{flag:'wx',mode:0o600});renameSync(temp,current.target)}finally{rmSync(temp,{force:true})}
    const version=createHash('sha256').update(input.content).digest('hex')
    audit(c,workspaceId,'workspace.memory_updated',{sha256:version,size:Buffer.byteLength(input.content)})
    c.header('Cache-Control','no-store');return c.json({workspace_id:workspaceId,content:input.content,version})
  })

  router.put('/workspaces/:workspaceId/files/content', async c => {
    const workspaceId = c.req.param('workspaceId'), access = accessibleFileRoot(c, workspaceId)
    if (!access || !canWriteWorkspaceFiles(c, workspaceId)) return jsonError(c, 403, '无权编辑文件')
    const input = await c.req.json()
    if (!canWriteWorkspaceFiles(c, workspaceId)) return jsonError(c, 403, '无权编辑文件')
    if (typeof input.path !== 'string' || typeof input.content !== 'string' || typeof input.expected_content !== 'string') return jsonError(c, 422, '文件内容无效')
    const data = Buffer.from(input.content, 'utf8')
    if (data.length > MAX_PREVIEW_BYTES || Buffer.byteLength(input.expected_content) > MAX_PREVIEW_BYTES) return jsonError(c, 413, '文件内容不能超过 256 KB')
    const target = resolveWorkspacePath(access.root, input.path)
    const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_PREVIEW_BYTES) return jsonError(c, 409, '文件已变化，请重新打开')
      if (!readFileSync(fd).equals(Buffer.from(input.expected_content))) return jsonError(c, 409, '文件已被修改，请刷新后重新编辑')
    } finally { closeSync(fd) }
    const temp = resolve(dirname(target), `.${randomUUID()}.tmp`)
    try { writeFileSync(temp, data, { flag: 'wx', mode: 0o600 }); renameSync(temp, target) } finally { rmSync(temp, { force: true }) }
    audit(c, workspaceId, 'workspace.file_updated', { path: input.path, size: data.length, sha256: createHash('sha256').update(data).digest('hex') })
    return c.json({ workspace_id: workspaceId, path: input.path, size: data.length })
  })

  router.get('/workspaces/:workspaceId/files/directory', (c) => {
    const workspaceId = c.req.param('workspaceId')
    const access = accessibleFileRoot(c, workspaceId)
    if (!access) return jsonError(c, 403, '无权访问该 Workspace')
    const path = c.req.query('path') || ''
    const target = resolveWorkspacePath(access.root, path)
    if (!existsSync(target) || !statSync(target).isDirectory()) return jsonError(c, 404, 'Directory not found')
    if (workspaceId === 'user-root' && !path) {
      const groups = visibleGroupEntries(c, access.root)
      const physical = scanDir(target, access.root).filter(entry => visibleGroupFile(c, workspaceId, entry.path)).map((entry) => {
        const protectedFolder = entry.is_dir && (isManagedProjectFolder(c, entry.path) || isManagedDirectFolder(c, entry.path))
        return { ...entry, name: directFolderDisplayName(c, entry.path) || (protectedFolder ? managedProjectDisplayName(c, entry.path) : entry.name), protected: protectedFolder, ...(entry.is_dir ? { space_kind: managedSpaceKind(c, entry.path) } : {}) }
      })
      return c.json({ workspace_id: workspaceId, path, entries: [...physical, ...groups] })
    }
    return c.json({ workspace_id: workspaceId, path, entries: scanDir(target, access.root).filter(entry => access.sessionId || visibleGroupFile(c, workspaceId, entry.path)).map((entry) => {
      const protectedFolder = entry.is_dir && (workspaceId === 'user-root' ? isProtectedUserRootGroupFolder(c, entry.path) : isProtectedGroupFolder(workspaceId, entry.path))
      const name = protectedFolder && workspaceId !== 'user-root'
        ? groupAgentDisplayName(workspaceId, entry.path) || entry.name
        : protectedFolder && /的工作区-[a-f0-9]{8}$/.test(entry.name)
          ? userRootGroupAgentDisplayName(c, entry.path) || entry.name.replace(/-[a-f0-9]{8}$/, '')
          : entry.name
      return { ...entry, name, protected: protectedFolder }
    }) })
  })

  router.post('/workspaces/:workspaceId/files/directory', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const access = accessibleFileRoot(c, workspaceId)
    if (!access || !canWriteWorkspaceFiles(c, workspaceId)) return jsonError(c, 403, '无权创建文件夹')
    const body = await c.req.json<{ path?: string }>().catch(() => ({} as { path?: string }))
    if (!canWriteWorkspaceFiles(c, workspaceId)) return jsonError(c, 403, '无权编辑文件')
    const path = String(body.path || '').trim()
    if (!path || path.split(/[\\/]/).some((segment) => !segment || segment === '.' || segment === '..' || segment.startsWith('.'))) return jsonError(c, 422, '文件夹名称无效')
    const target = resolveWorkspacePath(access.root, path)
    if (existsSync(target)) return jsonError(c, 409, '文件夹已存在')
    mkdirSync(target, { recursive: true })
    audit(c, workspaceId, 'workspace.directory_created', { path, session_id: access.sessionId })
    return c.json({ workspace_id: workspaceId, path }, 201)
  })

  router.get('/workspaces/:workspaceId/task-spaces/:taskId', (c) => {
    const user = requireUser(c)
    const workspaceId = c.req.param('workspaceId')
    const taskId = c.req.param('taskId')
    const { task, run } = requireTaskPermission(user, taskId)
    if (!run || run.workspaceId !== workspaceId) return jsonError(c, 409, 'Task does not belong to this Workspace')
    const stationId = String(task.stationId)
    const stationName = stationNameFromSnapshot(run.snapshotJson, stationId)
    const layout = taskSpaceDir(workspaceId, `${run.defId}:${stationId}`, stationName)
    return c.json({
      workspace_id: workspaceId,
      task_id: taskId,
      station_id: stationId,
      station_name: stationName,
      station_path: layout.stationFolder,
      shared_path: 'shared',
      other_stations: layout.otherStations.map((item) => ({
        station_id: item.stationId,
        name: item.name || item.folder,
        path: item.folder,
        access: 'read' as const,
      })),
    })
  })

  router.post('/workspaces/:workspaceId/task-spaces/:taskId/copy', async (c) => {
    const user = requireUser(c)
    const workspaceId = c.req.param('workspaceId')
    const taskId = c.req.param('taskId')
    const { task, run } = requireTaskPermission(user, taskId)
    if (run.workspaceId !== workspaceId) return jsonError(c, 409, 'Task does not belong to this Workspace')
    const stationId = String(task.stationId)
    const layout = taskSpaceDir(workspaceId, `${run.defId}:${stationId}`, stationNameFromSnapshot(run.snapshotJson, stationId))
    const body = await c.req.json().catch(() => ({})) as { source_path?: string; target_path?: string }
    const sourcePath = String(body.source_path || '').trim()
    if (!sourcePath) return jsonError(c, 422, 'source_path required')
    const sourceTop = sourcePath.replace(/\\/g, '/').split('/')[0]
    if (!layout.otherStations.some((station) => station.folder === sourceTop)) {
      return jsonError(c, 403, 'Only files from another station can be copied into this station')
    }
    const source = resolveWorkspacePath(layout.workspaceRoot, sourcePath)
    if (!existsSync(source) || statSync(source).isDirectory()) return jsonError(c, 404, 'Source file not found')
    const requestedTarget = String(body.target_path || basename(source)).trim()
    const target = resolveWorkspacePath(layout.stationRoot, requestedTarget)
    if (existsSync(target)) return jsonError(c, 409, 'A file with the same name already exists in this station')
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
    recordStationFileCopy(layout.stationRoot, target, { sourcePath, copiedByTaskId: taskId, copiedAt: new Date().toISOString() })
    const copiedPath = relative(layout.workspaceRoot, target).replace(/\\/g, '/')
    audit(c, workspaceId, 'workspace.station_file_copied', { task_id: taskId, source_path: sourcePath, target_path: copiedPath })
    return c.json({ workspace_id: workspaceId, task_id: taskId, source_path: sourcePath, path: copiedPath }, 201)
  })

  router.get('/workspaces/:workspaceId/files/tree', (c) => {
    const workspaceId = c.req.param('workspaceId')
    const access = accessibleFileRoot(c, workspaceId)
    if (!access) return jsonError(c, 403, '无权访问该 Workspace')
    return c.json({ workspace_id: workspaceId, files: walkTree(access.root, access.root, c.req.query('include_all') === 'true').filter(entry => access.sessionId || visibleGroupFile(c, workspaceId, entry.path)) })
  })

  router.get('/workspaces/:workspaceId/files/read', (c) => {
    const workspaceId = c.req.param('workspaceId')
    const access = accessibleFileRoot(c, workspaceId)
    if (!access) return jsonError(c, 403, '无权访问该 Workspace')
    const path = c.req.query('path') || ''
    const target = resolveWorkspacePath(access.root, path)
    if (!existsSync(target) || statSync(target).isDirectory()) return jsonError(c, 404, 'File not found')
    const size = statSync(target).size
    if (size > MAX_PREVIEW_BYTES) return jsonError(c, 413, `File too large (${size} bytes)`)
    return c.json({ workspace_id: workspaceId, path, size, content: readFileSync(target, 'utf-8') })
  })

  router.post('/workspaces/:workspaceId/files/new', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const access = accessibleFileRoot(c, workspaceId)
    if (!access || !canWriteWorkspaceFiles(c, workspaceId)) return jsonError(c, 403, '无权新建文件')
    const body = await c.req.json().catch(() => null)
    if (!canWriteWorkspaceFiles(c, workspaceId)) return jsonError(c, 403, '无权编辑文件')
    if (!body || typeof body.path !== 'string' || typeof body.content !== 'string' || body.path.length > 2048 || !body.path.trim() || body.path.trim().split(/[\\/]/).some((part: string) => !part || part === '.' || part === '..' || part.startsWith('.'))) return jsonError(c, 422, '文件名称无效')
    const data = Buffer.from(body.content, 'utf8')
    if (data.length > 256 * 1024) return jsonError(c, 413, '文件内容不能超过 256 KB')
    const path = body.path.trim(), target = resolveWorkspacePath(access.root, path)
    mkdirSync(dirname(target), { recursive: true })
    try { writeFileSync(target, data, { flag: 'wx' }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return jsonError(c, 409, '同名文件或文件夹已存在')
      throw error
    }
    audit(c, workspaceId, 'workspace.file_created', { path, size: data.length, session_id: access.sessionId })
    return c.json({ workspace_id: workspaceId, path, size: data.length }, 201)
  })

  router.post('/workspaces/:workspaceId/files', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const access = accessibleFileRoot(c, workspaceId)
    if (!access) return jsonError(c, 403, '无权访问该 Workspace')
    if (!canWriteWorkspaceFiles(c, workspaceId)) return jsonError(c, 403, 'Workspace write permission required')
    const formData = await c.req.formData()
    const file = formData.get('file') as File | null
    const requestedPath = String(formData.get('path') || '').trim()
    if (!file) return jsonError(c, 400, 'No file')
    const filename = basename(file.name)
    if (!filename || filename === '.' || filename === '..') return jsonError(c, 400, 'Invalid filename')
    const directory = resolveWorkspacePath(access.root, requestedPath)
    if (existsSync(directory) && !statSync(directory).isDirectory()) return jsonError(c, 409, 'Upload target is not a directory')
    mkdirSync(directory, { recursive: true })
    const target = resolveWorkspacePath(access.root, relative(access.root, resolve(directory, filename)))
    const data = Buffer.from(await file.arrayBuffer())
    if (!canWriteWorkspaceFiles(c, workspaceId)) return jsonError(c, 403, '无权编辑文件')
    if (data.length > MAX_UPLOAD_BYTES) return jsonError(c, 413, 'File too large')
    writeFileSync(target, data)
    const path = relative(access.root, target).replace(/\\/g, '/')
    audit(c, workspaceId, 'workspace.file_uploaded', { path, size: data.length, session_id: access.sessionId })
    return c.json({ workspace_id: workspaceId, path, size: data.length, mtime: Math.floor(Date.now() / 1000) }, 201)
  })

  router.get('/workspaces/:workspaceId/files/download', (c) => {
    const workspaceId = c.req.param('workspaceId')
    const access = accessibleFileRoot(c, workspaceId)
    if (!access) return jsonError(c, 403, '无权访问该 Workspace')
    const path = c.req.query('path') || ''
    const target = resolveWorkspacePath(access.root, path)
    if (!existsSync(target)) return jsonError(c, 404, 'File not found')
    if (statSync(target).isDirectory()) return new Response(new Uint8Array(directoryZip(access.root, path)), { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': downloadContentDisposition(basename(target) + '.zip'), 'Cache-Control': 'no-store' } })
    // Check access above on every open, but avoid retransmitting unchanged bytes.
    const stat = statSync(target, { bigint: true })
    const etag = `W/"${stat.ino}-${stat.size}-${stat.mtimeNs}-${stat.ctimeNs}"`
    const validationHeaders = { ETag: etag, 'Cache-Control': 'private, no-store' }
    if (c.req.header('If-None-Match') === etag) return new Response(null, { status: 304, headers: validationHeaders })
    const fileStream = createReadStream(target)
    return new Response(Readable.toWeb(fileStream) as ReadableStream, {
      headers: {
        ...validationHeaders,
        'Content-Length': String(stat.size),
        'Content-Type': downloadMimeType(target),
        'Content-Disposition': downloadContentDisposition(basename(target)),
      },
    })
  })

  router.delete('/workspaces/:workspaceId/files', (c) => {
    const workspaceId = c.req.param('workspaceId')
    const access = accessibleFileRoot(c, workspaceId)
    if (!access) return jsonError(c, 403, '无权访问该 Workspace')
    if (!canWriteWorkspaceFiles(c, workspaceId)) return jsonError(c, 403, 'Workspace write permission required')
    const path = c.req.query('path') || ''
    if (!path) return jsonError(c, 400, 'path required')
    if (workspaceId === 'user-root' && (isManagedProjectFolder(c, path) || isManagedDirectFolder(c, path) || isProtectedUserRootGroupFolder(c, path)) || isProtectedGroupFolder(workspaceId, path)) return jsonError(c, 409, '系统管理的文件夹不能直接删除')
    const target = resolveWorkspacePath(access.root, path)
    if (!existsSync(target)) return jsonError(c, 404, 'Path not found')
    rmSync(target, { recursive: true, force: true })
    audit(c, workspaceId, 'workspace.file_deleted', { path, session_id: access.sessionId })
    return c.json({ workspace_id: workspaceId, deleted: path })
  })

  router.patch('/workspaces/:workspaceId/files', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const access = accessibleFileRoot(c, workspaceId)
    if (!access) return jsonError(c, 403, '无权访问该 Workspace')
    if (!canWriteWorkspaceFiles(c, workspaceId)) return jsonError(c, 403, 'Workspace write permission required')
    const body = await c.req.json<{ from_path?: string; to_path?: string }>().catch(() => ({} as { from_path?: string; to_path?: string }))
    if (!canWriteWorkspaceFiles(c, workspaceId)) return jsonError(c, 403, '无权编辑文件')
    const fromPath = String(body.from_path || '').trim()
    const toPath = String(body.to_path || '').trim()
    if (!fromPath || !toPath) return jsonError(c, 422, 'from_path and to_path are required')
    if (workspaceId === 'user-root' && (isManagedProjectFolder(c, fromPath) || isManagedDirectFolder(c, fromPath) || isProtectedUserRootGroupFolder(c, fromPath)) || isProtectedGroupFolder(workspaceId, fromPath)) return jsonError(c, 409, '系统管理的文件夹不能直接移动或重命名')
    const source = resolveWorkspacePath(access.root, fromPath)
    const target = resolveWorkspacePath(access.root, toPath)
    if (!existsSync(source)) return jsonError(c, 404, 'Source path not found')
    if (existsSync(target)) return jsonError(c, 409, 'Target path already exists')
    if (statSync(source).isDirectory() && !isOutside(source, target)) return jsonError(c, 409, 'A directory cannot be moved inside itself')
    mkdirSync(dirname(target), { recursive: true })
    moveWorkspaceEntry(source, target)
    audit(c, workspaceId, 'workspace.file_moved', { from_path: fromPath, to_path: toPath, session_id: access.sessionId })
    return c.json({ workspace_id: workspaceId, from_path: fromPath, path: toPath })
  })

  return router
}
