import {SharedCheck} from './sharedCheck.js'
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { homedir } from 'node:os'
import type { NativeRuntimeProbe } from '@synbeat/types'
import { currentCodex, type CodexInstallation } from './codexDiscovery.js'

type Issue = NonNullable<NativeRuntimeProbe['issue']>
class ProbeError extends Error { constructor(readonly issue: Issue) { super(issue) } }
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))

/** Setup-only transport. It cannot start a thread or a tool; probes use only read methods. */
export class CodexSetupClient {
  private buffer = ''
  private bytes = 0
  private sequence = 0
  private failure?: ProbeError
  private exited = false
  private readonly ended: Promise<void>
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly signal: AbortSignal,
    private readonly hooks: { notification?(method: string, params: unknown): void; failed?(): void } = {},private readonly maxBytes=512*1024) {
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.receive(chunk))
    // Consume diagnostics without storing, logging or sending native output to the Hub/UI.
    child.stderr.on('data', () => undefined)
    child.stdin.on('error', () => this.fail(new ProbeError('process_failed')))
    child.on('error', () => this.fail(new ProbeError('process_failed')))
    this.ended = new Promise(resolve => child.once('close', () => {
      this.exited = true
      this.fail(new ProbeError('process_failed'))
      resolve()
    }))
    signal.addEventListener('abort', this.abort, { once: true })
    if (signal.aborted) this.abort()
  }
  private abort = () => {
    this.fail(new ProbeError(this.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'))
    this.child.kill()
  }
  private fail(error: ProbeError) {
    const first = !this.failure
    this.failure ??= error
    for (const call of this.pending.values()) call.reject(this.failure)
    this.pending.clear()
    if (first) this.hooks.failed?.()
  }
  private send(value: unknown) {
    if (this.failure) throw this.failure
    this.child.stdin.write(JSON.stringify(value) + '\n', error => { if (error) this.fail(new ProbeError('process_failed')) })
  }
  private receive(chunk: string) {
    if (this.failure) return
    this.bytes += Buffer.byteLength(chunk)
    if (this.bytes > this.maxBytes) { this.fail(new ProbeError('protocol_failed')); return }
    this.buffer += chunk
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      try {
        const value: unknown = JSON.parse(line)
        if (!object(value)) throw new ProbeError('protocol_failed')
        if (typeof value.method === 'string') {
          // No approvals, token refresh, or other server-initiated actions during a probe.
          if (typeof value.id === 'number' || typeof value.id === 'string') this.send({ id: value.id, error: { code: -32601, message: 'Method unavailable during setup check' } })
          else this.hooks.notification?.(value.method, value.params)
          continue
        }
        if (typeof value.id !== 'number') throw new ProbeError('protocol_failed')
        const call = this.pending.get(value.id)
        if (!call) continue
        this.pending.delete(value.id)
        if ('error' in value || !('result' in value)) call.reject(new ProbeError('protocol_failed'))
        else call.resolve(value.result)
      } catch { this.fail(new ProbeError('protocol_failed')); return }
    }
  }
  request(method: 'thread/read' | 'thread/turns/list' | 'thread/list' | 'initialize' | 'account/read' | 'config/read' | 'model/list' | 'windowsSandbox/readiness' | 'account/login/start' | 'account/login/cancel' | 'windowsSandbox/setupStart', params: unknown): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try { this.send({ id, method, params }) }
      catch (error) { this.pending.delete(id); reject(error) }
    })
  }
  // Only hand off a healthy, drained transport with ample headroom for the next read.
  get reusable() { return !this.failure&&!this.exited&&!this.pending.size&&!this.buffer&&this.bytes<this.maxBytes/8 }
  initialized() { this.send({ method: 'initialized' }) }
  async close() {
    this.signal.removeEventListener('abort', this.abort)
    if (this.exited) return
    this.child.stdin.end()
    const terminate = setTimeout(() => { if (!this.exited) this.child.kill() }, 250)
    const kill = setTimeout(() => { if (!this.exited) this.child.kill('SIGKILL') }, 1_000)
    try { await this.ended }
    finally { clearTimeout(terminate); clearTimeout(kill) }
  }
}

export interface CodexProbeDependencies {
  platform: NodeJS.Platform
  discover(signal?:AbortSignal): Promise<CodexInstallation>
  version(executable: string, signal: AbortSignal): Promise<string>
  launch(executable: string): ChildProcessWithoutNullStreams
  timeoutMs: number
}

export const codexSetupDefaults: CodexProbeDependencies = {
  platform: process.platform,
  discover: signal => currentCodex(signal),
  version: (executable, signal) => new Promise((resolve, reject) => {
    execFile(executable, ['--version'], { cwd: homedir(), windowsHide: true, timeout: 5_000, maxBuffer: 16 * 1024, signal }, (error, stdout) => {
      if (error) reject(new ProbeError('version_failed')); else resolve(stdout)
    })
  }),
  // Launch from the user's home, never from an Agent workspace with project configuration.
  launch: executable => spawn(executable, ['app-server', '--listen', 'stdio://'], { cwd: homedir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }),
  timeoutMs: 65_000,
}

/** No auth files, credentials, account identity, or native paths leave this function. */
export async function probeCodex(signal: AbortSignal, dependencies: Partial<CodexProbeDependencies> = {}): Promise<NativeRuntimeProbe> {
  const deps = { ...codexSetupDefaults, ...dependencies }
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(deps.timeoutMs)])
  const result: NativeRuntimeProbe = {
    harnessKind: 'codex', checkedAt: new Date().toISOString(), installation: 'not_found',
    protocol: 'not_checked', authentication: 'unknown',
    ...(deps.platform === 'win32' ? { windowsSandbox: 'not_checked' as const } : {}),
  }
  let client: CodexSetupClient | undefined
  try {
    lifetime.throwIfAborted()
    const installation = await deps.discover(lifetime)
    lifetime.throwIfAborted()
    result.installation = installation.kind
    if (installation.kind !== 'found') {if(installation.issue)result.issue=installation.issue;return result}
    if (installation.source) result.installationSource = installation.source
    const version = (await deps.version(installation.executable, lifetime)).trim()
    lifetime.throwIfAborted()
    const match = /^codex-cli ([0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?)$/.exec(version)
    if (!match) throw new ProbeError('version_failed')
    result.version = match[1]
    result.protocol = 'unavailable'
    client = new CodexSetupClient(deps.launch(installation.executable), lifetime)
    const initialized = await client.request('initialize', { clientInfo: { name: 'synbeat_team_setup', title: 'SynBeat', version: '0.1.0' }, capabilities: { experimentalApi: false } })
    if (!object(initialized)) throw new ProbeError('protocol_failed')
    client.initialized()
    const account = await client.request('account/read', { refreshToken: false })
    if (!object(account) || typeof account.requiresOpenaiAuth !== 'boolean' || !('account' in account)
      || !(account.account === null || object(account.account))) throw new ProbeError('protocol_failed')
    result.protocol = 'available'
    if (account.account === null) result.authentication = account.requiresOpenaiAuth ? 'required' : 'not_required'
    else if (object(account.account) && ['chatgpt', 'apiKey', 'amazonBedrock'].includes(String(account.account.type))) {
      result.accountType = account.account.type as NativeRuntimeProbe['accountType']
      result.authentication = 'present'
    }
    // 'present' is stored auth state, not a refreshed credential or subscription entitlement.
    if (deps.platform === 'win32') {
      result.windowsSandbox = 'check_unavailable'
      try {
        // Read-only and optional for older CLIs. Never run setupStart or change native configuration.
        const readiness = await client.request('windowsSandbox/readiness', null)
        if (object(readiness)) {
          if (readiness.status === 'ready') result.windowsSandbox = 'ready'
          else if (readiness.status === 'notConfigured') result.windowsSandbox = 'not_configured'
          else if (readiness.status === 'updateRequired') result.windowsSandbox = 'update_required'
        }
      } catch (error) {
        // Missing readiness support does not erase a successful account/connection check.
        // Cancellation still closes the process and invalidates this observation.
        if (lifetime.aborted) throw error
      }
    }
  } catch (error) {
    result.issue = lifetime.aborted ? lifetime.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
      : error instanceof ProbeError ? error.issue : 'process_failed'
  } finally { await client?.close() }
  return result
}

/** Per desktop login lifetime. Concurrent clicks share a single probe process. */
export class NativeRuntimeSetup {
  private readonly lifetime = new AbortController()
  private pending?: SharedCheck<NativeRuntimeProbe>
  get signal(){return this.lifetime.signal}
  private latest: NativeRuntimeProbe | null = null
  private completedAt = -Infinity
  forConnection(){
    if(!this.pending&&this.latest&&!this.lifetime.signal.aborted&&performance.now()-this.completedAt<60000)
      return Promise.resolve(this.latest)
    return this.check()
  }
  constructor(private readonly probe = probeCodex) {}
  snapshot() { return this.latest }
  // Reading an observation may join an in-flight check but never starts a CLI.
  async observation() {
    const result = await (this.pending?.cancelled?this.latest:this.pending?.result ?? this.latest)
    this.lifetime.signal.throwIfAborted()
    return result
  }
  get busy() { return Boolean(this.pending) }
  clear() { this.latest = null }
  check(signal?:AbortSignal) {
    if (this.lifetime.signal.aborted) return Promise.reject(new Error('Setup session closed'))
    signal?.throwIfAborted()
    if (!this.pending||this.pending.cancelled) {
      this.completedAt=-Infinity
      const check:SharedCheck<NativeRuntimeProbe>=new SharedCheck(abort=>{
        const combined=AbortSignal.any([abort,this.lifetime.signal])
        return this.probe(combined).then(result=>{
          if(!combined.aborted&&result.issue!=='cancelled'){this.latest=result;this.completedAt=performance.now()}
          return result
        }).finally(()=>{if(this.pending===check)this.pending=undefined})
      })
      this.pending=check
    }
    return this.pending.join(signal)
  }
  close() { this.latest = null; this.lifetime.abort() }
}
