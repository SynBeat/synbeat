import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { pipeResponseBody } from './streamResponse.js'

describe('HTTP response disconnect cleanup', () => {
  it.each([false, true])('releases a reader on close (backpressure=%s)', async backpressure => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({ start(c) { if (backpressure) c.enqueue(new Uint8Array([1])) }, cancel })
    const res = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, write: vi.fn(() => false), end: vi.fn() })
    const work = pipeResponseBody(body, res as unknown as ServerResponse)
    await Promise.resolve()
    res.destroyed = true
    res.emit('close')
    await work
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
    expect(res.listenerCount('close')).toBe(0)
    expect(res.listenerCount('drain')).toBe(0)
  })
})
