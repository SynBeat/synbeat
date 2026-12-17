import { privateAgentProfile } from './privateAgents.js'
import { hubSessionFixture, beginHubRunFixture } from './hubSessionFixture.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PrivateStore } from './privateStore.js'

const roots:string[] = [], stores:PrivateStore[] = []
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'ax-store-test-'))); roots.push(root)
  const open = () => { const store = new PrivateStore(root); stores.push(store); return store }
  const store = open(); store.saveProfile({...privateAgentProfile({name:'Agent'},'alice'),id:'agent'})
  return {root,store,open,session:hubSessionFixture(store,'agent')}
}
afterEach(() => { vi.useRealTimers(); for (const store of stores.splice(0)) store.close(); for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true}) })
describe('durable private execution records', () => {
  it('saves native permission changes during execution and isolates conversations across reopen',()=>{
    const f=fixture(),other=hubSessionFixture(f.store,'agent')
    beginHubRunFixture(f.store,'agent',f.session.id,'working')
    expect(f.store.nativePermissionMode('agent',f.session.id)).toBe('request')
    f.store.setNativePermissionMode('agent',f.session.id,'full')
    expect(f.store.nativePermissionMode('agent',other.id)).toBe('request')
    expect(()=>f.store.setNativePermissionMode('other',f.session.id,'full')).toThrow()
    expect(()=>f.store.setNativePermissionMode('agent',f.session.id,'bypass')).toThrow()
    f.store.close()
    expect(f.open().nativePermissionMode('agent',f.session.id)).toBe('full')
  })
  it('names a chat from the first question and keeps manual names across later runs and reopen', () => {
    const f = fixture(), first = beginHubRunFixture(f.store, 'agent', f.session.id, '## 修复登录问题')
    f.store.finishRun(first, 'completed')
    expect(f.store.session('agent', f.session.id).title).toBe('修复登录问题')
    f.store.renameSession('agent', f.session.id, '登录排查记录')
    const next = beginHubRunFixture(f.store, 'agent', f.session.id, '继续检查其他问题')
    f.store.finishRun(next, 'completed'); f.store.close()
    expect(f.open().session('agent', f.session.id).title).toBe('登录排查记录')
  })
  it('persists the Hub continuation marker before its user message across reopen', () => {
    const f=fixture(), source=beginHubRunFixture(f.store,'agent',f.session.id,'first')
    f.store.finishRun(source,'cancelled')
    const task={id:'local-00000000-0000-4000-8000-000000000001',agent_id:'agent',session_id:f.session.id,node_id:'node',consent_id:'fixture',workspace_ref:f.session.workspace_id,message:'continue after stop',state:'running' as const,created_at:new Date().toISOString(),ended_at:null,error:'',snapshot:{phase:'running',output:'',approvals:[]},continuation:{source_run_id:source,request_id:'queued-message'}}
    f.store.claimRemoteTask(task)
    f.store.beginRun('agent',f.session.id,task.message,task.id)
    f.store.finishRun(task.id,'completed');f.store.close()
    const messages=f.open().messages('agent',f.session.id).filter(row=>row.run_id===task.id)
    expect(messages.map(row=>row.role)).toEqual(['segmentBoundary','user'])
    expect(JSON.parse(String(messages[0].content))).toMatchObject({continued_from:source,request_id:'queued-message'})
    expect(messages[1].content).toBe(task.message)
  })
  it('keeps turn order even at the same timestamp and repairs interrupted tool context for continuation', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-22T00:00:00Z'))
    const f = fixture(), first = beginHubRunFixture(f.store,'agent',f.session.id,'first')
    f.store.appendRuntimeMessage(first,'toolCall','{"path":"report.md"}','write','call-1')
    f.store.finishRun(first,'cancelled')
    const second = beginHubRunFixture(f.store,'agent',f.session.id,'second')
    f.store.appendRuntimeMessage(second,'assistant','reply'); f.store.finishRun(second,'completed')
    expect(f.store.messages('agent',f.session.id).map(row=>row.role)).toEqual(['user','toolCall','user','assistant'])
    expect(f.store.history('agent',f.session.id)).toMatchObject([
      {role:'user'}, {role:'toolCall',toolCallId:'call-1'}, {role:'toolResult',toolCallId:'call-1',isError:true}, {role:'user'}, {role:'assistant'},
    ])
  })
  it('marks interrupted runs failed after reopen without replaying the action', () => {
    const f = fixture(), run = beginHubRunFixture(f.store,'agent',f.session.id,'work')
    f.store.recordTiming(run,'model_request',123)
    f.store.recordTiming(run,'model_request',456)
    f.store.recordTiming(run,'prompt secret',9)
    f.store.appendRuntimeMessage(run,'assistant','partial'); f.store.close()
    const reopened = f.open()
    expect(reopened.runs('agent',f.session.id)[0].timings).toEqual({model_request:123})
    expect(reopened.runs('agent',f.session.id)).toMatchObject([{run_id:run,state:'failed',failure_message:'应用已重新启动，运行已中断。'}])
    expect(reopened.messages('agent',f.session.id).map(row=>row.content)).toEqual(['work','partial'])
    expect(reopened.messages('agent',f.session.id)[0]).toMatchObject({run_state:'failed',failure_message:'应用已重新启动，运行已中断。'})
    expect(beginHubRunFixture(reopened,'agent',f.session.id,'continue')).not.toBe(run)
  })
  it('retains reasoning in executable history across database reopen', () => {
    const f=fixture(), run=beginHubRunFixture(f.store,'agent',f.session.id,'work')
    f.store.appendRuntimeMessage(run,'reasoning','fixture reasoning')
    f.store.appendRuntimeMessage(run,'assistant','answer')
    f.store.finishRun(run,'completed');f.store.close()
    expect(f.open().history('agent',f.session.id)).toEqual([
      {role:'user',content:[{type:'text',text:'work'}]},
      {role:'assistant',content:[{type:'reasoning',text:'fixture reasoning'}]},
      {role:'assistant',content:[{type:'text',text:'answer'}]},
    ])
  })
  it.each([1,2,5,11,12,13])('rejects unsupported schema version %s without migrating it', version => {
    const f=fixture(); f.store.close()
    const db=new DatabaseSync(join(f.root,'private.sqlite'))
    db.exec(`PRAGMA user_version=${version}`); db.close()
    expect(()=>f.open()).toThrow('Unsupported local database version.')
    const inspect=new DatabaseSync(join(f.root,'private.sqlite'))
    expect(inspect.prepare('PRAGMA user_version').get()?.user_version).toBe(version);inspect.close()
  })

})
