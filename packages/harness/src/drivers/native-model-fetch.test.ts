import {afterEach,expect,it,vi} from 'vitest'
import {installNativeModelFetch} from './native-model-fetch.js'
const fetch=globalThis.fetch
afterEach(()=>{globalThis.fetch=fetch})
it('preserves an internal ACP Request body when forwarding non-model traffic',async()=>{
  const native=vi.fn(async(input:RequestInfo|URL)=>new Response(await (input as Request).text()))
  globalThis.fetch=native as typeof fetch
  installNativeModelFetch('/private/tmp/test-only.sock')
  const response=await globalThis.fetch(new Request('http://127.0.0.1:12345/session',{method:'POST',body:'{"directory":"workspace"}'}))
  expect(await response.text()).toBe('{"directory":"workspace"}')
  expect(native).toHaveBeenCalledOnce()
})
