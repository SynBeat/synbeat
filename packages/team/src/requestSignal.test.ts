import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRequestSignal } from './requestSignal'
import { api, readAgentStream } from './api'

beforeEach(() => {
  vi.useFakeTimers()
  // Match a WebView that has AbortController but neither static method.
  vi.stubGlobal('AbortSignal', class {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('combines caller cancellation with a deadline without AbortSignal statics', () => {
  const caller = new AbortController(), reason = new DOMException('cancelled', 'AbortError')
  const remove = vi.spyOn(caller.signal, 'removeEventListener')
  const request = createRequestSignal(15000, caller.signal)
  caller.abort(reason)
  expect(request.signal?.aborted).toBe(true)
  expect(request.signal?.reason).toBe(reason)
  expect(request.timedOut).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
})
it('aborts a stalled request at its deadline and releases its caller listener', () => {
  const caller = new AbortController(), remove = vi.spyOn(caller.signal, 'removeEventListener')
  const request = createRequestSignal(15000, caller.signal)
  vi.advanceTimersByTime(14999)
  expect(request.signal?.aborted).toBe(false)
  vi.advanceTimersByTime(1)
  expect(request.signal?.aborted).toBe(true)
  expect(request.signal?.reason.name).toBe('TimeoutError')
  expect(request.timedOut).toBe(true)
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
  expect(vi.getTimerCount()).toBe(0)
})
it('does not schedule a deadline for a request that was already cancelled', () => {
  const caller = new AbortController(); caller.abort()
  const request = createRequestSignal(15000, caller.signal)
  expect(request.signal?.aborted).toBe(true)
  expect(request.timedOut).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})
it('cleans up completed requests without aborting them afterwards', () => {
  const caller = new AbortController(), request = createRequestSignal(15000, caller.signal)
  request.dispose(); request.dispose()
  caller.abort(); vi.advanceTimersByTime(15000)
  expect(request.signal?.aborted).toBe(false)
  expect(request.timedOut).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  expect(createRequestSignal(undefined, caller.signal).signal).toBe(caller.signal)
})
it('fetches a Hub roster and clears the timeout on a WebView without either static method', async () => {
  vi.stubGlobal('window', { location: { origin: 'https://localhost' } })
  vi.stubGlobal('localStorage', { getItem: () => null })
  const fetch = vi.fn(async () => new Response(JSON.stringify({ items: [{ user_id: 'bob', username: 'bob' }] })))
  vi.stubGlobal('fetch', fetch)
  expect((await api.contacts()).items[0].username).toBe('bob')
  expect(fetch).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('recovers interrupted chat history without AbortSignal statics or resubmitting work', async () => {
  vi.stubGlobal('window', { location: { origin: 'https://localhost' } })
  vi.stubGlobal('localStorage', { getItem: () => null })
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ items: [{ run_id: 'accepted-run', state: 'completed' }] }))).mockResolvedValueOnce(new Response(JSON.stringify({ items: [{ run_id: 'accepted-run', role: 'assistant', content: '恢复的回答' }] })))
  vi.stubGlobal('fetch', fetch)
  const events: string[] = []
  await new Promise<void>((resolve, reject) => {
    readAgentStream(new Response('event: run.started\ndata: {"run_id":"accepted-run"}\n\n'), event => events.push(event), resolve, reject, new AbortController(), { agentId: 'agent', sessionId: 'session' })
  })
  expect(events).toContain('run.snapshot')
  expect(events).toContain('run.completed')
  expect(fetch.mock.calls.map(call => call[0])).toEqual(['/api/agents/agent/sessions/session/runs', '/api/agents/agent/sessions/session/messages'])
  expect(fetch.mock.calls.every(call => !call[1].method)).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})
