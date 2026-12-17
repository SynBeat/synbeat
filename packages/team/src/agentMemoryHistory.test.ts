import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {api} from './api'

describe('agent memory history contract',()=>{
  beforeEach(()=>vi.stubGlobal('window',{synbeatDesktop:{version:1,apiOrigin:'https://desktop.test'},location:{origin:'https://desktop.test'}}))
  afterEach(()=>vi.unstubAllGlobals())
  it('reads a bounded older page for the selected agent',async()=>{
    const fetcher=vi.fn(async(_url:unknown,_init?:RequestInit)=>Response.json({items:[],next_before:null}));vi.stubGlobal('fetch',fetcher)
    await api.agentMemoryVersions('agent/one',18,new AbortController().signal)
    const url=new URL(String(fetcher.mock.calls[0]![0]))
    expect(url.pathname).toBe('/api/agents/agent%2Fone/memory/versions')
    expect(url.searchParams.get('before')).toBe('18');expect(url.searchParams.get('limit')).toBe('20')
  })
  it('restores the chosen source with the displayed current version',async()=>{
    const fetcher=vi.fn(async(_url:unknown,_init?:RequestInit)=>Response.json({version:9,content:'older preference'}));vi.stubGlobal('fetch',fetcher)
    await api.restoreAgentMemory('agent/one',3,8)
    const [url,init]=fetcher.mock.calls[0]!
    expect(new URL(String(url)).pathname).toBe('/api/agents/agent%2Fone/memory/restore/3')
    expect(init?.method).toBe('POST');expect(JSON.parse(String(init?.body))).toEqual({expected_version:8})
  })
  it('reports conflicts without automatically repeating a restore',async()=>{
    const fetcher=vi.fn(async()=>Response.json({detail:'记忆已变化'},{status:409}));vi.stubGlobal('fetch',fetcher)
    await expect(api.restoreAgentMemory('agent',3,8)).rejects.toMatchObject({status:409})
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
