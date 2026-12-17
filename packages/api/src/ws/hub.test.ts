import {describe,it,expect,vi} from 'vitest'
import type {WebSocket} from 'ws'
import {WSHub} from './hub.js'
describe('private realtime delivery',()=>{
 it('sends only to the intended user in the intended organization, including multiple devices',async()=>{
  const hub=new WSHub()
  const socket=()=>({readyState:1,send:vi.fn()})
  const a=socket(),otherDevice=socket(),colleague=socket(),foreign=socket(),anonymous=socket()
  hub.registerGlobal(a as unknown as WebSocket,'org','alice')
  hub.registerGlobal(otherDevice as unknown as WebSocket,'org','alice')
  hub.registerGlobal(colleague as unknown as WebSocket,'org','bob')
  hub.registerGlobal(foreign as unknown as WebSocket,'other','alice')
  hub.registerGlobal(anonymous as unknown as WebSocket,'org')
  await hub.pushGlobalToUser('org','alice',{message:'private'})
  expect(a.send).toHaveBeenCalledOnce();expect(otherDevice.send).toHaveBeenCalledOnce()
  for(const ws of [colleague,foreign,anonymous])expect(ws.send).not.toHaveBeenCalled()
  hub.unregister(a as unknown as WebSocket)
  await hub.pushGlobalToUser('org','alice',{message:'next'})
  expect(a.send).toHaveBeenCalledOnce();expect(otherDevice.send).toHaveBeenCalledTimes(2)
 })
})
