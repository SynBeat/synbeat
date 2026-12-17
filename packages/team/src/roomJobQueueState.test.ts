import { describe, expect, it } from 'vitest'
import { roomJobQueueState } from './roomJobQueueState'

describe('group queue presentation',()=>{
  it('does not infer PostgreSQL retries from the claim count',()=>{
    expect(roomJobQueueState({postgres:true,status:'queued',attempt:1,progress:{startup:{phase:'preparing',since:'2026-12-06T00:00:00Z'}}})?.label).toBe('正在准备')
    expect(roomJobQueueState({postgres:true,status:'queued',attempt:2,progress:{}})?.label).toBe('排队中')
    expect(roomJobQueueState({postgres:true,status:'retry_wait',attempt:1,progress:{}})?.label).toBe('等待重试')
  })
  it('distinguishes offline, occupied device and global queue without implying execution started',()=>{
    const queued={status:'queued' as const,attempt:0}
    expect(roomJobQueueState({...queued,progress:{waiting_reason:'device_offline'}})?.label).toBe('等待设备上线')
    expect(roomJobQueueState({...queued,progress:{waiting_reason:'device_busy'}})?.label).toBe('等待设备空闲')
    expect(roomJobQueueState({...queued,progress:{waiting_reason:'capacity'}})?.description).toBe('等待可用的执行名额。')
    expect(roomJobQueueState({...queued,attempt:2,progress:{}})?.label).toBe('等待重试')
    expect(roomJobQueueState({...queued,status:'interrupted',progress:{waiting_reason:'device_offline'}})).toBeUndefined()
  })
})
