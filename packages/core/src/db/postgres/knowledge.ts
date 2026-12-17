import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { PostgresDatabase, type TenantScope } from './client.js'

export interface KnowledgeBaseRecord {
  id: string; organization_id: string; user_id: number; name: string; description: string; created_at: string; document_count: number
}
export interface KnowledgeDocumentRecord {
  id: string; organization_id: string; kb_id: string; file_name: string; blob_ref: string; file_type: string;
  file_size: number; status: 'pending' | 'indexed' | 'failed'; created_at: string
}
export class KnowledgeNotFoundError extends Error {
  readonly statusCode = 404
  constructor() { super('Knowledge resource not found.'); this.name = 'KnowledgeNotFoundError' }
}
type BaseRow = Omit<KnowledgeBaseRecord,'created_at' | 'document_count'> & { created_at: Date; document_count?: number }
type DocumentRow = Omit<KnowledgeDocumentRecord,'created_at' | 'file_size'> & { created_at: Date; file_size: string }
const baseRecord = (row: BaseRow): KnowledgeBaseRecord => ({ ...row, created_at: row.created_at.toISOString(), document_count: Number(row.document_count ?? 0) })
const documentRecord = (row: DocumentRow): KnowledgeDocumentRecord => ({ ...row, created_at: row.created_at.toISOString(), file_size: Number(row.file_size) })

/** Files remain in immutable blob storage; metadata contains no host paths. */
export class PostgresKnowledgeStore {
  private readonly scope: TenantScope
  constructor(private readonly database: PostgresDatabase, scope: TenantScope) { this.scope = Object.freeze({ ...scope }) }

  async create(name: string, description = ''): Promise<KnowledgeBaseRecord> {
    if (!name.trim() || name.length > 256 || description.length > 20_000) throw new Error('Invalid knowledge base name or description.')
    return this.database.withScope(this.scope, async client => {
      const result = await client.query<BaseRow>(`INSERT INTO public.knowledge_bases(id,organization_id,user_id,name,description)
        VALUES ($1,$2,$3,$4,$5) RETURNING *`, [randomUUID(),this.scope.organizationId,this.scope.userId,name.trim(),description])
      return baseRecord(result.rows[0])
    })
  }

  async list(limit = 100, offset = 0): Promise<KnowledgeBaseRecord[]> {
    this.validatePage(limit,offset)
    return this.database.withScope(this.scope, async client => {
      const result = await client.query<BaseRow>(`SELECT k.*,(SELECT count(*) FROM public.knowledge_documents d
        WHERE d.organization_id=k.organization_id AND d.kb_id=k.id) AS document_count
        FROM public.knowledge_bases k WHERE k.organization_id=$1 AND k.user_id=$2
        ORDER BY k.created_at DESC,k.id LIMIT $3 OFFSET $4`, [this.scope.organizationId,this.scope.userId,limit,offset])
      return result.rows.map(baseRecord)
    })
  }

  async remove(id: string): Promise<void> {
    return this.database.withScope(this.scope, async client => {
      const result = await client.query('DELETE FROM public.knowledge_bases WHERE id=$1 AND organization_id=$2 AND user_id=$3 RETURNING id',
        [id,this.scope.organizationId,this.scope.userId])
      if (!result.rowCount) throw new KnowledgeNotFoundError()
      // Do not unlink shared CAS bytes: other documents can refer to them.
    })
  }

  async addDocument(kbId: string, file: { name: string; blobRef: string; type?: string; size: number }): Promise<KnowledgeDocumentRecord> {
    if (!file.name || file.name.length > 512 || /[\x00-\x1f\\/]/.test(file.name)
      || !/^[a-z][a-z0-9_-]*\/[a-f0-9]{24,64}\.[a-zA-Z0-9_-]+$/.test(file.blobRef)
      || !Number.isSafeInteger(file.size) || file.size < 0 || (file.type?.length ?? 0) > 256) throw new Error('Invalid document metadata.')
    return this.database.withScope(this.scope, async client => {
      // Share-lock the parent until publication commits. A simultaneous delete
      // either waits for this insert or makes this operation return not-found.
      await this.requireBase(client,kbId,true)
      const result = await client.query<DocumentRow>(`INSERT INTO public.knowledge_documents
        (id,organization_id,kb_id,file_name,blob_ref,file_type,file_size) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [randomUUID(),this.scope.organizationId,kbId,file.name,file.blobRef,file.type || '',file.size])
      // Uploading bytes does not mean an index has been built.
      return documentRecord(result.rows[0])
    })
  }

  async documents(kbId: string, limit = 100, offset = 0): Promise<KnowledgeDocumentRecord[]> {
    this.validatePage(limit,offset)
    return this.database.withScope(this.scope, async client => {
      await this.requireBase(client,kbId)
      const result = await client.query<DocumentRow>(`SELECT * FROM public.knowledge_documents WHERE organization_id=$1 AND kb_id=$2
        ORDER BY created_at DESC,id LIMIT $3 OFFSET $4`, [this.scope.organizationId,kbId,limit,offset])
      return result.rows.map(documentRecord)
    })
  }

  async document(kbId: string, id: string): Promise<KnowledgeDocumentRecord> {
    return this.database.withScope(this.scope, async client => {
      const result = await client.query<DocumentRow>('SELECT * FROM public.knowledge_documents WHERE organization_id=$1 AND kb_id=$2 AND id=$3',
        [this.scope.organizationId,kbId,id])
      if (!result.rowCount) throw new KnowledgeNotFoundError()
      return documentRecord(result.rows[0])
    })
  }

  async removeDocument(kbId: string, id: string): Promise<void> {
    return this.database.withScope(this.scope, async client => {
      const result = await client.query('DELETE FROM public.knowledge_documents WHERE organization_id=$1 AND kb_id=$2 AND id=$3 RETURNING id',
        [this.scope.organizationId,kbId,id])
      if (!result.rowCount) throw new KnowledgeNotFoundError()
    })
  }

  private async requireBase(client: PoolClient, id: string, lock = false): Promise<void> {
    const result = await client.query(`SELECT id FROM public.knowledge_bases WHERE organization_id=$1 AND user_id=$2 AND id=$3${lock ? ' FOR KEY SHARE' : ''}`,
      [this.scope.organizationId,this.scope.userId,id])
    if (!result.rowCount) throw new KnowledgeNotFoundError()
  }
  private validatePage(limit: number, offset: number) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid pagination.')
  }
}
