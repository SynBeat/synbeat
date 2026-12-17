import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { spawn } from 'node:child_process'
import { launchWindowsProcess } from './windowsProcess.js'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
vi.mock('./privateStorage.js', () => ({ windowsProcessHelper: () => 'trusted-helper.exe' }))
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const config = { executable: 'C:\\trusted\\codex.exe', args: ['app-server'], cwd: 'C:\\private', env: {}, timeoutMs: 1000 }
const ready = { type: 'ready', job: true, jobAssignment: 'at-create', isolation: 'inherited' }
const receipt = { type: 'finished', exitCode: 0, reason: null, treeStopped: true }
let child: ReturnType<typeof broker>
function broker() {
  const events = new EventEmitter(), stdout = new PassThrough(), stderr = new PassThrough()
  const messages: Record<string, unknown>[] = []
  let closed = false
  const stdin = new Writable({ write(bytes, _encoding, done) {
    for (const line of String(bytes).trim().split('\n')) messages.push(JSON.parse(line))
    done()
  } })
  const close = (code: number | null = 0) => {
    if (closed) return
    closed = true; stdout.end(); stderr.end(); events.emit('close', code)
  }
  const kill = vi.fn(() => { close(null); return true })
  return Object.assign(events, { stdin, stdout, stderr, kill, messages, close,
    frame(value: unknown) { stdout.write(JSON.stringify(value) + '\n') },
  })
}
beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  child = broker(); vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>)
})
afterEach(() => { child.close(1); vi.useRealTimers(); vi.clearAllMocks(); Object.defineProperty(process, 'platform', platform) })
async function start() {
  const opening = launchWindowsProcess(config, 'command', { stopTimeoutMs: 50 })
  child.frame(ready)
  return opening
}

describe('Windows owned process protocol', () => {
  it('keeps stdio separate and resolves only after a tree receipt and broker exit', async () => {
    const owned = await start()
    let output = ''; owned.stdout.on('data', bytes => { output += bytes })
    child.frame({ type: 'stdout', data: Buffer.from('{"result":1}\n').toString('base64') })
    owned.stdin.write('request\n')
    expect(child.messages).toEqual([config, { type: 'input', data: Buffer.from('request\n').toString('base64') }])
    let finished = false; void owned.wait.then(() => { finished = true })
    child.frame(receipt); await Promise.resolve(); expect(finished).toBe(false)
    child.close()
    expect(await owned.wait).toEqual({ exitCode: 0, signal: null, treeStopped: true })
    expect(output).toBe('{"result":1}\n')
    await owned.stop(); expect(child.kill).not.toHaveBeenCalled()
  })
  it.each([
    { ...ready, jobAssignment: undefined }, { ...ready, job: false }, { ...ready, isolation: 'appcontainer' },
  ])('rejects missing or mismatched launch proof: %j', async frame => {
    const opening = launchWindowsProcess(config, 'command', { stopTimeoutMs: 20 })
    child.frame(frame); child.close()
    await expect(opening).rejects.toThrow('attestation')
  })
  it.each([
    { ...receipt, treeStopped: undefined }, { ...receipt, exitCode: '0' }, { ...receipt, reason: 'success' },
  ])('rejects incomplete stop proof: %j', async frame => {
    const owned = await start(); child.frame(frame); child.close()
    await expect(owned.wait).rejects.toThrow('receipt')
    await expect(owned.stop()).rejects.toThrow('receipt')
  })
  it('rejects a lost broker even when its root process may already have exited', async () => {
    const owned = await start(); child.close()
    await expect(owned.wait).rejects.toThrow('completion receipt')
  })
  it('does not accept a receipt followed by a crashed broker', async () => {
    const owned = await start(); child.frame(receipt); child.close(1)
    await expect(owned.wait).rejects.toThrow('completion receipt')
  })
  it('sends one stop for concurrent callers and waits for tree completion', async () => {
    const owned = await start(), a = owned.stop(), b = owned.stop()
    expect(child.messages.filter(value => value.type === 'stop')).toHaveLength(1)
    child.frame({ ...receipt, reason: 'cancelled' }); child.close()
    await Promise.all([a, b])
  })
  it('forces a stuck broker closed but never invents a confirmed stop', async () => {
    const owned = await start()
    await expect(owned.stop()).rejects.toThrow('stop was not confirmed')
    expect(child.kill).toHaveBeenCalledOnce()
  })
  it('does not create a process for pre-cancelled startup', async () => {
    const abort = new AbortController(); abort.abort()
    await expect(launchWindowsProcess(config, 'command', { signal: abort.signal })).rejects.toThrow()
    expect(spawn).not.toHaveBeenCalled()
  })
  it('cancels during startup and waits for the broker to exit', async () => {
    const abort = new AbortController()
    const opening = launchWindowsProcess(config, 'command', { signal: abort.signal, stopTimeoutMs: 50 })
    abort.abort(); child.frame(ready); child.frame(receipt); child.close()
    await expect(opening).rejects.toThrow('startup cancelled')
    expect(child.messages.some(value => value.type === 'stop')).toBe(true)
  })
  it('stops the active Job on abort', async () => {
    const abort = new AbortController()
    const opening = launchWindowsProcess(config, 'command', { signal: abort.signal, stopTimeoutMs: 50 })
    child.frame(ready); const owned = await opening; abort.abort()
    child.frame({ ...receipt, reason: 'cancelled' }); child.close()
    expect(await owned.wait).toMatchObject({ reason: 'cancelled', treeStopped: true })
  })
  it('bounds startup and teardown when the broker never replies', async () => {
    await expect(launchWindowsProcess(config, 'command', { startupTimeoutMs: 10, stopTimeoutMs: 20 })).rejects.toThrow('等待启动程序响应')
    expect(child.kill).toHaveBeenCalledOnce()
  })
  it('rejects a long process working directory before spawning the broker', async () => {
    await expect(launchWindowsProcess({...config,cwd:config.cwd+'x'.repeat(260)})).rejects.toThrow('工作目录过长')
    expect(spawn).not.toHaveBeenCalled()
  })
  it('rejects oversized protocol frames', async () => {
    const owned = await start(); child.stdout.write('x'.repeat(65 * 1024)); child.close()
    await expect(owned.wait).rejects.toThrow('frame exceeded')
  })
})
