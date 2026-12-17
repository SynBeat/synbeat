import { describe, expect, it, vi } from 'vitest'
import { DesktopHubClient, hubOrigin } from './hubClient.js'
import { WorkspaceDirectoryBridge } from '@synbeat/local-workspace'

const user = { user_id: 'alice', username: 'alice', organization_id: 'org', role: 'user', membership_role: 'member', email: '' }
const login = () => new Request('synbeat://team/api/hub/auth/login', { method: 'POST', body: JSON.stringify({ username: 'alice', password: 'test-only' }) })
function fixture(transport?: typeof fetch, cloudOnly = false) {
  const calls: Array<{ url: string; authorization: string | null }> = []
  const endSession = vi.fn(async () => {}), startSession = vi.fn(async () => {})
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    calls.push({ url, authorization: new Headers(init?.headers).get('Authorization') })
    if (transport) return transport(input, init)
    return Response.json(url.endsWith('/login') || url.endsWith('/switch') ? { ...user, access_token: 'private-token' } : user)
  }
  return { client: new DesktopHubClient('https://hub.fixture', { fetch: fetchImpl, endSession, startSession, cloudOnly }), calls, endSession, startSession }
}
describe('desktop fixed Hub and authentication boundary', () => {
  it('preserves verified PostgreSQL capabilities without trusting login claims or truthy values', async () => {
    for (const supported of [undefined, false, true, 'true', 1]) {
      const capabilities = { postgres_identity_preview: supported, legacy_context_history: supported, working_copy_files: supported }
      const f = fixture(async input => Response.json(String(input).endsWith('/login')
        ? { ...user, access_token: 'fixture-token', hub_capabilities: { postgres_identity_preview: true, legacy_context_history: true, working_copy_files: true } }
        : { ...user, hub_capabilities: capabilities }))
      const response = await f.client.proxy(login())
      expect(response.status).toBe(200)
      const expected = { postgres_identity_preview: supported === true, legacy_context_history: supported === true, working_copy_files: supported === true }
      expect((await response.json()).hub_capabilities).toMatchObject(expected)
      expect(f.client.currentIdentity?.hub_capabilities).toMatchObject(expected)
      expect(f.startSession).toHaveBeenCalledWith(expect.objectContaining({ hub_capabilities: expect.objectContaining(expected) }))
      await f.client.logout()
    }
  })
  it('enables file transport only when the authenticated Hub advertises support', async () => {
    for (const supported of [undefined, true, 'true']) {
      const f = fixture(async input => Response.json({ ...user, ...(String(input).endsWith('/login') ? { access_token: 'fixture-token' } : {}), hub_capabilities: { device_file_access: supported } }))
      expect((await f.client.proxy(login())).status).toBe(200)
      expect(f.startSession).toHaveBeenCalledWith(expect.objectContaining({ hub_capabilities: expect.objectContaining({ device_file_access: supported === true }) }))
    }
  })
  it('routes the Linux client to Hub workspaces and task control, keeping device-only routes off the network', async () => {
    const f = fixture(undefined, true)
    await f.client.proxy(login())
    for (const path of ['/api/workspace/workspaces/user-root/files/directory','/api/agents/agent/sessions/session/execution/tasks']) {
      const response = await f.client.proxy(new Request('synbeat://team' + path))
      expect(response.ok).toBe(true)
      expect(f.calls.at(-1)).toMatchObject({url:'https://hub.fixture' + path,authorization:'Bearer private-token'})
    }
    const count = f.calls.length
    for (const path of ['/api/desktop/private/agents','/api/workspace/workspaces/local-space%3Alocal/files/tree']) {
      expect((await f.client.proxy(new Request('synbeat://team' + path))).status).toBe(503)
    }
    expect(f.calls).toHaveLength(count)
  })
  it('registers and starts a normal session while keeping credentials in the main process', async () => {
    const f = fixture(async input => String(input).endsWith('/register') ? Response.json({ access_token: 'signup-token' }, { status: 201 }) : Response.json(user))
    const response = await f.client.proxy(new Request('synbeat://team/api/hub/auth/register', { method: 'POST', body: JSON.stringify({ username: 'alice', password: 'secret123' }) }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(expect.objectContaining(user))
    expect(f.startSession).toHaveBeenCalledWith(expect.objectContaining(user))
    expect(f.client.userToken()).toBe('signup-token')
  })
  it('authorizes only the exact configured HTTP origin across the gateway and workspace bridge',()=>{
    const origin='http://100.64.0.10:18080',trustedHttpOrigins=[origin]
    expect(hubOrigin(origin+'/',trustedHttpOrigins)).toBe(origin)
    for(const value of [origin, 'http://100.64.0.10:18081','http://100.64.0.11:18080','http://100.64.0.10:18080/path','http://user:secret@100.64.0.10:18080']){
      expect(()=>hubOrigin(value,value===origin?[]:trustedHttpOrigins)).toThrow()
    }
    const hooks={trustedHttpOrigins,endSession:async()=>{},startSession:async()=>{}}
    expect(new DesktopHubClient(origin,hooks).origin).toBe(origin)
    const options={hubUrl:origin,trustedHttpOrigins,identity:{deviceId:'device',organizationId:'org',userId:'owner'},runtime:{} as never,userToken:()=>''}
    expect(()=>new WorkspaceDirectoryBridge(options)).not.toThrow()
    expect(()=>new WorkspaceDirectoryBridge({...options,trustedHttpOrigins:[]})).toThrow()
  })
  it.each(['http://example.com', 'https://hub.fixture/path', 'https://user:secret@hub.fixture', 'https://hub.fixture/?token=x'])('rejects unsafe Hub %s', value => expect(() => hubOrigin(value)).toThrow())
  it('verifies login identity and exposes no credential to the renderer', async () => {
    const f = fixture(), result = await f.client.proxy(login())
    expect(result.status).toBe(200)
    const visible = await result.json()
    expect(visible).toMatchObject(user)
    expect(visible).not.toHaveProperty('access_token')
    expect(f.calls.map(call => call.url)).toEqual(['https://hub.fixture/api/hub/auth/login', 'https://hub.fixture/api/hub/auth/me'])
    expect(f.calls[1].authorization).toBe('Bearer private-token')
    expect(f.startSession).toHaveBeenCalledOnce()
    const response = await f.client.proxy(new Request('synbeat://team/api/agents', { headers: { Authorization: 'Bearer attacker', Cookie: 'secret' } }))
    expect(response.status).toBe(200)
    expect(f.calls.at(-1)?.authorization).toBe('Bearer private-token')
  })
  it('preserves Messages protocol headers only for the private model broker',async()=>{
    const seen:Array<{url:string;headers:Headers}>=[]
    const f=fixture(async(input,init)=>{seen.push({url:String(input),headers:new Headers(init?.headers)});return Response.json(String(input).endsWith('/login')?{access_token:'private-token'}:user)})
    await f.client.proxy(login())
    const headers={'anthropic-version':'2023-06-01','anthropic-beta':'mid-conversation-tool-changes-2026-07-01','x-synbeat-run-id':'local-run','x-synbeat-agent-id':'private-agent',Cookie:'private',Authorization:'Bearer forged'}
    await f.client.proxy(new Request('synbeat://team/api/hub/runtime/private-model/provider/messages',{method:'POST',headers,body:'{}'}))
    expect(seen.at(-1)!.headers.get('anthropic-version')).toBe('2023-06-01')
    expect(seen.at(-1)!.headers.get('anthropic-beta')).toBe('mid-conversation-tool-changes-2026-07-01')
    expect(seen.at(-1)!.headers.get('cookie')).toBeNull()
    expect(seen.at(-1)!.headers.get('x-synbeat-run-id')).toBe('local-run')
    expect(seen.at(-1)!.headers.get('x-synbeat-agent-id')).toBe('private-agent')
    expect(seen.at(-1)!.headers.get('authorization')).toBe('Bearer private-token')
    await f.client.proxy(new Request('synbeat://team/api/agents',{headers}))
    expect(seen.at(-1)!.headers.get('anthropic-version')).toBeNull()
    expect(seen.at(-1)!.headers.get('x-synbeat-run-id')).toBeNull()
  })
  it('rejects external targets, internal model routes and query credentials', async () => {
    const f = fixture(); await f.client.proxy(login())
    for (const path of ['https://evil.test/api/agents', 'synbeat://other/api/agents', 'synbeat://team/api/internal/model-gateway', 'synbeat://team/api/%69nternal/model-gateway', 'synbeat://team/api/agents?token=evil']) {
      expect((await f.client.proxy(new Request(path))).status).toBe(403)
    }
    expect(f.calls).toHaveLength(2)
  })
  it('closes native authority on sign-out and blocks all subsequent requests', async () => {
    const f = fixture(); await f.client.proxy(login())
    const before = f.endSession.mock.calls.length
    await f.client.proxy(new Request('synbeat://team/api/desktop/logout', { method: 'POST' }))
    expect(f.endSession.mock.calls.length).toBe(before + 1)
    expect(f.client.userToken()).toBe('')
    expect((await f.client.proxy(new Request('synbeat://team/api/agents'))).status).toBe(401)
  })
  it('does not complete a login after its window/session was closed', async () => {
    let finish!: () => void
    const waiting = new Promise<void>(resolve => { finish = resolve })
    const f = fixture(async input => {
      if (String(input).endsWith('/login')) return Response.json({ access_token: 'private-token' })
      await waiting; return Response.json(user)
    })
    const pending = f.client.proxy(login())
    await vi.waitFor(() => expect(f.calls).toHaveLength(2))
    await f.client.logout(); finish()
    expect((await pending).status).toBe(502)
    expect(f.startSession).not.toHaveBeenCalled()
    expect(f.client.userToken()).toBe('')
  })
  it('preserves streaming responses instead of waiting for the full run', async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>
    const f = fixture(async input => String(input).endsWith('/login') ? Response.json({ access_token: 'private-token' })
      : String(input).endsWith('/me') ? Response.json(user)
        : new Response(new ReadableStream({ start(controller) { body = controller; controller.enqueue(new TextEncoder().encode('event: text_delta\n')) } }), { headers: { 'Content-Type': 'text/event-stream', 'Set-Cookie': 'do-not-forward', 'X-Accel-Buffering':'no' } }))
    await f.client.proxy(login())
    const result = await f.client.proxy(new Request('synbeat://team/api/agents/a/sessions/s/submit', { method: 'POST', body: '{}' }))
    expect(result.headers.get('set-cookie')).toBeNull()
    expect(result.headers.get('x-accel-buffering')).toBe('no')
    expect(new TextDecoder().decode((await result.body!.getReader().read()).value)).toContain('text_delta')
    body.close()
  })
  it('returns an expired model/Provider request while logout waits for that execution to finish', async () => {
    const f = fixture(async input => String(input).endsWith('/login') ? Response.json({access_token:'private-token'})
      : String(input).endsWith('/me') ? Response.json(user) : new Response(null,{status:401}))
    await f.client.proxy(login())
    f.endSession.mockImplementation(async () => { await pending })
    const pending = f.client.proxy(new Request('synbeat://team/api/llm/providers/expired'))
    expect((await pending).status).toBe(401)
    await f.client.logout()
    expect(f.client.currentIdentity).toBeNull()
    expect(f.client.userToken()).toBe('')
  })
  it('drops local responses that finish after logout and does not fall back after a local service exception', async () => {
    let finish!: (response: Response | undefined) => void
    const pendingLocal = new Promise<Response | undefined>(resolve => { finish = resolve })
    const localRequest = vi.fn(() => pendingLocal)
    const client = new DesktopHubClient('https://hub.fixture', { startSession: async () => {}, endSession: async () => {}, localRequest,
      fetch: async input => Response.json(String(input).endsWith('/login') ? { access_token: 'private-token' } : user) })
    await client.proxy(login())
    const result = client.proxy(new Request('synbeat://team/api/desktop/private/agents/a/sessions'))
    await vi.waitFor(() => expect(localRequest).toHaveBeenCalledOnce())
    await client.logout(); finish(Response.json({ content: 'old profile secret' }))
    expect((await result).status).toBe(401)
    await client.proxy(login())
    localRequest.mockImplementationOnce(async () => { throw new Error('private store failed') })
    expect((await client.proxy(new Request('synbeat://team/api/desktop/private/agents/a/sessions'))).status).toBe(503)
  })
})
