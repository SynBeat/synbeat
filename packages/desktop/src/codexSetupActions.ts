import { randomUUID } from 'node:crypto'
import type { NativeRuntimeSetupAction } from '@synbeat/types'
import { CodexSetupClient, codexSetupDefaults, type CodexProbeDependencies } from './codexProbe.js'

const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const loginId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value)
type SetupOperation = { abort: AbortController; client?: CodexSetupClient; loginId?: string; done: Promise<void>; cancelled: boolean }
/** The browser receives only Codex's official authorization URL, never tokens or account data. */
function authUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192) throw new Error('Invalid login URL')
  const url = new URL(value)
  if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/oauth/authorize' || url.username || url.password || url.hash) throw new Error('Invalid login URL')
  return url.href
}

/** Explicit local setup only. Detection and connection registration never invoke this class. */
export class CodexSetupActions {
  private readonly lifetime = new AbortController()
  private current?: NativeRuntimeSetupAction
  private operation?: SetupOperation
  private readonly deps: CodexProbeDependencies
  constructor(dependencies: Partial<CodexProbeDependencies> = {}, private readonly timeoutMs = 10 * 60_000) {
    this.deps = { ...codexSetupDefaults, ...dependencies }
  }
  snapshot() {
    if (!this.current) return null
    const result = structuredClone(this.current)
    // Publish completion only after the app-server has released the callback/config files.
    if (this.operation && result.status !== 'running') { result.status = 'running'; delete result.authUrl }
    return result
  }
  get active() { return Boolean(this.operation) }
  async start(kind: NativeRuntimeSetupAction['kind']): Promise<NativeRuntimeSetupAction> {
    if (this.lifetime.signal.aborted) throw new Error('Setup session closed')
    if (this.operation) throw new Error('Setup already running')
    if (kind === 'windows_sandbox' && this.deps.platform !== 'win32') throw new Error('Windows setup unavailable')
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, this.lifetime.signal, AbortSignal.timeout(this.timeoutMs)])
    const state: NativeRuntimeSetupAction = { id: randomUUID(), kind, status: 'running' }
    this.current = state
    let ready!: () => void
    const started = new Promise<void>(resolve => { ready = resolve })
    const operation: SetupOperation = { abort, done: Promise.resolve(), cancelled: false }
    this.operation = operation
    operation.done = this.run(operation, state, signal, ready).finally(() => { if (this.operation === operation) this.operation = undefined })
    await started
    return this.snapshot()!
  }
  private async run(operation: SetupOperation, state: NativeRuntimeSetupAction, signal: AbortSignal, ready: () => void) {
    let client: CodexSetupClient | undefined, mutationSent = false, waiting = false
    let complete!: (value: boolean) => void, failed!: () => void
    const completion = new Promise<boolean>((resolve, reject) => { complete = resolve; failed = () => reject(new Error('Setup interrupted')) })
    // Completion can arrive before the start RPC response; bound and correlate it below.
    const early: Array<{ loginId: string; success: boolean }> = []
    const notification = (method: string, params: unknown) => {
      if (!waiting || !object(params)) return
      if (state.kind === 'login' && method === 'account/login/completed') {
        if (!operation.loginId) {
          if (loginId(params.loginId) && typeof params.success === 'boolean') {
            if (early.length >= 8) throw new Error('Unexpected setup notifications')
            early.push({ loginId: params.loginId, success: params.success })
          }
          return
        }
        if (params.loginId === operation.loginId && typeof params.success === 'boolean') complete(params.success)
      }
      if (state.kind === 'windows_sandbox' && method === 'windowsSandbox/setupCompleted' && params.mode === 'elevated' && typeof params.success === 'boolean') complete(params.success)
    }
    // Do not leak an unhandled rejection when a process exits during a start RPC.
    void completion.catch(() => undefined)
    signal.addEventListener('abort', failed, { once: true })
    const request = async (method: Parameters<CodexSetupClient['request']>[0], params: unknown) => {
      signal.throwIfAborted()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const result = await Promise.race([client!.request(method, params), new Promise<never>((_, reject) => {
          timer = setTimeout(() => { operation.abort.abort(); reject(new Error('Setup request timed out')) }, this.deps.timeoutMs)
        })])
        signal.throwIfAborted()
        return result
      } finally { clearTimeout(timer) }
    }
    try {
      signal.throwIfAborted()
      const installation = await this.deps.discover(signal)
      signal.throwIfAborted()
      if (installation.kind !== 'found') throw new Error('Codex not installed')
      client = operation.client = new CodexSetupClient(this.deps.launch(installation.executable), signal, { notification, failed })
      const initialized = await request('initialize', { clientInfo: { name: 'synbeat_team_setup', title: 'SynBeat', version: '0.1.0' }, capabilities: { experimentalApi: false } })
      if (!object(initialized)) throw new Error('Initialization failed')
      client.initialized()
      if (state.kind === 'login') {
        const account = await request('account/read', { refreshToken: false })
        if (!object(account) || typeof account.requiresOpenaiAuth !== 'boolean' || !('account' in account)) throw new Error('Account check failed')
        // This first-use flow never replaces an existing login or custom provider.
        if (object(account.account) || account.account === null && account.requiresOpenaiAuth === false) { state.status = 'succeeded'; return }
        if (account.account !== null) throw new Error('Invalid account state')
        waiting = mutationSent = true
        const result = await request('account/login/start', { type: 'chatgpt' })
        if (!object(result) || result.type !== 'chatgpt' || !loginId(result.loginId)) throw new Error('Invalid login response')
        operation.loginId = result.loginId
        state.authUrl = authUrl(result.authUrl)
        for (const event of early) notification('account/login/completed', event)
      } else {
        const readiness = await request('windowsSandbox/readiness', null)
        if (!object(readiness)) throw new Error('Readiness unavailable')
        if (readiness.status === 'ready') { state.status = 'succeeded'; return }
        if (!['notConfigured', 'updateRequired'].includes(String(readiness.status))) throw new Error('Readiness unavailable')
        waiting = mutationSent = true
        const result = await request('windowsSandbox/setupStart', { mode: 'elevated' })
        if (!object(result) || result.started !== true) throw new Error('Setup did not start')
      }
      ready()
      const success = await completion
      signal.throwIfAborted()
      state.status = success ? 'succeeded' : operation.cancelled ? 'cancelled' : 'failed'
    } catch {
      state.status = state.kind === 'windows_sandbox' && mutationSent ? 'unknown' : operation.cancelled ? 'cancelled' : 'failed'
    } finally {
      waiting = false
      delete state.authUrl
      signal.removeEventListener('abort', failed)
      // Closing the callback stops this login flow; it does not log out a saved account.
      // An elevated setup helper may continue independently: never claim it was cancelled.
      await client?.close()
      ready()
    }
  }
  async cancel(id: string) {
    const operation = this.operation
    if (!operation || this.current?.id !== id || this.current.kind !== 'login') throw new Error('Login no longer pending')
    operation.cancelled = true
    if (operation.client && operation.loginId) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try { await Promise.race([operation.client.request('account/login/cancel', { loginId: operation.loginId }), new Promise<void>(resolve => { timer = setTimeout(resolve, 1000) })]) }
      catch { /* Closing the owned callback below is the cancellation fallback. */ }
      finally { clearTimeout(timer) }
    }
    operation.abort.abort()
    await operation.done
  }
  async openLogin(id: string, openExternal: (url: string) => Promise<void>) {
    const current = this.current
    if (this.lifetime.signal.aborted || !this.operation || this.operation.cancelled || current?.id !== id || current.kind !== 'login' || current.status !== 'running' || !current.authUrl) throw new Error('Login no longer pending')
    await openExternal(authUrl(current.authUrl))
  }
  async close() {
    this.lifetime.abort()
    await this.operation?.done
    this.current = undefined
  }
}
