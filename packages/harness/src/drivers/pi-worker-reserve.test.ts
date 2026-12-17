import { EventEmitter } from 'node:events'
import type { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PiWorkerReserve } from './pi-worker-reserve.js'

class TestWorker extends EventEmitter {
  ref = vi.fn()
  unref = vi.fn()
  terminate = vi.fn(async () => 0)
}

afterEach(() => vi.useRealTimers())

describe('unused Pi worker reserve', () => {
  it('prepares before any task, reports readiness and isolates capability profiles', async () => {
    const reserve = new PiWorkerReserve()
    const privateWorker = new TestWorker() as unknown as Worker
    const roomWorker = new TestWorker() as unknown as Worker
    reserve.prewarm('private', () => privateWorker)
    reserve.prewarm('room', () => roomWorker)
    expect(reserve.snapshot().map(worker => worker.ready)).toEqual([false, false])
    privateWorker.emit('message', { type: 'ready', startupMs: 80, heapUsed: 1024 })
    expect(reserve.snapshot()[0]).toMatchObject({ ready: true, startupMs: 80, heapUsed: 1024 })
    expect(reserve.take('private', () => { throw new Error('unexpected cold start') })).toBe(privateWorker)
    expect(reserve.snapshot()).toHaveLength(1)
    await reserve.dispose()
    expect(privateWorker.terminate).not.toHaveBeenCalled()
    expect(roomWorker.terminate).toHaveBeenCalledOnce()
  })
  it('hands each worker to at most one task and detaches reserve listeners', async () => {
    const reserve = new PiWorkerReserve()
    const created: TestWorker[] = []
    const create = () => { const worker = new TestWorker(); created.push(worker); return worker as unknown as Worker }
    const first = reserve.take('private', create)
    expect(created).toHaveLength(1)
    first.emit('message', {})
    const second = reserve.take('private', create)
    second.emit('message', {})
    expect(first).toBe(created[0])
    expect(second).toBe(created[1])
    expect(created[1].ref).toHaveBeenCalledOnce()
    expect(created[1].listenerCount('error')).toBe(0)
    expect(created).toHaveLength(3)
    await reserve.dispose()
    expect(created[0].terminate).not.toHaveBeenCalled()
    expect(created[1].terminate).not.toHaveBeenCalled()
    expect(created[2].terminate).toHaveBeenCalledOnce()
  })

  it('isolates feature profiles and bounds unused workers across profiles', async () => {
    const reserve = new PiWorkerReserve(2)
    const create = vi.fn(() => new TestWorker() as unknown as Worker)
    reserve.take('private', create).emit('message', {})
    reserve.take('room', create).emit('message', {})
    reserve.take('third', create).emit('message', {})
    expect(create).toHaveBeenCalledTimes(5) // three active, two reserved
    const nextRoom = reserve.take('room', create)
    expect(nextRoom).toBe(create.mock.results[3].value)
    await reserve.dispose()
  })

  it.each(['error', 'exit'])('discards a spare after %s without affecting an active task', async event => {
    const reserve = new PiWorkerReserve()
    const create = vi.fn(() => new TestWorker() as unknown as Worker)
    const active = reserve.take('private', create)
    active.emit('message', {})
    const spare = create.mock.results[1].value
    spare.emit(event, event === 'error' ? new Error('startup failed') : 1)
    expect(reserve.take('private', create)).not.toBe(spare)
    expect(spare.terminate).toHaveBeenCalledOnce()
    expect(active.terminate).not.toHaveBeenCalled()
    await reserve.dispose()
  })

  it('expires spares without continually starting replacements', async () => {
    vi.useFakeTimers()
    const reserve = new PiWorkerReserve(2, 100)
    const create = vi.fn(() => new TestWorker() as unknown as Worker)
    reserve.take('private', create).emit('message', {})
    await vi.advanceTimersByTimeAsync(1000)
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.results[1].value.terminate).toHaveBeenCalledOnce()
    await reserve.dispose()
  })

  it('continues the active task if preparing a spare fails', async () => {
    const reserve = new PiWorkerReserve()
    const active = new TestWorker() as unknown as Worker
    const create = vi.fn().mockReturnValueOnce(active).mockImplementation(() => { throw new Error('thread limit') })
    expect(reserve.take('private', create)).toBe(active)
    expect(() => active.emit('message', {})).not.toThrow()
    await reserve.dispose()
  })

  it('never expires an acquired worker or replenishes after shutdown', async () => {
    vi.useFakeTimers()
    const reserve = new PiWorkerReserve(2, 100)
    const create = vi.fn(() => new TestWorker() as unknown as Worker)
    reserve.take('private', create).emit('message', {})
    const acquired = reserve.take('private', create)
    await vi.advanceTimersByTimeAsync(1000)
    expect(acquired.terminate).not.toHaveBeenCalled()
    await reserve.dispose()
    acquired.emit('message', {})
    expect(create).toHaveBeenCalledTimes(2)
    expect(() => reserve.take('private', create)).toThrow('disposed')
  })
})
