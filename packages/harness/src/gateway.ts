/** Framework-neutral gateway for native runtime drivers. */

import type {
  FeatureDeclaration,
  InterruptState,
  RuntimeCompactionResult,
  RuntimeDriver,
  RuntimeDriverDescriptor,
  RuntimeMessageDeliveryMode,
  RuntimeSessionRef,
  RuntimeSessionRequest,
  RuntimeSubmitHandle,
  RuntimeSubmitRequest,
} from '@synbeat/types'
import { createBuiltinRuntimeRegistry, RuntimeDriverRegistry, type RuntimeDriverRegistration } from './registry.js'

export class RuntimeGateway {
  private readonly drivers = new Map<string, RuntimeDriver>()
  private readonly registrations = new Map<string, RuntimeDriverRegistration>()
  private readonly openedSessions = new Map<string, RuntimeSessionRef>()
  private readonly driverOpenings = new Map<string, Promise<RuntimeDriver>>()
  private readonly sessionOpenings = new Map<string, Promise<RuntimeSessionRef>>()

  constructor(registry?: RuntimeDriverRegistry) {
    for (const registration of registry?.list() ?? []) this.registerDriver(registration)
  }

  registerDriver(registration: RuntimeDriverRegistration): this {
    this.registrations.set(registration.descriptor.kind, registration)
    return this
  }

  registerRuntimeDriver(driver: RuntimeDriver): this {
    this.drivers.set(driver.descriptor.kind, driver)
    return this
  }

  listDescriptors(): RuntimeDriverDescriptor[] {
    const descriptors = new Map<string, RuntimeDriverDescriptor>()
    for (const registration of this.registrations.values()) descriptors.set(registration.descriptor.kind, registration.descriptor)
    for (const driver of this.drivers.values()) descriptors.set(driver.descriptor.kind, driver.descriptor)
    return [...descriptors.values()]
  }

  getDescriptor(kind: string): RuntimeDriverDescriptor {
    return this.drivers.get(kind)?.descriptor ?? this.registrations.get(kind)?.descriptor ?? this.missing(kind)
  }

  getFeatures(kind: string): Record<string, FeatureDeclaration> {
    return this.drivers.get(kind)?.features ?? this.registrations.get(kind)?.features ?? this.missing(kind)
  }

  async createSession(request: RuntimeSessionRequest): Promise<RuntimeSessionRef> {
    const key = `${request.agentConfig.harnessKind}:${request.systemSessionId || request.runtimeSession?.id || request.agentConfig.id}`
    const pending = this.sessionOpenings.get(key)
    // Serialize rather than blindly share: a foreground caller may carry a
    // different credential, permission floor, model, or resource snapshot.
    const opening = (async () => {
      if (pending) await pending.catch(() => undefined)
      if (request.deadlineAt !== undefined && Date.now() >= request.deadlineAt) throw new Error('Runtime session initialization exceeded the Agent Run time limit')
      const driver = await this.resolveDriver(request.agentConfig.harnessKind)
      const latest = request.systemSessionId ? this.openedSessions.get(key) : undefined
      const ref = await driver.createSession(latest && request.runtimeSession?.id !== latest.id
        ? { ...request, runtimeSession: latest } : request)
      if (request.systemSessionId) this.openedSessions.set(key, ref)
      return ref
    })()
    this.sessionOpenings.set(key, opening)
    const cleanup = () => { if (this.sessionOpenings.get(key) === opening) this.sessionOpenings.delete(key) }
    // Keep the serialization barrier until the underlying operation settles,
    // even if a waiting caller exhausts its own deadline first.
    void opening.then(cleanup, cleanup)
    if (request.deadlineAt === undefined) return opening
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        opening,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Runtime session initialization exceeded the Agent Run time limit')), Math.max(0, request.deadlineAt! - Date.now()))
        }),
      ])
    } finally { if (timer) clearTimeout(timer) }
  }

  /** Retention owners must keep a slot reserved until the real initialization
   * settles, even when the caller's deadline has already elapsed. */
  protected sessionInitialization(request: RuntimeSessionRequest): Promise<RuntimeSessionRef> | undefined {
    const key = `${request.agentConfig.harnessKind}:${request.systemSessionId || request.runtimeSession?.id || request.agentConfig.id}`
    return this.sessionOpenings.get(key)
  }

  submit(session: RuntimeSessionRef, request: RuntimeSubmitRequest): RuntimeSubmitHandle {
    return this.requireDriver(session.type).submit(session, request)
  }

  async sendMessage(session: RuntimeSessionRef, runId: string, message: string, mode: RuntimeMessageDeliveryMode): Promise<boolean> {
    const driver = this.requireDriver(session.type)
    if (!driver.sendMessage) return false
    await driver.sendMessage(session, runId, message, mode)
    return true
  }

  getInterruptState(session: RuntimeSessionRef): InterruptState | undefined {
    return this.requireDriver(session.type).getInterruptState?.(session.id)
  }

  clearInterruptState(session: RuntimeSessionRef): void {
    this.requireDriver(session.type).clearInterruptState?.(session.id)
  }

  async compactSession(session: RuntimeSessionRef, instructions?: string): Promise<RuntimeCompactionResult | undefined> {
    const driver = this.requireDriver(session.type)
    const status = driver.features.contextCompaction?.status
    if (!driver.compactSession || status === 'unsupported' || status === 'notApplicable') return undefined
    return driver.compactSession(session, instructions)
  }

  /** Best-effort warm start; drivers without prewarm support ignore it. */
  async prewarm(session: RuntimeSessionRef, request: Parameters<NonNullable<RuntimeDriver['prewarm']>>[1]): Promise<void> {
    await this.requireDriver(session.type).prewarm?.(session, request)
  }

  /** Wait for a pending prewarm before discarding the old working directory. */
  async resetSystemSession(kind: string, systemSessionId: string): Promise<void> {
    const key = `${kind}:${systemSessionId}`
    await this.sessionOpenings.get(key)?.catch(() => undefined)
    const existing = this.openedSessions.get(key)
    if (existing) await this.closeSession(existing)
  }

  async closeSession(session: RuntimeSessionRef): Promise<void> {
    await this.requireDriver(session.type).closeSession?.(session)
    for (const [key, ref] of this.openedSessions) {
      if (ref.type === session.type && ref.id === session.id) this.openedSessions.delete(key)
    }
  }

  private requireDriver(kind: string): RuntimeDriver {
    const driver = this.drivers.get(kind)
    if (!driver) return this.missing(kind)
    return driver
  }

  private async resolveDriver(kind: string): Promise<RuntimeDriver> {
    const existing = this.drivers.get(kind)
    if (existing) return existing
    const pending = this.driverOpenings.get(kind)
    if (pending) return pending
    const registration = this.registrations.get(kind)
    if (!registration) return this.missing(kind)
    const opening = registration.createDriver().then(driver => {
      this.drivers.set(kind, driver)
      return driver
    })
    this.driverOpenings.set(kind, opening)
    try { return await opening }
    finally { if (this.driverOpenings.get(kind) === opening) this.driverOpenings.delete(kind) }
  }

  private missing(kind: string): never {
    throw new Error(`Runtime harness is not registered: ${kind}`)
  }
}

export function createRuntimeGateway(): RuntimeGateway {
  return new RuntimeGateway(createBuiltinRuntimeRegistry())
}
