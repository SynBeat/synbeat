import { mkdtempSync, rmSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { NodeRunEnvelope } from '@synbeat/types'
import { GroupStore } from './groupStore.js'
const roots:string[]=[]
const directory=()=>{const root=realpathSync(mkdtempSync(join(tmpdir(),'ax-group-store-')));roots.push(root);return root}
afterEach(()=>roots.splice(0).forEach(root=>rmSync(root,{recursive:true,force:true})))
const envelope={version:1,nodeId:'node',epoch:'epoch',roomId:'room',requesterUserId:1,providerId:'provider',grant:{payload:{runId:'run',agentId:'agent'},payloadDigest:'digest'},submit:{query:'Group context only'},contextFiles:[]} as unknown as NodeRunEnvelope
describe('device execution journal',()=>{
  it('keeps device-owner permission modes persistent and separate for each room',()=>{
    const root=directory(),first=new GroupStore(root)
    expect(first.roomPermissionMode('room')).toBe('request')
    first.setRoomPermissionMode('room','full');first.close()
    const next=new GroupStore(root)
    expect(next.roomPermissionMode('room')).toBe('full')
    expect(next.roomPermissionMode('other-room')).toBe('request')
    expect(()=>next.setRoomPermissionMode('room','bypass')).toThrow('Invalid')
    next.close()
  })
  it('persists receipt before native effects and never accepts the same Run twice',()=>{
    const store=new GroupStore(directory())
    expect(store.begin(envelope)).toBe(true);expect(store.begin(envelope)).toBe(false)
    expect(store.receipt('run')).toMatchObject({state:'started',digest:'digest',epoch:'epoch'})
    store.close()
  })
  it('marks an unfinished Run interrupted across restart without discarding event acknowledgements',()=>{
    const root=directory(),first=new GroupStore(root);first.begin(envelope)
    first.event('run',{type:'status',state:'initializing'});first.event('run',{type:'status',state:'running'});first.ack('run',1);first.close()
    const next=new GroupStore(root)
    expect(next.receipt('run')).toMatchObject({state:'interrupted',sequence:2,ack:1})
    expect(next.pending('run')).toEqual([{sequence:2,event:{type:'status',state:'running'}}]);expect(next.begin(envelope)).toBe(false)
    next.close()
  })
  it('keeps publication candidates scoped to the completed group and Agent',()=>{
    const store=new GroupStore(directory());store.begin(envelope)
    store.finish('run','completed',[{path:'report.md',sha256:'test',size:4}])
    expect(store.completed('room','agent')).toHaveLength(1);expect(store.completed('other-room','agent')).toHaveLength(0)
    expect(store.consents()).toEqual([]);store.allow('room','agent','Reports',true)
    expect(store.consent('room','agent')?.enabled).toBe(1);store.allow('room','agent','Reports',false)
    expect(store.consent('room','agent')?.enabled).toBe(0);store.close()
  })
  it('keeps byte-bounded retry batches contiguous and retains terminal events until acknowledgement',()=>{
    const store=new GroupStore(directory());store.begin(envelope)
    for(let i=0;i<3;i++)store.event('run',{type:'agent_event',event:{type:'text_delta',runId:'run',source:'pi',delta:'x'.repeat(i===2?100:900000),partial:''}})
    expect(store.pending('run').map(item=>item.sequence)).toEqual([1])
    store.finish('run','completed');expect(store.awaitingAck('epoch')).toEqual(['run'])
    store.ack('run',3);expect(store.awaitingAck('epoch')).toEqual([]);store.close()
  })

  it('separates drafts by selected workspace and preserves the original file identity on reopening',()=>{
    const root=directory(),store=new GroupStore(root)
    store.allow('room','agent','Original',true,'ws-a')
    expect(store.filesKey('room','agent','ws-a')).toBe('room:agent')
    const other=store.filesKey('room','agent','ws-b');expect(other).not.toBe('room:agent')
    store.allow('room','agent','Other',true,'ws-b');store.close()
    const reopened=new GroupStore(root)
    expect(reopened.filesKey('room','agent','ws-a')).toBe('room:agent');expect(reopened.filesKey('room','agent','ws-b')).toBe(other)
    expect(reopened.fileSpaces()).toHaveLength(2);reopened.close()
  })

  it('rejects a database symlink instead of opening another profile',()=>{
    const root=directory(),outside=join(root,'outside');writeFileSync(outside,'not sqlite');symlinkSync(outside,join(root,'group-node.sqlite'))
    expect(()=>new GroupStore(root)).toThrow('Unsafe node journal')
  })
})

it('persists shared file versions without hiding changed files or another workspace',()=>{
 const root=directory();let store=new GroupStore(root)
 store.markShared('space-a',[{path:'report.md',sha256:'one'}]);store.close();store=new GroupStore(root)
 try{
  expect(store.fileShared('space-a','report.md','one')).toBe(true)
  expect(store.fileShared('space-a','report.md','two')).toBe(false)
  expect(store.fileShared('space-b','report.md','one')).toBe(false)
 }finally{store.close()}
})
