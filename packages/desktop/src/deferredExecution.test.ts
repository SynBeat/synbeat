import { describe, expect, it, vi } from 'vitest'
import { deferredExecution } from './deferredExecution.js'
import type { LocalExecutionFactory, LocalExecutionInput } from './nativeExecution.js'

const request=(signal?:AbortSignal)=>({signal}) as LocalExecutionInput
describe('runtime preparation outside login',()=>{
  it('never launches before verification and creates the underlying factory once',async()=>{
    let verified!:(value:string)=>void
    const ready=new Promise<string>(resolve=>{verified=resolve})
    const execute=vi.fn(async()=>({})) as unknown as LocalExecutionFactory
    const create=vi.fn(()=>execute),factory=deferredExecution(ready,create)
    expect(create).not.toHaveBeenCalled()
    const pending=factory(request());await Promise.resolve();expect(create).not.toHaveBeenCalled()
    verified('verified');await pending;expect(create).toHaveBeenCalledWith('verified');expect(execute).toHaveBeenCalledOnce()
    await factory(request());expect(create).toHaveBeenCalledOnce()
  })
  it('cancels an initial task and logs out without waiting for verification',async()=>{
    const create=vi.fn(),controller=new AbortController(),ready=new Promise<never>(()=>{})
    const factory=deferredExecution(ready,create),pending=factory(request(controller.signal))
    controller.abort();await expect(pending).rejects.toMatchObject({name:'AbortError'})
    const next=factory(request());await factory.close?.();await expect(next).rejects.toMatchObject({name:'AbortError'})
    expect(create).not.toHaveBeenCalled()
  })
  it('fails closed after a bad runtime and never creates an environment after logout',async()=>{
    const create=vi.fn(),factory=deferredExecution(Promise.reject(new Error('invalid runtime')),create)
    await expect(factory(request())).rejects.toThrow('invalid runtime');expect(create).not.toHaveBeenCalled()
    const closed=deferredExecution(Promise.resolve('verified'),create);await closed.close?.()
    await expect(closed(request())).rejects.toMatchObject({name:'AbortError'});expect(create).not.toHaveBeenCalled()
  })
})
