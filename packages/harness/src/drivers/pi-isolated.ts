import type { RuntimeFollowupExecutor, RuntimeScheduleExecutor } from '@synbeat/types'
import { randomUUID } from 'node:crypto'
import type { RemoteToolExecutor } from '../remote-tool-client.js'
import { Worker } from 'node:worker_threads'
import type {
  ApprovalService,
  InterruptState,
  RelayDispatcher,
  RuntimeCompactionResult,
  RuntimeDriver,
  RuntimeMessageDeliveryMode,
  RuntimeSessionRef,
  RuntimeSessionRequest,
  RuntimeStreamEvent,
  RuntimeSubmitHandle,
  RuntimeSubmitRequest,
  RuntimeTurnResult,
  RuntimeMemoryExecutor,
} from '@synbeat/types'
import { getApprovalService } from '../approval-service.js'
import { getRelayDispatcher } from '../relay-dispatcher.js'
import { AsyncEventQueue } from '../runtime-event-queue.js'
import { PI_RUNTIME_DESCRIPTOR, PI_RUNTIME_FEATURES } from './pi-features.js'
import { cloudPiWorkerReserve, PiWorkerReserve } from './pi-worker-reserve.js'
import type {
  PiWorkerCallback,
  PiWorkerCallbackMessage,
  PiWorkerCallbackValue,
  PiWorkerChildMessage,
  PiWorkerRequest,
  PiWorkerRequestValue,
} from './pi-worker-protocol.js'

interface PendingRpc {
  resolve: (value: PiWorkerRequestValue) => void
  reject: (error: Error) => void
}

interface PendingRun {
  queue: AsyncEventQueue<RuntimeStreamEvent>
  resolve: (result: RuntimeTurnResult) => void
}

export interface PiIsolatedDriverOptions {
  /** Reserve unused, module-loaded workers for subsequent cloud tasks. */
  reserveWorker?: boolean | PiWorkerReserve
  diagnosticContext?: { jobId: string; attempt: number }
  memory?: RuntimeMemoryExecutor
  schedule?: RuntimeScheduleExecutor
  followup?: RuntimeFollowupExecutor
  approvalService?: ApprovalService
  relay?: { dispatcher: RelayDispatcher }
  workerFactory?: () => Worker
  remoteTools?: RemoteToolExecutor
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function piWorkerUrl(): URL {
  return new URL(import.meta.url.endsWith('.ts') ? './pi-worker.ts' : './pi-worker.js', import.meta.url)
}

const cloudFeatures = (room: boolean) => ({ remoteTools: true, memory: true, followup: !room, schedule: !room })
const managedWorker = (features: Record<string, boolean>) => new Worker(piWorkerUrl(), { workerData: { ...features, spawnedAt: Date.now() } })

/** The cloud runtime owns this reserve and closes it on shutdown. */
export function createCloudPiWorkerReserve(): PiWorkerReserve {
  const reserve = new PiWorkerReserve()
  for (const room of [false, true]) {
    const features = cloudFeatures(room)
    reserve.prewarm(JSON.stringify(features), () => managedWorker(features))
  }
  return reserve
}

/**
 * Runs the complete Pi runtime in a worker thread. Any synchronous extension
 * code can stall only this worker,
 * never the Hub API event loop.
 */
export class PiIsolatedDriver implements RuntimeDriver {
  readonly descriptor = PI_RUNTIME_DESCRIPTOR
  readonly features = PI_RUNTIME_FEATURES
  private readonly approvalService: ApprovalService
  private readonly relay?: { dispatcher: RelayDispatcher }
  private readonly workerFactory: () => Worker
  private readonly remoteTools?: RemoteToolExecutor
  private readonly memory?: RuntimeMemoryExecutor
  private readonly schedule?: RuntimeScheduleExecutor
  private readonly followup?: RuntimeFollowupExecutor
  private readonly toolCallbacks = new Map<number, { runId: string; controller: AbortController }>()
  private worker?: Worker
  private nextRequestId = 1
  private readonly pending = new Map<number, PendingRpc>()
  private readonly runs = new Map<string, PendingRun>()
  private readonly interruptStates = new Map<string, InterruptState>()
  private readonly runSessions = new Map<string, string>()
  private readonly systemSessionIds = new Map<string, string>()
  private readonly sessionIds = new Set<string>()
  private readonly expectedWorkerExits = new WeakSet<Worker>()
  private failedWorker?: Worker
  private disposed = false

  /** Dedicated cloud tool Runs must also be cancellable during session startup. */
  async dispose(): Promise<void> { this.disposed = true; await this.forceTerminate('Pi driver disposed') }

  constructor(options: PiIsolatedDriverOptions = {}) {
    this.approvalService = options.approvalService ?? getApprovalService()
    // The builtin registry constructs this driver with no options, so an
    // installed platform dispatcher (sandbox executor under a relay-bearing
    // RunGrant) is the only way send_to_agent appears there. The Hub's local
    // mode passes an explicit relay via options, which always wins.
    this.relay = options.relay ?? (getRelayDispatcher() ? { dispatcher: getRelayDispatcher()! } : undefined)
    this.remoteTools = options.remoteTools
    this.memory=options.memory
    this.followup=options.followup
    this.schedule=options.schedule
    if(this.memory&&!this.remoteTools)throw new Error('Cloud memory requires a managed remote-tool session.')
    if (this.remoteTools && options.workerFactory) throw new Error('Remote tools require the managed Pi worker factory.')
    const features = { remoteTools: Boolean(this.remoteTools), memory: Boolean(this.memory), followup: Boolean(this.followup), schedule: Boolean(this.schedule) }
    const create = () => managedWorker(features)
    const reserve = options.reserveWorker instanceof PiWorkerReserve ? options.reserveWorker : cloudPiWorkerReserve
    this.workerFactory = options.workerFactory ?? (() => {
      const worker = options.reserveWorker ? reserve.take(JSON.stringify(features), create, options.diagnosticContext) : create()
      if (!options.reserveWorker && process.env.SYNBEAT_EXECUTION_DIAGNOSTICS === '1') {
        try { console.info('[pi-worker-acquired]', JSON.stringify({ ...options.diagnosticContext, threadId: worker.threadId })) } catch { /* Observational only. */ }
      }
      return worker
    })
  }

  async canUse(): Promise<{ usable: boolean; reason?: string }> {
    return await this.call({ method: 'canUse', args: [] }) as { usable: boolean; reason?: string }
  }

  async createSession(request: RuntimeSessionRequest): Promise<RuntimeSessionRef> {
    const opening = this.call({ method: 'createSession', args: [request] })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const remaining = request.deadlineAt ? request.deadlineAt - Date.now() : undefined
      if (remaining !== undefined && remaining <= 0) throw new Error('Pi session initialization exceeded the Agent Run time limit')
      const session = await (remaining === undefined
        ? opening
        : Promise.race([
            opening,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Pi session initialization exceeded the Agent Run time limit')), remaining)
            }),
          ])) as RuntimeSessionRef
      this.sessionIds.add(session.id)
      this.systemSessionIds.set(session.id, request.systemSessionId || this.systemSessionIds.get(session.id) || session.id)
      return session
    } catch (error) {
      if (request.deadlineAt && Date.now() >= request.deadlineAt) {
        await this.forceTerminate('Pi session initialization exceeded the Agent Run time limit')
      }
      throw error
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  submit(session: RuntimeSessionRef, request: RuntimeSubmitRequest): RuntimeSubmitHandle {
    const bridgeRunId = randomUUID()
    const queue = new AsyncEventQueue<RuntimeStreamEvent>()
    let resolveResult!: (result: RuntimeTurnResult) => void
    const result = new Promise<RuntimeTurnResult>((resolve) => { resolveResult = resolve })
    this.runs.set(bridgeRunId, { queue, resolve: resolveResult })
    this.runSessions.set(bridgeRunId, session.id)
    void this.call({ method: 'submit', args: [bridgeRunId, session, request] }).catch((error) => {
      const pending = this.runs.get(bridgeRunId)
      if (!pending) return
      const message = errorMessage(error)
      pending.queue.push({ type: 'run.failed', runId: bridgeRunId, source: 'pi', message })
      pending.queue.end()
      pending.resolve({ runtimeSessionId: session.id, error: message })
      this.finishRun(bridgeRunId)
    })
    return {
      runId: bridgeRunId,
      events: queue.iterate(),
      result,
      cancel: () => this.cancelTurn(session, bridgeRunId),
      forceTerminate: (reason) => this.forceTerminate(reason || 'Pi run exceeded its cancellation grace period'),
    }
  }

  async cancelTurn(_session: RuntimeSessionRef, runId: string): Promise<void> {
    for (const item of this.toolCallbacks.values()) if (item.runId === runId) item.controller.abort()
    await this.call({ method: 'cancel', args: [runId] })
  }

  async sendMessage(session: RuntimeSessionRef, runId: string, message: string, mode: RuntimeMessageDeliveryMode): Promise<void> {
    await this.call({ method: 'sendMessage', args: [session, runId, message, mode] })
  }

  async compactSession(session: RuntimeSessionRef, instructions?: string): Promise<RuntimeCompactionResult> {
    return await this.call({ method: 'compactSession', args: [session, instructions] }) as RuntimeCompactionResult
  }

  getInterruptState(sessionId: string): InterruptState | undefined {
    return this.interruptStates.get(sessionId)
  }

  clearInterruptState(sessionId: string): void {
    this.interruptStates.delete(sessionId)
    void this.call({ method: 'clearInterruptState', args: [sessionId] }).catch(() => undefined)
  }

  async closeSession(session: RuntimeSessionRef): Promise<void> {
    if (this.worker) await this.call({ method: 'closeSession', args: [session] })
    this.interruptStates.delete(session.id)
    this.sessionIds.delete(session.id)
    this.systemSessionIds.delete(session.id)
    if (this.sessionIds.size === 0 && this.pending.size === 0 && this.runs.size === 0) {
      const worker = this.worker
      if (worker) {
        // A Pi worker owns SDK state and keeps the Node event loop alive even
        // after its last native session is closed. Retire it when idle; a
        // later session will lazily create a fresh worker.
        this.expectedWorkerExits.add(worker)
        if (this.worker === worker) this.worker = undefined
        await worker.terminate().catch(() => undefined)
      }
    }
  }

  /** Forwarded to the worker's adapter: rebuild the native session so the
   * next real submit skips the cold-start chain. Direct-message sessions
   * only; see PiAdapter.prewarm. */
  async prewarm(session: RuntimeSessionRef, request: Pick<RuntimeSubmitRequest, 'systemPrompt' | 'history' | 'contextCheckpoint'> & { deadlineAt?: number }): Promise<void> {
    if (this.runs.size) return
    const deadline = request.deadlineAt ?? Date.now() + 30_000
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.call({ method: 'prewarm', args: [session, request] }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Pi prewarm timed out')), remaining) }),
      ])
    } catch (error) {
      if (Date.now() >= deadline && !this.runs.size) await this.forceTerminate('Pi prewarm timed out')
      throw error
    } finally { if (timer) clearTimeout(timer) }
  }

  private async forceTerminate(reason: string): Promise<void> {
    const worker = this.worker
    if (!worker) return
    this.onWorkerFailure(new Error(reason), worker)
    await worker.terminate().catch(() => undefined)
  }

  private ensureWorker(): Worker {
    if (this.disposed) throw new Error('Pi driver is disposed.')
    if (this.worker) return this.worker
    const worker = this.workerFactory()
    this.worker = worker
    this.failedWorker = undefined
    worker.on('message', (message: PiWorkerChildMessage) => { if (this.worker === worker) void this.onMessage(message) })
    worker.on('error', (error) => { if (this.worker === worker) this.onWorkerFailure(error, worker) })
    worker.on('exit', (code) => {
      const current = this.worker === worker
      if (current) this.worker = undefined
      if (this.expectedWorkerExits.has(worker)) return
      if (current && this.failedWorker !== worker) this.onWorkerFailure(new Error(`Pi worker exited with code ${code}`), worker)
    })
    return worker
  }

  private call(request: PiWorkerRequest): Promise<PiWorkerRequestValue> {
    const worker = this.ensureWorker()
    const id = this.nextRequestId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try { worker.postMessage({ type: 'request', id, request }) }
      catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private async onMessage(message: PiWorkerChildMessage): Promise<void> {
    if (message.type === 'ready') return
    if (message.type === 'callback_cancel') {
      this.toolCallbacks.get(message.id)?.controller.abort()
      return
    }
    if (message.type === 'response') {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.ok) pending.resolve(message.value)
      else pending.reject(new Error(message.error || 'Pi worker request failed'))
      return
    }
    if (message.type === 'event') {
      this.runs.get(message.bridgeRunId)?.queue.push(message.event)
      return
    }
    if (message.type === 'run_result') {
      const run = this.runs.get(message.bridgeRunId)
      if (!run) return
      const sessionId = this.runSessions.get(message.bridgeRunId)
      if (sessionId && message.interruptState) this.interruptStates.set(sessionId, message.interruptState)
      run.queue.end()
      run.resolve(message.result)
      this.finishRun(message.bridgeRunId)
      return
    }
    await this.handleCallback(message)
  }

  private async handleCallback(message: PiWorkerCallbackMessage): Promise<void> {
    const worker = this.worker
    if (!worker) return
    const controller = new AbortController()
    if (message.callback.method === 'tool.execute'||message.callback.method==='memory.execute'||message.callback.method==='followup.execute'||message.callback.method==='schedule.execute') this.toolCallbacks.set(message.id, { runId: message.callback.args[0], controller })
    try {
      const value = await this.executeCallback(message.callback, controller.signal)
      if (this.worker === worker) worker.postMessage({ type: 'callback_response', id: message.id, ok: true, value })
    } catch (error) {
      if (this.worker === worker) {
        try { worker.postMessage({ type: 'callback_response', id: message.id, ok: false, error: errorMessage(error) }) }
        catch { /* the worker exited while the Hub callback was settling */ }
      }
    } finally { if (this.toolCallbacks.get(message.id)?.controller === controller) this.toolCallbacks.delete(message.id) }
  }

  private async executeCallback(callback: PiWorkerCallback, signal: AbortSignal): Promise<PiWorkerCallbackValue> {
    switch (callback.method) {
      case 'schedule.execute': {
        const [runId,toolCallId,operation]=callback.args
        const runtimeSessionId=this.runSessions.get(runId),sessionId=runtimeSessionId?this.systemSessionIds.get(runtimeSessionId):undefined
        if(!this.schedule||!sessionId||!this.runs.has(runId))throw new Error('Schedule Run is not authorized.')
        return this.schedule({sessionId,runId,toolCallId,operation},signal)
      }
      case 'followup.execute': {
        const [runId,toolCallId,operation]=callback.args
        const runtimeSessionId=this.runSessions.get(runId),sessionId=runtimeSessionId?this.systemSessionIds.get(runtimeSessionId):undefined
        if(!this.followup||!sessionId||!this.runs.has(runId))throw new Error('Follow-up Run is not authorized.')
        return this.followup({sessionId,runId,toolCallId,operation},signal)
      }
      case 'memory.execute': {
        const [runId,toolCallId,operation]=callback.args,runtimeSessionId=this.runSessions.get(runId),sessionId=runtimeSessionId?this.systemSessionIds.get(runtimeSessionId):undefined
        if(!this.memory||!sessionId||!this.runs.has(runId))throw new Error('Memory Run is not authorized.')
        return this.memory({sessionId,runId,toolCallId,operation},signal)
      }
      case 'tool.execute': {
        const [runId, toolCallId, operation] = callback.args
        const runtimeSessionId = this.runSessions.get(runId)
        const sessionId = runtimeSessionId ? this.systemSessionIds.get(runtimeSessionId) : undefined
        if (!this.remoteTools || !sessionId || !this.runs.has(runId)) throw new Error('Remote tool Run is not authorized.')
        return this.remoteTools({ sessionId, runId, toolCallId, operation }, signal)
      }
      case 'approval.create': return this.approvalService.createRequest(callback.args[0])
      case 'approval.wait': return this.approvalService.waitForDecision(callback.args[0], callback.args[1])
      case 'approval.cancelAll': await this.approvalService.cancelAllPending(callback.args[0]); return undefined
      case 'relay.dispatch': {
        if (!this.relay) return { ok: false, error: '本次运行没有群内智能体协作授权。' }
        return this.relay.dispatcher.dispatch(callback.args[0], callback.args[1])
      }
    }
  }

  private onWorkerFailure(error: Error, worker = this.worker): void {
    if (worker && this.failedWorker === worker) return
    this.failedWorker = worker
    for (const item of this.toolCallbacks.values()) item.controller.abort()
    this.toolCallbacks.clear()
    if (worker && this.worker === worker) this.worker = undefined
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    for (const [runId, run] of this.runs) {
      run.queue.push({ type: 'run.failed', runId, source: 'pi', message: error.message })
      run.queue.end()
      run.resolve({ runtimeSessionId: this.runSessions.get(runId), error: error.message })
    }
    this.runs.clear()
    this.runSessions.clear()
    for (const sessionId of this.sessionIds) void this.approvalService.cancelAllPending(sessionId).catch(() => undefined)
    this.sessionIds.clear()
    this.systemSessionIds.clear()
  }

  private finishRun(runId: string): void {
    for (const item of this.toolCallbacks.values()) if (item.runId === runId) item.controller.abort()
    this.runs.delete(runId)
    this.runSessions.delete(runId)
  }
}
