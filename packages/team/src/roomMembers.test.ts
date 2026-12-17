import { setLanguage } from './language'
import { beforeAll, afterAll, afterEach,describe,expect,it,vi } from 'vitest'
import {api,directMessageForPeer,downloadDirectAttachment} from './api'

afterEach(()=>vi.unstubAllGlobals())
function requests(reply:(url:string)=>Response=()=>Response.json({items:[]})) {
  vi.stubGlobal('window',{location:{origin:'https://hub.test'}})
  vi.stubGlobal('localStorage',{getItem:()=>null})
  const fetch=vi.fn(async(url:RequestInfo|URL,_init?:RequestInit)=>reply(String(url)))
  vi.stubGlobal('fetch',fetch);return fetch
}
describe('room member transport',()=>{
  it('retains the selected organization across all legacy history requests and file downloads',async()=>{
    const fetch=requests(), org='org-default', signal=new AbortController().signal
    vi.stubGlobal('localStorage',{getItem:()=> 'personal-token'})
    await Promise.all([
      api.legacyContextSessions(20,'room',signal,org), api.legacyContextMessages('session',{turn:3,message:9},signal,org),
      api.legacyMemories(20,signal,org), api.legacyMemoryVersions('agent',7,signal,org),
      api.legacyWorkRuns(20,signal,org), api.legacyWorkRecords('run',20,signal,org),
      api.legacyArtifacts(20,signal,org), api.legacyArtifactDownload('file',{signal},org),
      api.legacyStates(20,signal,org), api.legacyState('agent_homes','agent',signal,org),
    ])
    expect(fetch).toHaveBeenCalledTimes(10)
    for(const [url,options] of fetch.mock.calls){
      expect(new URL(String(url)).searchParams.get('organization_context')).toBe(org)
      expect(options?.headers).toMatchObject({Authorization:'Bearer personal-token'})
    }
    const messages=fetch.mock.calls.map(([url])=>new URL(String(url))).find(url=>url.pathname.endsWith('/session/messages'))!
    expect(Object.fromEntries(messages.searchParams)).toMatchObject({turn:'3',message:'9'})
  })
  it('preserves direct history cursors and attachment identity across organization routing',async()=>{
    const fetch=requests(()=>Response.json({items:[],has_more:true}))
    expect((await api.directMessages('org~bob',undefined,202)).has_more).toBe(true)
    expect(String(fetch.mock.calls[0][0])).toContain('before=202');expect(String(fetch.mock.calls[0][0])).toContain('organization_context=org')
    const m=directMessageForPeer({id:'message',text:'',ts:'now',user:'Alice',metadata:{attachments:[{path:'message/0',workspace_id:'direct-attachment'}]}},'org~bob')
    expect((m.metadata!.attachments as any[])[0].path).toBe('message/0')
    await downloadDirectAttachment('message/0');expect(String(fetch.mock.calls[1][0])).toContain('organization_context=org')
    await expect(downloadDirectAttachment('../0')).rejects.toBeDefined()
  })
  it('collects notification pages without losing large cursors and rejects repeated pages',async()=>{
    const fetch=requests(url=>Response.json(url.includes('before=9007199254740993')?{items:[{id:'1',read_at:'now'}],next_cursor:null}:{items:[{id:'9007199254740993',read_at:null}],next_cursor:'9007199254740993'}))
    expect(await api.notifications('org')).toMatchObject({items:[{id:'9007199254740993'},{id:'1'}],unread_count:1});expect(fetch).toHaveBeenCalledTimes(2)
    requests(()=>Response.json({items:[],next_cursor:'42'}));await expect(api.notifications()).rejects.toThrow('分页')
  })
  it('loads direct summaries across empty unread pages and retains legacy responses',async()=>{
    const cursor='00000000-0000-0000-0000-000000000001'
    const fetch=requests(url=>Response.json(url.includes('after=')?{items:[{sender_user_id:'bob',count:2}],next_cursor:null}:{items:[],next_cursor:cursor}))
    expect((await api.directUnreads()).items).toEqual([{sender_user_id:'bob',count:2}]);expect(fetch).toHaveBeenCalledTimes(2)
    requests(()=>Response.json({items:[]}));expect((await api.directConversations()).items).toEqual([])
  })
  it('reads all contact pages with lossless cursors and supports the legacy single page',async()=>{
    const fetch=requests(url=>Response.json(url.includes('before=9007199254740993')?{items:[{user_id:'second'}],next_cursor:null}:{items:[{user_id:'first'}],next_cursor:'9007199254740993'}))
    expect((await api.contacts()).items.map(i=>i.user_id)).toEqual(['first','second']);expect(fetch).toHaveBeenCalledTimes(2)
    requests(()=>Response.json({items:[{user_id:'legacy'}]}))
    expect((await api.contacts()).items.map(i=>i.user_id)).toEqual(['legacy'])
  })
  it('rejects repeated contact cursors instead of looping forever',async()=>{
    const fetch=requests(()=>Response.json({items:[],next_cursor:'42'}))
    await expect(api.contacts()).rejects.toThrow('分页游标');expect(fetch).toHaveBeenCalledTimes(2)
  })
  it('keeps room execution, consent and approval requests outside private conversation routes',async()=>{
    const fetch=requests()
    await api.saveRoomCloudSettings('room','agent',{version:4,member_grant_id:'member',enabled:true,read_only:false,permission_mode:'request'})
    const body={request_id:'send-once',agent_id:'agent',message:'group work',expected_consent_id:'consent'}
    await api.submitRoomCloudTask('room',body);await api.submitRoomCloudTask('room',body)
    await api.controlRoomCloudTask('room','task',{type:'approval',id:'approval',action_digest:'digest',decision:'approved'})
    await api.controlRoomCloudTask('room','task',{type:'cancel'})
    await api.retryRoomCloudTask('room','task',{request_id:'retry-once',expected_consent_id:'consent'})
    expect(fetch.mock.calls.every(([url])=>String(url).includes('/api/hub/rooms/room/execution/'))).toBe(true)
    expect(fetch.mock.calls[0][1]?.method).toBe('PUT')
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({version:4,member_grant_id:'member'})
    expect(fetch.mock.calls[1][1]?.body).toBe(fetch.mock.calls[2][1]?.body)
    expect(JSON.parse(String(fetch.mock.calls[3][1]?.body))).toMatchObject({action_digest:'digest',decision:'approved'})
    expect(JSON.parse(String(fetch.mock.calls[4][1]?.body))).toEqual({type:'cancel'})
    expect(String(fetch.mock.calls[5][0])).toContain('/tasks/task/retry')
    expect(JSON.parse(String(fetch.mock.calls[5][1]?.body))).toEqual({request_id:'retry-once',expected_consent_id:'consent'})
  })
  it('reads all SQL skill pages with names and exact grant versions',async()=>{
    const binding={id:'binding',organization_id:'org',agent_id:'agent',owner_user_id:1,item_id:'skill',version_id:'v1',grant_id:'grant',revision:4,version:'1.0',enabled:true,usable:true,name:'Research',created_at:'now',updated_at:'now'}
    const fetch=requests(url=>Response.json(url.includes('offset=100')?{items:[{...binding,id:'binding2',item_id:'skill2'}],next_offset:null}:{items:[binding],next_offset:100}))
    const result=await api.agentGroupSkills('agent')
    expect(result.items.map(b=>b.itemId)).toEqual(['skill','skill2'])
    expect(result.items[0]).toMatchObject({catalog_item:{name:'Research'},room_grant:{binding_id:'binding',item_id:'skill',version_id:'v1',grant_id:'grant',revision:4}})
    expect(fetch).toHaveBeenCalledTimes(2)
  })
  it('retains the viewed skill authority on edits and refuses a broken skill page',async()=>{
    const fetch=requests(),grants=[{binding_id:'b',item_id:'s',version_id:'v',grant_id:'g',revision:3}]
    await api.updateRoomAgentAssets('room','agent',{portable_skill_ids:['s'],portable_skill_grants:grants,memory_entries:[],version:2,grant_id:'member'})
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).portable_skill_grants).toEqual(grants)
    requests(()=>Response.json({items:[],next_offset:0}))
    await expect(api.agentGroupSkills('agent')).rejects.toMatchObject({status:422})
  })
  it('reads paginated members while retaining their IDs, role and mutation revisions',async()=>{
    const agent={id:'agent:a',subject_type:'agent',subject_id:'a',role:'member',version:3,grant_id:'grant',memoryGrantsJson:'["Selected"]',agent:{id:'a',name:'Alice',harnessKind:'pi',createdBy:'owner',llmModel:'',capabilitiesJson:'[]'}}
    const person={id:'user:b',subject_type:'user',subject_id:'b',role:'manager',version:8}
    const fetch=requests(url=>Response.json(url.includes('offset=100')?{items:[person],next_offset:null}:{items:[agent],next_offset:100}))
    const result=await api.roomMembers('room')
    expect(result.items).toHaveLength(2);expect(result.items[0]).toMatchObject(agent);expect(result.items[1]).toEqual(person)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
  it('rejects failed or repeating member pages instead of returning incomplete membership',async()=>{
    requests(url=>url.includes('offset=100')?Response.json({detail:'revoked'},{status:403}):Response.json({items:[],next_offset:100}))
    await expect(api.roomMembers('room')).rejects.toMatchObject({status:403})
    requests(()=>Response.json({items:[],next_offset:0}))
    await expect(api.roomMembers('room')).rejects.toMatchObject({status:422})
  })
  it('sends the viewed grant revision for a shared-memory edit and member removal',async()=>{
    const fetch=requests(),revision={version:3,grant_id:'grant-1'}
    await api.updateRoomAgentAssets('room','agent',{portable_skill_ids:[],memory_entries:['Selected'],...revision})
    await api.removeRoomMember('room','agent','agent',revision)
    await api.removeRoomMember('room','user','public-user',{version:8})
    await api.archiveRoom('room',6)
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({portable_skill_ids:[],memory_entries:['Selected'],...revision})
    expect(String(fetch.mock.calls[1][0])).toContain('version=3');expect(String(fetch.mock.calls[1][0])).toContain('grant_id=grant-1')
    expect(String(fetch.mock.calls[2][0])).toContain('version=8')
    expect(JSON.parse(String(fetch.mock.calls[3][1]?.body))).toEqual({version:6})
  })
  it('reads selected memory through its room scope and supports an unversioned legacy roster',async()=>{
    const fetch=requests(()=>Response.json({items:[],content:'Selected',memory_entries:['Selected'],member_version:4,grant_id:'grant-4'}))
    expect(await api.roomMembers('room')).toEqual({items:[]})
    expect(await api.roomAgentMemory('room','agent')).toMatchObject({memory_entries:['Selected'],member_version:4,grant_id:'grant-4'})
    expect(String(fetch.mock.calls[1][0])).toContain('/api/hub/rooms/room/members/agent/agent/memory')
  })
  it('preserves the send nonce, reply target, history cursor and exact read boundary',async()=>{
    const fetch=requests()
    await api.postRoomMessage('room','Reply',[],'parent',undefined,'send-once')
    await api.postRoomMessage('room','Reply',[],'parent',undefined,'send-once')
    await api.roomMessages('room',undefined,{limit:30,before:77})
    await api.markRoomRead('room',101)
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({request_id:'send-once',message:'Reply',thread_key:'general',reply_to_message_id:'parent'})
    expect(fetch.mock.calls[1][1]?.body).toBe(fetch.mock.calls[0][1]?.body)
    expect(String(fetch.mock.calls[2][0])).toContain('before=77')
    expect(JSON.parse(String(fetch.mock.calls[3][1]?.body))).toEqual({last_read_sequence:101})
  })
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
