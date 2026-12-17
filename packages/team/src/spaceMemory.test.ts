import {afterEach,describe,expect,it,vi} from 'vitest'
import {api} from './api'

afterEach(()=>vi.unstubAllGlobals())
function requests(reply:()=>Response=()=>Response.json({content:'fact',version:'digest',sha256:'local-digest',workspace_id:'cloud'})) {
  vi.stubGlobal('window',{location:{origin:'https://hub.test'}})
  vi.stubGlobal('localStorage',{getItem:()=>null})
  const fetch=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>reply());vi.stubGlobal('fetch',fetch);return fetch
}
describe('space memory transport',()=>{
  it('uses the cloud memory record and preserves its optimistic version',async()=>{
    const fetch=requests(),current=await api.workspaceMemory('cloud')
    await api.saveWorkspaceMemory('cloud','edited',current.version)
    expect(String(fetch.mock.calls[0][0])).toContain('/api/workspace/workspaces/cloud/memory')
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({content:'edited',expected_version:'digest'})
    expect(fetch.mock.calls.every(([url])=>!String(url).includes('/files/'))).toBe(true)
  })
  it('keeps explicit Desktop-local memory local and normalizes the version',async()=>{
    const fetch=requests(),current=await api.workspaceMemory('local-agent:a')
    expect(current.version).toBe('local-digest')
    await api.saveWorkspaceMemory('local-agent:a','changed',current.version)
    expect(String(fetch.mock.calls[0][0])).toContain('/api/desktop/private/workspaces/local-agent%3Aa/memory')
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({content:'changed',expected_sha256:'local-digest'})
  })
  it('surfaces access failures without treating memory as empty or falling back to files',async()=>{
    const fetch=requests(()=>Response.json({detail:'No access'},{status:403}))
    await expect(api.workspaceMemory('cloud')).rejects.toMatchObject({status:403})
    await expect(api.roomMemory('room')).rejects.toMatchObject({status:403})
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls.every(([url])=>!String(url).includes('files'))).toBe(true)
  })
  it('sends the viewed proposal version for edit and review, and identifies candidate creation',async()=>{
    const fetch=requests()
    await api.createRoomMemoryProposal('room',{request_id:'retry-id',proposed_content:'fact',expected_content:''})
    await api.updateRoomMemoryProposal('room','proposal','edit',3)
    await api.applyRoomMemoryProposal('room','proposal',4)
    await api.rejectRoomMemoryProposal('room','second',7)
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).request_id).toBe('retry-id')
    expect(fetch.mock.calls.slice(1).map(([,init])=>JSON.parse(String(init?.body)).version)).toEqual([3,4,7])
  })
})
