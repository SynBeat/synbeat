import { initDatabase, closeDatabase } from '@synbeat/core'
import{Hono}from'hono'
import{describe,expect,it,vi,afterEach,beforeEach}from'vitest'
import{createDesktopModelRoutes}from'./desktopModel.js'
beforeEach(async()=>{await initDatabase(':memory:')})
afterEach(()=>{vi.unstubAllEnvs();closeDatabase()})
function fixture(owner:number|null=1){
 const provider={id:'p',userId:owner,enabled:true,apiKey:'provider-secret',baseUrl:'https://model.fixture/v1',kind:'openai',modelCapabilitiesJson:'{}'}
 const upstream=vi.fn(async()=>new Response('data: fixture\n\n',{headers:{'Content-Type':'text/event-stream'}}))
 const app=new Hono();app.use('*',async(c,next)=>{c.set('user',{id:1,username:'alice',role:'user',__jwtPayload:{org_id:'org'},__membership:{organizationId:'org',role:'member'}}as any);await next()})
 app.route('/model',createDesktopModelRoutes({getLlmProvider:id=>id==='p'?provider:null},upstream))
 const call=(path='/model/p/chat',body='{"model":"test","messages":[] }')=>app.request(path,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer user-only'},body})
 return{app,call,upstream,provider}
}
describe('desktop model credential broker',()=>{
 it('forwards only selected provider model operations and streams without creating a cloud session',async()=>{
  const f=fixture(),result=await f.call();expect(result.status).toBe(200);expect(await result.text()).toContain('fixture')
  expect(f.upstream).toHaveBeenCalledOnce()
  const[target,init]=(f.upstream.mock.calls as unknown as Array<[URL,RequestInit]>)[0]
  expect(String(target)).toBe('https://model.fixture/v1/chat/completions')
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer provider-secret')
  expect(new Headers(init.headers).get('cookie')).toBeNull()
 })
 it('forwards Anthropic Messages with provider credentials and custom GLM prefix',async()=>{
  const f=fixture();f.provider.kind='anthropic';f.provider.baseUrl='https://open.bigmodel.cn/api/anthropic'
  vi.stubEnv('SYNBEAT_MODEL_PROVIDER_ALLOWED_HOSTS','open.bigmodel.cn')
  const result=await f.app.request('/model/p/messages',{method:'POST',headers:{'Content-Type':'application/json','anthropic-version':'2023-06-01'},body:JSON.stringify({model:'glm-fixture',max_tokens:100,messages:[{role:'user',content:'hello'}]})})
  expect(result.status).toBe(200)
  const[target,init]=(f.upstream.mock.calls as unknown as Array<[URL,RequestInit]>)[0]
  expect(String(target)).toBe('https://open.bigmodel.cn/api/anthropic/v1/messages')
  expect(new Headers(init.headers).get('x-api-key')).toBe('provider-secret')
  expect(new Headers(init.headers).get('anthropic-version')).toBe('2023-06-01')
  expect(new Headers(init.headers).get('authorization')).toBeNull()
 })
 it('allows an image payload above 2 MiB only for the explicitly configured vision model',async()=>{
  const f=fixture(),body=JSON.stringify({model:'test',messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,'+'A'.repeat(2300000)}}]}]})
  expect((await f.call('/model/p/chat',body)).status).toBe(413)
  expect(f.upstream).not.toHaveBeenCalled()
  f.provider.modelCapabilitiesJson=JSON.stringify({test:{imageInput:true}})
  const result=await f.call('/model/p/chat',body);expect(result.status).toBe(200);await result.text()
  const forwarded=(f.upstream.mock.calls as unknown as Array<[URL,RequestInit]>)[0][1].body
  expect(Buffer.from(forwarded as Uint8Array).toString()).toBe(body)
 })
 it('denies other users credentials and disabled providers',async()=>{
  const f=fixture(2);expect((await f.call()).status).toBe(404);expect(f.upstream).not.toHaveBeenCalled()
  const g=fixture();g.provider.enabled=false;expect((await g.call()).status).toBe(404)
 })
 it('delivers the first stream fragment while the provider is still producing its answer',async()=>{
  const f=fixture();let source!:ReadableStreamDefaultController<Uint8Array>
  f.upstream.mockResolvedValueOnce(new Response(new ReadableStream({start(controller){source=controller}}),{headers:{'Content-Type':'text/event-stream'}}))
  const response=await f.call()
  expect(response.headers.get('x-accel-buffering')).toBe('no')
  const reader=response.body!.getReader()
  source.enqueue(new TextEncoder().encode('data: first\n\n'))
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: first\n\n')
  source.enqueue(new TextEncoder().encode('data: second\n\n'));source.close()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: second\n\n')
  expect((await reader.read()).done).toBe(true)
 })
 it('rejects oversized bodies before reaching the provider',async()=>{
  const f=fixture();expect((await f.call('/model/p/chat',JSON.stringify({model:'test',text:'x'.repeat(2*1024*1024)}))).status).toBe(413)
  expect(f.upstream).not.toHaveBeenCalled()
 })
 it('rejects arbitrary paths, queries, malformed bodies and destinations outside operator policy',async()=>{
  const f=fixture();expect((await f.call('/model/p/files')).status).toBe(422);expect((await f.call('/model/p/chat?url=https://evil.test')).status).toBe(422)
  expect((await f.call('/model/p/chat','{}')).status).toBe(422)
  vi.stubEnv('SYNBEAT_MODEL_PROVIDER_ALLOWED_HOSTS','other.test');expect((await f.call()).status).toBe(403)
  expect(f.upstream).not.toHaveBeenCalled()
 })
})
