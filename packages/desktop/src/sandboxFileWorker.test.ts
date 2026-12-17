import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile, link, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { sandboxFileOperation } from '../../runtime-executor/src/sandboxFileWorker.js'
import { SandboxFileClient } from './sandboxFileClient.js'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 3 }) })
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ax-tool-files-')); roots.push(root)
  const workspace = join(root, 'workspace'), outside = join(root, 'outside'); await mkdir(workspace); await mkdir(outside)
  return { workspace, outside, run: (operation: unknown, readOnly = false) => sandboxFileOperation(workspace, readOnly, operation) }
}
describe('standalone sandbox file worker contract', () => {
  it('edits only unique nonoverlapping matches and leaves files unchanged on rejected edits', async () => {
    const f = await fixture(), path = join(f.workspace, 'file.txt')
    await writeFile(path, 'first second first')
    await expect(f.run({ operation: 'edit', path: 'file.txt', edits: [{ oldText: 'first', newText: 'bad' }] })).rejects.toThrow('exactly once')
    expect(await readFile(path, 'utf8')).toBe('first second first')
    await expect(f.run({ operation: 'edit', path: 'file.txt', edits: [{ oldText: 'second', newText: 'bad' }, { oldText: 'second first', newText: 'bad' }] })).rejects.toThrow('overlap')
    await f.run({ operation: 'edit', path: 'file.txt', edits: [{ oldText: 'second', newText: 'updated' }] })
    expect(await readFile(path, 'utf8')).toBe('first updated first')
  })
  it('rejects readonly mutations, traversal, linked directories, hardlink writes and oversize files', async () => {
    const f = await fixture()
    await writeFile(join(f.outside, 'private.txt'), 'private fixture')
    await expect(f.run({ operation: 'write', path: 'file.txt', content: 'bad' }, true)).rejects.toThrow('read-only')
    await expect(f.run({ operation: 'read', path: '../outside/private.txt' })).rejects.toThrow('outside')
    await symlink(f.outside, join(f.workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(f.run({ operation: 'read', path: 'linked/private.txt' })).rejects.toThrow('Linked')
    await link(join(f.outside, 'private.txt'), join(f.workspace, 'hardlink.txt'))
    await expect(f.run({ operation: 'write', path: 'hardlink.txt', content: 'bad' })).rejects.toThrow('single-link')
    expect(await readFile(join(f.outside, 'private.txt'), 'utf8')).toBe('private fixture')
    await writeFile(join(f.workspace, 'large'), Buffer.alloc(2 * 1024 * 1024 + 1, 'x'))
    await expect(f.run({ operation: 'read', path: 'large' })).rejects.toThrow('2 MiB')
  })
  it('contains no model, Harness, profile or extension loading imports', async () => {
    const entry = await readFile(new URL('../../runtime-executor/src/tool-worker.ts', import.meta.url), 'utf8')
    const source = await readFile(new URL('../../runtime-executor/src/sandboxFileWorker.ts', import.meta.url), 'utf8')
    expect(entry).toMatch(/from '\.\/sandboxFileWorker.js'/)
    const imports = [...source.matchAll(/from ['"]([^'"]+)/g)].map(m => m[1])
    expect(imports.length).toBeGreaterThan(0); expect(imports.every(name => name.startsWith('node:'))).toBe(true)
    expect(source).not.toMatch(/\b(?:eval|require|fetch)\s*\(|import\s*\(/)
  })
})

describe('file worker transport fail-closed behavior', () => {
  function child() {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
    let stops = 0
    return { stdin, stdout, stderr, wait: new Promise<{ exitCode: number; signal: string | null }>(() => undefined), stop: async () => { stops++ }, stops: () => stops }
  }
  it('retires a worker on response ID mismatch instead of consuming it as another operation', async () => {
    const process = child(), client = new SandboxFileClient(process)
    const pending = client.execute({ operation: 'read', path: 'file.txt' }, new AbortController().signal)
    process.stdout.write(JSON.stringify({ version: 1, id: 'wrong', result: { base64: '' } }) + '\n')
    await expect(pending).rejects.toThrow('Invalid file worker response')
    await expect(client.execute({ operation: 'read', path: 'file.txt' }, new AbortController().signal)).rejects.toThrow('unavailable')
    expect(process.stops()).toBeGreaterThan(0)
  })
  it('stops the process on in-flight cancellation and refuses future requests', async () => {
    const process = child(), client = new SandboxFileClient(process), controller = new AbortController()
    const pending = client.execute({ operation: 'write', path: 'file.txt', content: 'fixture' }, controller.signal)
    controller.abort(); await expect(pending).rejects.toThrow('outcome may be unknown')
    expect(process.stops()).toBeGreaterThan(0)
    await expect(client.execute({ operation: 'read', path: 'file.txt' }, new AbortController().signal)).rejects.toThrow('unavailable')
  })
})
