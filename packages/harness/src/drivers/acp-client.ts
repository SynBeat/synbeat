/** Shared ACP stdio transport. Launch configuration belongs to each driver. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import {
  client as createAcpClientApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type McpServer,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type InitializeResponse,
} from '@agentclientprotocol/sdk'

export interface AcpClient {
  readonly initialization?: InitializeResponse
  newSession(params: { cwd: string; mcpServers: McpServer[] }): Promise<{ sessionId: string; configOptions?: SessionConfigOption[] | null }>
  resumeSession(params: { sessionId: string; cwd: string; mcpServers: McpServer[] }): Promise<{ configOptions?: SessionConfigOption[] | null }>
  setSessionConfigOption(params: { sessionId: string; configId: string; value: string }): Promise<{ configOptions: SessionConfigOption[] }>
  prompt(params: { sessionId: string; prompt: Array<{ type: 'text'; text: string }> }): Promise<PromptResponse>
  cancel(params: { sessionId: string }): Promise<void>
  closeSession(params: { sessionId: string }): Promise<unknown>
  dispose(): Promise<void>
}

export interface AcpClientFactoryOptions {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  inheritProcessGroup?: boolean
  clientName?: string
  restoreMethod?: 'resume' | 'load'
  onUpdate(params: SessionNotification): void | Promise<void>
  onPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>
  /** Bounds ACP initialize; session operations use RuntimeSessionRequest.deadlineAt. */
  requestTimeoutMs?: number
  startupSignal?: AbortSignal
}

export type AcpClientFactory = (options: AcpClientFactoryOptions) => Promise<AcpClient>

function stopChild(child: ChildProcessWithoutNullStreams, ownGroup=true): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  const signal = (name: NodeJS.Signals) => {
    try {
      if (ownGroup && process.platform !== 'win32' && child.pid) process.kill(-child.pid, name)
      else child.kill(name)
    } catch { /* Already exited. */ }
  }
  return new Promise((resolveExit) => {
    const term = setTimeout(() => signal('SIGTERM'), 1_000)
    const kill = setTimeout(() => signal('SIGKILL'), 2_000)
    const finish = () => { clearTimeout(term); clearTimeout(kill); resolveExit() }
    child.once('close', finish)
    child.stdin.end()
  })
}

function deadlineError(operation: string): Error {
  const error = new Error(`${operation} exceeded the Agent Run time limit`)
  error.name = 'RuntimeDeadlineError'
  return error
}

export function remainingDeadline(deadlineAt: number | undefined): number | undefined {
  if (!deadlineAt) return undefined
  return Math.max(0, deadlineAt - Date.now())
}

export async function withinDeadline<T>(promise: Promise<T>, deadlineAt: number | undefined, operation: string): Promise<T> {
  const remaining = remainingDeadline(deadlineAt)
  if (remaining === undefined) return promise
  if (remaining <= 0) {
    // The operation has already started; observe a late rejection after timing out.
    void promise.catch(() => undefined)
    throw deadlineError(operation)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => { timer = setTimeout(() => reject(deadlineError(operation)), remaining) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export const createAcpClient: AcpClientFactory = async (options) => {
  options.startupSignal?.throwIfAborted()
  const startedAt = performance.now()
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: !options.inheritProcessGroup && process.platform !== 'win32',
  })
  const timing = (phase: string) => {
    if (process.env.SYNBEAT_EXECUTION_DIAGNOSTICS !== '1') return
    try { console.info('[acp-startup]', JSON.stringify({ client: options.clientName || 'synbeat-acp', pid: child.pid, phase, elapsedMs: Math.round(performance.now() - startedAt) })) } catch { /* Observational only. */ }
  }
  child.once('spawn', () => timing('spawned'))
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-16_000) })
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  )
  const app = createAcpClientApp({ name: options.clientName || 'synbeat-acp' })
    .onNotification(methods.client.session.update, ({ params }) => options.onUpdate(params))
    .onRequest(methods.client.session.requestPermission, ({ params }) => options.onPermission(params))
  const connection = app.connect(stream)
  child.once('error', (error) => connection.close(error))
  child.once('exit', (code, signal) => {
    if (!connection.signal.aborted) {
      connection.close(new Error(`ACP process exited (${code ?? signal ?? 'unknown'})${stderr ? `: ${stderr.trim()}` : ''}`))
    }
  })
  let initialization: InitializeResponse
  const abortStartup = () => connection.close(options.startupSignal?.reason)
  options.startupSignal?.addEventListener('abort', abortStartup, { once: true })
  try {
    const initialize = connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    })
    const timeoutMs = options.requestTimeoutMs
    initialization = await withinDeadline(initialize, timeoutMs !== undefined ? Date.now() + timeoutMs : undefined, 'ACP initialization')
    timing('initialized')
  } catch (error) {
    connection.close(error)
    await stopChild(child,!options.inheritProcessGroup)
    throw new Error(`ACP initialization failed${stderr ? `: ${stderr.trim()}` : ''}`, { cause: error })
  } finally {
    options.startupSignal?.removeEventListener('abort', abortStartup)
  }
  return {
    initialization,
    newSession: async (params) => {
      timing('session_start')
      const session: Awaited<ReturnType<AcpClient['newSession']>> = await connection.agent.request(methods.agent.session.new, params)
      timing('session_ready')
      return session
    },
    resumeSession: (params) => {
      if (options.restoreMethod === 'load') {
        if (!initialization.agentCapabilities?.loadSession) return Promise.reject(new Error('ACP agent does not support session/load'))
        return connection.agent.request(methods.agent.session.load, params)
      }
      return connection.agent.request(methods.agent.session.resume, params)
    },
    setSessionConfigOption: (params) => connection.agent.request(methods.agent.session.setConfigOption, params),
    prompt: (params) => connection.agent.request(methods.agent.session.prompt, params),
    cancel: (params) => connection.agent.notify(methods.agent.session.cancel, params),
    closeSession: (params) => connection.agent.request(methods.agent.session.close, params),
    dispose: async () => {
      connection.close()
      await stopChild(child,!options.inheritProcessGroup)
    },
  }
}
