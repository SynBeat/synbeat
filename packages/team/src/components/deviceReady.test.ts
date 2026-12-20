import {afterEach,expect,it,vi} from 'vitest'
import {api} from '../api'
import {waitForService} from './deviceReady'

vi.mock('../api',()=>({api:{localFolderStatus:vi.fn(),nativeReadiness:vi.fn()}}))
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();vi.resetAllMocks()})

it('keeps waiting after 30 seconds and releases native tools without folder service',async()=>{
  vi.useFakeTimers()
  const status=vi.mocked(api.localFolderStatus).mockResolvedValue({stage:'verifying',native:false,nativeStage:'verifying'})
  const wait=waitForService('native',new AbortController().signal)
  await vi.advanceTimersByTimeAsync(32000)
  expect(status).toHaveBeenCalledTimes(21)
  status.mockResolvedValue({stage:'unavailable',native:true,nativeStage:'ready'})
  await vi.advanceTimersByTimeAsync(4000)
  await expect(wait).resolves.toBe(true)
  expect(api.nativeReadiness).not.toHaveBeenCalled()
})
it('does not treat folder readiness as native readiness',async()=>{
  vi.mocked(api.localFolderStatus).mockResolvedValue({stage:'ready',native:false,nativeStage:'unavailable'})
  const signal=new AbortController().signal
  await expect(waitForService('native',signal)).resolves.toBe(false)
  await expect(waitForService('folders',signal)).resolves.toBe(true)
})
it('rechecks immediately on a desktop notification without trusting the notification itself',async()=>{
  vi.useFakeTimers()
  let wake!:()=>void
  const unsubscribe=vi.fn()
  vi.stubGlobal('window',{synbeatDesktop:{onExecutionStageChanged:(fn:()=>void)=>{wake=fn;return unsubscribe}}})
  const status=vi.mocked(api.localFolderStatus).mockResolvedValueOnce({stage:'verifying',native:false,nativeStage:'verifying'})
    .mockResolvedValueOnce({stage:'restoring',native:true,nativeStage:'ready'})
  const wait=waitForService('native',new AbortController().signal)
  await vi.advanceTimersByTimeAsync(1)
  wake()
  await expect(wait).resolves.toBe(true)
  expect(status).toHaveBeenCalledTimes(2)
  expect(unsubscribe).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})
it('cancels a pending poll on navigation',async()=>{
  vi.useFakeTimers()
  const controller=new AbortController()
  vi.mocked(api.localFolderStatus).mockResolvedValue({stage:'registering',native:false,nativeStage:'registering'})
  const wait=waitForService('native',controller.signal)
  await vi.advanceTimersByTimeAsync(1)
  controller.abort()
  await expect(wait).rejects.toMatchObject({name:'AbortError'})
  expect(vi.getTimerCount()).toBe(0)
})
