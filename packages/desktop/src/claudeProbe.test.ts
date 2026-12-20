import {afterEach,expect,it,vi} from 'vitest'
import {probeClaude} from './claudeNative.js'
import {trusted} from './codexDiscovery.js'

vi.mock('./codexDiscovery.js',()=>({
  nativeExecutable:vi.fn(async()=>'/fixture/claude'),
  trusted:vi.fn(),
}))
afterEach(()=>vi.resetAllMocks())

it.skipIf(!['win32','darwin'].includes(process.platform))('reports signature timeout separately from an invalid Claude publisher',async()=>{
  vi.mocked(trusted).mockRejectedValueOnce(new DOMException('Timeout','TimeoutError')).mockResolvedValue(false)
  const signal=new AbortController().signal
  expect(await probeClaude(signal)).toMatchObject({installation:'unverified',issue:'timeout',protocol:'not_checked'})
  const rejected=await probeClaude(signal)
  expect(rejected.installation).toBe('unverified')
  expect(rejected.issue).toBeUndefined()
  expect(trusted).toHaveBeenCalledTimes(2)
})
