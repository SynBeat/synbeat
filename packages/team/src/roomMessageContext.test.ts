import { setLanguage } from './language'
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'
import type { TaskMessage } from './api'
import { loadRoomMessageContext } from './roomMessageContext'

const row=(sequence:number):TaskMessage=>({id:`m${sequence}`,sequence,user:'同事',text:`消息${sequence}`,ts:null})
function fixture() {
  return {
    roomMessage:vi.fn(async()=>row(5000)),
    roomMessages:vi.fn(async(_room:string,_signal?:AbortSignal,page?:{before?:number;after?:number})=>({items:page?.before?[row(4999)]:[row(5001)],has_more:true})),
  }
}
describe('room history context',()=>{
  it('locates an old message with two bounded cursor reads instead of scanning history',async()=>{
    const source=fixture(),signal=new AbortController().signal
    const result=await loadRoomMessageContext(source,'room','m5000',signal)
    expect(result.items.map(item=>item.id)).toEqual(['m4999','m5000','m5001'])
    expect(result.hasOlder).toBe(true);expect(result.hasNewer).toBe(true)
    expect(source.roomMessages.mock.calls).toEqual([
      ['room',signal,{limit:20,before:5000}],['room',signal,{limit:20,after:5000}],
    ])
  })
  it('does not fetch history when the target is inaccessible',async()=>{
    const source=fixture();source.roomMessage.mockRejectedValue(new Error('not found'))
    await expect(loadRoomMessageContext(source,'room','m5000',new AbortController().signal)).rejects.toThrow('not found')
    expect(source.roomMessages).not.toHaveBeenCalled()
  })
  it('rejects incomplete context when access is lost during pagination',async()=>{
    const source=fixture();source.roomMessages.mockRejectedValueOnce(new Error('forbidden'))
    await expect(loadRoomMessageContext(source,'room','m5000',new AbortController().signal)).rejects.toThrow('forbidden')
  })
  it('does not return data from a cancelled navigation even if transport ignores abort',async()=>{
    const source=fixture(),controller=new AbortController()
    source.roomMessages.mockImplementation(async()=>{controller.abort();return {items:[],has_more:false}})
    await expect(loadRoomMessageContext(source,'room','m5000',controller.signal)).rejects.toMatchObject({name:'AbortError'})
  })
  it('does not turn an invalid cursor into a latest-history request',async()=>{
    const source=fixture();source.roomMessage.mockResolvedValue({...row(5000),sequence:undefined})
    await expect(loadRoomMessageContext(source,'room','m5000',new AbortController().signal)).rejects.toThrow('不支持历史定位')
    expect(source.roomMessages).not.toHaveBeenCalled()
  })
  it('handles a single-message room without inventing pagination',async()=>{
    const source=fixture();source.roomMessages.mockResolvedValue({items:[],has_more:false})
    expect(await loadRoomMessageContext(source,'room','m5000',new AbortController().signal)).toEqual({items:[row(5000)],hasOlder:false,hasNewer:false})
  })
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
