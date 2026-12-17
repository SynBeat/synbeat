import { describe, expect, it, vi } from 'vitest'
import { consumeAgentStream } from './agentStream'

const encode = (text: string) => new TextEncoder().encode(text)
const started = 'event: run.started\ndata: {"run_id":"r1"}\n\n'
describe('Agent stream recovery', () => {
  it.each(['error', 'eof'])('reconciles the same run after %s, without resubmission', async mode => {
    let n = 0
    const response = new Response(new ReadableStream({ pull(c) {
      if (n++ === 0) c.enqueue(encode(started + 'event: text_delta\ndata: {"delta":"prefix"}\n\n'))
      else if (mode === 'error') c.error(new TypeError('Error in input stream'))
      else c.close()
    } }))
    const events: string[] = []
    const snapshot = vi.fn(async () => ({ state: 'completed', messages: [{ role: 'assistant', content: 'complete answer' }] }))
    await consumeAgentStream(response, event => events.push(event), new AbortController().signal, snapshot)
    expect(snapshot).toHaveBeenCalledWith('r1', expect.any(AbortSignal))
    expect(events).toEqual(['run.started', 'text_delta', 'stream.reconnecting', 'run.snapshot', 'run.completed'])
  })
  it('handles UTF-8 split across chunks, comments and terminal cleanup', async () => {
    const bytes = encode(started + ': keepalive\n\nevent: text_delta\ndata: {"delta":"你好"}\n\nevent: run.completed\ndata: {"run_id":"r1"}\n\n')
    let i = 0
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({ pull(c) { c.enqueue(bytes.slice(i, ++i)) }, cancel }))
    const onEvent = vi.fn(), snapshot = vi.fn()
    await consumeAgentStream(response, onEvent, new AbortController().signal, snapshot)
    expect(onEvent).toHaveBeenCalledWith('text_delta', { delta: '你好' })
    expect(snapshot).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    expect(response.body?.locked).toBe(false)
  })
  it('cancels a pending read without reporting run failure or reconnecting', async () => {
    const controller = new AbortController(), snapshot = vi.fn(), onEvent = vi.fn()
    const response = new Response(new ReadableStream({ start(c) { c.enqueue(encode(started)) } }))
    const work = consumeAgentStream(response, onEvent, controller.signal, snapshot)
    await Promise.resolve()
    controller.abort()
    await work
    expect(snapshot).not.toHaveBeenCalled()
    expect(onEvent.mock.calls.map(call => call[0])).not.toContain('run.failed')
  })
})
