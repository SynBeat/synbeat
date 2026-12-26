import {describe,expect,it,vi} from 'vitest'
import {NativeToolError,nativeToolNames,type NativeToolKind} from '@synbeat/types'
import {NativeToolChecks} from './nativeToolChecks.js'

describe.each(Object.keys(nativeToolNames) as NativeToolKind[])('%s connection checks',tool=>{
  it('shares simultaneous readers without cancelling another caller and checks again after completion',async()=>{
    const checks=new NativeToolChecks<number>(tool),a=new AbortController(),b=new AbortController()
    const read=vi.fn(async(signal:AbortSignal)=>{await Promise.resolve();signal.throwIfAborted();return 7})
    const one=checks.run('fresh',a.signal,read),two=checks.run('fresh',b.signal,read)
    a.abort()
    await expect(one).rejects.toMatchObject({name:'AbortError'})
    expect(await two).toBe(7)
    expect(read).toHaveBeenCalledTimes(1)
    expect(await checks.run('fresh',b.signal,read)).toBe(7)
    expect(read).toHaveBeenCalledTimes(2)
  })
  it('separates live verification and fresh probes, and cancels the last reader',async()=>{
    const checks=new NativeToolChecks<number>(tool),controller=new AbortController()
    const active=vi.fn(async(signal:AbortSignal)=>{await Promise.resolve();signal.throwIfAborted();return 1})
    const one=checks.run('active',controller.signal,active)
    const two=checks.run('fresh',new AbortController().signal,async()=>2)
    controller.abort()
    await expect(one).rejects.toMatchObject({name:'AbortError'})
    expect(active.mock.calls[0][0].aborted).toBe(true)
    expect(await two).toBe(2)
  })
  it('recovers a transient CLI login failure exactly once',async()=>{
    const checks=new NativeToolChecks<number>(tool)
    const read=vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(3)
    expect(await checks.run('fresh',new AbortController().signal,read)).toBe(3)
    expect(read).toHaveBeenCalledTimes(2)
  })
  it.each(['signed-out','changed','installation','signature-timeout','busy'] as const)('never retries %s',async reason=>{
    const checks=new NativeToolChecks<number>(tool)
    const read=vi.fn().mockRejectedValue(new NativeToolError(tool,reason,'private'))
    await expect(checks.run('fresh',new AbortController().signal,read)).rejects.toMatchObject({publicCode:'native-tool/'+tool+'/'+reason})
    expect(read).toHaveBeenCalledTimes(1)
  })
})
