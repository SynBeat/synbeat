import { setLanguage } from './language'
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'
import { agentSessionCacheKey, catchUpTurns, conversationCacheKey, historyTurnStartedAt, collectConversationMessages, loadSelectedConversation, mergeConversationRows } from './conversationLoading'

it('keeps execution duration when SQL saves the entire transcript at completion',()=>{
  const row={run_started_at:'2026-12-01T01:37:30.000Z',created_at:'2026-12-01T01:38:18.350Z'}
  expect(Date.parse('2026-12-01T01:38:18.400Z')-historyTurnStartedAt(row)).toBe(48400)
  expect(historyTurnStartedAt({...row,run_started_at:undefined})).toBe(Date.parse(row.created_at))
  expect(historyTurnStartedAt({...row,run_started_at:'invalid'})).toBe(Date.parse(row.created_at))
})

describe('conversation loading', () => {
  it('bridges a multi-page gap in turn order, preserving the revision of the first page', async () => {
    const rows = (...ids:string[]) => ids.map(run_id => ({run_id}))
    const first = {items:rows('5','6'),revision:'6',next_cursor:'5'}
    const read = vi.fn(async (cursor:string) => cursor === '5'
      ? {items:rows('3','4'),revision:'7',next_cursor:'3'}
      : {items:rows('1','2'),revision:'7',next_cursor:'1'})
    expect(await catchUpTurns(first,new Set(['5']),read)).toBe(first)
    expect(read).not.toHaveBeenCalled()
    expect(await catchUpTurns(first,new Set(['2']),read)).toEqual({items:rows('1','2','3','4','5','6'),revision:'6',next_cursor:'1'})
    expect(read.mock.calls).toEqual([['5'],['3']])
    await expect(catchUpTurns(first,new Set(['2']),async()=>first)).rejects.toThrow()
  })
  it('files a private session under the key loadDetail builds for it, apart from other sessions and drafts',()=>{
    expect(agentSessionCacheKey('agent:a','session-1')).toBe(conversationCacheKey('agent:a',undefined,'session-1'))
    expect(agentSessionCacheKey('agent:a','session-1')).toBe(JSON.stringify(['agent:a',undefined,'session-1']))
    expect(agentSessionCacheKey('agent:a','session-1')).not.toBe(agentSessionCacheKey('agent:a','session-2'))
    expect(conversationCacheKey('room:r','space','')).toBe(conversationCacheKey('room:r','space',''))
    expect(conversationCacheKey('room:r','space','')).not.toBe(conversationCacheKey('room:r','other',''))
  })
  it('merges older SQL pages by sequence even when timestamps tie or move backwards',()=>{
    expect(mergeConversationRows([{id:'b',sequence:2,ts:'2026-01-01'}],[{id:'a',sequence:1,ts:'2026-01-02'},{id:'b',sequence:2,ts:'2026-01-01'},{id:'c',sequence:3,ts:'2026-01-01'}]).map(m=>m.id)).toEqual(['a','b','c'])
  })
  it('collects SQL pages without losing later turns while preserving legacy single-page responses', async () => {
    const read = vi.fn(async (after:string) => after==='first' ? {items:[2,3],revision:'2',next_cursor:'second'} : {items:[4],revision:'3',next_cursor:null})
    expect(await collectConversationMessages({items:[1],revision:'2',next_cursor:'first'},read)).toEqual({items:[1,2,3,4],revision:'3',next_cursor:null})
    expect(read.mock.calls.map(call=>call[0])).toEqual(['first','second'])
    read.mockClear()
    expect(await collectConversationMessages({items:[],revision:'3',unchanged:true},read)).toEqual({items:[],revision:'3',unchanged:true})
    expect(read).not.toHaveBeenCalled()
  })

  it('rejects broken pagination and failures instead of showing incomplete history as complete', async () => {
    const first={items:[1],next_cursor:'again'}
    await expect(collectConversationMessages(first,async()=>first)).rejects.toThrow('分页异常')
    await expect(collectConversationMessages(first,async()=>({items:[],unchanged:true}))).rejects.toThrow('未返回内容')
    await expect(collectConversationMessages(first,async()=>{throw new Error('offline')})).rejects.toThrow('offline')
  })
  it('starts cached history without waiting for the session list and reuses the result', async () => {
    let resolve!: (sessions: { id: string }[]) => void
    const listing = new Promise<{ id: string }[]>(done => { resolve = done })
    const read = vi.fn(async () => ['message'])
    const loading = loadSelectedConversation('a', () => listing, rows => rows[0], read)
    expect(read).toHaveBeenCalledWith('a')
    resolve([{ id: 'a' }])
    expect((await loading).messages).toEqual(['message'])
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('ignores a stale session failure and reads the newly selected session', async () => {
    const read = vi.fn(async (id: string) => {
      if (id === 'old') throw new Error('deleted')
      return ['new history']
    })
    const loaded = await loadSelectedConversation('old', async () => [{ id: 'new' }], rows => rows[0], read)
    expect(loaded.current?.id).toBe('new')
    expect(loaded.messages).toEqual(['new history'])
  })

  it('reports selected history failures and does not reuse history for an empty list', async () => {
    const read = async () => { throw new Error('offline') }
    await expect(loadSelectedConversation('a', async () => [{ id: 'a' }], rows => rows[0], read)).rejects.toThrow('offline')
    expect((await loadSelectedConversation('a', async () => [], () => null, read)).messages).toBeNull()
  })

  it('retains messages pushed during loading and deduplicates server echoes in timestamp order', () => {
    const a = { id: 'a', ts: '2026-01-01T00:00:01Z' }
    const b = { id: 'b', ts: '2026-01-01T00:00:02Z' }
    expect(mergeConversationRows([a, b], [b, a])).toEqual([a, b])
    expect(mergeConversationRows([a], [b])).toEqual([a, b])
  })
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
