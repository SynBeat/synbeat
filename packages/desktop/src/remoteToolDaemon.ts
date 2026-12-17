import { createHash } from 'node:crypto'
import { parseRemoteToolCall, parseRemoteToolResult, remoteToolCallJson, REMOTE_TOOL_GRANT_MAX_TTL_MS } from '@synbeat/types'
import type { RemoteToolCall, RemoteToolOperation, RemoteToolResult } from '@synbeat/types'

export interface ToolCallJournal {
  claimToolCall(id: string, digest: string, runKey: string, mutating: boolean): { fresh: boolean; result: RemoteToolResult | null }
  finishToolCall(id: string, digest: string, result: RemoteToolResult): RemoteToolResult
}
export interface ToolCallAuthority {
  /** A locally verified connection lease, never taken straight from a model request. */
  leaseUntil: number
  execute(operation: RemoteToolOperation, signal: AbortSignal): Promise<{ output: string }>
}
/** Use only when refusal is known to precede any mutation; other errors are uncertain. */
export class RemoteToolDenied extends Error {}
export function toolRunKey(call: RemoteToolCall): string {
  const s = call.scope
  return createHash('sha256').update(JSON.stringify([s.organizationId, s.userId, s.agentId, s.sessionId, s.runId])).digest('hex')
}
interface ActiveCall {
  digest: string
  controller: AbortController
  result: Promise<RemoteToolResult>
  settled: Promise<void>
}

/**
 * No model, chat history or Agent Loop. Only trusted host authorization, bounded
 * tool execution and durable delivery receipts. One operation at a time avoids
 * overlapping filesystem mutations after an uncertain cancellation.
 */
export class RemoteToolDaemon {
  private readonly active = new Map<string, ActiveCall>()
  private closing = false
  constructor(private readonly input: {
    journal: ToolCallJournal
    /** Must check local consent, account, session, node epoch, Run and workspace. */
    authorize(call: RemoteToolCall): Promise<ToolCallAuthority>
    now?: () => number
  }) {}

  private now() { return (this.input.now || Date.now)() }
  private async authorize(call: RemoteToolCall) {
    if (this.closing) throw new RemoteToolDenied('Tool daemon is closed.')
    const now = this.now()
    if (call.deadlineAt <= now || call.deadlineAt > now + REMOTE_TOOL_GRANT_MAX_TTL_MS) throw new RemoteToolDenied('Tool call deadline is invalid or expired.')
    const authority = await this.input.authorize(parseRemoteToolCall(call))
    if (this.closing || !Number.isSafeInteger(authority.leaseUntil) || authority.leaseUntil <= this.now() || authority.leaseUntil > this.now() + 45_000) throw new RemoteToolDenied('Local tool authority has expired or its lease is invalid.')
    return authority
  }

  async dispatch(value: unknown): Promise<RemoteToolResult> {
    const call = parseRemoteToolCall(value)
    const digest = createHash('sha256').update(remoteToolCallJson(call)).digest('hex')
    // Even a cached reply requires current device-owner authorization.
    const authority = await this.authorize(call)
    const active = this.active.get(call.id)
    if (active) {
      if (active.digest !== digest) throw new RemoteToolDenied('Tool call ID has different arguments.')
      return parseRemoteToolResult(await active.result)
    }
    if (this.active.size) throw new RemoteToolDenied('Local tool environment is busy.')
    const receipt = this.input.journal.claimToolCall(call.id, digest, toolRunKey(call), call.operation.operation !== 'read')
    if (!receipt.fresh) {
      if (receipt.result) return parseRemoteToolResult(receipt.result)
      // A previous process claimed this call. It may have acted before crashing.
      return this.finish(call, digest, 'uncertain', 'Device restarted or a previous delivery is unresolved. This operation was not replayed.')
    }
    const item: ActiveCall = { digest, controller: new AbortController(), result: Promise.resolve(null as never), settled: Promise.resolve() }
    this.active.set(call.id, item)
    // Defer execution so duplicate delivery sees the claim and active promise.
    item.result = Promise.resolve().then(() => this.run(call, digest, authority, item))
    void item.result.finally(async () => {
      await item.settled
      if (this.active.get(call.id) === item) this.active.delete(call.id)
    }).catch(() => undefined)
    return parseRemoteToolResult(await item.result)
  }

  private finish(call: RemoteToolCall, digest: string, status: 'denied' | 'uncertain', error: string) {
    return this.input.journal.finishToolCall(call.id, digest, { version: 1, id: call.id, digest, status, error: error.replace(/\0/g, '\uFFFD').slice(0, 8192) || 'Tool call failed.' })
  }

  private async run(call: RemoteToolCall, digest: string, authority: ToolCallAuthority, item: ActiveCall): Promise<RemoteToolResult> {
    const { signal } = item.controller
    let started = false, checking = false
    let leaseUntil = Math.min(authority.leaseUntil, this.now() + 45_000)
    const check = () => {
      if (this.closing || this.now() >= call.deadlineAt || this.now() >= leaseUntil) item.controller.abort()
      if (checking || signal.aborted) return
      checking = true
      void this.authorize(call).then(next => {
        leaseUntil = Math.min(next.leaseUntil, this.now() + 45_000)
      }, () => item.controller.abort()).finally(() => { checking = false })
    }
    const timer = setInterval(check, 250)
    timer.unref?.()
    let abort!: () => void
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new Error('Tool authority expired or execution was stopped.'))
      signal.addEventListener('abort', abort, { once: true })
    })
    const execution = Promise.resolve().then(async () => {
      signal.throwIfAborted()
      await this.authorize(call)
      signal.throwIfAborted()
      started = true
      return authority.execute(parseRemoteToolCall(call).operation, signal)
    })
    // Retain the busy slot until the executor actually settles, including when
    // an abort-ignoring executor finishes after we have reported uncertainty.
    item.settled = execution.then(() => undefined, () => undefined)
    try {
      if (signal.aborted) abort()
      const value = await Promise.race([execution, cancelled])
      signal.throwIfAborted()
      await Promise.race([this.authorize(call), cancelled])
      signal.throwIfAborted()
      const result = parseRemoteToolResult({ version: 1, id: call.id, digest, status: 'completed', output: value.output })
      return this.input.journal.finishToolCall(call.id, digest, result)
    } catch (error) {
      const status = !started || error instanceof RemoteToolDenied || call.operation.operation === 'read' ? 'denied' : 'uncertain'
      return this.finish(call, digest, status, error instanceof Error ? error.message : 'Tool outcome is unknown.')
    } finally {
      clearInterval(timer)
      signal.removeEventListener('abort', abort)
      // If execution has settled, release only after the durable receipt above.
      await Promise.resolve()
    }
  }

  async cancel(value: unknown): Promise<void> {
    const call = parseRemoteToolCall(value)
    await this.authorize(call)
    const item = this.active.get(call.id)
    const digest = createHash('sha256').update(remoteToolCallJson(call)).digest('hex')
    if (!item) {
      // Cancellation may arrive before the corresponding delivery. Persist a
      // tombstone so that a delayed command cannot execute afterwards.
      const receipt = this.input.journal.claimToolCall(call.id, digest, toolRunKey(call), call.operation.operation !== 'read')
      if (!receipt.result) this.finish(call, digest, receipt.fresh ? 'denied' : 'uncertain', receipt.fresh ? 'Cancelled before execution.' : 'Previous delivery is unresolved; cancellation did not replay it.')
      return
    }
    if (item.digest !== digest) throw new RemoteToolDenied('Cancellation does not match the tool call.')
    item.controller.abort()
  }

  async close(): Promise<void> {
    this.closing = true
    const active = [...this.active.values()]
    for (const item of active) item.controller.abort()
    await Promise.allSettled(active.map(async item => { try { await item.result } finally { await item.settled } }))
  }
}
