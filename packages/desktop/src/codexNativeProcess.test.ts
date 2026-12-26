import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { launchWindowsProcess } from '@synbeat/local-workspace'
import { codexNativePolicy, launchCodexNativeProcess, prepareWindowsCodexWorkspace } from './codexNativeProcess.js'

vi.mock('@synbeat/local-workspace', () => ({ launchWindowsProcess: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
const platform = process.platform
afterEach(() => { Object.defineProperty(process, 'platform', { value: platform }); vi.restoreAllMocks(); vi.resetAllMocks() })
const config = () => ({ executable: resolve('trusted/codex'), cwd: resolve('private'), env: { CODEX_HOME: resolve('private/codex') }, readOnly: false, timeoutMs: 60000 })

describe('personal native Codex process', () => {
  it('prepares only the confirmed workspace in a separate owned sandbox, with a fixed no-op and no fallback',async()=>{
    Object.defineProperty(process,'platform',{value:'win32'})
    vi.stubEnv('SystemRoot',resolve('Windows'))
    try{
      const {executable,env}=config(),cwd=resolve('project & two words')
      const signal=new AbortController().signal
      const broker=vi.mocked(launchWindowsProcess)
      const child=(exitCode:number)=>({stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),
        wait:Promise.resolve({exitCode,signal:null,treeStopped:true as const}),stop:vi.fn()})
      broker.mockResolvedValueOnce(child(0)).mockResolvedValueOnce(child(1))
      await prepareWindowsCodexWorkspace({executable,env,cwd},signal)
      expect(broker).toHaveBeenCalledWith({executable,env,cwd,timeoutMs:900000,
        args:['sandbox',...codexNativePolicy(false,'workspace').args,'--',resolve('Windows/System32/cmd.exe'),'/d','/c','exit','0']},
        'command',expect.objectContaining({signal}))
      await expect(prepareWindowsCodexWorkspace({executable,env,cwd},signal)).rejects.toThrow('preparation failed')
      await expect(prepareWindowsCodexWorkspace({executable,env,cwd},AbortSignal.abort())).rejects.toThrow()
      expect(broker).toHaveBeenCalledTimes(2)
      expect(spawn).not.toHaveBeenCalled()
    }finally{vi.unstubAllEnvs()}
  })
  it('keeps three distinct policy digests and never upgrades a read-only launch',()=>{
    const ordinary=codexNativePolicy(false),kept=codexNativePolicy(false,'workspace'),full=codexNativePolicy(false,'full')
    expect(new Set([ordinary.digest,kept.digest,full.digest]).size).toBe(3)
    expect(kept.args).toContain('sandbox_mode="workspace-write"')
    expect(kept.args).toContain('approval_policy="never"')
    expect(full.args).toContain('sandbox_mode="danger-full-access"')
    expect(ordinary.args).not.toContain('approval_policy="never"')
    expect(()=>codexNativePolicy(true,'full')).toThrow()
  })
  it('keeps the local policy ID out of shared threads, keeps the network off and lets the sandbox use the temporary directory', () => {
    const read = codexNativePolicy(true), write = codexNativePolicy(false)
    expect(read.args).toContain('sandbox_mode="read-only"')
    expect(write.args).toContain('sandbox_mode="workspace-write"')
    for (const policy of [read,write]) {
      expect(policy.args.join(' ')).not.toMatch(/synbeat_native|permissions/)
      // Codex's own default for a workspace-write sandbox, which builds, tests and
      // package tools rely on. The temporary directory is no longer excluded.
      expect(policy.args.join(' ')).toContain('network_access=false, writable_roots=[]')
      expect(policy.args.join(' ')).not.toMatch(/exclude_tmpdir_env_var|exclude_slash_tmp/)
    }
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
