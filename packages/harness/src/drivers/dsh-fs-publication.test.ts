import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installedDshBin } from './dsh-util.js'

// Exercise the installed, lockfile-patched package used by the real CLI.
let LocalFileSystem: any, Context: any
beforeAll(async () => {
  const require = createRequire(installedDshBin())
  ;({ LocalFileSystem } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-fs-local')).href))
  ;({ Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href))
})
let root = ''
afterEach(async () => { vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }); root = '' })

async function fixture() {
  root = await mkdtemp(join(tmpdir(), 'synbeat-dsh-publication-'))
  const fs = new LocalFileSystem(new Context(), { cwd: root, diffBasisMaxBytes: 10 * 1024 * 1024 })
  return { fs, target: await fs.resolve('report.md'), path: join(root, 'report.md') }
}

describe('pinned dsh workspace publication', () => {
  it('publishes a complete new file while keeping its staging file private', async () => {
    vi.stubEnv('SYNBEAT_DSH_NEW_FILE_MODE', '0640')
    const { fs, target, path } = await fixture()
    let inspected = false
    fs.internals.inspectTemp = async ({ stagingDir, tempPath }: { stagingDir: string; tempPath: string }) => {
      inspected = true
      expect(await readFile(tempPath, 'utf8')).toBe('complete report')
      if (process.platform !== 'win32') {
        expect((await stat(stagingDir)).mode & 0o777).toBe(0o700)
        expect((await stat(tempPath)).mode & 0o777).toBe(0o600)
      }
    }
    await fs.writeText(target, 'complete report', { kind: 'createIfAbsent' })
    expect(inspected).toBe(true)
    expect(await readFile(path, 'utf8')).toBe('complete report')
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o640)
  })

  it.skipIf(process.platform === 'win32')('keeps the upstream private default when cloud opt-in is absent', async () => {
    vi.stubEnv('SYNBEAT_DSH_NEW_FILE_MODE', '')
    const { fs, target, path } = await fixture()
    await fs.writeText(target, 'private', { kind: 'createIfAbsent' })
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })

  it.each([0o600, 0o750])('preserves an existing file mode %i', async (mode) => {
    vi.stubEnv('SYNBEAT_DSH_NEW_FILE_MODE', '0640')
    const { fs, target, path } = await fixture()
    await writeFile(path, 'before')
    await chmod(path, mode)
    const existing = await fs.stat(target)
    await fs.writeText(target, 'after', { kind: 'replaceIfVersion', version: existing.version })
    expect(await readFile(path, 'utf8')).toBe('after')
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(mode)
  })

  it('retains a concurrent creator when guarded publication loses a race', async () => {
    vi.stubEnv('SYNBEAT_DSH_NEW_FILE_MODE', '0640')
    const { fs, target, path } = await fixture()
    fs.internals.inspectTemp = () => writeFile(path, 'concurrent creator')
    await expect(fs.writeText(target, 'must not replace', { kind: 'createIfAbsent' })).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe('concurrent creator')
  })
})
