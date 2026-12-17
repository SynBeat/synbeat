import { setLanguage } from './language'
import { beforeAll, afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, type Room, type RoomMember } from './api'
import { changeAgentTeamMember,loadAgentTeamConfiguration,teamEditAuthority } from './agentTeamMembership'

describe('team member changes from conversation details', () => {
  const latest = { id: 'team', name: '刚更新的团队名称', description: '最新分工', steward_agent_id: 'new-steward' } as Room
  const members = (ids: string[]) => ({ items: [{ subject_type: 'user', subject_id: 'owner' }, ...ids.map(id => ({ subject_type: 'agent', subject_id: id }))] as RoomMember[] })
  beforeEach(() => {
    vi.spyOn(api, 'room').mockResolvedValue(latest)
    vi.spyOn(api, 'roomMembers').mockResolvedValue(members(['new-steward', 'worker', 'recently-added']))
    vi.spyOn(api, 'updateAgentTeam').mockResolvedValue(latest)
  })
  afterEach(() => vi.restoreAllMocks())

  it('loads configuration and member authority concurrently with the same cancellation signal',async()=>{
    let finishRoom!:(room:Room)=>void,finishMembers!:(value:{items:RoomMember[]})=>void
    vi.mocked(api.room).mockImplementation(()=>new Promise(resolve=>{finishRoom=resolve}))
    vi.mocked(api.roomMembers).mockImplementation(()=>new Promise(resolve=>{finishMembers=resolve}))
    const controller=new AbortController(),loading=loadAgentTeamConfiguration('team',controller.signal)
    expect(api.room).toHaveBeenCalledWith('team',controller.signal)
    // The member request starts before the room request resolves.
    expect(api.roomMembers).toHaveBeenCalledWith('team',controller.signal)
    const member={subject_type:'agent',subject_id:'worker',version:3,grant_id:'grant'} as RoomMember
    finishMembers({items:[member]});finishRoom({...latest,version:7})
    expect(await loading).toMatchObject({room:{version:7},agentIds:['worker'],authority:{version:7,members:[{agent_id:'worker',version:3,grant_id:'grant'}]}})
  })

  it('does not produce an editable configuration when membership loading fails',async()=>{
    vi.mocked(api.roomMembers).mockRejectedValue(new Error('Connection lost'))
    await expect(loadAgentTeamConfiguration('team')).rejects.toThrow('Connection lost')
    expect(api.updateAgentTeam).not.toHaveBeenCalled()
  })

  it('keeps the exact SQL edit snapshot and refuses missing grant receipts',()=>{
    const room={...latest,version:7},member={subject_type:'agent',subject_id:'worker',version:3,grant_id:'grant'} as RoomMember
    expect(teamEditAuthority(room,[member])).toEqual({version:7,members:[{agent_id:'worker',version:3,grant_id:'grant'}]})
    expect(()=>teamEditAuthority(room,[{...member,grant_id:undefined}])).toThrow('重新打开')
    expect(teamEditAuthority(latest,[member])).toEqual({})
  })

  it('preserves fresh configuration and other members when inviting', async () => {
    await changeAgentTeamMember('team', 'extra', 'add')
    expect(api.updateAgentTeam).toHaveBeenCalledWith('team', { name: latest.name, description: latest.description, steward_agent_id: 'new-steward', agent_ids: ['new-steward', 'worker', 'recently-added', 'extra'] })
  })
  it('removes only the chosen agent, retaining recent additions', async () => {
    await changeAgentTeamMember('team', 'worker', 'remove')
    expect(api.updateAgentTeam).toHaveBeenCalledWith('team', expect.objectContaining({ agent_ids: ['new-steward', 'recently-added'] }))
  })
  it('does not duplicate an already-added member', async () => {
    await changeAgentTeamMember('team', 'recently-added', 'add')
    expect(api.updateAgentTeam).toHaveBeenCalledWith('team', expect.objectContaining({ agent_ids: ['new-steward', 'worker', 'recently-added'] }))
  })
  it('protects the current steward and the minimum team size', async () => {
    await expect(changeAgentTeamMember('team', 'new-steward', 'remove')).rejects.toThrow('更换管家')
    vi.mocked(api.roomMembers).mockResolvedValue(members(['new-steward', 'worker']))
    await expect(changeAgentTeamMember('team', 'worker', 'remove')).rejects.toThrow('2–8')
    expect(api.updateAgentTeam).not.toHaveBeenCalled()
  })
  it('respects the maximum size, allowing removal at that size', async () => {
    vi.mocked(api.roomMembers).mockResolvedValue(members(['new-steward', ...Array.from({ length: 7 }, (_, i) => `a${i}`)]))
    await expect(changeAgentTeamMember('team', 'extra', 'add')).rejects.toThrow('2–8')
    expect(api.updateAgentTeam).not.toHaveBeenCalled()
    await changeAgentTeamMember('team', 'a1', 'remove')
    expect(api.updateAgentTeam).toHaveBeenCalledOnce()
  })
  it('propagates permission and execution-state rejection without falling back to group invites', async () => {
    const groupInvite = vi.spyOn(api, 'addRoomMember')
    vi.mocked(api.updateAgentTeam).mockRejectedValue(new Error('请等待团队执行完成或停止任务后再修改配置。'))
    await expect(changeAgentTeamMember('team', 'extra', 'add')).rejects.toThrow('执行完成')
    expect(groupInvite).not.toHaveBeenCalled()
  })
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
