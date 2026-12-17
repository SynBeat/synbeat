import { randomUUID } from 'node:crypto'
import type { ExecutorCommand, ExecutorEvent } from '@synbeat/types'
import type { SandboxExit, SandboxHandle, SandboxLaunchSpec, SandboxProtocolChannel, SandboxProvider, SandboxProviderDescriptor } from './sandboxProvider.js'

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

class MockProtocolChannel implements SandboxProtocolChannel {
  readonly commands: ExecutorCommand[] = []
  private readonly queued: ExecutorEvent[] = []
  private readonly waiters: Array<(value: IteratorResult<ExecutorEvent>) => void> = []
  private ended = false
  readonly events: AsyncIterable<ExecutorEvent> = { [Symbol.asyncIterator]: () => ({ next: () => this.next() }) }
  async send(command: ExecutorCommand): Promise<void> { this.commands.push(command) }
  async close(): Promise<void> { this.ended = true; while (this.waiters.length) this.waiters.shift()!({ done: true, value: undefined }) }
  emit(event: ExecutorEvent): void { const waiter = this.waiters.shift(); if (waiter) waiter({ done: false, value: event }); else this.queued.push(event) }
  private next(): Promise<IteratorResult<ExecutorEvent>> {
    const event = this.queued.shift()
    if (event) return Promise.resolve({ done: false, value: event })
    if (this.ended) return Promise.resolve({ done: true, value: undefined })
    return new Promise((resolve) => this.waiters.push(resolve))
  }
}

export interface MockSandboxRecord {
  instanceId: string
  backendRef: string
  spec: SandboxLaunchSpec
  state: 'running' | 'cancelled' | 'exited' | 'destroyed'
  cancelCount: number
  destroyCount: number
}

/** Deterministic non-executing provider for lifecycle and recovery tests. */
export class MockSandboxProvider implements SandboxProvider {
  readonly kind = 'mock'
  describe(): SandboxProviderDescriptor {
    return { kind: this.kind, isolation: 'mock', perRunNetwork: false, postLaunchAttestation: false, workspaceQuota: 'none' }
  }
  private readonly instances = new Map<string, MockSandboxRecord & { exit: Deferred<SandboxExit>; channel: MockProtocolChannel }>()
  private readonly refsByInstanceId = new Map<string, string>()

  async launch(instanceId: string, spec: SandboxLaunchSpec): Promise<SandboxHandle> {
    const existingRef = this.refsByInstanceId.get(instanceId)
    if (existingRef) {
      const existing = this.required(existingRef)
      return { backendRef: existing.backendRef, wait: () => existing.exit.promise, connect: async () => existing.channel }
    }
    const backendRef = `mock-${randomUUID()}`
    const exit = deferred<SandboxExit>()
    const channel = new MockProtocolChannel()
    this.instances.set(backendRef, { instanceId, backendRef, spec, state: 'running', cancelCount: 0, destroyCount: 0, exit, channel })
    this.refsByInstanceId.set(instanceId, backendRef)
    return { backendRef, wait: () => exit.promise, connect: async () => channel }
  }

  async lookup(instanceId: string): Promise<string | null> {
    return this.refsByInstanceId.get(instanceId) ?? null
  }
  async recoveryLookup(instanceId:string) {
    const backendRef=await this.lookup(instanceId)
    return {backendRef,creationComplete:backendRef!==null}
  }

  async cancel(backendRef: string): Promise<void> {
    const instance = this.required(backendRef)
    instance.cancelCount += 1
    if (instance.state === 'running') {
      instance.state = 'cancelled'
      await instance.channel.close()
      instance.exit.resolve({ exitCode: 143, signal: 'SIGTERM', failureCode: 'cancelled' })
    }
  }

  async destroy(backendRef: string): Promise<void> {
    const instance = this.required(backendRef)
    instance.destroyCount += 1
    if (instance.state === 'running') instance.exit.resolve({ exitCode: 137, signal: 'SIGKILL', failureCode: 'destroyed' })
    instance.state = 'destroyed'
  }

  complete(backendRef: string, exit: SandboxExit = { exitCode: 0 }): void {
    const instance = this.required(backendRef)
    if (instance.state !== 'running') throw new Error(`Mock sandbox is not running: ${backendRef}`)
    instance.state = 'exited'
    instance.exit.resolve(exit)
  }

  emit(backendRef: string, event: ExecutorEvent): void { this.required(backendRef).channel.emit(event) }
  commands(backendRef: string): ExecutorCommand[] { return [...this.required(backendRef).channel.commands] }

  get(backendRef: string): MockSandboxRecord | undefined {
    const instance = this.instances.get(backendRef)
    if (!instance) return undefined
    const { exit: _exit, channel: _channel, ...record } = instance
    return record
  }

  get launches(): MockSandboxRecord[] {
    return [...this.instances.values()].map(({ exit: _exit, channel: _channel, ...record }) => record)
  }

  private required(backendRef: string) {
    const instance = this.instances.get(backendRef)
    if (!instance) throw new Error(`Mock sandbox not found: ${backendRef}`)
    return instance
  }
}
