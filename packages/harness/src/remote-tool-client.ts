import { createHash } from 'node:crypto'
import { toolPreview, parseRemoteToolCall, parseRemoteToolResult, remoteToolCallJson } from '@synbeat/types'
import type { RemoteToolCall, RemoteToolOperation, RemoteToolScope } from '@synbeat/types'

/** Transport must forward abort to the device. It must not replay under a new ID. */
export interface RemoteToolTransport {
  execute(call: RemoteToolCall, signal?: AbortSignal, dispatched?: () => void): Promise<unknown>
}
export interface RemoteToolInvocation {
  sessionId: string
  runId: string
  toolCallId: string
  operation: RemoteToolOperation
}
export type RemoteToolExecutor = (input: RemoteToolInvocation, signal?: AbortSignal) => Promise<{ output: string }>

export class RemoteToolError extends Error {
  constructor(readonly status: 'denied' | 'uncertain', message: string) { super(status === 'uncertain' ? `[uncertain: do not retry automatically] ${message}` : message) }
}

/** One trusted cloud Run binding. Scope and deadline must come from the scheduler. */
export class RemoteToolClient {
  private readonly scope: RemoteToolScope
  private uncertain = false
  private tail: Promise<unknown> = Promise.resolve()
  get requiresReview() { return this.uncertain }
  constructor(scope: RemoteToolScope, private deadlineAt: number, private readonly transport: RemoteToolTransport, private readonly finishReserveMs = 0) {
    this.scope = parseRemoteToolCall({ version: 1, id: 'validate', scope, deadlineAt, operation: { operation: 'read', path: '.' } }).scope
  }
  // Commands stay serial. A transport can release the renewal barrier only
  // after durable dispatch and handoff to a renewal-aware cloud worker.
  private barrier = Promise.resolve()
  renew(work: () => Promise<number>): Promise<void> {
    const renewal = this.barrier.then(async () => {
      const next = await work()
      if (Number.isSafeInteger(next) && next > this.deadlineAt) this.deadlineAt = next
    })
    this.barrier = renewal
    return renewal
  }
  execute(toolCallId: string, operation: RemoteToolOperation, signal?: AbortSignal): Promise<{ output: string }> {
    const pending = this.tail.then(async () => {
      // Renewals take priority over queued calls, including a second renewal
      // arriving while the previous acknowledgement was outstanding.
      for (;;) {
        const gate = this.barrier
        await gate
        if (gate === this.barrier) break
      }
      let release!: () => void
      this.barrier = new Promise<void>(resolve => { release = resolve })
      try {
        return await this.executeNext(toolCallId, operation, signal, operation.operation === 'command' ? release : undefined)
      } finally { release() }
    })
    this.tail = pending.catch(() => undefined)
    return pending
  }
  private async executeNext(toolCallId: string, operation: RemoteToolOperation, signal?: AbortSignal, dispatched?: () => void): Promise<{ output: string }> {
    signal?.throwIfAborted()
    if (!toolCallId || toolCallId.length > 256) throw new Error('Invalid model tool call ID.')
    if (Date.now() >= this.deadlineAt) throw new RemoteToolError('denied', 'Remote tool Run has expired.')
    if (this.finishReserveMs && operation.operation === 'command') {
      const remaining = this.deadlineAt - this.finishReserveMs - Date.now()
      if (operation.timeoutMs > remaining) throw new RemoteToolError('denied', remaining >= 1000
        ? `本轮可用命令时间还剩 ${Math.floor(remaining / 1000)} 秒。请缩短命令超时或汇总已有结果。`
        : '已进入父任务收尾阶段，请汇总已有结果。')
    }
    // Stable across cloud retries/restarts of this Run. Different arguments with
    // a reused model call ID are a conflict, never a second command attempt.
    const id = createHash('sha256').update(JSON.stringify([this.scope, toolCallId])).digest('hex')
    const call = parseRemoteToolCall({ version: 1, id, scope: this.scope, deadlineAt: this.deadlineAt, operation })
    if (this.uncertain && call.operation.operation !== 'read') throw new RemoteToolError('denied', 'This Run has an uncertain tool outcome. Further mutations require owner review and a new authorized Run.')
    const digest = createHash('sha256').update(remoteToolCallJson(call)).digest('hex')
    try {
      const result = parseRemoteToolResult(await this.transport.execute(call, signal, dispatched))
      if (result.id !== id || result.digest !== digest) throw new Error('Remote tool result does not match this operation.')
      if (result.status !== 'completed') throw new RemoteToolError(result.status, result.error!)
      return { output: operation.operation==='command' ? toolPreview(result.output!) : result.output! }
    } catch (error) {
      if (error instanceof RemoteToolError) {
        if (error.status === 'uncertain' && operation.operation !== 'read') this.uncertain = true
        throw error
      }
      if (operation.operation === 'read') throw new RemoteToolError('denied', `Remote read failed. ${error instanceof Error ? error.message : 'Transport failed.'}`)
      this.uncertain = true
      // No network retry here: loss of a reply does not prove lack of effects.
      throw new RemoteToolError('uncertain', `Remote tool outcome is unknown; inspect before any new attempt. ${error instanceof Error ? error.message : 'Transport failed.'}`)
    }
  }
}
