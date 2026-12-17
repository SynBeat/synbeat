import {describe,expect,it} from 'vitest'
import {LocalRuntimeApprovals} from './localToolApprovals.js'

describe('live native approval preferences',()=>{
  it('applies changed preferences to subsequent requests without disturbing an existing approval',async()=>{
    let mode:'request'|'full'='request'
    const service=new LocalRuntimeApprovals('session',()=>mode)
    const input={sessionId:'session',toolName:'codex.command',toolInput:{command:'test'},severity:'high' as const,summary:'test',timeoutMs:1000}
    const pending=await service.createRequest(input)
    mode='full'
    const allowed=await service.createRequest(input)
    expect(await service.waitForDecision(allowed.id)).toBe('approved')
    expect((await service.getPendingRequests('session')).map(item=>item.id)).toEqual([pending.id])
    mode='request'
    const following=await service.createRequest(input)
    expect((await service.getPendingRequests('session')).map(item=>item.id)).toEqual([pending.id,following.id])
    service.revoke()
    await expect(service.waitForDecision(following.id)).rejects.toThrow()
  })
  it('never auto approves requests from another session or a stopped service',async()=>{
    const service=new LocalRuntimeApprovals('session',()=> 'full')
    const input={sessionId:'other',toolName:'codex.command',toolInput:{},severity:'high' as const,summary:'test',timeoutMs:1000}
    await expect(service.createRequest(input)).rejects.toThrow()
    service.revoke()
    await expect(service.createRequest({...input,sessionId:'session'})).rejects.toThrow()
  })
})
