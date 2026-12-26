import {describe, expect, it, vi} from 'vitest'
import {NodeChannels, NODE_TICKET_MS, type NodeChannel, type NodeSession} from './nodeChannels'

const session=(nodeId='node'):NodeSession=>({nodeId,epoch:'epoch',token:'token',userId:1,organizationId:'org'})
function channel(name:string){
  const frames:Record<string,unknown>[]=[],closed:string[]=[]
  const node:NodeChannel={send:frame=>{frames.push(frame)},close:reason=>{closed.push(reason)}}
  return {node,frames,closed,name}
}

describe('node channel registry',()=>{
  it('redeems a ticket exactly once and only for the node it was issued for',()=>{
    const channels=new NodeChannels(),ticket=channels.issue(session())
    expect(channels.redeem(ticket,'another')).toBeUndefined()
    expect(channels.redeem(ticket,'node')).toBeUndefined()
    const once=channels.issue(session())
    expect(channels.redeem(once,'node')).toEqual(session())
    expect(channels.redeem(once,'node')).toBeUndefined()
    expect(channels.redeem(undefined,'node')).toBeUndefined()
  })
  it('expires tickets and bounds how many can wait',()=>{
    const channels=new NodeChannels(1),now=Date.now()
    const clock=vi.spyOn(Date,'now').mockReturnValue(now)
    try{
      const ticket=channels.issue(session())
      expect(()=>channels.issue(session('other'))).toThrow('Too many')
      clock.mockReturnValue(now+NODE_TICKET_MS+1)
      expect(channels.redeem(ticket,'node')).toBeUndefined()
      // Expired tickets are discarded, so the slot is free again.
      expect(channels.issue(session('other'))).toBeTruthy()
    }finally{clock.mockRestore()}
  })
  it('keeps one channel per node and closes a replaced predecessor',()=>{
    const channels=new NodeChannels(),first=channel('first'),second=channel('second')
    channels.attach(session(),first.node)
    expect(channels.wake('node')).toBe(true)
    expect(first.frames).toEqual([{type:'wake'}])
    channels.attach(session(),second.node)
    expect(first.closed).toEqual(['replaced'])
    expect(channels.wake('node')).toBe(true)
    expect(second.frames).toEqual([{type:'wake'}])
    expect(first.frames).toHaveLength(1)
    // A late close event from the replaced socket must not remove the live one.
    channels.detach('node',first.node)
    expect(channels.has('node')).toBe(true)
    expect(channels.size).toBe(1)
  })
  it('drops a revoked node at once and ignores unknown nodes',()=>{
    const channels=new NodeChannels(),live=channel('live')
    expect(channels.wake('nobody')).toBe(false)
    expect(channels.drop('nobody')).toBe(false)
    channels.attach(session(),live.node)
    expect(channels.drop('node')).toBe(true)
    expect(live.closed).toEqual(['revoked'])
    expect(channels.has('node')).toBe(false)
    expect(channels.wake('node')).toBe(false)
  })
  it('closes every live socket when the process stops and leaves tickets alone',()=>{
    const channels=new NodeChannels(),first=channel('first'),second=channel('second')
    const ticket=channels.issue(session('third'))
    channels.attach(session(),first.node)
    channels.attach(session('other'),second.node)
    expect(channels.dropAll()).toBe(2)
    expect(first.closed).toEqual(['replaced'])
    expect(second.closed).toEqual(['replaced'])
    expect(channels.size).toBe(0)
    // A ticket issued before the stop still opens its own socket.
    expect(channels.redeem(ticket,'third')).toEqual(session('third'))
  })
})
