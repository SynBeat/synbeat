import type { Worker } from 'node:worker_threads'
import type { PiWorkerChildMessage } from './pi-worker-protocol.js'

/** Only untouched workers may be reserved. A worker that has received a task
 * is never returned, so SDK globals, extensions and credentials cannot cross
 * task boundaries. The bound applies across all capability configurations. */
export class PiWorkerReserve {
  private readonly idle = new Map<string, { worker: Worker; detach: () => void; ready?: { startupMs: number; heapUsed: number } }>()
  private disposed = false

  constructor(private readonly limit = 2, private readonly idleMs = 10 * 60_000) {}

  prewarm(key: string, create: () => Worker): void {
    try { this.warm(key, create) } catch { /* acquisition can still cold-start */ }
  }

  snapshot() {
    return [...this.idle.values()].map(entry => ({ threadId: entry.worker.threadId, ready: Boolean(entry.ready), ...entry.ready }))
  }

  take(key: string, create: () => Worker, context?: { jobId: string; attempt: number }): Worker {
    if (this.disposed) throw new Error('Pi worker reserve is disposed')
    const entry = this.idle.get(key)
    let worker: Worker
    if (entry) {
      this.idle.delete(key)
      entry.detach()
      worker = entry.worker
      worker.ref()
    } else {
      worker = create()
    }
    if (process.env.SYNBEAT_EXECUTION_DIAGNOSTICS === '1') {
      try { console.info('[pi-worker-acquired]', JSON.stringify({ ...context, threadId: worker.threadId, reserved: Boolean(entry), ready: Boolean(entry?.ready) })) } catch { /* Observational only. */ }
    }
    // Do not make two cold workers compete for CPU/disk on the first task.
    // The first reply proves that this worker has finished loading modules.
    worker.once('message', () => {
      try { this.warm(key, create) } catch { /* next acquisition can cold-start */ }
    })
    return worker
  }

  private warm(key: string, create: () => Worker): void {
    if (this.disposed || this.idle.has(key) || this.idle.size >= this.limit) return
    const worker = create()
    const retire = () => {
      if (this.idle.get(key)?.worker !== worker) return
      this.idle.delete(key)
      detach()
      void worker.terminate().catch(() => undefined)
    }
    const timer = setTimeout(retire, this.idleMs)
    timer.unref()
    const onMessage = (message: PiWorkerChildMessage) => {
      const entry = this.idle.get(key)
      if (message.type === 'ready' && entry?.worker === worker) entry.ready = { startupMs: message.startupMs, heapUsed: message.heapUsed }
    }
    const detach = () => {
      clearTimeout(timer)
      worker.off('error', retire)
      worker.off('exit', retire)
      worker.off('message', onMessage)
    }
    this.idle.set(key, { worker, detach })
    worker.on('error', retire)
    worker.on('exit', retire)
    worker.on('message', onMessage)
    worker.unref()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const entries = [...this.idle.values()]
    this.idle.clear()
    await Promise.all(entries.map(async ({ worker, detach }) => {
      detach()
      worker.ref()
      await worker.terminate().catch(() => undefined)
    }))
  }
}

export const cloudPiWorkerReserve = new PiWorkerReserve()
