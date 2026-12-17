import {afterEach,describe,it,expect,vi} from 'vitest'
import {hubExecutionHarnesses,type RuntimeDriver,type SignedRunGrant} from '@synbeat/types'
import {PostgresRuntimeSessions} from './postgresRuntimeSessions.js'
import type {PostgresHubDriverInput} from './postgresHubRuntime.js'
import type {PostgresLoopModelBinding} from './postgresLoopModelProxy.js'

const pools:PostgresRuntimeSessions[]=[]
afterEach(async()=>{vi.useRealTimers();await Promise.all(pools.splice(0).map(pool=>pool.close().catch(()=>{})))})
function fixture(policy={idleMs:600000,maxLifetimeMs:28800000,maxSessions:32}){
  const pool=new PostgresRuntimeSessions(policy);pools.push(pool)
  const inputs:PostgresHubDriverInput[]=[]
  const disposed=vi.fn(async()=>{})
  const factory=vi.fn((input:PostgresHubDriverInput)=>{inputs.push(input);return {dispose:disposed} as unknown as RuntimeDriver&{dispose:()=>Promise<void>}})
  const turn=(harness:PostgresHubDriverInput['harness']='pi',runId='one')=>{
    const controller=new AbortController()
    const execute=vi.fn(async()=>({output:runId})),memory=vi.fn(async()=>({ok:true}))
    const input={harness,sessionId:'session',runId,workspace:'',signal:controller.signal,execute,memory,
      schedule:vi.fn(),followup:vi.fn(),relay:{dispatch:vi.fn()},approvals:{}} as unknown as PostgresHubDriverInput
    const model={signal:controller.signal,authorization:{},grant:{payload:{runId},payloadDigest:runId,signature:'test'} as SignedRunGrant,providerId:'provider'} as PostgresLoopModelBinding
    return {input,model,controller,execute}
  }
  return {pool,factory,inputs,disposed,turn}
}
describe('PostgreSQL resident runtimes',()=>{
  it.each(hubExecutionHarnesses)('reuses %s only with fresh turn callbacks and a published predecessor',async harness=>{
    const f=fixture(),a=f.turn(harness),first=await f.pool.acquire('session','boundary',a.input,a.model,f.factory)
    const session={type:harness,id:'native'};first.setSession(session)
    expect(await f.inputs[0].execute({} as never)).toEqual({output:'one'})
    expect(first.clear()).toBe(true);a.controller.abort()
    await expect(f.inputs[0].execute({} as never)).rejects.toThrow('no active turn')
    expect((await fetch(first.proxy.baseUrl+'/v1/messages',{method:'POST',headers:{authorization:'Bearer '+first.proxy.apiKey},body:'{}'})).status).toBe(403)
    await first.release(true,'published-one')
    const b=f.turn(harness,'two'),second=await f.pool.acquire('session','boundary',b.input,b.model,f.factory,'published-one')
    expect(second.driver).toBe(first.driver);expect(second.session).toEqual(session);expect(second.proxy.apiKey).toBe(first.proxy.apiKey)
    expect(await f.inputs[0].execute({} as never)).toEqual({output:'two'})
    expect(a.execute).toHaveBeenCalledTimes(1);expect(b.execute).toHaveBeenCalledTimes(1)
    const captured=f.inputs[0].captureTurn!();expect(captured.runId).toBe('two')
    ;(captured as typeof captured&{releaseTurn():void}).releaseTurn()
    await second.release(false);expect(f.disposed).toHaveBeenCalledTimes(1)
  })
  it.each(['boundary','predecessor'])('recreates after %s changes',async change=>{
    const f=fixture(),a=f.turn(),first=await f.pool.acquire('key','one',a.input,a.model,f.factory)
    await first.release(true,'published')
    const b=f.turn(),second=await f.pool.acquire('key',change==='boundary'?'two':'one',b.input,b.model,f.factory,change==='predecessor'?'another-worker':'published')
    expect(second.driver).not.toBe(first.driver);expect(f.disposed).toHaveBeenCalledTimes(1);await second.release(false)
  })
  it('does not reuse an uncommitted result or a channel with pending calls',async()=>{
    const f=fixture(),a=f.turn(),first=await f.pool.acquire('key','one',a.input,a.model,f.factory)
    await first.release(true);expect(f.disposed).toHaveBeenCalledTimes(1)
    const b=f.turn(),second=await f.pool.acquire('key','one',b.input,b.model,f.factory)
    const captured=f.inputs[1].captureTurn!()
    expect(second.clear()).toBe(false)
    await second.release(true,'published');expect(f.disposed).toHaveBeenCalledTimes(2)
    ;(captured as typeof captured&{releaseTurn():void}).releaseTurn()
  })
  it('rejects simultaneous use and evicts only idle entries at capacity',async()=>{
    const f=fixture({idleMs:600000,maxLifetimeMs:28800000,maxSessions:1}),a=f.turn()
    const first=await f.pool.acquire('key','one',a.input,a.model,f.factory)
    await expect(f.pool.acquire('key','one',a.input,a.model,f.factory)).rejects.toThrow('busy')
    await expect(f.pool.acquire('other','one',a.input,a.model,f.factory)).rejects.toThrow('capacity')
    await first.release(true,'published')
    const second=await f.pool.acquire('other','one',a.input,a.model,f.factory)
    expect(f.disposed).toHaveBeenCalledTimes(1);await second.release(false)
  })
  it('reaps idle sessions and refuses acquisition after shutdown',async()=>{
    const f=fixture({idleMs:10,maxLifetimeMs:1000,maxSessions:2}),a=f.turn()
    const first=await f.pool.acquire('key','one',a.input,a.model,f.factory)
    await first.release(true,'published')
    await vi.waitFor(()=>expect(f.disposed).toHaveBeenCalledTimes(1))
    await f.pool.close();await expect(f.pool.acquire('key','one',a.input,a.model,f.factory)).rejects.toThrow('closing')
  })
  it('drains briefly in-flight calls before retaining a resident while blocking new calls immediately',async()=>{
    const f=fixture(),a=f.turn('hermes','one'),first=await f.pool.acquire('session','boundary',a.input,a.model,f.factory)
    const captured=f.inputs[0].captureTurn!()
    const draining=first.drain(500)
    await expect(f.inputs[0].execute({} as never)).rejects.toThrow('no active turn')
    expect((await fetch(first.proxy.baseUrl+'/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer '+first.proxy.apiKey},body:'{}'})).status).toBe(403)
    setTimeout(()=>{(captured as typeof captured&{releaseTurn():void}).releaseTurn()},25)
    expect(await draining).toBe(true)
    await first.release(true,'published-one')
    const b=f.turn('hermes','two'),second=await f.pool.acquire('session','boundary',b.input,b.model,f.factory,'published-one')
    expect(second.driver).toBe(first.driver)
    await second.release(false)
  })
  it('keeps a failed cleanup fenced instead of reusing the slot',async()=>{
    const f=fixture(),a=f.turn(),first=await f.pool.acquire('key','one',a.input,a.model,f.factory)
    f.disposed.mockRejectedValueOnce(new Error('cannot stop'))
    await expect(first.release(false)).rejects.toThrow('cannot stop')
    await expect(f.pool.acquire('key','one',a.input,a.model,f.factory)).rejects.toThrow('busy or closing')
  })
})
