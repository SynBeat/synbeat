import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { discoverCodex } from './codexDiscovery.js'

const roots: string[] = []
function fixture() { const root = mkdtempSync(join(tmpdir(), 'synbeat-codex-discovery-')); roots.push(root); return root }
function native(path: string) { writeFileSync(path, Buffer.from(process.platform === 'win32' ? '4d5a9000' : process.platform === 'darwin' ? 'cffaedfe' : '7f454c46', 'hex')); chmodSync(path, 0o700) }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('Codex installation discovery', () => {
  it.each(['cffaedfe', 'feedfacf', 'cafebabe', 'cafebabf', 'bfbafeca'])('recognizes macOS native and universal binaries: %s', async magic => {
    const executable = join(fixture(), 'codex')
    writeFileSync(executable, Buffer.from(magic, 'hex')); chmodSync(executable, 0o700)
    expect((await discoverCodex({ executable, platform: 'darwin' })).kind).toBe('found')
    expect((await discoverCodex({ executable, platform: 'linux' })).kind).toBe('not_found')
    expect((await discoverCodex({ executable, platform: 'win32' })).kind).toBe('not_found')
  })
  it('does not select Windows or Linux payloads on macOS', async () => {
    const executable = join(fixture(), 'codex')
    for (const magic of ['4d5a9000', '7f454c46']) {
      writeFileSync(executable, Buffer.from(magic, 'hex')); chmodSync(executable, 0o700)
      expect((await discoverCodex({ executable, platform: 'darwin' })).kind).toBe('not_found')
    }
  })
  it('only finds an executable on an absolute PATH entry, without invoking it', async () => {
    const root = fixture(), file = join(root, process.platform === 'win32' ? 'codex.exe' : 'codex')
    native(file)
    expect(await discoverCodex({ path: root })).toEqual({ kind: 'found', executable: file })
    expect(await discoverCodex({ path: ['', '.', root].join(delimiter), cwd: root })).toEqual({ kind: 'not_found' })
  })
  it('does not fall back from an explicit missing or relative binary to PATH', async () => {
    const root = fixture(); native(join(root, process.platform === 'win32' ? 'codex.exe' : 'codex'))
    expect(await discoverCodex({ path: root, executable: join(root, 'missing') })).toEqual({ kind: 'not_found' })
    expect(await discoverCodex({ path: root, executable: 'codex' })).toEqual({ kind: 'not_found' })
  })
  it('reports an unknown launcher without executing shell or PowerShell', async () => {
    const root = fixture()
    writeFileSync(join(root, process.platform === 'win32' ? 'codex.cmd' : 'codex'), 'echo NEVER_EXECUTE_THIS')
    expect(await discoverCodex({ path: root })).toEqual({ kind: 'launcher_only' })
  })
  it.runIf(process.platform === 'win32')('resolves the official npm native payload without executing its cmd shim', async () => {
    const root = fixture(), pkg = join(root, 'node_modules', '@openai', 'codex')
    const bin = join(pkg, 'vendor', 'x86_64-pc-windows-msvc', 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(root, 'codex.cmd'), 'echo NEVER_EXECUTE_THIS')
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex' }))
    native(join(bin, 'codex.exe'))
    expect(await discoverCodex({ path: root, arch: 'x64' })).toEqual({ kind: 'found', executable: join(bin, 'codex.exe') })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'other-package' }))
    expect(await discoverCodex({ path: root, arch: 'x64' })).toEqual({ kind: 'launcher_only' })
  })
})
