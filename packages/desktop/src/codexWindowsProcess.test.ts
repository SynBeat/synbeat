import { afterEach, describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { resolve } from 'node:path'
import { launchWindowsProcess } from '@synbeat/local-workspace'
import { launchWindowsCodexProcess } from './codexWindowsProcess.js'

vi.mock('@synbeat/local-workspace', () => ({ launchWindowsProcess: vi.fn() }))
afterEach(() => vi.resetAllMocks())
const configuration = () => ({ executable: resolve('trusted/codex.exe'), cwd: resolve('private'), env: { CODEX_HOME: resolve('private/codex') }, timeoutMs: 60_000 })
describe('Codex Windows supervised transport', () => {
  it('uses fixed app-server arguments, explicit environment and whole-tree completion', async () => {
    let finish!: (value: { exitCode: number; signal: null; treeStopped: true }) => void
    const wait = new Promise<{ exitCode: number; signal: null; treeStopped: true }>(resolve => { finish = resolve })
    const child = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), wait, stop: vi.fn(async () => { await wait }) }
    vi.mocked(launchWindowsProcess).mockResolvedValue(child)
    const signal = new AbortController().signal, config = configuration()
    const owned = await launchWindowsCodexProcess(config, signal)
    expect(launchWindowsProcess).toHaveBeenCalledExactlyOnceWith({ ...config, args: ['app-server', '--listen', 'stdio://'] }, 'command', { signal, startupTimeoutMs: 10_000, stopTimeoutMs: 10_000 })
    expect(child.stderr.readableFlowing).toBe(true)
    expect(owned.exited).toBe(wait)
    const stopping = owned.stop(); expect(child.stop).toHaveBeenCalledOnce()
    finish({ exitCode: 0, signal: null, treeStopped: true }); await stopping
  })
  it.each(['home', 'cwd', 'timeout'])('rejects an incomplete trusted configuration: %s', async kind => {
    const input = configuration()
    if (kind === 'home') input.env.CODEX_HOME = ''
    if (kind === 'cwd') input.cwd = 'relative'
    if (kind === 'timeout') input.timeoutMs = 0
    await expect(launchWindowsCodexProcess(input, new AbortController().signal)).rejects.toThrow('configuration')
    expect(launchWindowsProcess).not.toHaveBeenCalled()
  })
  it('honors cancellation before touching the launcher', async () => {
    const abort = new AbortController(); abort.abort()
    await expect(launchWindowsCodexProcess(configuration(), abort.signal)).rejects.toThrow()
    expect(launchWindowsProcess).not.toHaveBeenCalled()
  })
})
