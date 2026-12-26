import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1' } })
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'hub_access_token' ? 'fixture-token' : null })
})
afterEach(() => vi.unstubAllGlobals())

type Call = { path: string; query: URLSearchParams }

/** A Hub that answers each path with the given body, in the order the client asks. */
function hub(rules: Record<string, unknown | ((query: URLSearchParams) => unknown)>) {
  const calls: Call[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
    const parsed = new URL(String(url), 'http://127.0.0.1')
    calls.push({ path: parsed.pathname, query: parsed.searchParams })
    const body = rules[parsed.pathname]
    if (body === undefined) throw new TypeError('fetch failed: unexpected ' + parsed.pathname)
    const value = typeof body === 'function' ? body(parsed.searchParams) : body
    return value instanceof Response ? value : new Response(JSON.stringify(value))
  }))
  return calls
}
const api = async () => (await import('./api')).api

describe('agent list and official provisioning', () => {
  const created = (calls: Call[]) => calls.filter(call => call.path === '/api/hub/catalog/official/default').length
  const lists = (calls: Call[]) => calls.filter(call => call.path === '/api/agents').length

  it('reads the list beside provisioning and keeps that list when the Hub created nothing', async () => {
    const calls = hub({ '/api/hub/catalog/official/default': { created: false, agent_id: 'assistant' }, '/api/agents': { items: [{ id: 'assistant' }] } })
    expect(await (await api()).agents(true)).toMatchObject({ items: [{ id: 'assistant' }] })
    expect(created(calls)).toBe(1)
    expect(lists(calls)).toBe(1)
    expect(calls.find(call => call.path === '/api/agents')!.query.get('view')).toBe('summary')
  })

  it('reads the list again when the assistant was created, when the Hub did not say, or when no answer arrived', async () => {
    for (const outcome of [{ created: true, agent_id: 'assistant' }, { status: 'installed' }, new TypeError('offline')]) {
      const calls = hub({ '/api/hub/catalog/official/default': () => { if (outcome instanceof Error) throw outcome; return outcome }, '/api/agents': () => ({ items: [] }) })
      await (await api()).agents()
      expect(created(calls), String(outcome)).toBe(1)
      expect(lists(calls), String(outcome)).toBe(2)
      vi.resetModules()
    }
  })

  it('keeps the list it already has when the Hub refused provisioning', async () => {
    const calls = hub({ '/api/hub/catalog/official/default': () => new Response(JSON.stringify({ detail: '安装服务不可用' }), { status: 500 }), '/api/agents': () => ({ items: [{ id: 'existing' }] }) })
    expect((await (await api()).agents()).items).toMatchObject([{ id: 'existing' }])
    expect(created(calls)).toBe(1)
    expect(lists(calls)).toBe(1)
  })

  it('provisions once per sign-in and keeps a summary list light', async () => {
    const calls = hub({ '/api/hub/catalog/official/default': { created: false }, '/api/agents': { items: [] } })
    const client = await api()
    await client.agents()
    await client.agents()
    expect(created(calls)).toBe(1)
    expect(lists(calls)).toBe(2)
  })
})

describe('private history reads', () => {
  const messages = '/api/agents/agent/sessions/session-1/messages'
  const row = (id: number, role: string, content: string) => ({ id, role, content })
  const first = { items: [row(1, 'user', 'first question'), row(2, 'assistant', 'first answer'), row(3, 'user', 'later question')], revision: '9', next_cursor: 'page-2' }
  const newest = { items: [row(41, 'user', 'newest question'), row(42, 'assistant', 'newest answer')], revision: '9', next_cursor: 'before-newest' }

  it('asks for one row to learn the session revision', async () => {
    const calls = hub({ [messages]: { items: [row(9, 'user', 'hi')], revision: '7', next_cursor: null } })
    expect(await (await api()).sessionRevision('agent', 'session-1', undefined, '6')).toBe('7')
    const query = calls[0]!.query
    expect(query.get('limit')).toBe('1')
    expect(query.get('revision')).toBe('6')
    expect(query.has('after')).toBe(false)
  })

  it('shows the newest turns of a long chat after one oldest page, which also carries the title text', async () => {
    const calls = hub({ [messages]: (query: URLSearchParams) => query.get('latest') === '1' ? newest : first })
    const history = await (await api()).sessionHistory('agent', 'session-1', undefined, true)
    expect(history).toEqual({ items: newest.items, revision: '9', older: 'before-newest', lead: 'first question' })
    expect(calls.map(call => [call.query.get('latest'), call.query.get('after'), call.query.get('limit')])).toEqual([[null, null, '200'], ['1', null, '200']])
  })

  it('keeps a chat that fits one page as it is, without a second request', async () => {
    const calls = hub({ [messages]: { ...first, next_cursor: null } })
    expect(await (await api()).sessionHistory('agent', 'session-1', undefined, true)).toEqual({ items: first.items, revision: '9', older: null, lead: 'first question' })
    expect(calls).toHaveLength(1)
  })

  it('still follows every page for a Hub without newest turns', async () => {
    const calls = hub({ [messages]: (query: URLSearchParams) => query.get('after') ? { items: [row(41, 'assistant', 'last')], revision: '9', next_cursor: null } : first })
    const history = await (await api()).sessionHistory('agent', 'session-1', undefined, false)
    expect(history.items.map(m => m.id)).toEqual([1, 2, 3, 41])
    expect(history).not.toHaveProperty('older')
    expect(calls.map(call => [call.query.get('latest'), call.query.get('after')])).toEqual([[null, null], [null, 'page-2']])
  })

  it('pages the turns before the ones shown, and reads a long conversation the same way', async () => {
    const calls = hub({
      [messages]: (query: URLSearchParams) => query.get('after') ? { items: [row(31, 'user', 'older question')], revision: '9', next_cursor: null } : newest,
      '/api/agents/agent/conversation': { items: [{ id: 'session-1' }], current: { id: 'session-1' }, messages: first },
    })
    const client = await api()
    expect((await client.sessionNewest('agent', 'session-1', undefined, 'before-newest')).items.map(m => m.id)).toEqual([31])
    expect(calls.at(-1)!.query.get('after')).toBe('before-newest')
    expect(calls.at(-1)!.query.get('latest')).toBe('1')
    const conversation = await client.conversation('agent', 'session-1', undefined, true)
    expect(conversation.messages).toMatchObject({ older: 'before-newest', lead: 'first question' })
    expect(conversation.messages.items.map(m => m.id)).toEqual([41, 42])
    expect(calls.slice(-2).map(call => call.path)).toEqual(['/api/agents/agent/conversation', messages])
    expect(calls.at(-1)!.query.get('latest')).toBe('1')
  })
})

describe('room task polls', () => {
  const path = '/api/hub/rooms/room-1/execution/tasks'
  it('sends the revision it was shown and hands back an unchanged answer without items', async () => {
    const calls = hub({ [path]: (query: URLSearchParams) => query.get('revision') === 'shown'
      ? { items: [], available: true, revision: 'shown', unchanged: true }
      : { items: [{ id: 'task-1', state: 'running' }], available: true, revision: 'shown' } })
    const client = await api()
    expect(await client.roomCloudTasks('room-1')).toMatchObject({ revision: 'shown', items: [{ id: 'task-1' }] })
    expect(calls[0]!.query.has('revision')).toBe(false)
    expect(await client.roomCloudTasks('room-1', undefined, 'shown')).toMatchObject({ unchanged: true, items: [] })
    expect(calls[1]!.query.get('revision')).toBe('shown')
  })
})
