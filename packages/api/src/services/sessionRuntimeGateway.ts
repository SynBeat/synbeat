import { createBuiltinRuntimeRegistry, RuntimeGateway, type RuntimeDriverRegistry } from '@synbeat/harness'
import type { RuntimeSessionRef, RuntimeSessionRequest, RuntimeSubmitRequest } from '@synbeat/types'

type Resident = {
  ref?: RuntimeSessionRef
  holds: number
  used: number
  created: number
  timer?: ReturnType<typeof setTimeout>
  closing?: Promise<void>
  dirty?: boolean
}

/** Hub-native residency only. Durable conversations remain in the database. */
export class SessionRuntimeGateway extends RuntimeGateway {
  private readonly residents = new Map<string, Resident>()
  private reservation: Promise<unknown> = Promise.resolve()
  private ordinal = 0

  constructor(private readonly policy: { idleMs: number; maxLifetimeMs: number; maxSessions: number }, registry: RuntimeDriverRegistry = createBuiltinRuntimeRegistry()) {
    super(registry)
  }

  private key(request: RuntimeSessionRequest): string {
    return JSON.stringify([request.agentConfig.harnessConfig.organizationId || request.agentConfig.createdBy,
      request.agentConfig.id, request.agentConfig.harnessKind, request.systemSessionId || request.runtimeSession?.id || request.agentConfig.id])
  }

  private find(ref: RuntimeSessionRef): [string, Resident] | undefined {
    return [...this.residents].find(([, value]) => value.ref?.type === ref.type && value.ref.id === ref.id)
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.reservation.then(operation)
    this.reservation = pending.catch(() => undefined)
    return pending
  }

  private async retire(key: string, resident: Resident): Promise<void> {
    if (resident.closing) return resident.closing
    if (resident.holds) throw new Error('Runtime session is busy')
    clearTimeout(resident.timer)
    resident.closing = (async () => {
      if (resident.ref) await super.closeSession(resident.ref)
      if (this.residents.get(key) === resident) this.residents.delete(key)
    })()
    // If closure fails the slot stays unavailable; never reuse uncertain state.
    return resident.closing
  }

  private release(key: string, resident: Resident): void {
    resident.holds--
    resident.used = ++this.ordinal
    if (resident.holds || resident.closing || this.residents.get(key) !== resident) return
    clearTimeout(resident.timer)
    const remaining = resident.dirty ? 1 : Math.min(this.policy.idleMs, resident.created + this.policy.maxLifetimeMs - Date.now())
    resident.timer = setTimeout(() => {
      void this.serialize(async () => {
        if (this.residents.get(key) === resident && !resident.holds) await this.retire(key, resident)
      }).catch(error => console.warn('[runtime] idle session cleanup failed:', error instanceof Error ? error.message : String(error)))
    }, Math.max(1, remaining))
    resident.timer.unref?.()
  }

  override async createSession(request: RuntimeSessionRequest): Promise<RuntimeSessionRef> {
    const key = this.key(request)
    const resident = await this.serialize(async () => {
      if (request.deadlineAt !== undefined && Date.now() >= request.deadlineAt) throw new Error('Runtime session initialization exceeded the Agent Run time limit')
      let current = this.residents.get(key)
      if (current && !current.holds && (current.dirty || Date.now() - current.created >= this.policy.maxLifetimeMs)) {
        await this.retire(key, current)
        current = undefined
      }
      if (!current) {
        if (this.residents.size >= this.policy.maxSessions) {
          const oldest = [...this.residents].filter(([, value]) => !value.holds).sort((a, b) => a[1].used - b[1].used)[0]
          if (!oldest) throw new Error('Runtime capacity is busy; retry when an active Run finishes.')
          await this.retire(...oldest)
        }
        current = { holds: 0, used: ++this.ordinal, created: Date.now() }
        this.residents.set(key, current)
      }
      if (current.closing) throw new Error('Runtime session is closing')
      clearTimeout(current.timer)
      current.holds++
      return current
    })
    try {
      // Driver initialization and model work are outside the reservation lock.
      const ref = await super.createSession(request)
      resident.ref = ref
      return ref
    } catch (error) {
      resident.dirty = true
      throw error
    } finally {
      const initializing = this.sessionInitialization(request)
      if (initializing) {
        void initializing.then(ref => { resident.ref = ref }, () => undefined).finally(() => this.release(key, resident))
      } else this.release(key, resident)
    }
  }

  override submit(session: RuntimeSessionRef, request: RuntimeSubmitRequest) {
    const entry = this.find(session)
    if (!entry || entry[1].closing || entry[1].dirty) throw new Error('Runtime session is no longer resident; reopen it before submitting')
    const [key, resident] = entry
    clearTimeout(resident.timer)
    resident.holds++
    try {
      const handle = super.submit(session, request)
      const result = handle.result.then(value => {
        if (value.error) resident.dirty = true
        return value
      }, error => { resident.dirty = true; throw error }).finally(() => this.release(key, resident))
      return { ...handle, result }
    } catch (error) {
      resident.dirty = true
      this.release(key, resident)
      throw error
    }
  }

  override async prewarm(session: RuntimeSessionRef, request: Parameters<RuntimeGateway['prewarm']>[1]): Promise<void> {
    const entry = this.find(session)
    if (!entry || entry[1].closing) return
    const [key, resident] = entry
    clearTimeout(resident.timer)
    resident.holds++
    try { await super.prewarm(session, request) }
    catch (error) { resident.dirty = true; throw error }
    finally { this.release(key, resident) }
  }

  override async compactSession(session: RuntimeSessionRef, instructions?: string) {
    const entry = this.find(session)
    if (!entry || entry[1].closing) throw new Error('Runtime session is no longer resident; reopen it before compacting')
    const [key, resident] = entry
    clearTimeout(resident.timer)
    resident.holds++
    try { return await super.compactSession(session, instructions) }
    finally { this.release(key, resident) }
  }

  isResident(session: RuntimeSessionRef): boolean {
    const entry = this.find(session)
    return Boolean(entry && !entry[1].closing && !entry[1].dirty)
  }

  override async closeSession(session: RuntimeSessionRef): Promise<void> {
    await this.serialize(async () => {
      const entry = this.find(session)
      if (entry) await this.retire(...entry)
      // An absent ref has already been retired. Do not recreate a worker to close it.
    })
  }
}

export function nativeSessionPolicy(env: NodeJS.ProcessEnv = process.env) {
  const positive = (value: string | undefined, fallback: number, ceiling: number) => {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, ceiling) : fallback
  }
  return {
    // An idle conversation keeps its runtime for half an hour. Coming back after a short pause
    // should not pay for starting one again, which took 4.5 to 8.3 seconds for an Agent that runs
    // as a process of its own. Every turn is authorized again, so an idle runtime holds nothing.
    idleMs: positive(env.SYNBEAT_SESSION_IDLE_SECONDS, 1_800, 86_400) * 1000,
    maxLifetimeMs: positive(env.SYNBEAT_SESSION_MAX_LIFETIME_SECONDS, 28_800, 86_400) * 1000,
    maxSessions: positive(env.SYNBEAT_SESSION_MAX_RESIDENT, 32, 1024),
  }
}
