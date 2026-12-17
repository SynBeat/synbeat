/**
 * @synbeat/api — Files Routes
 *
 * Content-addressed upload/download with sha256 verification.
 */

import { Hono } from 'hono'
import { getDatabase, blobs, artifacts, tasks, recordEvent, ensureBlob, ensureMembership, newId, nowIso } from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { eq, or, and } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import { requireUser, requireScope, organizationIdForUser } from '../middleware/auth.js'
import type { AuthUserRow } from '@synbeat/core'
import { wsHub } from '../ws/hub.js'
import { HttpError } from '@synbeat/core'
import { getBlobBackend } from '../storage/blobStore.js'
import { requireWorkspacePermission } from '../middleware/auth.js'
import { workspaceDir } from '../workspacePaths.js'
import { resolveWorkspacePath } from './workspace.js'
import { existsSync, readFileSync, statSync } from 'node:fs'

const router = new Hono()

// Constructed per call — a cached adapter would outlive database re-initialization.
function getAdapter(organizationId = ''): HubDatabaseAdapter {
  return new HubDatabaseAdapter(getDatabase(), organizationId || null)
}

// ---------------------------------------------------------------------------
// POST /upload
// ---------------------------------------------------------------------------

router.post('/upload', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()

  const formData = await c.req.formData()
  const file = formData.get('file') as File | null
  const kind = (formData.get('kind') as string) || 'material'

  if (!file) {
    return c.json({ detail: 'file is required' }, 422)
  }
  if (kind !== 'material' && kind !== 'deliverable') {
    return c.json({ detail: 'kind 仅支持 material / deliverable。' }, 400)
  }

  const data = Buffer.from(await file.arrayBuffer())
  const stored = await getBlobBackend().put(kind, file.name || 'blob.bin', data)

  const blobRow = {
    ref: stored.ref,
    path: stored.path,
    size: stored.size,
    sha256: stored.sha256,
    kind: stored.kind,
  }

  ensureBlob(getAdapter(organizationId), blobRow)
  const artifactId = newId()
  db.insert(artifacts).values({
    id: artifactId,
    organizationId,
    blobRef: stored.ref,
    name: file.name || 'blob.bin',
    kind: kind === 'deliverable' ? 'deliverable' : 'material',
    sourceType: 'upload',
    sourceId: stored.ref,
    createdBy: user.username,
    metadataJson: JSON.stringify({ original_name: file.name || 'blob.bin' }),
    createdAt: nowIso(),
  }).run()

  recordEvent(getAdapter(organizationId), user.username, '', 'file.uploaded', 'blob', stored.ref, { kind, size: stored.size, artifact_id: artifactId })

  const tokenOrganizationId = String((user as any).__jwtPayload?.org_id || '')
  const broadcastOrganizationId = tokenOrganizationId || ensureMembership(getAdapter(organizationId) as any, user).organizationId
  await wsHub.broadcastGlobal(broadcastOrganizationId, { type: 'file.uploaded', ref: stored.ref })

  return c.json({ ...blobRow, artifact_id: artifactId }, 201)
})

// ---------------------------------------------------------------------------
// GET /:ref/download
// ---------------------------------------------------------------------------

router.get('/:ref/download', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()
  const ref = c.req.param('ref')

  // Worker token: check task authorization
  if ((user as any).token_use === 'worker') {
    requireScope(user, 'file:task:read')
    const workstationId = (user as any).workstation_id || ''

    const authorizedTask = db.select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.claimedBy, workstationId),
          eq(tasks.organizationId, organizationId),
          eq(tasks.toUser, user.username),
          or(eq(tasks.payloadRef, ref), eq(tasks.deliverableRef, ref)),
        ),
      )
      .get()

    if (!authorizedTask) {
      return c.json({ detail: 'Worker 无权读取该任务文件。' }, 403)
    }
  }

  // Workspace-backed deliverables are immutable references in metadata, not
  // duplicated blobs. Refuse the download if the live file no longer matches
  // the version that was submitted.
  if (ref.startsWith('workspace/')) {
    const artifact = db.select().from(artifacts).where(and(
      eq(artifacts.organizationId, organizationId),
      eq(artifacts.blobRef, ref),
    )).get()
    if (!artifact) return c.json({ detail: '交付物不存在' }, 404)
    const metadata = JSON.parse(artifact.metadataJson || '{}') as { workspace_id?: unknown; workspace_path?: unknown; sha256?: unknown }
    const workspaceId = String(metadata.workspace_id || '')
    const workspacePath = String(metadata.workspace_path || '')
    if (!workspaceId || !workspacePath) return c.json({ detail: '交付物路径信息不完整' }, 409)
    requireWorkspacePermission(user, workspaceId, 'read')
    const path = resolveWorkspacePath(workspaceDir(workspaceId), workspacePath)
    if (!existsSync(path) || statSync(path).isDirectory()) return c.json({ detail: 'Workspace 中的交付文件已不存在' }, 404)
    const data = readFileSync(path)
    const actualSha256 = createHash('sha256').update(data).digest('hex')
    if (metadata.sha256 && actualSha256 !== metadata.sha256) {
      return c.json({ detail: '交付文件提交后已发生变化，请重新提交当前版本。' }, 409)
    }
    const headers = { ETag: `"${actualSha256}"`, 'Cache-Control': 'private, no-store' }
    if (c.req.header('If-None-Match') === headers.ETag) return new Response(null, { status: 304, headers })
    return new Response(new Uint8Array(data), { headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': String(data.length) } })
  }

  // Check blob exists
  const record = db.select().from(blobs)
    .where(and(eq(blobs.ref, ref), eq(blobs.organizationId, organizationId))).get()
  if (!record) {
    return c.json({ detail: '文件不存在' }, 404)
  }

  const data = await getBlobBackend().get(ref)
  if (!data) {
    return c.json({ detail: '文件内容缺失' }, 404)
  }

  // Verify sha256
  const actualSha256 = createHash('sha256').update(data).digest('hex')
  if (record.sha256 && actualSha256 !== record.sha256) {
    return c.json({ detail: '文件校验失败（内容与注册不一致）。' }, 409)
  }

  const headers = { ETag: `"${actualSha256}"`, 'Cache-Control': 'private, no-store' }
  if (c.req.header('If-None-Match') === headers.ETag) return new Response(null, { status: 304, headers })
  return new Response(new Uint8Array(data), {
    headers: {
      ...headers,
      'Content-Length': String(data.length),
      'Content-Type': 'application/octet-stream',
    },
  })
})

export default router
