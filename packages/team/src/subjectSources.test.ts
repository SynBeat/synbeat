import { setLanguage } from './language'
import { beforeAll, afterAll, afterEach, expect, it, vi } from 'vitest'
import { api, ApiError, type Agent, type DirectConversation, type Room, type OrganizationMember } from './api'
import { emptySubjectSources, loadSubjectSources } from './subjectSources'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
const agent = { id: 'phone-agent', name: '已有智能体' } as Agent
const member = { user_id: 'bob', username: 'bob' } as OrganizationMember
const room = { id: 'phone-room', name: '已有群聊' } as Room
function fixture() {
  const data = emptySubjectSources()
  data.agents.items = [agent]; data.members.items = [member]; data.contacts.items = [member]; data.rooms.items = [room]
  for (const key of Object.keys(data) as (keyof typeof data)[]) vi.spyOn(api, key).mockResolvedValue(data[key])
  return data
}
it('loads rooms, contacts and agents even when notifications fail', async () => {
  fixture()
  vi.mocked(api.notifications).mockRejectedValue(new ApiError(500, '通知服务不可用'))
  const result = await loadSubjectSources(emptySubjectSources())
  expect(result.data.agents.items).toEqual([agent])
  expect(result.data.rooms.items).toEqual([room])
  expect(result.data.contacts.items).toEqual([member])
  expect(result.failures).toEqual(['通知（500）：通知服务不可用'])
})
it('retains successful sources on a transient failure and recovers on retry', async () => {
  fixture()
  const loaded = await loadSubjectSources(emptySubjectSources())
  vi.mocked(api.agents).mockRejectedValueOnce(new ApiError(408, '连接超时'))
  const retry = await loadSubjectSources(loaded.data)
  expect(retry.data.agents.items).toEqual([agent])
  expect(retry.data.contacts.items).toEqual([member])
  expect(retry.failures).toHaveLength(1)
  expect((await loadSubjectSources(retry.data)).failures).toEqual([])
})
it('clears cached data for an access-denied source without removing accessible lists', async () => {
  const previous = fixture()
  vi.mocked(api.agents).mockRejectedValue(new ApiError(403, '禁止访问'))
  const result = await loadSubjectSources(previous)
  expect(result.data.agents.items).toEqual([])
  expect(result.data.rooms.items).toEqual([room])
  expect(result.data.contacts.items).toEqual([member])
})
it('reports an incompatible list response while retaining other sources', async () => {
  fixture()
  vi.mocked(api.agents).mockResolvedValue(undefined as unknown as { items: Agent[] })
  const result = await loadSubjectSources(emptySubjectSources())
  expect(result.data.contacts.items).toEqual([member])
  expect(result.failures).toEqual(['智能体：服务器返回的数据格式不兼容'])
})
it.each([403, 500])('reads existing agents when the default installer returns %i on mobile', async status => {
  vi.stubGlobal('window', { location: { origin: 'https://localhost' } })
  vi.stubGlobal('localStorage', { getItem: () => null })
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ detail: '安装服务不可用' }), { status })).mockResolvedValueOnce(new Response(JSON.stringify({ items: [agent] })))
  vi.stubGlobal('fetch', fetch)
  expect((await api.agents()).items).toEqual([agent])
  expect(fetch.mock.calls[0][1].method).toBe('POST')
  expect(fetch.mock.calls[1][0].pathname).toBe('/api/agents')
})

it('publishes conversation sources before a slow auxiliary notification request finishes', async () => {
  fixture()
  let finish!: (value: { items: never[]; unread_count: number }) => void
  vi.mocked(api.notifications).mockReturnValue(new Promise(resolve => { finish = resolve }))
  const progress = vi.fn()
  const loading = loadSubjectSources(emptySubjectSources(), progress)
  await vi.waitFor(() => expect(progress.mock.calls.some(([, , settled]) => ['agents', 'rooms', 'members'].every(key => settled.has(key)))).toBe(true))
  expect(progress.mock.calls.at(-1)![2].has('notifications')).toBe(false)
  expect(api.agents).toHaveBeenCalledWith(true)
  finish({ items: [], unread_count: 0 })
  await loading
  expect(progress.mock.calls.at(-1)![2].has('notifications')).toBe(true)
})

const conversation = (peer: string, unread?: number) => ({ peer_user_id: peer, username: peer, ...(unread === undefined ? {} : { unread }), latest_message: { id: 'm', text: 'hi' } }) as unknown as DirectConversation
it('derives unread badges from the conversation rows and skips a second directory request', async () => {
  fixture()
  vi.mocked(api.directConversations).mockResolvedValue({ items: [conversation('bob', 2), conversation('carol', 0)] })
  const result = await loadSubjectSources(emptySubjectSources())
  expect(api.directUnreads).not.toHaveBeenCalled()
  expect(result.data.directUnreads.items).toEqual([{ sender_user_id: result.data.directConversations.items[0].peer_user_id, count: 2 }])
  expect(result.failures).toEqual([])
})
it('keeps a separate unread request when the Hub reports no per-row counts', async () => {
  fixture()
  vi.mocked(api.directConversations).mockResolvedValue({ items: [conversation('bob')] })
  vi.mocked(api.directUnreads).mockResolvedValue({ items: [{ sender_user_id: 'carol', count: 1 }] })
  const result = await loadSubjectSources(emptySubjectSources())
  expect(api.directUnreads).toHaveBeenCalledTimes(1)
  expect(result.data.directUnreads.items).toEqual([{ sender_user_id: 'carol', count: 1 }])
})
it('reads unread counts separately when the conversation directory fails', async () => {
  fixture()
  vi.mocked(api.directConversations).mockRejectedValue(new ApiError(503, '目录不可用'))
  vi.mocked(api.directUnreads).mockResolvedValue({ items: [{ sender_user_id: 'carol', count: 1 }] })
  const result = await loadSubjectSources(emptySubjectSources())
  expect(api.directUnreads).toHaveBeenCalledTimes(1)
  expect(result.data.directUnreads.items).toEqual([{ sender_user_id: 'carol', count: 1 }])
  expect(result.failures).toEqual(['私聊（503）：目录不可用'])
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
