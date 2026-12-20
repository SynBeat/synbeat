import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { NativeRuntimeSetup, probeCodex, type CodexProbeDependencies } from './codexProbe.js'
import type { NativeRuntimeProbe } from '@synbeat/types'

const processes: ChildProcessWithoutNullStreams[] = []
afterEach(() => {
  for (const process of processes.splice(0)) if (process.exitCode === null && process.signalCode === null) process.kill('SIGKILL')
})
function fixture(mode = 'chatgpt'): CodexProbeDependencies & { launch: ReturnType<typeof vi.fn> } {
  const file = fileURLToPath(new URL('./fixtures/codex-app-server.cjs', import.meta.url))
  const launch = vi.fn(() => {
    const child = spawn(process.execPath, [file, mode], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    processes.push(child); return child
  })
  return { platform: 'win32', discover: async () => ({ kind: 'found', executable: process.execPath }), version: async () => 'codex-cli 0.130.0\n', launch, timeoutMs: 3_000 }
}
const signal = () => new AbortController().signal

describe('Codex read-only app-server setup', () => {
  it.each(['chatgpt', 'apiKey', 'required', 'custom', 'request'])('checks %s state, closes its process and never returns native secrets', async mode => {
    const deps = fixture(mode)
    const result = await probeCodex(signal(), deps)
    expect(result).toMatchObject({ installation: 'found', version: '0.130.0', protocol: 'available',
      authentication: mode === 'required' ? 'required' : mode === 'custom' ? 'not_required' : 'present' })
    expect(result.issue).toBeUndefined()
    expect(result.windowsSandbox).toBe('ready')
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_TOKEN|private@example|userAgent/)
    expect(processes.at(-1)!.exitCode).toBe(0)
  })
  it.each(['garbage', 'overflow', 'error', 'malformed', 'exit'])('fails closed for %s and reaps the owned process', async mode => {
    const result = await probeCodex(signal(), fixture(mode))
    expect(result.issue).toBeDefined()
    expect(result.protocol).not.toBe('available')
    expect(result.authentication).toBe('unknown')
    expect(JSON.stringify(result)).not.toContain('PRIVATE_TOKEN')
    const child = processes.at(-1)!
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  })
  it('times out a silent server and kills it', async () => {
    const result = await probeCodex(signal(), { ...fixture('hang'), timeoutMs: 400 })
    expect(result.issue).toBe('timeout')
    const child = processes.at(-1)!
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  })
  it.each([
    ['sandbox-update', 'update_required'], ['sandbox-not-configured', 'not_configured'],
    ['sandbox-unsupported', 'check_unavailable'], ['sandbox-error', 'check_unavailable'],
    ['sandbox-malformed', 'check_unavailable'], ['sandbox-exit', 'check_unavailable'],
  ])('reports %s without losing account state or granting execution', async (mode, windowsSandbox) => {
    const result = await probeCodex(signal(), fixture(mode))
    expect(result).toMatchObject({ protocol: 'available', authentication: 'present', windowsSandbox })
    expect(result.issue).toBeUndefined()
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_TOKEN|private@example|ignored/)
    const child = processes.at(-1)!
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  })
  it('times out sandbox readiness without reporting it as ready', async () => {
    const result = await probeCodex(signal(), { ...fixture('sandbox-hang'), timeoutMs: 600 })
    expect(result).toMatchObject({ issue: 'timeout', windowsSandbox: 'check_unavailable' })
    const child = processes.at(-1)!
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  })
  it.each(['darwin', 'linux'] as const)('skips Windows readiness on %s', async platform => {
    const result = await probeCodex(signal(), { ...fixture('non-windows'), platform })
    expect(result).toMatchObject({ protocol: 'available', authentication: 'present' })
    expect(result.windowsSandbox).toBeUndefined()
    expect(processes.at(-1)!.exitCode).toBe(0)
  })
  it('does not launch app-server for missing installations or unexpected version output', async () => {
    const deps = fixture()
    expect(await probeCodex(signal(), { ...deps, discover: async () => ({ kind: 'not_found' }) })).toMatchObject({ installation: 'not_found', protocol: 'not_checked' })
    expect(await probeCodex(signal(), { ...deps, version: async () => 'PRIVATE_TOKEN' })).toMatchObject({ issue: 'version_failed' })
    expect(deps.launch).not.toHaveBeenCalled()
  })
  it('keeps a shared probe alive until the last caller cancels and ignores late results',async()=>{
    const a=new AbortController(),b=new AbortController()
    let observed!:AbortSignal,finish!:()=>void
    const setup=new NativeRuntimeSetup(signal=>{
      observed=signal
      return new Promise(resolve=>{finish=()=>resolve({harnessKind:'codex',checkedAt:'',installation:'found',protocol:'available',authentication:'present'})})
    })
    const first=setup.check(a.signal),second=setup.check(b.signal)
    a.abort()
    await expect(first).rejects.toMatchObject({name:'AbortError'})
    expect(observed.aborted).toBe(false)
    b.abort()
    await expect(second).rejects.toMatchObject({name:'AbortError'})
    expect(observed.aborted).toBe(true)
    finish()
    await Promise.resolve()
    expect(setup.snapshot()).toBeNull()
  })
  it('deduplicates checks and clears observations when the desktop account closes', async () => {
    let finish!: (value: NativeRuntimeProbe) => void, observed!: AbortSignal
    const probe = vi.fn((signal: AbortSignal) => { observed = signal; return new Promise<NativeRuntimeProbe>(resolve => { finish = resolve }) })
    const setup = new NativeRuntimeSetup(probe)
    const a = setup.check(), b = setup.check()
    expect(a).toBe(b); expect(probe).toHaveBeenCalledTimes(1)
    setup.close(); expect(observed.aborted).toBe(true)
    finish({ harnessKind: 'codex', checkedAt: '', installation: 'found', protocol: 'available', authentication: 'present' })
    await a
    expect(setup.snapshot()).toBeNull()
    await expect(setup.check()).rejects.toThrow('closed')
  })
  it('cancels before starting any process', async () => {
    const deps = fixture(), controller = new AbortController(); controller.abort()
    expect((await probeCodex(controller.signal, deps)).issue).toBe('cancelled')
    expect(deps.launch).not.toHaveBeenCalled()
  })
})
