import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash,randomUUID } from 'node:crypto'
import {
  LocalBlobBackend,
  S3BlobBackend,
  getBlobBackend,
  normalizeBlobRef,
  setBlobBackendForTests,
  type S3LikeClient,
} from './blobStore.js'

let storageDir: string

describe('blob backend', () => {
  beforeEach(() => {
    storageDir = mkdtempSync(join(tmpdir(), 'synbeat-blob-'))
    process.env.SYNBEAT_STORAGE_DIR = storageDir
    setBlobBackendForTests(null)
  })

  afterEach(() => {
    delete process.env.SYNBEAT_STORAGE_DIR
    delete process.env.SYNBEAT_BLOB_BACKEND
    setBlobBackendForTests(null)
    rmSync(storageDir, { recursive: true, force: true })
  })

  it('round-trips content-addressed blobs through the local backend', async () => {
    const backend = new LocalBlobBackend()
    const stored = await backend.put('deliverable', '报告.md', Buffer.from('hello synbeat'))
    expect(stored.sha256).toBe(createHash('sha256').update(Buffer.from('hello synbeat')).digest('hex'))
    expect(stored.ref.startsWith('deliverable/')).toBe(true)
    expect(existsSync(stored.path)).toBe(true)

    expect((await backend.get(stored.ref))?.toString('utf-8')).toBe('hello synbeat')
    expect(await backend.get('deliverable/missing.bin')).toBeNull()
  })
  it('removes only isolated transfer objects and preserves ordinary attachments',async()=>{
    const backend=new LocalBlobBackend(),payload=await backend.put('device-transfer/'+randomUUID()+'/input','payload.bin',Buffer.from('temporary'))
    const attachment=await backend.put('deliverable','file.bin',Buffer.from('keep'))
    await expect(backend.removeTransfer(attachment.ref)).rejects.toThrow()
    await expect(backend.removeTransfer('device-transfer/../../file')).rejects.toThrow()
    await backend.removeTransfer(payload.ref);await backend.removeTransfer(payload.ref)
    expect(await backend.get(payload.ref)).toBeNull()
    expect((await backend.get(attachment.ref))?.toString()).toBe('keep')
  })
  it('uses S3 deletion only for validated transfer references and surfaces failures',async()=>{
    const deleted:string[]=[]
    const backend=new S3BlobBackend({bucket:'test',prefix:'hub'},async()=>({
      putObject:async()=>({}),getObject:async()=>({}),deleteObject:async input=>{deleted.push(String(input.Key));throw new Error('storage offline')},
    }))
    await expect(backend.removeTransfer('deliverable/keep.bin')).rejects.toThrow()
    expect(deleted).toEqual([])
    const ref='device-transfer/'+randomUUID()+'/result/'+'a'.repeat(24)+'.bin'
    await expect(backend.removeTransfer(ref)).rejects.toThrow('storage offline')
    expect(deleted).toEqual(['hub/'+ref])
  })

  it('keeps complete content visible while identical blobs are published concurrently', async () => {
    const backend = new LocalBlobBackend()
    const bytes = Buffer.alloc(1024 * 1024, 42)
    const stored = await backend.put('deliverable', 'concurrent.bin', bytes)
    await Promise.all(Array.from({ length: 8 }, async () => {
      const next = await backend.put('deliverable', 'concurrent.bin', bytes)
      expect(next.ref).toBe(stored.ref)
      expect((await backend.get(stored.ref))?.equals(bytes)).toBe(true)
    }))
  })

  it('rejects traversal refs before they reach any backend', async () => {
    expect(normalizeBlobRef('../etc/passwd')).toBeNull()
    expect(normalizeBlobRef('kind/../../secret')).toBeNull()
    expect(normalizeBlobRef('/absolute/path')).toBeNull()
    expect(normalizeBlobRef('C:/windows/system32')).toBeNull()
    expect(normalizeBlobRef('kind/hash.bin')).toBe('kind/hash.bin')

    const backend = new LocalBlobBackend()
    expect(await backend.get('kind/../../etc/passwd')).toBeNull()
  })

  it('addresses S3-compatible object storage through the same ref scheme', async () => {
    const objects = new Map<string, Buffer>()
    const fakeClient: S3LikeClient = {
      async putObject(input: Record<string, unknown>) {
        objects.set(String(input.Key), Buffer.from(input.Body as Buffer))
        return {}
      },
      async getObject(input: Record<string, unknown>) {
        const body = objects.get(String(input.Key))
        if (!body) throw new Error('NotFound')
        return { Body: (async function* () { yield body })() }
      },
    }
    const backend = new S3BlobBackend(
      { bucket: 'synbeat-test', prefix: 'hub' },
      async () => fakeClient,
    )

    const stored = await backend.put('catalog', 'skill.zip', Buffer.from('zip-bytes'))
    const expectedKey = `hub/${stored.ref}`
    expect(objects.get(expectedKey)?.toString('utf-8')).toBe('zip-bytes')
    expect(stored.path).toBe(stored.ref)

    expect((await backend.get(stored.ref))?.toString('utf-8')).toBe('zip-bytes')
    expect(await backend.get('catalog/does-not-exist.zip')).toBeNull()
  })

  it('selects the backend from configuration and validates S3 requirements', async () => {
    expect(getBlobBackend().name).toBe('local')

    process.env.SYNBEAT_BLOB_BACKEND = 's3'
    delete process.env.SYNBEAT_S3_BUCKET
    setBlobBackendForTests(null)
    expect(() => getBlobBackend()).toThrow(/SYNBEAT_S3_BUCKET/)
  })
  it('bounds local reads while preserving callers that do not set a byte limit',async()=>{
    const backend=new LocalBlobBackend(),stored=await backend.put('catalog','bounded.zip',Buffer.alloc(100_000,42))
    expect(await backend.get(stored.ref,1024)).toBeNull()
    expect((await backend.get(stored.ref,100_000))?.length).toBe(100_000)
    expect((await backend.get(stored.ref))?.length).toBe(100_000)
    await expect(backend.get(stored.ref,0)).rejects.toThrow('Invalid blob read limit')
  })
  it('stops consuming S3 streams immediately after crossing the requested limit',async()=>{
    let consumed=0,closed=false
    const backend=new S3BlobBackend({bucket:'test',prefix:'test'},async()=>({putObject:async()=>({}),getObject:async()=>({Body:(async function*(){
      try{for(let i=0;i<10;i++){consumed++;yield Buffer.alloc(1024)}}finally{closed=true}
    })()})}))
    expect(await backend.get('catalog/bounded.zip',1500)).toBeNull()
    expect(consumed).toBe(2);expect(closed).toBe(true)
  })
})
