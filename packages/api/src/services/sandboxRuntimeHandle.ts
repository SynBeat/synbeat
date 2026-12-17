import type { ApprovalService, RelayDispatchInput, RelayDispatchResult, RelayDispatcher, RelayTurnContext, RuntimeStreamEvent, RuntimeSubmitHandle, RuntimeTurnResult } from '@synbeat/types'
import type { SandboxLaunchSpec } from '../worker/sandboxProvider.js'
import type { ExecutorAgentConfig, ExecutorCommand } from '@synbeat/types'
import { getDatabase, recordEvent } from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { SandboxExecutionManager } from './sandboxExecutionManager.js'

class EventQueue {
  private values: RuntimeStreamEvent[] = []
  private waiters: Array<(value: IteratorResult<RuntimeStreamEvent>) => void> = []
  private ended = false
  push(value: RuntimeStreamEvent) { if (this.ended) return; const waiter = this.waiters.shift(); if (waiter) waiter({ done: false, value }); else this.values.push(value) }
  end() { this.ended = true; while (this.waiters.length) this.waiters.shift()!({ done: true, value: undefined }) }
  iterate(): AsyncIterable<RuntimeStreamEvent> { return { [Symbol.asyncIterator]: () => ({ next: () => this.next() }) } }
  private next(): Promise<IteratorResult<RuntimeStreamEvent>> { const value = this.values.shift(); if (value) return Promise.resolve({ done: false, value }); if (this.ended) return Promise.resolve({ done: true, value: undefined }); return new Promise((resolve) => this.waiters.push(resolve)) }
}

/**
 * Field-wise comparison of the seven relay-context fields. Deliberately not
 * JSON.stringify: key ordering from untrusted input must not affect the result.
 */
export function sameRelayContext(a: RelayTurnContext | undefined, b: RelayTurnContext): boolean {
  if (!a) return false
  return a.organizationId === b.organizationId
    && a.roomId === b.roomId
    && a.fromAgentId === b.fromAgentId
    && a.messageId === b.messageId
    && a.chainId === b.chainId
    && a.hop === b.hop
    && a.requesterUserId === b.requesterUserId
}

export function createSandboxRuntimeHandle(input: {
  runId: string
  manager: SandboxExecutionManager
  spec: SandboxLaunchSpec
  agent: ExecutorAgentConfig
  submit: Extract<ExecutorCommand, { type: 'submit' }>
  approvals: ApprovalService
  /** Authoritative relay context captured at submit time (from the job row,
   * never client-claimed) plus the dispatcher the sandbox may call through it. */
  relay?: { dispatcher: RelayDispatcher; context: RelayTurnContext }
}): RuntimeSubmitHandle {
  const queue = new EventQueue()
  const abort = new AbortController()
  let terminalEvent: RuntimeStreamEvent | undefined
  const result = input.manager.execute({
    spec: input.spec, agent: input.agent, submit: input.submit, signal: abort.signal,
    onTiming: (timing) => {
      try {
        recordEvent(new HubDatabaseAdapter(getDatabase(), input.spec.grant.payload.organizationId),
          'sandbox', '', 'runtime.sandbox.timing', 'runtime_run', input.runId, timing)
      } catch { /* telemetry cannot interrupt execution */ }
    },
    onEvent: (event) => {
      if (event.type !== 'agent_event') return
      if (event.event.type === 'run.completed' || event.event.type === 'run.failed' || event.event.type === 'run.cancelled') {
        terminalEvent = event.event
      } else {
        queue.push(event.event)
      }
    },
    decideApproval: async (request) => {
      const persisted = await input.approvals.createRequest({
        sessionId: request.sessionId, toolName: request.toolName, toolInput: request.toolInput,
        severity: request.severity, summary: request.summary, timeoutMs: request.timeoutMs,
      })
      const decision = await input.approvals.waitForDecision(persisted.id, persisted.timeoutMs)
      return { decision: decision === 'approved' ? 'approved' : 'rejected', ...(decision === 'timeout' ? { reason: 'approval_timeout' } : {}) }
    },
    ...(input.relay ? {
      dispatchRelay: async (request: { requestId: string; context: RelayTurnContext; input: RelayDispatchInput }): Promise<RelayDispatchResult> => {
        // Sandbox contents are untrusted: the echoed context is only compared
        // against the Hub-held authoritative copy, and even on a match the
        // dispatch uses the Hub's own object — the echo never contributes
        // authorization data.
        if (!sameRelayContext(request.context, input.relay!.context)) {
          try {
            recordEvent(
              new HubDatabaseAdapter(getDatabase(), input.relay!.context.organizationId),
              'sandbox', '', 'runtime.relay_context_mismatch', 'runtime_run', input.runId,
              {
                session_id: input.spec.grant.payload.systemSessionId,
                room_id: input.relay!.context.roomId,
                from_agent_id: input.relay!.context.fromAgentId,
                request_id: request.requestId,
              },
            )
          } catch { /* auditing must not mask the denial */ }
          return { ok: false, error: 'Relay context mismatch' }
        }
        return input.relay!.dispatcher.dispatch(input.relay!.context, request.input)
      },
    } : {}),
  }).then(({ result }) => {
    // A terminal Run event is published only after cleanup or a successful
    // transition to idle with this Run's model authority revoked.
    if (terminalEvent) queue.push(terminalEvent)
    return result
  }).catch((error): RuntimeTurnResult => ({ error: error instanceof Error ? error.message : String(error) })).finally(() => queue.end())
  return {
    runId: input.runId,
    events: queue.iterate(),
    result,
    cancel: async () => {
      abort.abort()
      await input.approvals.cancelAllPending(input.spec.grant.payload.systemSessionId).catch(() => undefined)
      await result
    },
  }
}
