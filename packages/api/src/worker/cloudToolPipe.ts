import { createHash } from 'node:crypto'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { canonicalJson } from '@synbeat/security'
import { parseRemoteToolCall, parseRemoteToolResult, remoteToolCallJson, type RemoteToolCall, type RemoteToolResult, type RemoteToolScope, type SignedRunGrant } from '@synbeat/types'
import type { SandboxToolChannel } from './sandboxProvider.js'

/** One attach per container, one outstanding call. Broken pipes are never replayed. */
export class CloudToolPipe implements SandboxToolChannel {
  private buffer = Buffer.alloc(0)
  private ended = false
  private readonly seen = new Set<string>()
  private control?: { expected: string; digest?: string; resolve(): void; reject(error: Error): void }
  private active = true
  private pending?: { call: RemoteToolCall; resolve(result: RemoteToolResult): void; reject(error: Error): void }
  constructor(private readonly child: ChildProcessWithoutNullStreams, private scope: RemoteToolScope, private deadlineAt: number) {
    child.stderr.resume()
    child.stdout.on('data', (bytes: Buffer) => {
      if (this.ended) return
      this.buffer = Buffer.concat([this.buffer, bytes])
      // JSON escaping can expand a bounded 1 MiB text result by up to six times.
      if (this.buffer.length > 8 * 1024 * 1024) { this.fail(); return }
      try {
        const at = this.buffer.lastIndexOf(10)
        if (at < 0) return
        const lines = this.buffer.subarray(0, at).toString('utf8').split('\n')
        if (lines.length > Number(!!this.pending) + Number(!!this.control)) throw new Error('Unexpected tool response.')
        this.buffer = this.buffer.subarray(at + 1)
        for (const line of lines) {
          const reply = JSON.parse(line)
          if (this.control && reply.type === this.control.expected) {
            if (reply.digest !== this.control.digest) throw new Error('Invalid control acknowledgement.')
            this.control.resolve()
            this.control = undefined
            continue
          }
          const pending = this.pending
          if (!pending) throw new Error('Unexpected tool response.')
          const result = parseRemoteToolResult(reply)
          if (result.id !== pending.call.id || result.digest !== createHash('sha256').update(remoteToolCallJson(pending.call)).digest('hex')) throw new Error('Tool response identity changed.')
          this.pending = undefined
          pending.resolve(result)
          if (result.status === 'uncertain') { this.fail(); return }
        }
      } catch { this.fail() }
    })
    child.once('close', () => this.fail()); child.once('error', () => this.fail()); child.stdin.on('error', () => this.fail())
  }
  private fail(): void {
    if (this.ended) return
    this.ended = true; this.control?.reject(new Error('Cloud tool control channel ended.')); this.control = undefined; this.pending?.reject(new Error('Cloud tool pipe ended; outcome may be unknown.')); this.pending = undefined
    this.buffer = Buffer.alloc(0); this.child.stdin.end(); this.child.kill()
  }
  async execute(value: RemoteToolCall, signal?: AbortSignal): Promise<RemoteToolResult> {
    signal?.throwIfAborted()
    const call = parseRemoteToolCall(value)
    if (this.ended || this.pending || this.control || !this.active) throw new Error('Cloud tool pipe is unavailable or busy.')
    if (canonicalJson(call.scope) !== canonicalJson(this.scope) || call.deadlineAt !== this.deadlineAt
      || Date.now() >= this.deadlineAt || this.seen.has(call.id) || this.seen.size >= 4096) throw new Error('Cloud tool scope expired, changed or was already dispatched.')
    this.seen.add(call.id)
    const abort = () => this.fail()
    let timer: ReturnType<typeof setTimeout>
    const check = () => {
      const remaining = this.deadlineAt - Date.now()
      if (remaining <= 0) abort()
      else timer = setTimeout(check, remaining)
    }
    timer = setTimeout(check, Math.max(1, this.deadlineAt - Date.now()))
    signal?.addEventListener('abort', abort, { once: true })
    try {
      return await new Promise((resolve, reject) => {
        this.pending = { call, resolve, reject }
        this.child.stdin.write(remoteToolCallJson(call) + '\n', error => { if (error) this.fail() })
        if (signal?.aborted) this.fail()
      })
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort) }
  }
  private async sendControl(command: unknown, expected: string, digest?: string): Promise<void> {
    if (this.ended || this.control || (this.pending && (expected !== 'renewed' || this.pending.call.operation.operation !== 'command'))) throw new Error('Cloud tool pipe is unavailable or busy.')
    const timer = setTimeout(() => this.fail(), 10_000)
    try {
      await new Promise<void>((resolve, reject) => {
        this.control = { expected, digest, resolve, reject }
        this.child.stdin.write(JSON.stringify(command) + '\n', error => { if (error) this.fail() })
      })
    } finally { clearTimeout(timer) }
  }
  async authorize(grant: SignedRunGrant): Promise<void> {
    if (this.active || !grant.payload.toolExecution) throw new Error('Tool Run is already active.')
    await this.sendControl({ type: 'authorize', grant }, 'authorized', grant.payloadDigest)
    this.scope = grant.payload.toolExecution.scope; this.deadlineAt = Date.parse(grant.payload.expiresAt)
    this.seen.clear(); this.active = true
  }
  async renew(grant: SignedRunGrant): Promise<void> {
    if (!this.active || !grant.payload.toolExecution) throw new Error('Tool Run is not active.')
    const nextDeadline = Date.parse(grant.payload.expiresAt)
    if (!Number.isFinite(nextDeadline) || nextDeadline <= this.deadlineAt) throw new Error('Tool renewal must advance the deadline.')
    await this.sendControl({ type: 'renew', grant }, 'renewed', grant.payloadDigest)
    this.deadlineAt = nextDeadline
  }
  async deauthorize(): Promise<void> {
    if (!this.active) throw new Error('Tool Run is not active.')
    await this.sendControl({ type: 'deauthorize' }, 'deauthorized')
    this.active = false; this.seen.clear()
  }
  async close(): Promise<void> { this.fail() }
}
