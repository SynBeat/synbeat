import { describe, expect, it } from 'vitest'
import { spaceMemoryOperation } from './space-memory.js'
import { createHash } from 'node:crypto'
const version=(content:string)=>createHash('sha256').update(content).digest('hex')
describe('space memory',()=>{
  it('shares the workspace document across agents, preserves instructions, and rejects stale edits',async()=>{
    let content='# Project\nKeep existing instructions.\n',changeOnWrite=false
    const io={signal:new AbortController().signal,source:'agent:a',readOnly:false,version,read:async()=>({content,version:version(content)}),write:async(next:string,expected:string)=>{if(changeOnWrite)content+='Concurrent change\n';if(content!==expected)throw new Error('conflict');content=next}}
    const saved=await spaceMemoryOperation({scope:'space',action:'remember',content:'Python at /opt/python'},io)
    expect(saved).toMatchObject({status:'saved',scope:'space',message:'已保存到当前空间记忆。'})
    const read=await spaceMemoryOperation({scope:'space',action:'recall'},{...io,source:'agent:b'})
    expect(read.content).toContain('Python at /opt/python');expect(content).toContain('Keep existing instructions.')
    expect(read.message).toBe('已读取当前空间记忆。')
    changeOnWrite=true
    await expect(spaceMemoryOperation({scope:'space',action:'remember',content:'New fact',expected_version:read.version},io)).rejects.toThrow('conflict')
    expect(content).not.toContain('New fact')
    await expect(spaceMemoryOperation({scope:'space',action:'remember',content:'New fact',expected_version:read.version},io)).rejects.toThrow('已变化')
  })
  it('rejects legacy scope and read-only writes while allowing recall',async()=>{
    const io={signal:new AbortController().signal,source:'run',readOnly:true,version,read:async()=>({content:'',version:version('')}),write:async()=>{throw new Error('unexpected write')}}
    expect((await spaceMemoryOperation({scope:'space',action:'recall'},io)).memory_empty).toBe(true)
    await expect(spaceMemoryOperation({scope:'space',action:'remember',content:'fact'},io)).rejects.toThrow('只读')
    await expect(spaceMemoryOperation({environment:true,action:'remember',content:'fact'},io)).rejects.toThrow('不支持')
  })
})
