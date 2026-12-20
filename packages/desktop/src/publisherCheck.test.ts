import {afterEach,expect,it,vi} from 'vitest'
import {chmodSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {trusted,discoverCodex} from './codexDiscovery.js'
import {probeCodex} from './codexProbe.js'

const execute=vi.hoisted(()=>vi.fn())
vi.mock('node:child_process',async importOriginal=>({...await importOriginal<typeof import('node:child_process')>(),execFile:execute}))
const roots:string[]=[]
function binary(){
  const root=mkdtempSync(join(tmpdir(),'publisher-test-'))
  roots.push(root)
  const path=join(root,'codex.exe')
  writeFileSync(path,'MZxx')
  chmodSync(path,0o700)
  return path
}
afterEach(()=>{
  vi.restoreAllMocks()
  execute.mockReset()
  for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true})
})
it('keeps timeout distinct from rejection, retries and only caches a successful check',async()=>{
  const file=binary()
  const controller=new AbortController()
  const timeout=vi.spyOn(AbortSignal,'timeout').mockReturnValueOnce(controller.signal)
  execute.mockImplementationOnce((_exe,_args,options,done)=>{
    options.signal.addEventListener('abort',()=>done(new Error('aborted')))
    controller.abort(new DOMException('Timeout','TimeoutError'))
  }).mockImplementationOnce((_exe,_args,_options,done)=>done(new Error('invalid')))
    .mockImplementationOnce((_exe,_args,_options,done)=>done(null,''))
  const check=()=>discoverCodex({executable:file,platform:'win32'})
  expect(await check()).toEqual({kind:'unverified',issue:'timeout'})
  expect(timeout).toHaveBeenCalledWith(45000)
  expect(await check()).toEqual({kind:'unverified'})
  expect(await check()).toMatchObject({kind:'found'})
  expect(await check()).toMatchObject({kind:'found'})
  expect(execute).toHaveBeenCalledTimes(3)
})
it('aborts Windows verification when the final caller leaves',async()=>{
  const file=binary()
  const controller=new AbortController()
  let child!:AbortSignal
  execute.mockImplementationOnce((_exe,_args,options,done)=>{
    child=options.signal
    child.addEventListener('abort',()=>done(new Error('aborted')))
  })
  const check=trusted(file,'win32','anthropic',controller.signal)
  await vi.waitFor(()=>expect(child).toBeDefined())
  controller.abort()
  await expect(check).rejects.toMatchObject({name:'AbortError'})
  expect(child.aborted).toBe(true)
})
it('never starts an unverified tool when publisher verification times out',async()=>{
  const launch=vi.fn()
  const result=await probeCodex(new AbortController().signal,{launch,discover:async()=>({kind:'unverified',issue:'timeout'})})
  expect(result).toMatchObject({installation:'unverified',issue:'timeout',protocol:'not_checked'})
  expect(launch).not.toHaveBeenCalled()
})
