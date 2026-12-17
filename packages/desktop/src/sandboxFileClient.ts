import { randomBytes } from 'node:crypto'
import type { NativeSandboxProcess } from '@synbeat/local-runtime'
import type { NativeToolOperation } from './nativeToolAuthority.js'
import { NativeToolDenied } from './nativeToolAuthority.js'

/** Host side of the builtin-only worker. One outstanding request; any protocol fault retires it. */
export class SandboxFileClient {
  private buffer = Buffer.alloc(0)
  private retired = false
  private pending?: { id: string; resolve(value: { output?: string; base64?: string }): void; reject(error: Error): void }
  constructor(private readonly child: NativeSandboxProcess) {
    child.stderr.resume()
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.retired) return
      this.buffer = Buffer.concat([this.buffer, chunk])
      if (this.buffer.length > 3 * 1024 * 1024) { this.fail('File worker response exceeds its limit.'); return }
      const at = this.buffer.indexOf(10)
      if (at < 0) return
      try {
        if (at !== this.buffer.length - 1 || !this.pending) throw new Error('Unexpected file worker response.')
        const reply = JSON.parse(this.buffer.subarray(0, at).toString('utf8')), pending = this.pending
        this.buffer = Buffer.alloc(0)
        if (reply.version !== 1 || reply.id !== pending.id || Object.keys(reply).some(k => !['version', 'id', 'result', 'error', 'denied', 'code'].includes(k)) || (reply.error === undefined) === (reply.result === undefined) || reply.denied !== undefined && (typeof reply.denied !== 'boolean' || reply.error === undefined) || reply.code !== undefined && (typeof reply.code !== 'string' || !/^[A-Z0-9_]{1,40}$/.test(reply.code) || reply.error === undefined)) throw new Error('Invalid file worker response.')
        if (reply.error !== undefined && (typeof reply.error !== 'string' || reply.error.length > 2048)) throw new Error('Invalid file worker error.')
        if (reply.result !== undefined && (!reply.result || typeof reply.result !== 'object' || Array.isArray(reply.result) || Object.keys(reply.result).some(k => !['output', 'base64'].includes(k)) || Object.values(reply.result).some(v => typeof v !== 'string'))) throw new Error('Invalid file worker result.')
        this.pending = undefined
        if (reply.error !== undefined) pending.reject(Object.assign(reply.denied ? new NativeToolDenied(reply.error) : new Error(reply.error),{code:reply.code}))
        else pending.resolve(reply.result)
      } catch (error) { this.fail(error instanceof Error ? error.message : 'Invalid file worker response.') }
    })
    void child.wait.then(() => this.fail('File worker stopped.'), () => this.fail('File worker failed.'))
    child.stdin.on('error', () => this.fail('File worker input failed.'))
    child.stdout.on('error', () => this.fail('File worker output failed.'))
  }
  private fail(message: string) {
    if (this.retired) return
    this.retired = true
    this.pending?.reject(new Error(message)); this.pending = undefined
    void this.child.stop().catch(() => undefined)
  }
  async execute(operation: NativeToolOperation, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.retired || this.pending) throw new Error('File worker is unavailable or busy.')
    const id = randomBytes(16).toString('hex'), json = JSON.stringify({ version: 1, id, operation })
    if (Buffer.byteLength(json) > 2 * 1024 * 1024) throw new Error('File request is too large.')
    const abort = () => this.fail('File operation cancelled; its outcome may be unknown.')
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await new Promise<{ output?: string; base64?: string }>((resolve, reject) => {
        this.pending = { id, resolve, reject }
        this.child.stdin.write(json + '\n', error => { if (error) this.fail('File worker write failed.') })
        if (signal.aborted) abort()
      })
    } finally { signal.removeEventListener('abort', abort) }
  }
  async close() { this.fail('File worker closed.'); await this.child.stop() }
}
