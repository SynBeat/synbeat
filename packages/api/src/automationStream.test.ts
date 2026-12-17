import { describe, expect, it } from 'vitest'
import { AutomationRunError, readAutomationStream } from './automationStream.js'

function stream(events: Array<[string, unknown]>, split = false) {
  const bytes = new TextEncoder().encode(events.map(([event, data]) => `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`).join(''))
  return new Response(new ReadableStream({ start(controller) {
    if (split) for (const byte of bytes) controller.enqueue(new Uint8Array([byte]))
    else controller.enqueue(bytes)
    controller.close()
  } }))
}
describe('automation SSE completion', () => {
  it('retains Chinese deltas across byte and CRLF boundaries and reports the runtime id', async () => {
    const ids: string[] = []
    const result = await readAutomationStream(stream([['run.started', { run_id: 'run-1' }], ['text_delta', { delta: '中文' }], ['text_delta', { delta: '结果' }], ['run.completed', { run_id: 'run-1' }]], true), id => ids.push(id))
    expect(result).toEqual({ runId: 'run-1', text: '中文结果' }); expect(ids).toEqual(['run-1'])
  })
  it('does not report an empty HTTP 200 or a disconnected partial response as success', async () => {
    await expect(readAutomationStream(stream([]))).rejects.toMatchObject({ status: 'interrupted' })
    await expect(readAutomationStream(stream([['run.started', { run_id: 'r' }], ['text_delta', { delta: 'partial' }]]))).rejects.toMatchObject({ status: 'interrupted', runId: 'r', text: 'partial' })
  })
  it('preserves actual failed and cancelled outcomes even when HTTP succeeded', async () => {
    await expect(readAutomationStream(stream([['run.started', { run_id: 'r' }], ['run.failed', { message: 'needs credentials' }]]))).rejects.toMatchObject({ status: 'failed', message: 'needs credentials', runId: 'r' })
    await expect(readAutomationStream(stream([['run.started', { run_id: 'r' }], ['run.cancelled', {}]]))).rejects.toBeInstanceOf(AutomationRunError)
    await expect(readAutomationStream(stream([['run.started', { run_id: 'r' }], ['run.cancelled', {}]]))).rejects.toMatchObject({ status: 'cancelled' })
  })
})
