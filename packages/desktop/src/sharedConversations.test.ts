import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateStore } from './privateStore.js'
import { privateAgentProfile } from './privateAgents.js'
import { SharedConversations } from './sharedConversations.js'
const roots: string[] = [], stores: PrivateStore[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ax-conversation-replica-')); roots.push(root)
  const store = new PrivateStore(root); stores.push(store)
  store.saveProfile({ ...privateAgentProfile({ name: 'Assistant' }, 'alice'), id: 'agent' })
  return store
}
describe('Hub conversation replica', () => {
  const session={id:'hub-chat',title:'History',created_at:'2026-01-01',workspace_id:'workspace',execution_kind:'hub-device'}
  const turn=(id:string,order:number)=>({id,history_order:order,state:'completed' as const,started_at:'2026-01-01',ended_at:'2026-01-01',failure_message:'',messages:[{role:'user' as const,content:id,created_at:'2026-01-01'},{role:'assistant' as const,content:'done',created_at:'2026-01-01'}]})
  it('restores history idempotently in Hub order',()=>{
    const store=fixture();store.importHubConversation('agent',session)
    const turns=[turn('second',2),turn('first',1)]
    store.importSharedConversation('agent',session,turns)
    store.importSharedConversation('agent',session,turns)
    expect(store.messages('agent',session.id)).toHaveLength(4)
    expect(store.messages('agent',session.id).filter(m=>m.role==='user').map(m=>m.content)).toEqual(['first','second'])
  })
  it('rejects history upload without a claimed Hub task',()=>{
    const store=fixture();store.importHubConversation('agent',session)
    expect(()=>store.conversationUpload('agent',session.id,'device')).toThrow('已派发任务')
  })
  it('forwards SQL history cursors and explicit mutation versions through the desktop bridge',async()=>{
    const store=fixture();store.importHubConversation('agent',{...session,execution_kind:'hub-loop'})
    const read=vi.fn(async()=>Response.json({items:[],revision:'4',next_cursor:'next'}))
    const write=vi.fn(async()=>Response.json({system_session_id:session.id,title:'Renamed',version:5}))
    const shared=new SharedConversations(store,read,write)
    try {
      const result=await shared.remoteRead('agent',session.id,'messages',new URLSearchParams({after:'cursor:2',limit:'200',revision:'3',user_id:'someone-else'}))
      expect(await result.json()).toMatchObject({next_cursor:'next'})
      expect(read.mock.calls[0]).toEqual([`/api/agents/agent/sessions/${session.id}/messages?after=cursor%3A2&limit=200&revision=3`,expect.any(AbortSignal)])
      const saved=await shared.change('agent',session.id,'PATCH',{title:'Renamed',version:4})
      expect(await saved.json()).toMatchObject({version:5})
      expect(write.mock.calls[0]).toEqual([`/api/agents/agent/sessions/${session.id}`,expect.objectContaining({method:'PATCH',body:{title:'Renamed',version:4}})])
      await shared.change('agent',session.id,'DELETE',undefined,'5')
      expect(write.mock.calls[1]).toEqual([`/api/agents/agent/sessions/${session.id}?version=5`,expect.objectContaining({method:'DELETE'})])
    } finally {shared.close()}
  })
})
