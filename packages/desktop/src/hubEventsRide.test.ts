import {describe,expect,it,vi} from 'vitest'
import {createHubEventsRide} from './hubEventsRide.js'

describe('hub events ride',()=>{
  it('tells the app when a channel takes the feed and when it lets go, and carries both directions while it holds it',()=>{
    const {ride,peer}=createHubEventsRide()
    const app={state:vi.fn(),page:vi.fn(),reset:vi.fn()}
    const stop=ride.listen(app)
    expect(ride.carried()).toBe(false)
    ride.open('12');ride.ack('20');ride.stop()
    // No channel yet: nothing reaches the Hub.
    expect(app.state).not.toHaveBeenCalled()
    const channel={open:vi.fn(),ack:vi.fn(),stop:vi.fn()}
    peer.attach(channel)
    expect(ride.carried()).toBe(true)
    expect(app.state.mock.calls).toEqual([[true]])
    ride.open('12');ride.ack('20');ride.stop()
    expect(channel.open.mock.calls).toEqual([['12']])
    expect(channel.ack.mock.calls).toEqual([['20']])
    expect(channel.stop).toHaveBeenCalledTimes(1)
    peer.page({cursor:'20'});peer.reset('cursor')
    expect(app.page).toHaveBeenCalledWith({cursor:'20'})
    expect(app.reset).toHaveBeenCalledWith('cursor')
    // Handing back the same channel is not a change.
    peer.attach(channel)
    expect(app.state).toHaveBeenCalledTimes(1)
    peer.attach(undefined)
    expect(app.state.mock.calls).toEqual([[true],[false]])
    expect(ride.carried()).toBe(false)
    ride.open('30')
    expect(channel.open).toHaveBeenCalledTimes(1)
  })

  it('keeps telling the other listeners when one of them throws, and forgets one that stopped listening',()=>{
    const {ride,peer}=createHubEventsRide()
    const broken={page:()=>{throw new Error('listener failed')},reset:vi.fn()},healthy={page:vi.fn(),reset:vi.fn()}
    const forget=ride.listen(broken)
    ride.listen(healthy)
    expect(()=>peer.page({cursor:'1'})).not.toThrow()
    expect(healthy.page).toHaveBeenCalledWith({cursor:'1'})
    forget()
    peer.page({cursor:'2'})
    expect(healthy.page).toHaveBeenCalledTimes(2)
  })
})
