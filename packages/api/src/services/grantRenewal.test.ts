import {describe,it,expect,vi} from 'vitest'
import {ToolChannelQueue,retryGrantTransaction} from './grantRenewal.js'

describe('short grant renewal',()=>{
  it('waits for an in-flight command, then finishes renewal before the next call',async()=>{
    const queue=new ToolChannelQueue(),order:string[]=[]
    let finish!:()=>void
    const gate=new Promise<void>(resolve=>{finish=resolve})
    const command=queue.run(async()=>{order.push('start');await gate;order.push('finish')})
    const renewal=queue.run(async()=>{order.push('renew')})
    const next=queue.run(async()=>{order.push('next')})
    await Promise.resolve()
    expect(queue.busy).toBe(true)
    expect(order).toEqual(['start'])
    finish()
    await Promise.all([command,renewal,next])
    expect(order).toEqual(['start','finish','renew','next'])
    expect(queue.busy).toBe(false)
  })
  it('retries rolled-back deadlocks but never replays an ambiguous commit or a revocation',async()=>{
    const controller=new AbortController()
    const issue=vi.fn().mockRejectedValueOnce({code:'40P01'}).mockResolvedValueOnce('renewed')
    expect(await retryGrantTransaction(issue,Date.now()+10000,controller.signal)).toBe('renewed')
    expect(issue).toHaveBeenCalledTimes(2)
    for(const code of ['ECONNRESET','42501']) {
      const fail=vi.fn().mockRejectedValue({code})
      await expect(retryGrantTransaction(fail,Date.now()+10000,controller.signal)).rejects.toMatchObject({code})
      expect(fail).toHaveBeenCalledTimes(1)
    }
  })
  it('does not run after cancellation or past the old deadline',async()=>{
    const issue=vi.fn(),controller=new AbortController()
    await expect(retryGrantTransaction(issue,Date.now(),controller.signal)).rejects.toThrow('expired')
    controller.abort()
    await expect(retryGrantTransaction(issue,Date.now()+10000,controller.signal)).rejects.toThrow()
    expect(issue).not.toHaveBeenCalled()
  })
})
