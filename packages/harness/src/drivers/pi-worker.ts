import { parentPort, workerData, threadId } from 'node:worker_threads'
import type { ApprovalService, RelayDispatcher, RuntimeSubmitHandle } from '@synbeat/types'
import { PiAdapter } from '../adapters/pi.js'
import type {
  PiWorkerCallback,
  PiWorkerCallbackResponseMessage,
  PiWorkerCallbackValue,
  PiWorkerChildMessage,
  PiWorkerParentMessage,
  PiWorkerRequest,
  PiWorkerRequestMessage,
  PiWorkerRequestValue,
} from './pi-worker-protocol.js'

if (!parentPort) throw new Error('Pi worker must run in a worker thread')

// Static imports execute before this module body. Measure from the parent so
// SDK loading/compilation is included, unlike the adapter's session timer.
if (process.env.SYNBEAT_EXECUTION_DIAGNOSTICS === '1' && Number.isFinite(workerData?.spawnedAt)) {
  console.info('[pi-worker-startup]', JSON.stringify({ scope: 'worker_bootstrap', threadId, moduleReadyMs: Date.now() - workerData.spawnedAt }))
}

const port = parentPort
let nextCallbackId = 1
const callbackWaiters = new Map<number, { resolve: (value: PiWorkerCallbackValue) => void; reject: (error: Error) => void }>()
const activeRuns = new Map<string, RuntimeSubmitHandle>()

function post(message: PiWorkerChildMessage): void {
  port.postMessage(message)
}

function callback(callback: PiWorkerCallback, signal?: AbortSignal): Promise<PiWorkerCallbackValue> {
  signal?.throwIfAborted()
  const id = nextCallbackId++
  return new Promise<PiWorkerCallbackValue>((resolve, reject) => {
    const abort = () => {
      if (!callbackWaiters.delete(id)) return
      signal?.removeEventListener('abort', abort)
      post({ type: 'callback_cancel', id })
      reject(new Error('Remote tool call was cancelled; its effects may be uncertain.'))
    }
    const finish = <T>(fn: (value: T) => void) => (value: T) => { signal?.removeEventListener('abort', abort); fn(value) }
    callbackWaiters.set(id, { resolve: finish(resolve), reject: finish(reject) })
    post({ type: 'callback', id, callback })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

const approvals: ApprovalService = {
  createRequest: async (request) => await callback({ method: 'approval.create', args: [request] }) as Awaited<ReturnType<ApprovalService['createRequest']>>,
  waitForDecision: async (requestId, timeoutMs) => await callback({ method: 'approval.wait', args: [requestId, timeoutMs] }) as Awaited<ReturnType<ApprovalService['waitForDecision']>>,
  cancelAllPending: async (sessionId) => { await callback({ method: 'approval.cancelAll', args: [sessionId] }) },
  // Decisions are owned by the Hub. These methods are not called by Pi's gate,
  // but forwarding them would incorrectly create a second approval authority.
  approve: async () => { throw new Error('Approval decisions must be made by the Hub') },
  reject: async () => { throw new Error('Approval decisions must be made by the Hub') },
  getPendingRequests: async () => { throw new Error('Pending approvals are owned by the Hub') },
}

const relay: RelayDispatcher = {
  dispatch: async (context, input) => await callback({ method: 'relay.dispatch', args: [context, input] }) as Awaited<ReturnType<RelayDispatcher['dispatch']>>,
}

const driver = new PiAdapter({ approvalService: approvals, relay: { dispatcher: relay },
  ...(workerData?.schedule === true ? { schedule: async(input,signal)=>{
    const bridge=[...activeRuns.entries()].find(([,handle])=>handle.runId===input.runId)?.[0]
    if(!bridge)throw new Error('Schedule Run is no longer active.')
    return await callback({method:'schedule.execute',args:[bridge,input.toolCallId,input.operation]},signal) as import('@synbeat/types').FollowupReceipt
  }} : {}),
  ...(workerData?.followup === true ? { followup: async(input,signal)=>{
    const bridge=[...activeRuns.entries()].find(([,handle])=>handle.runId===input.runId)?.[0]
    if(!bridge)throw new Error('Follow-up Run is no longer active.')
    return await callback({method:'followup.execute',args:[bridge,input.toolCallId,input.operation]},signal) as import('@synbeat/types').FollowupReceipt
  }} : {}),
  ...(workerData?.memory === true ? { memory: async(input,signal)=>{
    const bridge=[...activeRuns.entries()].find(([,handle])=>handle.runId===input.runId)?.[0]
    if(!bridge)throw new Error('Memory Run is no longer active.')
    return await callback({method:'memory.execute',args:[bridge,input.toolCallId,input.operation]},signal) as import('@synbeat/types').AgentMemoryReceipt
  }} : {}),
  ...(workerData?.remoteTools === true ? { remoteTools: async (input, signal) => {
    const bridge = [...activeRuns.entries()].find(([, handle]) => handle.runId === input.runId)?.[0]
    if (!bridge) throw new Error('Remote tool Run is no longer active.')
    return await callback({ method: 'tool.execute', args: [bridge, input.toolCallId, input.operation] }, signal) as { output: string }
  } } : {}),
})

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function drainRun(bridgeRunId: string, handle: RuntimeSubmitHandle): Promise<void> {
  try {
    for await (const event of handle.events) {
      post({ type: 'event', bridgeRunId, event: { ...event, runId: bridgeRunId } })
    }
    const result = await handle.result
    post({ type: 'run_result', bridgeRunId, result, interruptState: driver.getInterruptState(result.runtimeSessionId || '') })
  } catch (error) {
    post({ type: 'run_result', bridgeRunId, result: { error: errorMessage(error) } })
  } finally {
    activeRuns.delete(bridgeRunId)
  }
}

async function execute(request: PiWorkerRequest): Promise<PiWorkerRequestValue> {
  switch (request.method) {
    case 'canUse': return driver.canUse()
    case 'createSession': return driver.createSession(request.args[0])
    case 'submit': {
      const [bridgeRunId, session, submitRequest] = request.args
      const handle = driver.submit(session, submitRequest)
      activeRuns.set(bridgeRunId, handle)
      void drainRun(bridgeRunId, handle)
      return undefined
    }
    case 'cancel': {
      await activeRuns.get(request.args[0])?.cancel()
      return undefined
    }
    case 'sendMessage': {
      const [session, bridgeRunId, message, mode] = request.args
      const nativeRunId = activeRuns.get(bridgeRunId)?.runId
      if (!nativeRunId) throw new Error(`Runtime run is no longer active: ${bridgeRunId}`)
      await driver.sendMessage(session, nativeRunId, message, mode)
      return undefined
    }
    case 'compactSession': return driver.compactSession(request.args[0], request.args[1])
    case 'closeSession': await driver.closeSession(request.args[0]); return undefined
    case 'clearInterruptState': driver.clearInterruptState(request.args[0]); return undefined
    case 'prewarm': await driver.prewarm(request.args[0], request.args[1]); return undefined
  }
}

async function handleRequest(message: PiWorkerRequestMessage): Promise<void> {
  try {
    const value = await execute(message.request)
    post({ type: 'response', id: message.id, ok: true, value })
  } catch (error) {
    post({ type: 'response', id: message.id, ok: false, error: errorMessage(error) })
  }
}

port.on('message', (message: PiWorkerParentMessage) => {
  if (message.type === 'request') {
    void handleRequest(message)
    return
  }
  const response = message as PiWorkerCallbackResponseMessage
  const waiter = callbackWaiters.get(response.id)
  if (!waiter) return
  callbackWaiters.delete(response.id)
  if (response.ok) waiter.resolve(response.value)
  else waiter.reject(new Error(response.error || 'Pi worker callback failed'))
})
post({ type: 'ready', startupMs: Date.now() - (workerData?.spawnedAt ?? Date.now()), heapUsed: process.memoryUsage().heapUsed })
