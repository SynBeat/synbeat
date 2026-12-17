import { spawn } from 'node:child_process'
import { PassThrough, Writable } from 'node:stream'
import { windowsProcessHelper } from './privateStorage.js'

export interface WindowsProcessConfig {
  executable: string; args: string[]; cwd: string; env: Record<string, string>; timeoutMs: number
}
export interface WindowsProcessOptions {
  signal?: AbortSignal
  startupTimeoutMs?: number
  stopTimeoutMs?: number
}
/** Broker framing keeps executor stdio separate from process-lifetime receipts. */
export async function launchWindowsProcess(config: WindowsProcessConfig, mode: 'command' = 'command', options: WindowsProcessOptions = {}) {
  if (process.platform !== 'win32') throw new Error('Windows broker requires Windows.')
  options.signal?.throwIfAborted()
  const startupMs = options.startupTimeoutMs ?? 30_000, stopMs = options.stopTimeoutMs ?? 15_000
  if (![startupMs, stopMs].every(value => Number.isSafeInteger(value) && value >= 1 && value <= 180_000)) throw new Error('Invalid Windows process deadline.')
  if (config.cwd.length >= 260) throw new Error('Windows 进程工作目录过长，请选择路径较短的工作空间或子目录。')
  const configuration = JSON.stringify(config) + '\n'
  if (Buffer.byteLength(configuration) > 4 * 1024 * 1024) throw new Error('Windows process configuration is too large.')
  const child = spawn(windowsProcessHelper(), [mode], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const stdout = new PassThrough(), stderr = new PassThrough()
  let ready = false, closed = false, stopping = false, buffer = '', failure: Error | undefined
  let receipt: { exitCode: number; signal: null; reason?: 'cancelled' | 'timeout'; treeStopped: true } | undefined
  let stopTimer: ReturnType<typeof setTimeout> | undefined
  const armStopTimer=()=>{
    clearTimeout(stopTimer)
    stopTimer=setTimeout(()=>{
      failure ||= new Error('Windows process-tree stop was not confirmed.')
      rejectReady(failure);child.kill()
    },stopMs)
  }
  let resolveReady: () => void, rejectReady: (error: Error) => void
  const initialized = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const requestStop = () => {
    if (stopping || closed) return
    stopping = true
    armStopTimer()
    if (!child.stdin.destroyed) child.stdin.write('{"type":"stop"}\n', () => undefined)
  }
  const fail = (error: Error) => {
    failure ||= error; rejectReady(failure); requestStop()
  }
  const send = (value: unknown, done: (error?: Error | null) => void) => {
    if (child.stdin.destroyed || closed || stopping) { done(new Error('Windows broker is closed.')); return }
    const line = JSON.stringify(value) + '\n'
    if (Buffer.byteLength(line) + child.stdin.writableLength > 4 * 1024 * 1024) {
      const error = new Error('Windows broker input exceeded its buffer limit.'); done(error); fail(error); return
    }
    child.stdin.write(line, done)
  }
  const stdin = new Writable({
    write(chunk, _encoding, callback) { send({ type: 'input', data: Buffer.from(chunk).toString('base64') }, callback) },
    final(callback) { send({ type: 'end' }, callback) },
  })
  stdin.on('error', () => undefined)
  child.stdin.on('error', () => fail(new Error('Windows broker input failed.')))
  const output = (stream: PassThrough, bytes: Buffer) => {
    if (stream.readableLength + stream.writableLength + bytes.length > 4 * 1024 * 1024) throw new Error('Windows broker output exceeded its buffer limit.')
    stream.write(bytes)
  }
  child.stderr.on('data', chunk => { try { output(stderr, chunk) } catch (error) { fail(error as Error) } })
  const frame = (line: string) => {
    try {
      const event = JSON.parse(line)
      if (event.type === 'startup') {
        if (ready || event.stage !== 'process') throw new Error('Invalid Windows startup stage.')
      } else if (event.type === 'ready') {
        if (ready || event.job !== true || event.jobAssignment !== 'at-create' || event.isolation !== 'inherited') throw new Error('Windows process ownership attestation failed.')
        ready = true; resolveReady()
      } else if (event.type === 'stdout' || event.type === 'stderr') {
        if (receipt || typeof event.data !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(event.data)) throw new Error('Invalid Windows broker output.')
        output(event.type === 'stdout' ? stdout : stderr, Buffer.from(event.data, 'base64'))
      } else if (event.type === 'finished') {
        if (!ready || receipt || event.treeStopped !== true || !Number.isInteger(event.exitCode) || event.exitCode < -2147483648 || event.exitCode > 2147483647
          || ![undefined, null, 'cancelled', 'timeout'].includes(event.reason)) throw new Error('Invalid Windows process-tree completion receipt.')
        receipt = { exitCode: event.exitCode, signal: null, treeStopped: true, ...(event.reason ? { reason: event.reason } : {}) }
        armStopTimer()
      } else if (event.type === 'error') throw new Error(event.message)
      else throw new Error('Invalid Windows broker event.')
    } catch (error) {
      fail(error instanceof Error ? error : new Error('Invalid Windows broker protocol.'))
    }
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1)
      if (Buffer.byteLength(line) > 64 * 1024) { fail(new Error('Windows broker frame exceeded its limit.')); return }
      frame(line)
    }
    if (Buffer.byteLength(buffer) > 64 * 1024) { buffer = ''; fail(new Error('Windows broker frame exceeded its limit.')) }
  })
  child.stdout.on('error', () => fail(new Error('Windows broker output failed.')))
  const abort = () => {
    if (!ready) fail(new Error('Windows process startup cancelled.'))
    else requestStop()
  }
  const wait = new Promise<NonNullable<typeof receipt>>((resolve, reject) => {
    child.once('error', error => fail(error))
    child.once('close', code => {
      closed = true; clearTimeout(startupTimer); clearTimeout(stopTimer); options.signal?.removeEventListener('abort', abort)
      stdout.end(); stderr.end(); child.stdin.destroy()
      if (!ready) rejectReady(failure || new Error('Windows process did not start.'))
      if (failure) reject(failure)
      else if (code !== 0 || !receipt || buffer.trim()) reject(new Error('Windows broker ended without a confirmed completion receipt.'))
      else resolve(receipt)
    })
  })
  void wait.catch(() => undefined)
  const startupTimer = setTimeout(() => fail(new Error('Windows 本机执行启动超时（等待启动程序响应）。')), startupMs)
  child.stdin.write(configuration, error => { if (error) fail(new Error('Windows broker configuration failed.')) })
  options.signal?.addEventListener('abort', abort, { once: true }); if (options.signal?.aborted) abort()
  try { await initialized; clearTimeout(startupTimer) }
  catch (error) { child.stdin.end(); await wait.catch(() => undefined); throw error }
  if (options.signal?.aborted) { requestStop(); await wait; options.signal.throwIfAborted() }
  return { stdin, stdout, stderr, wait, stop: async () => { requestStop(); await wait } }
}

/** Ordinary user environment with an explicit allowlist; never forward service credentials. */
export function windowsUserEnvironment(pathPrefix?: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ['SystemRoot','WINDIR','SystemDrive','ComSpec','PATHEXT','PATH','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','USERNAME','USERDOMAIN']) {
    const key = Object.keys(process.env).find(key => key.toLowerCase() === name.toLowerCase())
    if (key && process.env[key]) env[name] = process.env[key]!
  }
  env.SystemRoot ||= 'C:\\Windows'
  env.PATH = [pathPrefix, env.PATH || env.SystemRoot + '\\System32'].filter(Boolean).join(';')
  env.NO_COLOR = '1'
  return env
}

/** Both workspace and computer commands use PowerShell and the same owned Job. */
export function launchWindowsCommand(command: string, cwd: string, timeoutMs: number, signal: AbortSignal, pathPrefix?: string) {
  const env = windowsUserEnvironment(pathPrefix)
  const script = "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; " + command
  return launchWindowsProcess({ executable: env.SystemRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], cwd, timeoutMs, env }, 'command', { signal })
}

export async function collectWindowsCommand(child: Awaited<ReturnType<typeof launchWindowsProcess>>, timeoutMs: number, signal: AbortSignal) {
  let output = Buffer.alloc(0), truncated = false
  const collect = (chunk: Buffer) => { const bytes = Buffer.concat([output, chunk]); truncated ||= bytes.length > 64000; output = bytes.subarray(Math.max(0, bytes.length - 64000)) }
  child.stdout.on('data', collect); child.stderr.on('data', collect); child.stdin.end()
  const result = await child.wait
  signal.throwIfAborted()
  return `${truncated ? '[output truncated to last 64000 bytes]\n' : ''}${output.toString('utf8') || '(no output)'}\n[exit code: ${result.exitCode}]${result.reason === 'timeout' ? `\n[timed out after ${timeoutMs}ms]` : ''}`
}

export async function runWindowsCommand(command: string, cwd: string, timeoutMs: number, signal: AbortSignal, pathPrefix?: string) {
  return collectWindowsCommand(await launchWindowsCommand(command, cwd, timeoutMs, signal, pathPrefix), timeoutMs, signal)
}
