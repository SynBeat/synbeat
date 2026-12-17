import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { launchWindowsProcess } from '@synbeat/local-workspace'
import { codexNativePolicy, launchCodexNativeProcess } from './codexNativeProcess.js'

vi.mock('@synbeat/local-workspace', () => ({ launchWindowsProcess: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
const platform = process.platform
afterEach(() => { Object.defineProperty(process, 'platform', { value: platform }); vi.restoreAllMocks(); vi.resetAllMocks() })
const config = () => ({ executable: resolve('trusted/codex'), cwd: resolve('private'), env: { CODEX_HOME: resolve('private/codex') }, readOnly: false, timeoutMs: 60000 })

describe('personal native Codex process', () => {
  it('uses an explicit default profile and preserves read-only grants', () => {
    const read = codexNativePolicy(true), write = codexNativePolicy(false)
    expect(read.args).toContain('default_permissions="synbeat_native"')
    expect(read.args.join(' ')).toContain('\":root\"=\"read\"')
    expect(read.args.join(' ')).not.toContain('"write"')
    expect(write.args.join(' ')).toContain('"."="write"')
    expect(write.args.join(' ')).toContain('".codex"="read"')
    expect(read.digest).not.toBe(write.digest)
  })
  it('passes only the trusted environment and fixed profile to the Windows supervisor', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    const child = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), wait: Promise.resolve({ exitCode: 0, signal: null, treeStopped: true as const }), stop: vi.fn(async () => undefined) }
    vi.mocked(launchWindowsProcess).mockResolvedValue(child)
    const input = config(), signal = new AbortController().signal
    const owned = await launchCodexNativeProcess(input, signal)
    const { readOnly: _readOnly, ...launch } = input
    expect(launchWindowsProcess).toHaveBeenCalledExactlyOnceWith({ ...launch, args: [...codexNativePolicy(false).args, 'app-server', '--listen', 'stdio://'] }, 'command', { signal, startupTimeoutMs: 10000, stopTimeoutMs: 10000 })
    await owned.stop(); expect(child.stop).toHaveBeenCalledOnce()
  })
  it.each(['darwin', 'linux'])('owns and interrupts the Unix process group on %s', async target => {
    Object.defineProperty(process, 'platform', { value: target })
    const child = Object.assign(new EventEmitter(), { pid: 123456, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    vi.mocked(spawn).mockImplementation(() => { queueMicrotask(() => child.emit('spawn')); return child as unknown as ReturnType<typeof spawn> })
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { queueMicrotask(() => child.emit('close', 0)); return true })
    const abort = new AbortController(), input = config()
    const owned = await launchCodexNativeProcess(input, abort.signal)
    expect(spawn).toHaveBeenCalledWith(input.executable, expect.any(Array), { cwd: input.cwd, env: input.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    abort.abort(); await owned.stop()
    expect(kill).toHaveBeenCalledExactlyOnceWith(-child.pid, 'SIGTERM')
  })
  it('fails before launch for cancelled or incomplete requests', async () => {
    const abort = new AbortController(); abort.abort()
    await expect(launchCodexNativeProcess(config(), abort.signal)).rejects.toThrow()
    await expect(launchCodexNativeProcess({ ...config(), env: {} }, new AbortController().signal)).rejects.toThrow('configuration')
    expect(spawn).not.toHaveBeenCalled(); expect(launchWindowsProcess).not.toHaveBeenCalled()
  })
})
