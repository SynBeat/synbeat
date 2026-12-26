import type { Readable, Writable } from 'node:stream'

export type CodexRecord = Record<string, unknown>
export const codexRecord = (value: unknown): value is CodexRecord => Boolean(value && typeof value === 'object' && !Array.isArray(value))
export interface CodexHandlers {
  notification(method: string, params: CodexRecord): void
  request(method: string, params: CodexRecord, signal: AbortSignal): Promise<unknown>
  failure(error: Error): void
}
export interface CodexClient {
  request(method: string, params: CodexRecord): Promise<unknown>
  notify(method: string, params?: CodexRecord): void
  /** Host must confirm termination of the owned process tree, not only close stdout. */
  close(): Promise<void>
}
export type CodexClientFactory = (handlers: CodexHandlers, signal: AbortSignal) => Promise<CodexClient>
export interface CodexOwnedProcess {
  stdin: Writable
  stdout: Readable
  /** Resolves on process exit; rejection also means the transport is lost. */
  exited: Promise<unknown>
  /** Supplied by the authorized host; must stop and reap its entire execution boundary. */
  stop(): Promise<void>
}
export class CodexRpcError extends Error {
  constructor(readonly code: number, method: string, readonly writerBusy=false) { super('Codex rejected ' + method + ' (' + code + ').') }
}

/** Stable app-server JSONL transport. No discovery, credentials, shell or retry policy. */
export class StdioCodexClient implements CodexClient {
  private buffer = ''
  private sequence = 0
  private failure?: Error
  private closing?: Promise<void>
  private readonly calls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; method: string }>()
  private readonly requests = new Map<string | number, AbortController>()
  private readonly maxFrameBytes: number
  constructor(private readonly process: CodexOwnedProcess, private readonly handlers: CodexHandlers, private readonly timeoutMs = 15_000, maxFrameBytes = 2 * 1024 * 1024) {
    this.maxFrameBytes = maxFrameBytes
    process.stdout.setEncoding('utf8')
    process.stdout.on('data', this.receive)
    process.stdout.once('end', () => this.fail(new Error('Codex transport ended.')))
    process.stdout.once('error', () => this.fail(new Error('Codex output failed.')))
    process.stdin.on('error', () => this.fail(new Error('Codex input failed.')))
    void process.exited.then(() => this.fail(new Error('Codex process exited.')), () => this.fail(new Error('Codex process lost.')))
  }
  private fail(error: Error) {
    if (this.failure) return
    this.failure = error
    for (const call of this.calls.values()) { clearTimeout(call.timer); call.reject(error) }
    this.calls.clear()
    for (const controller of this.requests.values()) controller.abort()
    this.requests.clear()
    try { this.handlers.failure(error) } catch { /* The transport is already unusable. */ }
  }
  private send(value: unknown) {
    if (this.failure) throw this.failure
    const line = JSON.stringify(value) + '\n'
    if (Buffer.byteLength(line) > this.maxFrameBytes) throw new Error('Codex request exceeds the transport limit.')
    if (this.process.stdin.writableLength > this.maxFrameBytes * 2) {
      const error = new Error('Codex transport backpressure exceeded.')
      this.fail(error); throw error
    }
    this.process.stdin.write(line, error => { if (error) this.fail(new Error('Codex write failed.')) })
  }
  private receive = (chunk: string) => {
    if (this.failure) return
    this.buffer += chunk
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      try {
        if (Buffer.byteLength(line) > this.maxFrameBytes) throw new Error()
        const message: unknown = JSON.parse(line)
        if (!codexRecord(message)) throw new Error()
        this.message(message)
      } catch { this.fail(new Error('Invalid Codex protocol frame.')); return }
      if (this.failure) return
    }
    if (Buffer.byteLength(this.buffer) > this.maxFrameBytes) this.fail(new Error('Codex frame exceeds the transport limit.'))
  }
  private message(message: CodexRecord) {
    if (typeof message.method === 'string') {
      if (message.params !== undefined && !codexRecord(message.params)) throw new Error()
      const params = message.params as CodexRecord || {}
      if ('id' in message) {
        const id = message.id
        if (typeof id !== 'string' && typeof id !== 'number') throw new Error()
        if (this.requests.has(id) || this.requests.size >= 32) throw new Error()
        const controller = new AbortController()
        this.requests.set(id, controller)
        void Promise.resolve().then(() => this.handlers.request(message.method as string, params, controller.signal)).then(
          result => { if (!controller.signal.aborted && !this.failure) this.send({ id, result }) },
          () => { if (!controller.signal.aborted && !this.failure) this.send({ id, error: { code: -32601, message: 'Request unavailable in this integration' } }) },
        ).catch(() => this.fail(new Error('Codex server request failed.'))).finally(() => {
          if (this.requests.get(id) === controller) this.requests.delete(id)
        })
      } else {
        if (message.method === 'serverRequest/resolved' && (typeof params.requestId === 'string' || typeof params.requestId === 'number')) {
          this.requests.get(params.requestId)?.abort()
          this.requests.delete(params.requestId)
        }
        this.handlers.notification(message.method, params)
      }
      return
    }
    if (typeof message.id !== 'number' || ('result' in message) === ('error' in message)) throw new Error()
    const call = this.calls.get(message.id)
    if (!call) return // A duplicate response cannot resolve another request.
    this.calls.delete(message.id); clearTimeout(call.timer)
    if ('error' in message) {
      if (!codexRecord(message.error) || typeof message.error.code !== 'number') { call.reject(new Error('Invalid Codex error.')); throw new Error() }
      // Never propagate raw native error details, which can contain local auth diagnostics.
      const writerBusy = (call.method==='thread/resume'||call.method==='thread/fork') &&
        typeof message.error.message==='string' && /already has an active writer\b/i.test(message.error.message)
      call.reject(new CodexRpcError(message.error.code, call.method,writerBusy))
    } else call.resolve(message.result)
  }
  request(method: string, params: CodexRecord): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.calls.size >= 64) return Promise.reject(new Error('Too many Codex requests.'))
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error('Codex request timed out: ' + method)), this.timeoutMs)
      this.calls.set(id, { resolve, reject, timer, method })
      try { this.send({ id, method, params }) }
      catch (error) { clearTimeout(timer); this.calls.delete(id); reject(error) }
    })
  }
  notify(method: string, params: CodexRecord = {}) { this.send({ method, params }) }
  close() {
    if (!this.closing) {
      this.fail(new Error('Codex connection closed.'))
      this.process.stdout.removeListener('data', this.receive)
      this.buffer = ''
      this.closing = Promise.resolve().then(() => this.process.stop())
    }
    return this.closing
  }
}
