import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { getDatabase, getRawDatabase, modelUsage, runs, sessions, teamRoomAgentJobs, type ModelUsage } from '@synbeat/core'
import { assertOfficialModelBudget } from './officialModelService.js'
import { ModelUsageAccumulator } from './modelUsageObservation.js'
export { ModelUsageAccumulator,normalizeModelUsage } from './modelUsageObservation.js'

export type UsageContext = { organizationId: string; userId: number; agentId?: string | null; runId?: string | null; roomId?: string | null; chainId?: string | null }
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
const object = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
const identifier = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value) ? value : null
export const privateUsageIdentity = (runId: unknown, agentId: unknown) => ({ runId: identifier(runId)?.startsWith('local-') ? identifier(runId) : null, agentId: identifier(agentId) })

/** The human requester is authoritative; executing an Agent owned by someone else does not change attribution. */
export function usageContextForRun(organizationId: string, runId: string, fallbackUserId?: number): UsageContext | undefined {
  const db = getDatabase()
  const run = db.select().from(runs).where(and(eq(runs.organizationId, organizationId), eq(runs.id, runId))).get()
  const job = db.select().from(teamRoomAgentJobs).where(and(eq(teamRoomAgentJobs.organizationId, organizationId), eq(teamRoomAgentJobs.runId, runId))).get()
  const session = run ? db.select().from(sessions).where(and(eq(sessions.organizationId, organizationId), eq(sessions.id, run.sessionId))).get() : undefined
  const userId = job?.requestedByUserId ?? session?.userId ?? fallbackUserId
  return userId == null ? undefined : { organizationId, userId, agentId: job?.agentId ?? session?.agentId, runId, roomId: job?.roomId ?? session?.roomId, chainId: job?.chainId }
}

export function beginModelUsage(context: UsageContext, provider: { id: string; organizationId?: string; userId?: number | null }, model: string): string {
  const id = randomUUID()
  getRawDatabase().transaction(() => {
    const funding = { ...context, organizationId: provider.organizationId || context.organizationId }
    assertOfficialModelBudget(funding, provider.id, model)
    getDatabase().insert(modelUsage).values({ id, ...funding, providerId: provider.id, model: model.slice(0, 256), funding: provider.userId == null ? 'shared' : 'personal', source: 'request', status: 'active', createdAt: new Date().toISOString() }).run()
  }).immediate()
  return id
}
export function endModelUsage(id: string, status: string, accumulator = new ModelUsageAccumulator()) {
  getDatabase().update(modelUsage).set({ ...accumulator.counts, ...(accumulator.model ? { model: accumulator.model } : {}), status, completedAt: new Date().toISOString() }).where(eq(modelUsage.id, id)).run()
}

export function recoverModelUsage() {
  return getDatabase().update(modelUsage).set({ status: 'interrupted', completedAt: new Date().toISOString() }).where(eq(modelUsage.status, 'active')).run().changes
}

/** Pass bytes through unchanged, with the consumer's backpressure and cancellation. No tee or buffered transcript. */
export function observeModelResponse(response: Response, id: string, family: string): Response {
  const accumulator = new ModelUsageAccumulator(), reader = response.body?.getReader(), decoder = new TextDecoder()
  const sse = (response.headers.get('content-type') || '').includes('text/event-stream')
  let buffer = '', oversized = false, finished = false, frame = '', frameOversized = false
  const parse = (line: string) => { try { accumulator.accept(JSON.parse(line), family) } catch { /* Non-usage frames and malformed data do not invent counts. */ } }
  const dispatch = () => { if (!frameOversized && frame) parse(frame); frame = ''; frameOversized = false }
  const line = () => {
    const value = buffer.replace(/[\r\n]+$/, '')
    if (oversized) frameOversized = true
    else if (!value) dispatch()
    else if (value.startsWith('data:')) {
      const data = value.slice(5).replace(/^ /, '')
      if (!frameOversized && frame.length + data.length < 128 * 1024) frame += (frame ? '\n' : '') + data
      else { frame = ''; frameOversized = true }
    }
    buffer = ''; oversized = false
  }
  const feed = (chunk: Uint8Array | undefined, done = false) => {
    const text = chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode()
    if (!sse) { if (buffer.length + text.length <= 2 * 1024 * 1024 && !oversized) buffer += text; else { buffer = ''; oversized = true }; if (done && !oversized) parse(buffer); return }
    // Usage fits in a small frame; oversized content lines are forwarded but never retained.
    for (const part of text.split(/(?<=\n)/)) {
      if (!oversized && buffer.length + part.length <= 128 * 1024) buffer += part
      else { buffer = ''; oversized = true }
      if (part.endsWith('\n')) line()
    }
    if (done) { if (buffer || oversized) line(); dispatch() }
  }
  const finish = (status: string) => {
    if (finished) return
    finished = true
    try { endModelUsage(id, status, accumulator) } catch { console.warn('[model-usage] Could not persist request usage') }
  }
  if (!reader) { finish(response.ok ? 'completed' : 'failed'); return response }
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) { feed(undefined, true); finish(response.ok ? 'completed' : 'failed'); reader.releaseLock(); controller.close() }
        else { feed(next.value); controller.enqueue(next.value) }
      } catch (error) { finish('interrupted'); reader.releaseLock(); controller.error(error) }
    },
    async cancel(reason) { try { finish('cancelled') } finally { await reader.cancel(reason).catch(() => undefined); reader.releaseLock() } },
  }), { status: response.status, statusText: response.statusText, headers: response.headers })
}

/** Runtime totals are a fallback for direct/native calls. Request records always take precedence for a Run. */
export function recordRuntimeUsage(context: UsageContext, provider: { id: string; organizationId?: string; userId?: number | null }, model: string, usage: unknown, status: string) {
  if (!context.runId) return
  const u = object(usage), input = count(u.input), output = count(u.output)
  const started = getDatabase().select({ at: runs.startedAt }).from(runs).where(and(eq(runs.organizationId, context.organizationId), eq(runs.id, context.runId))).get()?.at
  getDatabase().insert(modelUsage).values({ id: `runtime:${context.organizationId}:${context.runId}`, ...context, organizationId: provider.organizationId || context.organizationId, providerId: provider.id, model: model.slice(0, 256), funding: provider.userId == null ? 'shared' : 'personal', source: 'runtime', status, inputTokens: input, outputTokens: output, cacheReadTokens: count(u.cacheRead), cacheWriteTokens: count(u.cacheWrite), createdAt: started || new Date().toISOString(), completedAt: new Date().toISOString() }).onConflictDoNothing().run()
}

export function canonicalUsage(rows: ModelUsage[]): ModelUsage[] {
  const requests = new Set(rows.filter(row => row.source === 'request' && row.runId).map(row => `${row.organizationId}:${row.runId}`))
  return rows.filter(row => row.source !== 'runtime' || !row.runId || !requests.has(`${row.organizationId}:${row.runId}`))
}
export function summarizeUsage(rows: ModelUsage[]) {
  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reported = 0, partial = 0, unknown = 0, active = 0
  let inputReported = 0, outputReported = 0, readReported = 0, writeReported = 0
  for (const row of rows) {
    if (row.inputTokens != null) inputReported++
    if (row.outputTokens != null) outputReported++
    if (row.cacheReadTokens != null) readReported++
    if (row.cacheWriteTokens != null) writeReported++
    input += row.inputTokens ?? 0; output += row.outputTokens ?? 0; cacheRead += row.cacheReadTokens ?? 0; cacheWrite += row.cacheWriteTokens ?? 0
    if (row.inputTokens != null && row.outputTokens != null) reported++
    else if (row.inputTokens != null || row.outputTokens != null) partial++
    else unknown++
    if (row.status === 'active') active++
  }
  return { input, output, total: input + output, cache_read: cacheRead, cache_write: cacheWrite, records: rows.length, reported, partial, unknown, active, input_reported: inputReported, output_reported: outputReported, cache_read_reported: readReported, cache_write_reported: writeReported }
}
