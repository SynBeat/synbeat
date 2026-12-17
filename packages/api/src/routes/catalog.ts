/**
 * @synbeat/api — Catalog Routes
 *
 * Skill/MCP marketplace backed by database metadata.
 * Every publish creates an immutable catalog_versions row; archives are
 * content-addressed blobs in the shared blob store.
 */

import { Hono } from 'hono'
import { catalogItems, catalogVersions, getDatabase, teamRooms, workspaces } from '@synbeat/core'
import { requireRoomPermission, requireUser, requireWorkspacePermission, organizationIdForUser } from '../middleware/auth.js'
import { HttpError } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { unzipSync, zipSync } from 'fflate'
import { getBlobBackend } from '../storage/blobStore.js'
import { CatalogService, CatalogServiceError, normalizeCatalogDependencies } from '../services/catalogService.js'
import { CatalogRuntimeError, isCatalogSkillVersionMaterialized, materializeCatalogMcpVersion, materializeCatalogSkillVersion } from '../services/catalogRuntimeService.js'

const router = new Hono()

// Constructed per call — a cached adapter would outlive database re-initialization.
// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_FILE_BYTES = 50 * 1024 * 1024
const MAX_TOTAL_BYTES = 200 * 1024 * 1024
const MAX_PART_COUNT = 500

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function validateRelPath(rel: string): string {
  const normalized = (rel || '').replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
    throw new HttpError(400, `非法路径: ${rel}`)
  }
  const parts = normalized.split('/').filter((p) => p && p !== '.')
  if (parts.some((p) => p === '..') || parts.length === 0) {
    throw new HttpError(400, `非法路径: ${rel}`)
  }
  return parts.join('/')
}

function parseJsonArray(raw: string | null | undefined): unknown[] {
  try { const value = JSON.parse(raw || '[]'); return Array.isArray(value) ? value : [] } catch { return [] }
}

function catalogItemToDict(item: any): Record<string, unknown> {
  return {
    id: item.id,
    organization_id: item.organizationId,
    scope: item.scope,
    kind: item.kind,
    name: item.name,
    description: item.description || '',
    author: item.author || '',
    version: item.version || '',
    dependencies: parseJsonArray(item.dependenciesJson),
    capabilities: JSON.parse(item.capabilitiesJson || '[]'),
    review_status: item.reviewStatus,
    lifecycle_status: item.lifecycleStatus || 'active',
    current_version_id: item.currentVersionId || null,
    source: item.source,
    published_by: item.publishedBy || '',
    created_at: item.createdAt,
    updated_at: item.updatedAt,
  }
}

function catalogVersionToDict(row: any): Record<string, unknown> {
  return {
    id: row.id,
    item_id: row.itemId,
    version: row.version,
    blob_ref: row.blobRef,
    sha256: row.sha256,
    size: row.size,
    published_by: row.publishedBy,
    review_status: row.reviewStatus,
    submitted_at: row.submittedAt,
    reviewed_at: row.reviewedAt,
    reviewed_by: row.reviewedBy || '',
    review_reason: row.reviewReason || '',
    created_at: row.createdAt,
  }
}

function managedItemToDict(item: any): Record<string, unknown> {
  return {
    ...catalogItemToDict(item),
    versions: catalogService().listVersions(item.id).map(catalogVersionToDict),
  }
}

/** Merge the frozen card snapshot from metadata_json under authoritative DB columns. */
function cardView(item: any): Record<string, unknown> {
  let card: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(item.metadataJson || '{}')
    if (parsed && typeof parsed === 'object') card = parsed as Record<string, unknown>
  } catch { /* metadata snapshot is optional */ }
  return { ...card, ...catalogItemToDict(item) }
}

function catalogService(): CatalogService {
  return new CatalogService(getDatabase())
}

function canManageItem(item: any, user: any, organizationId: string): boolean {
  return catalogService().canManageItem(item, user, organizationId)
}

function visibleItems(kind: 'skill' | 'mcp', organizationId: string): any[] {
  return catalogService().visibleItems(kind, organizationId)
}

function findVisibleItem(kind: 'skill' | 'mcp', id: string, organizationId: string): any | null {
  return catalogService().findVisibleItem(kind, id, organizationId)
}

function serviceErrorResponse(c: any, error: unknown): Response {
  if (error instanceof CatalogServiceError) {
    return c.json({ detail: error.message, ...error.details }, error.status)
  }
  if (error instanceof CatalogRuntimeError) {
    return c.json({ detail: error.message }, 409)
  }
  throw error
}

// ---------------------------------------------------------------------------
// Pagination helper
// ---------------------------------------------------------------------------

function paginate(items: any[], cursor?: string | null, limit: number = 20): { items: any[]; next_cursor: string | null } {
  const lim = Math.min(limit, 100)
  let startIdx = 0
  if (cursor) {
    const cursorIdx = items.findIndex((item) => item.id === cursor)
    if (cursorIdx >= 0) startIdx = cursorIdx + 1
  }
  const page = items.slice(startIdx, startIdx + lim)
  const nextCursor = startIdx + lim < items.length ? page[page.length - 1]?.id ?? null : null
  return { items: page, next_cursor: nextCursor }
}

async function listCards(kind: 'skill' | 'mcp', organizationId: string, q: string, cursor: string | undefined, limit: number) {
  let items = visibleItems(kind, organizationId).map(cardView)
  if (q) {
    items = items.filter(
      (card) =>
        String(card.name || '').toLowerCase().includes(q) ||
        String(card.description || '').toLowerCase().includes(q) ||
        (Array.isArray(card.tags) && (card.tags as string[]).some((t) => String(t).toLowerCase().includes(q))),
    )
  }
  items.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))
  return paginate(items, cursor, limit)
}

// ---------------------------------------------------------------------------
// GET /status
// ---------------------------------------------------------------------------

router.get('/status', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)

  return c.json({
    configured: true,
    skills: visibleItems('skill', organizationId).length,
    mcps: visibleItems('mcp', organizationId).length,
  })
})

// ---------------------------------------------------------------------------
// GET /skills — list
// ---------------------------------------------------------------------------

router.get('/skills', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  return c.json(await listCards('skill', organizationId, c.req.query('q')?.toLowerCase() || '', c.req.query('cursor'), parseInt(c.req.query('limit') || '20', 10)))
})

// ---------------------------------------------------------------------------
// GET /skills/:id — get
// ---------------------------------------------------------------------------

router.get('/skills/:id', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const item = findVisibleItem('skill', c.req.param('id'), organizationId)
  if (!item) return c.json({ detail: `技能 ${c.req.param('id')} 不存在。` }, 404)
  return c.json(cardView(item))
})

// ---------------------------------------------------------------------------
// GET /skills/:id/download — content-addressed archive of an immutable version
// ---------------------------------------------------------------------------

router.get('/skills/:id/download', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const item = findVisibleItem('skill', c.req.param('id'), organizationId)
  if (!item) return c.json({ detail: `技能 ${c.req.param('id')} 不存在。` }, 404)

  const requestedVersion = String(c.req.query('version') || '').trim() || String(item.version || '1.0.0')
  const versionRow = getDatabase().select().from(catalogVersions).where(and(
    eq(catalogVersions.itemId, item.id),
    eq(catalogVersions.version, requestedVersion),
  )).get()
  if (!versionRow) return c.json({ detail: `技能 ${item.id} 的版本 ${requestedVersion} 不存在。` }, 404)
  if (versionRow.reviewStatus !== 'approved') return c.json({ detail: `技能 ${item.id} 的版本 ${requestedVersion} 尚未通过审核。` }, 404)

  const data = versionRow.blobRef ? await getBlobBackend().get(versionRow.blobRef) : null
  if (!data) return c.json({ detail: `技能 ${item.id} 版本 ${requestedVersion} 的归档缺失。` }, 404)

  const archiveName = `${item.id}-${requestedVersion}.zip`
  return new Response(new Uint8Array(data), {
    headers: {
      'Content-Type': 'application/zip',
      // HTTP 头只允许 latin1；中文 id 通过 RFC 5987 的 filename* 传递。
      'Content-Disposition': `attachment; filename="${archiveName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(archiveName)}`,
      'X-SynBeat-Sha256': versionRow.sha256,
    },
  })
})

// ---------------------------------------------------------------------------
// GET /mcps — list
// ---------------------------------------------------------------------------

router.get('/mcps', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  return c.json(await listCards('mcp', organizationId, c.req.query('q')?.toLowerCase() || '', c.req.query('cursor'), parseInt(c.req.query('limit') || '20', 10)))
})

// Exact approved runtime projection used by remote Workers. It deliberately
// excludes config templates and credential-bearing headers.
router.get('/mcps/:id/runtime', (c) => {
  const user = requireUser(c)
  try {
    const mcp = materializeCatalogMcpVersion({
      organizationId: organizationIdForUser(user),
      itemId: c.req.param('id'),
      version: c.req.query('version'),
    })
    return mcp ? c.json(mcp) : c.json({ detail: 'Catalog item is not an MCP.' }, 404)
  } catch (error) {
    return c.json({ detail: error instanceof Error ? error.message : 'MCP runtime projection failed.' }, 409)
  }
})

// ---------------------------------------------------------------------------
// GET /mcps/:id — get
// ---------------------------------------------------------------------------

router.get('/mcps/:id', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const item = findVisibleItem('mcp', c.req.param('id'), organizationId)
  if (!item) return c.json({ detail: `MCP ${c.req.param('id')} 不存在。` }, 404)
  return c.json(cardView(item))
})

// ---------------------------------------------------------------------------
// Catalog metadata / review / workspace installs
// ---------------------------------------------------------------------------

router.get('/items', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const rows = catalogService().listItems(organizationId)
  return c.json({ items: rows.map(catalogItemToDict) })
})

router.get('/me/items', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  try {
    return c.json({ items: catalogService().listManagedItems({ organizationId, actor: user, mine: true }).map(managedItemToDict) })
  } catch (error) {
    return serviceErrorResponse(c, error)
  }
})

router.get('/admin/items', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  try {
    let rows = catalogService().listManagedItems({ organizationId, actor: user })
    const status = String(c.req.query('status') || '').trim()
    if (status) rows = rows.filter((item) => item.lifecycleStatus === status || catalogService().listVersions(item.id).some((version) => version.reviewStatus === status))
    return c.json({ items: rows.map(managedItemToDict) })
  } catch (error) {
    return serviceErrorResponse(c, error)
  }
})

router.get('/items/:id/versions', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const item = getDatabase().select().from(catalogItems).where(eq(catalogItems.id, c.req.param('id'))).get()
  if (!item || (item.scope !== 'public' && item.organizationId !== organizationId)) {
    return c.json({ detail: 'Catalog 资源不存在。' }, 404)
  }
  const canSeeAll = canManageItem(item, user, organizationId)
  const rows = getDatabase().select().from(catalogVersions).where(eq(catalogVersions.itemId, item.id)).all()
    .filter((row) => canSeeAll || row.reviewStatus === 'approved')
  return c.json({
    items: rows.map(catalogVersionToDict),
  })
})

router.post('/versions/:id/review', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const body = await c.req.json<{ status?: string; reason?: string }>()
  if (body.status !== 'approved' && body.status !== 'rejected') return c.json({ detail: '审核状态必须是 approved 或 rejected。' }, 422)
  try {
    const item = catalogService().reviewVersion({
      organizationId, versionId: c.req.param('id'), status: body.status, reason: body.reason, actor: user,
    })
    return c.json(managedItemToDict(item))
  } catch (error) {
    return serviceErrorResponse(c, error)
  }
})

router.post('/items/:id/unlist', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  try {
    return c.json(managedItemToDict(catalogService().setLifecycle({
      organizationId, itemId: c.req.param('id'), status: 'unlisted', actor: user,
    })))
  } catch (error) { return serviceErrorResponse(c, error) }
})

router.post('/items/:id/restore', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  try {
    return c.json(managedItemToDict(catalogService().setLifecycle({
      organizationId, itemId: c.req.param('id'), status: 'active', actor: user,
    })))
  } catch (error) { return serviceErrorResponse(c, error) }
})

router.post('/admin/items/:id/suspend', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const body: { reason?: string } = await c.req.json<{ reason?: string }>().catch(() => ({}))
  try {
    return c.json(managedItemToDict(catalogService().setLifecycle({
      organizationId, itemId: c.req.param('id'), status: 'suspended', reason: body.reason, actor: user, adminAction: true,
    })))
  } catch (error) { return serviceErrorResponse(c, error) }
})

router.post('/admin/items/:id/restore', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  try {
    return c.json(managedItemToDict(catalogService().setLifecycle({
      organizationId, itemId: c.req.param('id'), status: 'active', actor: user, adminAction: true,
    })))
  } catch (error) { return serviceErrorResponse(c, error) }
})

router.post('/items/:id/review', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const body = await c.req.json<{ status: string }>()
  const allowed = new Set(['approved', 'rejected', 'revoked'])
  if (!allowed.has(body.status)) return c.json({ detail: '无效的审核状态。' }, 422)

  try {
    if (body.status === 'revoked') {
      return c.json(catalogItemToDict(catalogService().setLifecycle({
        organizationId, itemId: c.req.param('id'), status: 'suspended', actor: user, adminAction: true,
      })))
    }
    return c.json(catalogItemToDict(catalogService().reviewItem({
      organizationId,
      itemId: c.req.param('id'),
      status: body.status as any,
      actor: user,
    })))
  } catch (error) {
    return serviceErrorResponse(c, error)
  }
})

router.get('/installs', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const rows = catalogService().listInstalls(organizationId)
  return c.json({ items: rows.map((install) => ({
    ...install,
    runtimeReady: install.enabled && isCatalogSkillVersionMaterialized({
      organizationId,
      itemId: install.itemId,
      version: install.version,
    }),
  })) })
})

router.post('/items/:id/install', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const body = await c.req.json<{ room_id?: string; workspace_id?: string; version?: string }>()
  const roomId = String(body.room_id || '').trim()
  const room = roomId ? getDatabase().select().from(teamRooms).where(and(eq(teamRooms.id, roomId), eq(teamRooms.organizationId, organizationId), eq(teamRooms.status, 'active'))).get() : null
  if (roomId && !room) return c.json({ detail: '群聊不存在或已归档。' }, 404)
  if (room) requireRoomPermission(user, room.id, 'manage')
  const workspaceId = String(room?.workspaceId || body.workspace_id || '').trim()
  if (!workspaceId) return c.json({ detail: 'room_id 或 workspace_id 不能为空。' }, 422)
  if (room && body.workspace_id && body.workspace_id !== room.workspaceId) return c.json({ detail: '群聊与 Workspace 不匹配。' }, 409)

  const db = getDatabase()
  const workspace = db.select().from(workspaces).where(and(eq(workspaces.id, workspaceId), eq(workspaces.organizationId, organizationId))).get()
  if (!workspace || workspace.status !== 'active') return c.json({ detail: 'Workspace 不存在或已归档。' }, 404)
  requireWorkspacePermission(user, workspaceId, 'manage')
  try {
    // Installation is real package materialization, not only a database flag.
    // The immutable archive must be readable, integrity-checked and safely
    // unpacked before the Workspace install is reported as successful.
    await materializeCatalogSkillVersion({
      organizationId,
      itemId: c.req.param('id'),
      version: body.version,
    })
    const install = catalogService().installItem({
      organizationId,
      workspaceId,
      itemId: c.req.param('id'),
      version: body.version,
      actor: user,
    })
    return c.json(install, 201)
  } catch (error) {
    return serviceErrorResponse(c, error)
  }
})

router.delete('/items/:id/install', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const body = await c.req.json<{ room_id?: string; workspace_id?: string }>()
  const roomId = String(body.room_id || '').trim()
  const room = roomId ? getDatabase().select().from(teamRooms).where(and(eq(teamRooms.id, roomId), eq(teamRooms.organizationId, organizationId))).get() : null
  if (roomId && !room) return c.json({ detail: '群聊不存在。' }, 404)
  if (room) requireRoomPermission(user, room.id, 'manage')
  const workspaceId = String(room?.workspaceId || body.workspace_id || '').trim()
  if (!workspaceId) return c.json({ detail: 'room_id 或 workspace_id 不能为空。' }, 422)
  if (room && body.workspace_id && body.workspace_id !== room.workspaceId) return c.json({ detail: '群聊与 Workspace 不匹配。' }, 409)
  const db = getDatabase()
  const workspace = db.select().from(workspaces).where(and(eq(workspaces.id, workspaceId), eq(workspaces.organizationId, organizationId))).get()
  if (!workspace) return c.json({ detail: 'Workspace 不存在。' }, 404)
  requireWorkspacePermission(user, workspaceId, 'manage')
  try {
    return c.json(catalogService().uninstallItem({
      organizationId,
      workspaceId,
      itemId: c.req.param('id'),
      actor: user,
    }))
  } catch (error) {
    return serviceErrorResponse(c, error)
  }
})

// ---------------------------------------------------------------------------
// Skill package assembly (in-memory, cross-platform)
// ---------------------------------------------------------------------------

function parseSkillFrontMatter(skillMd: string): Record<string, string> {
  const data: Record<string, string> = {}
  const match = skillMd.match(/^---\n([\s\S]*?)\n---/)
  if (!match) return data
  for (const line of match[1].split('\n')) {
    const colonIdx = line.indexOf(':')
    if (colonIdx > 0) data[line.slice(0, colonIdx).trim()] = line.slice(colonIdx + 1).trim()
  }
  return data
}

/** Drop a single redundant wrapper directory until SKILL.md sits at the root. */
function unwrapSingleRootDir(entries: Map<string, Buffer>): void {
  while (!entries.has('SKILL.md')) {
    const roots = new Set([...entries.keys()].map((key) => key.split('/')[0]))
    if (roots.size !== 1) return
    const root = [...roots][0]
    // The common root must be a directory prefix, not a lone file.
    if (![...entries.keys()].some((key) => key.startsWith(`${root}/`) && key.length > root.length + 1)) return
    const stripped = new Map<string, Buffer>()
    for (const [key, value] of entries) stripped.set(key.slice(root.length + 1), value)
    entries.clear()
    for (const [key, value] of stripped) entries.set(key, value)
  }
}

// ---------------------------------------------------------------------------
// POST /skills/publish — creates a new immutable version
// ---------------------------------------------------------------------------

router.post('/skills/publish', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()

  const formData = await c.req.formData()
  const mode = formData.get('mode') as string
  const manifest = formData.get('manifest') as string | null
  const archive = formData.get('archive') as File | null
  const files = formData.getAll('files') as File[]

  if (mode !== 'folder' && mode !== 'zip') {
    return c.json({ detail: "mode 必须是 'folder' 或 'zip'。" }, 400)
  }

  const entries = new Map<string, Buffer>()
  let total = 0

  if (mode === 'zip') {
    if (!archive) return c.json({ detail: 'zip 模式需要一个 archive 文件。' }, 400)
    const data = Buffer.from(await archive.arrayBuffer())
    if (data.length === 0) return c.json({ detail: '空 zip。' }, 400)
    if (data.length > MAX_TOTAL_BYTES) return c.json({ detail: 'zip 超过大小上限。' }, 413)

    let unzipped: Record<string, Uint8Array>
    try {
      unzipped = unzipSync(new Uint8Array(data))
    } catch {
      return c.json({ detail: '无效的 zip 文件。' }, 400)
    }
    for (const [rawPath, content] of Object.entries(unzipped)) {
      if (rawPath.endsWith('/')) continue
      const rel = validateRelPath(rawPath.replace(/\/$/, ''))
      if (content.length > MAX_FILE_BYTES) return c.json({ detail: '文件超过单文件上限。' }, 413)
      total += content.length
      if (total > MAX_TOTAL_BYTES) return c.json({ detail: '技能包超过大小上限。' }, 413)
      entries.set(rel, Buffer.from(content))
    }
  } else {
    if (!manifest || files.length === 0) {
      return c.json({ detail: 'folder 模式需要 manifest 与文件列表。' }, 400)
    }
    if (files.length > MAX_PART_COUNT) {
      return c.json({ detail: `文件数超过 ${MAX_PART_COUNT}。` }, 413)
    }

    let parsed: any
    try {
      parsed = JSON.parse(manifest)
    } catch {
      return c.json({ detail: 'manifest 格式错误。' }, 400)
    }
    const manifestEntries = parsed.files
    if (!Array.isArray(manifestEntries)) {
      return c.json({ detail: 'manifest 格式错误。' }, 400)
    }
    if (manifestEntries.length !== files.length) {
      return c.json({ detail: 'manifest 与文件数量不一致。' }, 400)
    }

    for (let i = 0; i < manifestEntries.length; i++) {
      const rel = validateRelPath(String(manifestEntries[i].path))
      const data = Buffer.from(await files[i].arrayBuffer())
      if (data.length > MAX_FILE_BYTES) return c.json({ detail: `${rel} 超过单文件上限。` }, 413)
      total += data.length
      if (total > MAX_TOTAL_BYTES) return c.json({ detail: '技能包超过大小上限。' }, 413)
      entries.set(rel, data)
    }
  }

  if (entries.size === 0) return c.json({ detail: '技能包为空。' }, 400)
  unwrapSingleRootDir(entries)

  const skillMdBuffer = entries.get('SKILL.md')
  if (!skillMdBuffer) return c.json({ detail: 'SKILL.md 不存在。' }, 422)
  const skillMd = skillMdBuffer.toString('utf-8')
  const cardData = parseSkillFrontMatter(skillMd)

  const id = String(cardData.id || nanoidId()).trim()
  const version = String(cardData.version || '1.0.0').trim()
  if (!id || !version) return c.json({ detail: 'SKILL.md 缺少 id 或 version。' }, 422)
  // Agent Skills 标准要求 description；缺失的技能会被运行时静默丢弃，导致运行报
  // “未被 Pi Runtime 加载”，在发布时就给出明确错误。
  if (!String(cardData.description || '').trim()) {
    return c.json({ detail: 'SKILL.md 缺少 description，运行时将无法加载该技能。' }, 422)
  }

  const existing = db.select().from(catalogItems).where(eq(catalogItems.id, id)).get()
  if (existing && !canManageItem(existing, user, organizationId)) {
    return c.json({ detail: `技能 ${id} 已被 ${existing.publishedBy || '他人'} 发布。` }, 409)
  }
  if (db.select({ id: catalogVersions.id }).from(catalogVersions).where(and(eq(catalogVersions.itemId, id), eq(catalogVersions.version, version))).get()) {
    return c.json({ detail: `版本 ${id}@${version} 已发布，Catalog 版本不可变；请升级版本号后重新发布。` }, 409)
  }

  const zipData = Buffer.from(zipSync(Object.fromEntries([...entries].map(([path, data]) => [path, new Uint8Array(data)]))))
  const stored = await getBlobBackend().put('catalog', `${id}-${version}.zip`, zipData)

  const card = {
    id,
    name: cardData.name || id,
    description: cardData.description || '',
    version,
    author: user.username,
    tags: cardData.tags ? cardData.tags.split(',').map((t: string) => t.trim()) : [],
    readme: skillMd,
    capabilities: cardData.capabilities ? cardData.capabilities.split(',').map((s: string) => s.trim()) : [],
    dependencies: normalizeCatalogDependencies(cardData.dependencies),
    organization_id: organizationId,
  }

  let publication: { versionId: string; reviewStatus: string }
  try {
    publication = catalogService().publishVersion({
      organizationId,
      kind: 'skill',
      itemId: id,
      name: String(card.name),
      description: card.description,
      version,
      dependencies: card.dependencies,
      capabilities: card.capabilities,
      blob: stored,
      metadata: card,
      actor: user,
    })
  } catch (error) {
    return serviceErrorResponse(c, error)
  }

  return c.json({ ...card, version_id: publication.versionId, review_status: publication.reviewStatus }, 201)
})

// ---------------------------------------------------------------------------
// POST /mcps/publish — creates a new immutable version
// ---------------------------------------------------------------------------

router.post('/mcps/publish', async (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const db = getDatabase()

  const body = await c.req.json<{
    id: string
    name: string
    description?: string
    readme?: string
    version?: string
    tags?: string[]
    icon_url?: string
    url?: string
    config_template?: Record<string, unknown>
    inputs_schema?: Record<string, unknown>
    dependencies?: Array<{ id: string; version?: string } | string>
  }>()

  if (!body.id || !body.name) {
    return c.json({ detail: 'id and name are required' }, 422)
  }
  const serviceUrl = String(body.url || '').trim()
  try {
    const parsed = new URL(serviceUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol')
    if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('embedded credential or parameter')
  } catch {
    return c.json({ detail: 'MCP 服务地址必须是有效的 http(s) URL。' }, 422)
  }
  const version = String(body.version || '1.0.0').trim()
  if (!version) return c.json({ detail: 'version is required' }, 422)

  const existing = db.select().from(catalogItems).where(eq(catalogItems.id, body.id)).get()
  if (existing && !canManageItem(existing, user, organizationId)) {
    return c.json({ detail: `MCP ${body.id} 已被 ${existing.publishedBy || '他人'} 发布。` }, 409)
  }
  if (db.select({ id: catalogVersions.id }).from(catalogVersions).where(and(eq(catalogVersions.itemId, body.id), eq(catalogVersions.version, version))).get()) {
    return c.json({ detail: `版本 ${body.id}@${version} 已发布，Catalog 版本不可变；请升级版本号后重新发布。` }, 409)
  }

  const card: Record<string, unknown> = {
    id: body.id,
    name: body.name,
    description: body.description || '',
    readme: body.readme || '',
    version,
    tags: body.tags || [],
    icon_url: body.icon_url || '',
    url: serviceUrl,
    config_template: body.config_template || {},
    inputs_schema: body.inputs_schema || {},
    dependencies: normalizeCatalogDependencies(body.dependencies),
    author: user.username,
    organization_id: organizationId,
  }

  let publication: { versionId: string; reviewStatus: string }
  try {
    publication = catalogService().publishVersion({
      organizationId,
      kind: 'mcp',
      itemId: body.id,
      name: String(card.name),
      description: String(card.description),
      version,
      dependencies: card.dependencies,
      metadata: card,
      actor: user,
    })
  } catch (error) {
    return serviceErrorResponse(c, error)
  }

  return c.json({ ...card, version_id: publication.versionId, review_status: publication.reviewStatus }, 201)
})

// ---------------------------------------------------------------------------
// DELETE /skills/:id — remove a skill and its immutable versions
// ---------------------------------------------------------------------------

router.delete('/skills/:id', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const skillId = c.req.param('id')
  const db = getDatabase()
  const item = db.select().from(catalogItems).where(eq(catalogItems.id, skillId)).get()
  if (!item || item.kind !== 'skill' || (item.scope !== 'public' && item.organizationId !== organizationId)) {
    return c.json({ detail: `Skill ${skillId} not found` }, 404)
  }
  if (!canManageItem(item, user, organizationId)) return c.json({ detail: '无权删除此 Catalog 资源。' }, 403)
  try {
    catalogService().deleteItem({ organizationId, itemId: skillId, kind: 'skill', actor: user })
  } catch (error) {
    return serviceErrorResponse(c, error)
  }
  return c.json({ deleted: skillId })
})

// ---------------------------------------------------------------------------
// DELETE /mcps/:id — remove an MCP and its immutable versions
// ---------------------------------------------------------------------------

router.delete('/mcps/:id', (c) => {
  const user = requireUser(c)
  const organizationId = organizationIdForUser(user)
  const mcpId = c.req.param('id')
  const db = getDatabase()
  const item = db.select().from(catalogItems).where(eq(catalogItems.id, mcpId)).get()
  if (!item || item.kind !== 'mcp' || (item.scope !== 'public' && item.organizationId !== organizationId)) {
    return c.json({ detail: `MCP ${mcpId} not found` }, 404)
  }
  if (!canManageItem(item, user, organizationId)) return c.json({ detail: '无权删除此 Catalog 资源。' }, 403)
  try {
    catalogService().deleteItem({ organizationId, itemId: mcpId, kind: 'mcp', actor: user })
  } catch (error) {
    return serviceErrorResponse(c, error)
  }
  return c.json({ deleted: mcpId })
})

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function nanoidId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16)
}

export default router
