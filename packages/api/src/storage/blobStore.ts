import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, mkdirSync } from 'node:fs'
import { mkdir, readFile, writeFile, link, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hubDataSubdir } from '../config.js'

export interface StoredBlob {
  ref: string
  /** Local filesystem path for the local backend; the ref itself otherwise. */
  path: string
  size: number
  sha256: string
  kind: string
}

/**
 * Content-addressed blob storage seam. Refs are `kind/<sha256-prefix>.<ext>`
 * so every backend addresses the same immutable bytes; swapping local disk
 * for S3-compatible object storage is a configuration change.
 */
export interface BlobBackend {
  readonly name: 'local' | 's3'
  put(kind: string, filename: string, data: Buffer): Promise<StoredBlob>
  get(ref: string, maxBytes?: number): Promise<Buffer | null>
  /** Only isolated, expiring transfer objects may be removed through this API. */
  removeTransfer?(ref:string):Promise<void>
}

function computeSha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function assertTransferRef(ref:string){
  if(!/^device-transfer\/[a-f0-9-]{36}\/(input|result)\/[a-f0-9]{24}\.bin$/.test(ref))throw new Error('Invalid temporary transfer reference.')
}

function fileExtension(filename: string): string {
  const baseName = filename.split(/[\\/]/).pop() || 'blob.bin'
  return baseName.includes('.') ? baseName.split('.').pop()! : 'bin'
}

/** Reject absolute paths and traversal before a ref reaches any backend. */
export function normalizeBlobRef(ref: string): string | null {
  const normalized = (ref || '').replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null
  const parts = normalized.split('/').filter((p) => p && p !== '.')
  if (parts.length === 0 || parts.some((p) => p === '..')) return null
  return parts.join('/')
}

class LocalBlobBackend implements BlobBackend {
  readonly name = 'local' as const
  async removeTransfer(ref:string){
    assertTransferRef(ref)
    try{await unlink(join(this.root(),ref))}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  }

  private root(): string {
    // Explicit env wins; HUB_DATA_DIR/blobs for deployments; module-relative
    // repo default only for unchecked-out development. Never the bare cwd.
    const configured = process.env.HUB_STORAGE_DIR || process.env.SYNBEAT_STORAGE_DIR
    const root = configured
      ? resolve(process.cwd(), configured)
      : hubDataSubdir('blobs') ?? fileURLToPath(new URL('../../../../data/blobs', import.meta.url))
    mkdirSync(root, { recursive: true })
    return root
  }

  async put(kind: string, filename: string, data: Buffer): Promise<StoredBlob> {
    const sha256 = computeSha256(data)
    const ref = `${kind}/${sha256.slice(0, 24)}.${fileExtension(filename)}`
    const storageRoot = this.root()
    const filePath = join(storageRoot, ref)
    await mkdir(join(storageRoot, kind), { recursive: true })
    // Publish only complete bytes: concurrent readers must never see a truncated blob.
    const temporary = `${filePath}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, data, { flag: 'wx' })
      try {
        // Exclusive atomic publication keeps an existing immutable blob intact,
        // including on Windows while concurrent readers hold the target open.
        await link(temporary, filePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (computeSha256(await readFile(filePath)) !== sha256) throw new Error('Existing blob does not match its content address.')
      }
    } finally { await unlink(temporary).catch(() => undefined) }
    return { ref, path: filePath, size: data.length, sha256, kind }
  }

  async get(ref: string, maxBytes?: number): Promise<Buffer | null> {
    if(maxBytes!==undefined&&(!Number.isSafeInteger(maxBytes)||maxBytes<1))throw new Error('Invalid blob read limit.')
    const safe = normalizeBlobRef(ref)
    if (!safe) return null
    const storageRoot = resolve(this.root())
    const filePath = resolve(storageRoot, safe)
    const rel = relative(storageRoot, filePath)
    if (isAbsolute(rel) || rel.startsWith('..')) return null
    try {
      if(maxBytes!==undefined){
        const chunks:Buffer[]=[];let size=0
        for await(const chunk of createReadStream(filePath)){
          const bytes=Buffer.from(chunk);size+=bytes.length
          if(size>maxBytes)return null
          chunks.push(bytes)
        }
        return Buffer.concat(chunks,size)
      }
      return await readFile(filePath)
    } catch {
      return null
    }
  }
}

export interface S3LikeClient {
  putObject(input: Record<string, unknown>): Promise<unknown>
  getObject(input: Record<string, unknown>): Promise<{ Body?: AsyncIterable<unknown> | null }>
  deleteObject?(input:Record<string,unknown>):Promise<unknown>
}

export interface S3BlobConfig {
  bucket: string
  prefix: string
  region?: string
  endpoint?: string
  accessKeyId?: string
  secretAccessKey?: string
}

class S3BlobBackend implements BlobBackend {
  readonly name = 's3' as const
  private client: S3LikeClient | null = null
  async removeTransfer(ref:string){
    assertTransferRef(ref)
    const client=await this.ensureClient()
    if(!client.deleteObject)throw new Error('Transfer cleanup is unavailable.')
    await client.deleteObject({Bucket:this.config.bucket,Key:this.key(ref)})
  }

  constructor(
    private readonly config: S3BlobConfig,
    private readonly loadClient?: () => Promise<S3LikeClient>,
  ) {}

  private key(ref: string): string {
    return `${this.config.prefix}/${ref}`.replace(/\/+/g, '/')
  }

  private async ensureClient(): Promise<S3LikeClient> {
    const existing = this.client
    if (existing) return existing
    let client: S3LikeClient
    if (this.loadClient) {
      client = await this.loadClient()
    } else {
      // Dynamic import keeps the AWS SDK an optional deployment dependency;
      // offline installs never load this path.
      const specifier = '@aws-sdk/client-s3'
      const mod: any = await import(specifier)
      const sdk = new mod.S3Client({
        region: this.config.region || 'us-east-1',
        ...(this.config.endpoint ? { endpoint: this.config.endpoint, forcePathStyle: true } : {}),
        ...(this.config.accessKeyId && this.config.secretAccessKey
          ? { credentials: { accessKeyId: this.config.accessKeyId, secretAccessKey: this.config.secretAccessKey } }
          : {}),
      })
      client={putObject:input=>sdk.send(new mod.PutObjectCommand(input)),getObject:input=>sdk.send(new mod.GetObjectCommand(input)),deleteObject:input=>sdk.send(new mod.DeleteObjectCommand(input))}
    }
    this.client = client
    return client
  }

  async put(kind: string, filename: string, data: Buffer): Promise<StoredBlob> {
    const sha256 = computeSha256(data)
    const ref = `${kind}/${sha256.slice(0, 24)}.${fileExtension(filename)}`
    const client = await this.ensureClient()
    await client.putObject({
      Bucket: this.config.bucket,
      Key: this.key(ref),
      Body: data,
      ContentType: 'application/octet-stream',
    })
    return { ref, path: ref, size: data.length, sha256, kind }
  }

  async get(ref: string, maxBytes?: number): Promise<Buffer | null> {
    if(maxBytes!==undefined&&(!Number.isSafeInteger(maxBytes)||maxBytes<1))throw new Error('Invalid blob read limit.')
    const safe = normalizeBlobRef(ref)
    if (!safe) return null
    const client = await this.ensureClient()
    try {
      const result = await client.getObject({ Bucket: this.config.bucket, Key: this.key(safe) })
      const body = result.Body
      if (!body) return null
      const chunks: Buffer[] = [];let size=0
      for await (const chunk of body) {
        const bytes=Buffer.from(chunk as Uint8Array);size+=bytes.length
        if(maxBytes!==undefined&&size>maxBytes)return null
        chunks.push(bytes)
      }
      return Buffer.concat(chunks,size)
    } catch {
      return null
    }
  }
}

function s3ConfigFromEnv(): S3BlobConfig {
  const bucket = process.env.SYNBEAT_S3_BUCKET || process.env.HUB_S3_BUCKET || ''
  if (!bucket) {
    throw new Error('SYNBEAT_BLOB_BACKEND=s3 requires SYNBEAT_S3_BUCKET to be configured.')
  }
  return {
    bucket,
    prefix: process.env.SYNBEAT_S3_PREFIX || 'synbeat',
    region: process.env.SYNBEAT_S3_REGION,
    endpoint: process.env.SYNBEAT_S3_ENDPOINT,
    accessKeyId: process.env.SYNBEAT_S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.SYNBEAT_S3_SECRET_ACCESS_KEY,
  }
}

let backendSingleton: BlobBackend | undefined

export function getBlobBackend(): BlobBackend {
  if (!backendSingleton) {
    const configured = (process.env.SYNBEAT_BLOB_BACKEND || process.env.HUB_BLOB_BACKEND || 'local').toLowerCase()
    backendSingleton = configured === 's3' ? new S3BlobBackend(s3ConfigFromEnv()) : new LocalBlobBackend()
  }
  return backendSingleton
}

/** Test seam: inject a backend (or clear the singleton for lazy re-selection). */
export function setBlobBackendForTests(backend: BlobBackend | null): void {
  backendSingleton = backend ?? undefined
}

export { S3BlobBackend, LocalBlobBackend }
