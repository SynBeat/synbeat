import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, realpathSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { discoverCodex, signatureTrust, signatureVerdict } from './codexDiscovery.js'

const roots: string[] = []
function fixture() { const root = realpathSync(mkdtempSync(join(tmpdir(), 'synbeat-codex-discovery-'))); roots.push(root); return root }
function native(path: string) { writeFileSync(path, Buffer.from(process.platform === 'win32' ? '4d5a9000' : process.platform === 'darwin' ? 'cffaedfe' : '7f454c46', 'hex')); chmodSync(path, 0o700) }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('Codex installation discovery', () => {
  it('trusts a verified publisher signature by file identity, not by a short clock', () => {
    // A changed binary is a different key and is verified again. For the same bytes the
    // clock only decides when they are read once more: quietly in the background first.
    expect(signatureVerdict(0)).toBe('valid')
    expect(signatureVerdict(signatureTrust.fresh - 1)).toBe('valid')
    expect(signatureVerdict(signatureTrust.fresh)).toBe('refresh')
    expect(signatureVerdict(signatureTrust.valid - 1)).toBe('refresh')
    expect(signatureVerdict(signatureTrust.valid)).toBe('verify')
    expect(signatureVerdict(Infinity)).toBe('verify')
    expect(signatureTrust.fresh).toBeGreaterThanOrEqual(5 * 60_000)
  })
  it('discovers a verified Windows app outside PATH and rechecks after upgrades', async () => {
    const localAppData = fixture()
    const install = (hash: string) => {
      const dir = join(localAppData, 'OpenAI', 'Codex', 'bin', hash)
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'codex.exe')
      writeFileSync(file, Buffer.from('4d5a9000','hex'))
      chmodSync(file, 0o700)
      return file
    }
    const first = install('1234567890abcdef')
    const options = { platform: 'win32' as const, path: '', localAppData, verify: async () => true }
    expect(await discoverCodex(options)).toMatchObject({ kind: 'found', source: 'desktop', executable: first })
    expect(await discoverCodex({ ...options, verify: async () => false })).toEqual({ kind: 'unverified' })
    rmSync(first)
    const second = install('0123456789abcdef')
    expect(await discoverCodex(options)).toMatchObject({ executable: second })
    expect(await discoverCodex({ ...options, executable: first })).toEqual({ kind: 'configured_missing' })
  })
  it('skips an unverified macOS CLI but never substitutes for a manual selection', async () => {
    const home = fixture(), dir = join(home, 'Applications/Codex.app/Contents/Resources')
    mkdirSync(dir, { recursive: true })
    const old = join(home, 'codex'), app = join(dir, 'codex')
    for (const file of [old, app]) {
      writeFileSync(file, Buffer.from('cffaedfe','hex'))
      chmodSync(file, 0o700)
    }
    const options = { platform: 'darwin' as const, path: home, home, verify: async (file: string) => file === app }
    expect(await discoverCodex(options)).toMatchObject({ kind: 'found', executable: app, source: 'desktop' })
    expect(await discoverCodex({ ...options, executable: old })).toEqual({ kind: 'unverified' })
  })
  it.each(['cffaedfe', 'feedfacf', 'cafebabe', 'cafebabf', 'bfbafeca'])('recognizes macOS native and universal binaries: %s', async magic => {
    const executable = join(fixture(), 'codex')
    writeFileSync(executable, Buffer.from(magic, 'hex')); chmodSync(executable, 0o700)
    expect((await discoverCodex({ verify: async () => true, executable, platform: 'darwin' })).kind).toBe('found')
    expect((await discoverCodex({ verify: async () => true, executable, platform: 'linux' })).kind).toBe('configured_missing')
    expect((await discoverCodex({ verify: async () => true, executable, platform: 'win32' })).kind).toBe('configured_missing')
  })
  it('does not select Windows or Linux payloads on macOS', async () => {
    const executable = join(fixture(), 'codex')
    for (const magic of ['4d5a9000', '7f454c46']) {
      writeFileSync(executable, Buffer.from(magic, 'hex')); chmodSync(executable, 0o700)
      expect((await discoverCodex({ verify: async () => true, executable, platform: 'darwin' })).kind).toBe('configured_missing')
    }
  })
  it('only finds an executable on an absolute PATH entry, without invoking it', async () => {
    const root = fixture(), file = join(root, process.platform === 'win32' ? 'codex.exe' : 'codex')
    native(file)
    expect(await discoverCodex({ verify: async () => true, path: root })).toEqual({ kind: 'found', executable: file, source: 'cli' })
    expect(await discoverCodex({ verify: async () => true, path: ['', '.', root].join(delimiter), cwd: root })).toEqual({ kind: 'not_found' })
  })
  it('does not fall back from an explicit missing or relative binary to PATH', async () => {
    const root = fixture(); native(join(root, process.platform === 'win32' ? 'codex.exe' : 'codex'))
    expect(await discoverCodex({ verify: async () => true, path: root, executable: join(root, 'missing') })).toEqual({ kind: 'configured_missing' })
    expect(await discoverCodex({ verify: async () => true, path: root, executable: 'codex' })).toEqual({ kind: 'configured_missing' })
  })
  it('reports an unknown launcher without executing shell or PowerShell', async () => {
    const root = fixture()
    writeFileSync(join(root, process.platform === 'win32' ? 'codex.cmd' : 'codex'), 'echo NEVER_EXECUTE_THIS')
    expect(await discoverCodex({ verify: async () => true, path: root })).toEqual({ kind: 'launcher_only' })
  })
  it.runIf(process.platform === 'win32')('resolves the official npm native payload without executing its cmd shim', async () => {
    const root = fixture(), pkg = join(root, 'node_modules', '@openai', 'codex')
    const bin = join(pkg, 'vendor', 'x86_64-pc-windows-msvc', 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(root, 'codex.cmd'), 'echo NEVER_EXECUTE_THIS')
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex' }))
    native(join(bin, 'codex.exe'))
    expect(await discoverCodex({ verify: async () => true, path: root, arch: 'x64' })).toEqual({ kind: 'found', executable: join(bin, 'codex.exe'), source: 'npm' })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'other-package' }))
    expect(await discoverCodex({ verify: async () => true, path: root, arch: 'x64' })).toEqual({ kind: 'launcher_only' })
  })
})
