import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase, initDatabase, modelUsage } from '@synbeat/core'
import { beginModelUsage, canonicalUsage, endModelUsage, ModelUsageAccumulator, normalizeModelUsage, observeModelResponse, recordRuntimeUsage, recoverModelUsage, summarizeUsage } from './modelUsageService.js'

beforeEach(async () => { await initDatabase(':memory:') })
afterEach(() => closeDatabase())
const context = { organizationId: 'org', userId: 1, agentId: 'agent', runId: 'run' }
const provider = { id: 'p', userId: null }
const rows = () => getDatabase().select().from(modelUsage).all()
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\r\n\r\n`

describe('normalized provider usage', () => {
  it('bounds retained usage metadata across long streams while preserving cumulative counts',()=> {
    const accumulator=new ModelUsageAccumulator()
    for(let i=0;i<1000;i++) accumulator.accept({usage:{input_tokens:10,output_tokens:i,['unknown_'+i]:'x'.repeat(1024)}},'messages')
    expect(accumulator.counts).toMatchObject({inputTokens:10,outputTokens:999})
    expect(JSON.stringify(accumulator).length).toBeLessThan(512)
  })
  it('treats DeepSeek cached input as a subset, and Anthropic cached input as additional input', () => {
    expect(normalizeModelUsage({ prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 60 })).toMatchObject({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 60 })
    expect(normalizeModelUsage({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }, 'messages')).toMatchObject({ inputTokens: 130, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 20 })
    expect(normalizeModelUsage({ input_tokens: 100, output_tokens: 30, input_tokens_details: { cached_tokens: 80 }, output_tokens_details: { reasoning_tokens: 5 } }, 'responses')).toMatchObject({ inputTokens: 100, outputTokens: 30, cacheReadTokens: 80 })
  })
  it('merges message_start and cumulative output deltas without adding snapshots', () => {
    const accumulator = new ModelUsageAccumulator()
    accumulator.accept({ message: { usage: { input_tokens: 10, cache_read_input_tokens: 50 } } }, 'messages')
    accumulator.accept({ usage: { output_tokens: 5 } }, 'messages')
    accumulator.accept({ usage: { output_tokens: 9 } }, 'messages')
    expect(accumulator.counts).toMatchObject({ inputTokens: 60, outputTokens: 9, cacheReadTokens: 50 })
  })
  it('rejects negative/unsafe counts and distinguishes an explicit zero from missing data', () => {
    expect(normalizeModelUsage({ prompt_tokens: -1, completion_tokens: Number.MAX_SAFE_INTEGER + 1 })).toMatchObject({ inputTokens: null, outputTokens: null })
    expect(normalizeModelUsage({ input_tokens: Number.MAX_SAFE_INTEGER, cache_read_input_tokens: 1 }, 'messages').inputTokens).toBeNull()
    const a = new ModelUsageAccumulator(); a.accept({ usage: { prompt_tokens: 0, completion_tokens: 0 } }, 'chat')
    expect(a.counts.inputTokens).toBe(0); expect(new ModelUsageAccumulator().counts.inputTokens).toBeNull()
  })
})

describe('model-response observation', () => {
  it('accepts multiline SSE data, skips oversized content, and recovers orphaned requests without inventing usage', async () => {
    const id = beginModelUsage(context, provider, 'model')
    const raw = 'data: ' + 'x'.repeat(140_000) + '\n\n' + 'data: {"usage":\ndata: {"prompt_tokens":12,"completion_tokens":3}}\n\n'
    expect(await observeModelResponse(new Response(raw, { headers: { 'content-type': 'text/event-stream' } }), id, 'chat').text()).toBe(raw)
    beginModelUsage(context, provider, 'orphan')
    expect(recoverModelUsage()).toBe(1)
    expect(recoverModelUsage()).toBe(0)
    expect(rows()).toMatchObject([{ status: 'completed', inputTokens: 12, outputTokens: 3 }, { status: 'interrupted', inputTokens: null }])
  })
  it('passes SSE bytes through unchanged across byte/CRLF boundaries and stores no content', async () => {
    const id = beginModelUsage(context, provider, 'requested')
    const raw = frame({ choices: [{ delta: { content: '私人回复内容' } }] }) + frame({ model: 'actual', usage: { prompt_tokens: 42, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 30 } } }) + 'data: [DONE]\r\n\r\n'
    const bytes = new TextEncoder().encode(raw)
    const response = new Response(new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); controller.close() } }), { headers: { 'Content-Type': 'text/event-stream' } })
    expect(await observeModelResponse(response, id, 'chat').text()).toBe(raw)
    expect(rows()[0]).toMatchObject({ model: 'actual', inputTokens: 42, outputTokens: 8, cacheReadTokens: 30, status: 'completed' })
    expect(JSON.stringify(rows())).not.toContain('私人回复内容')
  })
  it('delivers the first fragment before upstream completion and retains partial usage on cancellation', async () => {
    const id = beginModelUsage(context, provider, 'model')
    let source!: ReadableStreamDefaultController<Uint8Array>
    const upstream = new Response(new ReadableStream({ start(controller) { source = controller } }), { headers: { 'Content-Type': 'text/event-stream' } })
    const reader = observeModelResponse(upstream, id, 'messages').body!.getReader()
    const first = frame({ message: { usage: { input_tokens: 10, cache_read_input_tokens: 50 } } })
    source.enqueue(new TextEncoder().encode(first))
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(first)
    await reader.cancel()
    expect(rows()[0]).toMatchObject({ status: 'cancelled', inputTokens: 60, outputTokens: null })
    expect(summarizeUsage(rows())).toMatchObject({ total: 60, partial: 1, input_reported: 1, output_reported: 0 })
  })
  it('records failed responses with actual usage, and successful responses without usage as unknown', async () => {
    const first = beginModelUsage(context, provider, 'model')
    await observeModelResponse(Response.json({ usage: { prompt_tokens: 5, completion_tokens: 2 } }, { status: 429 }), first, 'chat').text()
    const second = beginModelUsage(context, provider, 'model')
    await observeModelResponse(Response.json({ result: 'not a usage field' }), second, 'chat').text()
    expect(rows()).toMatchObject([{ status: 'failed', inputTokens: 5, outputTokens: 2 }, { status: 'completed', inputTokens: null, outputTokens: null }])
    expect(summarizeUsage(rows())).toMatchObject({ total: 7, records: 2, reported: 1, unknown: 1 })
  })
  it('prefers request metering over a runtime total, even if the runtime total arrived first', () => {
    recordRuntimeUsage(context, provider, 'model', { input: 100, output: 20 }, 'completed')
    recordRuntimeUsage(context, provider, 'model', { input: 100, output: 20 }, 'completed')
    const id = beginModelUsage(context, provider, 'model'), accumulator = new ModelUsageAccumulator()
    accumulator.accept({ usage: { prompt_tokens: 80, completion_tokens: 10 } }, 'chat'); endModelUsage(id, 'completed', accumulator)
    expect(rows()).toHaveLength(2)
    expect(summarizeUsage(canonicalUsage(rows()))).toMatchObject({ records: 1, total: 90 })
  })
})
