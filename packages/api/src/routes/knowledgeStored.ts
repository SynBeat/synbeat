import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { AuthUserRow, IdentityStore } from '@synbeat/core'
import type { PostgresKnowledgeStore, TenantScope } from '@synbeat/core/postgres'
import type { BlobBackend } from '../storage/blobStore.js'
import { requireAuth } from './auth.js'

export interface KnowledgeStorage {
  repository(scope: TenantScope): PostgresKnowledgeStore
  blobs: BlobBackend
}
const maxUploadBytes = 20 * 1024 * 1024

/** Shared HTTP contract for the migrated metadata store; no filesystem paths. */
export function createStoredKnowledgeRoutes(identity: IdentityStore, storage: KnowledgeStorage) {
  const router = new Hono()
  router.use('*', requireAuth(identity))
  router.use('*', bodyLimit({ maxSize: maxUploadBytes + 64 * 1024, onError: c => c.json({ detail: '文件不能超过 20 MiB。' }, 413) }))
  const repository = (user: AuthUserRow) => storage.repository({ userId: user.id, organizationId: (user as any).__membership.organizationId })
  const page = (value: string | undefined, fallback: number) => value === undefined ? fallback : /^\d+$/.test(value) ? Number(value) : NaN
  const validPage = (limit: number, offset: number) => Number.isInteger(limit) && limit > 0 && limit <= 200 && Number.isSafeInteger(offset) && offset >= 0
  // Internal CAS refs and host paths are not public resource identifiers.
  const document = ({ blob_ref: _ref, ...row }: Awaited<ReturnType<PostgresKnowledgeStore['addDocument']>>) => row
  router.get('/', async c => {
    const limit = page(c.req.query('limit'),100), offset = page(c.req.query('offset'),0)
    if (!validPage(limit,offset)) return c.json({ detail: '分页参数无效。' }, 422)
    return c.json({ items: await repository(c.get('user')).list(limit,offset) })
  })
  router.post('/', async c => {
    const body = await c.req.json()
    if (!body || typeof body.name !== 'string' || !body.name.trim() || body.name.length > 256 || body.description !== undefined && (typeof body.description !== 'string' || body.description.length > 20_000)) return c.json({ detail: '知识库名称或说明无效。' }, 422)
    return c.json(await repository(c.get('user')).create(body.name,body.description), 201)
  })
  router.delete('/:id', async c => {
    await repository(c.get('user')).remove(c.req.param('id'))
    return c.json({ deleted: c.req.param('id') })
  })
  router.get('/:id/documents', async c => {
    const limit = page(c.req.query('limit'),100), offset = page(c.req.query('offset'),0)
    if (!validPage(limit,offset)) return c.json({ detail: '分页参数无效。' }, 422)
    return c.json({ items: (await repository(c.get('user')).documents(c.req.param('id'),limit,offset)).map(document) })
  })
  router.post('/:id/documents', async c => {
    const repo = repository(c.get('user')), id = c.req.param('id')
    // Check ownership before consuming/publishing bytes; publication rechecks
    // membership and locks the parent in the metadata transaction.
    await repo.documents(id,1)
    const form = await c.req.formData(), file = form.get('file')
    if (!(file instanceof File) || !file.name || file.name.length > 512 || /[\x00-\x1f\\/]/.test(file.name)) return c.json({ detail: '请选择有效文件。' }, 422)
    if (file.size > maxUploadBytes) return c.json({ detail: '文件不能超过 20 MiB。' }, 413)
    // Use a fixed extension for private bytes; untrusted names never become paths.
    const blob = await storage.blobs.put('knowledge','document.bin',Buffer.from(await file.arrayBuffer()))
    const row = await repo.addDocument(id,{ name: file.name, blobRef: blob.ref, type: file.type, size: file.size })
    return c.json(document(row), 201)
  })
  router.delete('/:id/documents/:docId', async c => {
    await repository(c.get('user')).removeDocument(c.req.param('id'),c.req.param('docId'))
    return c.json({ deleted: c.req.param('docId') })
  })
  router.get('/:id/documents/:docId/download', async c => {
    const repo = repository(c.get('user')), id = c.req.param('id'), docId = c.req.param('docId')
    const row = await repo.document(id,docId)
    const bytes = await storage.blobs.get(row.blob_ref)
    if (!bytes) return c.json({ detail: '文件不存在。' }, 404)
    // Object storage may be slow: recheck authorization/deletion after reading.
    await repo.document(id,docId)
    return new Response(new Uint8Array(bytes), { headers: {
      'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store',
      'Content-Disposition': `attachment; filename="download.bin"; filename*=UTF-8''${encodeURIComponent(row.file_name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16))}`,
    } })
  })
  return router
}
