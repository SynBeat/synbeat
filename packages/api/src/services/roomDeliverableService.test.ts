import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { storeNodeWorkFiles, collectRoomDeliverables, roomFileSnapshot } from './roomDeliverableService.js'
import { getBlobBackend } from '../storage/blobStore.js'

let root = ''
afterEach(() => { vi.unstubAllEnvs(); if (root) rmSync(root, { recursive: true, force: true }) })
describe('room deliverables', () => {
  it('validates device file paths and hashes and preserves immutable bytes', async () => {
    root = mkdtempSync(join(tmpdir(), 'node-deliverables-')); vi.stubEnv('HUB_STORAGE_DIR', join(root,'blobs'))
    const bytes = Buffer.from('actual report'), file = {path:'report.md',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),data:bytes.toString('base64')}
    const stored = await storeNodeWorkFiles([file])
    expect((await getBlobBackend().get(stored[0].blob.ref))?.toString()).toBe('actual report')
    for (const path of ['../private','.synbeat/context','/absolute','a/../../b']) await expect(storeNodeWorkFiles([{...file,path}])).rejects.toThrow()
    await expect(storeNodeWorkFiles([{...file,sha256:'bad'}])).rejects.toThrow()
  })

  it('captures changed/new files, excludes history/internal state, and preserves submitted bytes', async () => {
    root = mkdtempSync(join(tmpdir(), 'room-deliverables-'))
    const workspace = join(root, 'workspace'); mkdirSync(workspace)
    vi.stubEnv('HUB_STORAGE_DIR', join(root, 'blobs'))
    writeFileSync(join(workspace, 'old.txt'), 'previous task')
    writeFileSync(join(workspace, 'script.py'), 'old')
    const before = await roomFileSnapshot(workspace)
    writeFileSync(join(workspace, 'script.py'), 'new')
    writeFileSync(join(workspace, 'result.txt'), 'result')
    mkdirSync(join(workspace, '.synbeat')); writeFileSync(join(workspace, '.synbeat', 'context.md'), 'private runtime context')
    const files = await collectRoomDeliverables(workspace, before)
    expect(files.map(file => file.name)).toEqual(['result.txt', 'script.py'])
    writeFileSync(join(workspace, 'script.py'), 'later task')
    expect((await getBlobBackend().get(files[1].blob.ref))?.toString()).toBe('new')
  })
})
