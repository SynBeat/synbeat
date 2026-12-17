import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDatabase, getDatabase, getRawDatabase, HttpError, initDatabase, llmProviders, organizations, users, type AuthUserRow } from '@synbeat/core'
import { openCloudLoopModelProxy } from './cloudLoopModelProxy.js'
import { configureOfficialModel, officialModelView } from './officialModelService.js'

let user: AuthUserRow
let proxies: Awaited<ReturnType<typeof openCloudLoopModelProxy>>[]
const limits = { provider_id: 'beta', model: 'fixture', user_daily_requests: 10, org_daily_requests: 20, concurrent_requests: 1, task_requests: 6 }
beforeEach(() => {
  initDatabase(':memory:'); proxies = []
  const db = getDatabase()
  db.insert(organizations).values({ id: 'org', slug: 'org', name: 'Org' }).run()
  db.insert(users).values({ publicId: 'alice', username: 'alice', passwordHash: 'fixture' }).run()
  user = db.select().from(users).all().find(u => u.username === 'alice')! as AuthUserRow
  Object.assign(user, { __jwtPayload: { org_id: 'org' }, __membership: { role: 'owner' } })
  db.insert(llmProviders).values({ id: 'beta', organizationId: 'org', kind: 'anthropic', name: 'Beta', apiKey: 'upstream-secret', baseUrl: 'https://model.fixture/api/anthropic', modelsJson: '["fixture"]', enabled: true }).run()
  configureOfficialModel(user, limits)
})
afterEach(async () => { await Promise.all(proxies.map(p => p.close())); closeDatabase(); vi.unstubAllEnvs() })

async function fixture(transport = vi.fn<typeof fetch>(async () => Response.json({ model: 'fixture', usage: { input_tokens: 12, output_tokens: 5 } })), options: { signal?: AbortSignal; assertActive?: () => void; runId?: string } = {}) {
  const proxy = await openCloudLoopModelProxy({ user, context: { organizationId: 'org', userId: user.id, agentId: 'agent', runId: options.runId || 'cloud-test' }, providerId: 'beta', model: 'fixture', signal: options.signal || new AbortController().signal, assertActive: options.assertActive || (() => undefined) }, transport)
  proxies.push(proxy)
  const call = (path = '/v1/messages', body: unknown = { model: 'fixture', messages: [], max_tokens: 9000 }, key: string = proxy.apiKey) => fetch(proxy.baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'x-synbeat-run-id': 'spoofed', 'x-synbeat-agent-id': 'other-agent' }, body: JSON.stringify(body) })
  return { proxy, call, transport }
}
describe('cloud loop beta model broker', () => {
  it('meters each API family, hides upstream credentials and pins usage to the real cloud task', async () => {
    const f = await fixture()
    expect(f.proxy.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(f.proxy.apiKey).not.toBe('upstream-secret')
    for (const path of ['/v1/messages', '/v1/messages?beta=true', '/chat/completions', '/v1/responses']) {
      const response = await f.call(path)
      expect(response.status).toBe(200); await response.text()
    }
    expect(f.transport).toHaveBeenCalledTimes(4)
    for (const [url, init] of f.transport.mock.calls) {
      expect(String(url)).toMatch(/^https:\/\/model\.fixture\/api\/anthropic\//)
      expect(new Headers(init!.headers).get('x-api-key')).toBe('upstream-secret')
      const input = JSON.parse(new TextDecoder().decode(init!.body as ArrayBuffer))
      expect(input.max_tokens).toBe(4096)
      if (String(url).endsWith('/responses')) expect(input.max_output_tokens).toBe(4096)
    }
    expect(String(f.transport.mock.calls[1][0])).toBe('https://model.fixture/api/anthropic/v1/messages?beta=true')
    expect(getRawDatabase().prepare('SELECT user_id,agent_id,run_id,source,status,input_tokens,output_tokens FROM model_usage').all()).toEqual(Array.from({ length: 4 }, () => ({ user_id: user.id, agent_id: 'agent', run_id: 'cloud-test', source: 'request', status: 'completed', input_tokens: 12, output_tokens: 5 })))
    expect(officialModelView(user)).toMatchObject({ used_requests: 4, remaining_requests: 6 })
  })
  it('refuses credentials, arbitrary paths, wrong models and oversized requests before upstream calls', async () => {
    const f = await fixture()
    expect((await f.call('/v1/messages', undefined, 'wrong-key')).status).toBe(403)
    expect((await f.call('/v1/files')).status).toBe(422)
    expect((await f.call('/v1/messages?url=https://other.fixture')).status).toBe(422)
    expect((await f.call('/v1/messages', { model: 'another-model' })).status).toBe(403)
    expect((await f.call('/v1/messages', { model: 'fixture', text: 'x'.repeat(128 * 1024) })).status).toBe(413)
    expect(f.transport).not.toHaveBeenCalled()
    expect(officialModelView(user).used_requests).toBe(0)
  })
  it('holds concurrency for the whole stream, then releases it after the response is consumed', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>
    const transport = vi.fn<typeof fetch>(async () => Response.json({ model: 'fixture' }))
    transport.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start(c) { source = c; c.enqueue(new TextEncoder().encode('data: {"usage":{"input_tokens":3,"output_tokens":1}}\n\n')) } }), { headers: { 'Content-Type': 'text/event-stream' } }))
    const f = await fixture(transport)
    const first = await f.call(), reader = first.body!.getReader()
    expect((await reader.read()).done).toBe(false)
    const blocked = await f.call()
    expect(blocked.status).toBe(429); expect(await blocked.text()).toContain('并发')
    expect(transport).toHaveBeenCalledTimes(1)
    source.close(); while (!(await reader.read()).done) { /* drain */ }
    const next = await f.call(); expect(next.status).toBe(200); await next.text()
    expect(officialModelView(user).used_requests).toBe(2)
  })
  it('counts retries and tool-loop requests toward one task and charges failed upstream requests', async () => {
    configureOfficialModel(user, { ...limits, task_requests: 2 })
    const f = await fixture()
    f.transport.mockResolvedValueOnce(Response.json({ error: 'fixture failure' }, { status: 503 }))
    expect((await (await f.call()).text())).toContain('fixture failure')
    await (await f.call()).text()
    const blocked = await f.call()
    expect(blocked.status).toBe(429); expect(await blocked.text()).toContain('任务')
    expect(f.transport).toHaveBeenCalledTimes(2)
    expect(officialModelView(user).used_requests).toBe(2)
    expect(getRawDatabase().prepare('SELECT status FROM model_usage ORDER BY rowid').all()).toEqual([{ status: 'failed' }, { status: 'completed' }])
  })
  it('shares the user daily quota across cloud tasks and leaves rejected requests uncharged', async () => {
    configureOfficialModel(user, { ...limits, user_daily_requests: 1 })
    const first = await fixture(); await (await first.call()).text()
    const second = await fixture(undefined, { runId: 'cloud-next' })
    const blocked = await second.call()
    expect(blocked.status).toBe(429); expect(await blocked.text()).toContain('额度')
    expect(second.transport).not.toHaveBeenCalled()
    expect(officialModelView(user).remaining_requests).toBe(0)
  })
  it('rechecks live authorization and closes its listener when the task stops', async () => {
    const controller = new AbortController(), assertActive = vi.fn()
    const f = await fixture(undefined, { signal: controller.signal, assertActive })
    assertActive.mockImplementation(() => { throw new HttpError(403, '执行环境授权已撤回。') })
    const blocked = await f.call()
    expect(blocked.status).toBe(403); expect(f.transport).not.toHaveBeenCalled()
    controller.abort(); await f.proxy.close()
    await expect(f.call()).rejects.toThrow()
    expect(officialModelView(user).used_requests).toBe(0)
  })
  it('aborts an in-flight response and releases its reserved concurrency when the task is cancelled', async () => {
    const controller = new AbortController()
    const transport = vi.fn<typeof fetch>(async (_url, init) => new Response(new ReadableStream<Uint8Array>({ start(source) {
      source.enqueue(new TextEncoder().encode('data: {"usage":{"input_tokens":3,"output_tokens":1}}\n\n'))
      init!.signal!.addEventListener('abort', () => source.error(new Error('fixture aborted')), { once: true })
    } }), { headers: { 'Content-Type': 'text/event-stream' } }))
    const f = await fixture(transport, { signal: controller.signal })
    const response = await f.call(), reader = response.body!.getReader()
    expect((await reader.read()).done).toBe(false)
    const interrupted = reader.read().catch(() => undefined)
    controller.abort(); await f.proxy.close(); await interrupted
    await vi.waitFor(() => expect(getRawDatabase().prepare("SELECT count(*) AS n FROM model_usage WHERE status='active'").get()).toEqual({ n: 0 }))
    expect(officialModelView(user).used_requests).toBe(1)
  })
})
