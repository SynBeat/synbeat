import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DesktopPrivateData } from './privateData.js'
import type { HubMutation } from './privateAgentService.js'

const user = { user_id: 'alice', username: 'alice', organization_id: 'org', role: 'user', membership_role: 'member', email: '', hub_capabilities:{hub_private_conversations:true,unsafe_bypass_allowed:false} }
const base = '/api/desktop/private/agents'
const roots: string[] = [], services: DesktopPrivateData[] = []
afterEach(async () => { for (const s of services.splice(0)) await s.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function hub() {
  const agents = new Map<string, any>(), sessions = new Map<string, any>(), runs = new Map<string, any>()
  let offline = false
  const read = async (path: string) => {
    if (offline) return Response.json({}, { status: 503 })
    if (path === '/api/agents') return Response.json({ items: [...agents.values()] })
    const match = /^\/api\/agents\/([^/]+)(?:\/sessions(?:\/([^/]+)\/(messages|runs))?)?$/.exec(path)
    if (!match) return Response.json({ items: [] })
    const [, id, session, operation] = match
    if (operation === 'runs') return Response.json({ items: [...runs.values()].filter(r => r.session_id === session).map(r => ({ ...r, run_id: r.id })) })
    if (operation === 'messages') return Response.json({ items: [...runs.values()].filter(r => r.session_id === session).flatMap(r => r.messages.map((m: any, index: number) => ({ ...m, id: index + 1, run_id: r.id }))) })
    if (path.endsWith('/sessions')) return Response.json({ items: [...sessions.values()].filter(s => s.agent_id === id) })
    return agents.has(id) ? Response.json(agents.get(id)) : Response.json({}, { status: 404 })
  }
  const write: HubMutation = async (path, input) => {
    if (offline) return Response.json({}, { status: 503 })
    const body = input.body as any
    if (path === '/api/agents') {
      const agent = { ...body, harnessKind: body.harness_kind, harnessConfigJson: '{}', capabilitiesJson: '[]', createdBy: 'alice' }
      agents.set(agent.id, agent); return Response.json(agent, { status: 201 })
    }
    if(path.endsWith('/conversations')) {
      const id=path.split('/')[3],sid='hub-'+body.request_id
      const session={id:sid,agent_id:id,scope:'private',workspace_id:'hub-project',execution_kind:'hub-loop',title:null,created_at:new Date().toISOString(),closed_at:null}
      sessions.set(sid,session);return Response.json(session,{status:201})
    }
    return Response.json({}, { status: 404 })
  }
  return { read, write, agents, sessions, runs, offline: (value: boolean) => { offline = value } }
}
function device(server: ReturnType<typeof hub>, id: string) {
  const root = mkdtempSync(join(tmpdir(), 'ax-unified-device-')); roots.push(root)
  const service = new DesktopPrivateData({ stateRoot: join(root, 'state'), filesRoot: join(root, 'files'), user, readHub: server.read, writeHub: server.write, deviceId: id, sharedConversations: true }); services.push(service)
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const response = await service.handle(new Request('synbeat://team' + base + path, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) }))
    expect(response).toBeDefined()
    return { status: response!.status, data: await response!.json() as any }
  }
  return { service, call }
}
describe('unified identity through desktop routes',()=>{
  it('creates one Hub identity and exposes it on another App',async()=>{
    const server=hub(),a=device(server,'device-a')
    const agent=(await a.call('','POST',{name:'Assistant'})).data
    const response=await a.service.handle(new Request(`synbeat://team/api/desktop/private/agents/${agent.id}/conversations`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({request_id:'same'})}))
    expect(response?.status).toBe(201)
    const b=device(server,'device-b')
    await b.call('')
    expect((await b.call('/'+agent.id+'/sessions')).data.items[0]).toMatchObject({id:'hub-same',execution_kind:'hub-loop'})
    expect(server.sessions.size).toBe(1)
  })
  it('does not expose standalone creation or memory import',async()=>{
    const server=hub(),a=device(server,'device-a'),agent=(await a.call('','POST',{name:'Assistant'})).data
    for(const path of ['/sessions','/memory-import','/conversation-sync'])expect((await a.call('/'+agent.id+path,'POST',{})).status).toBeGreaterThanOrEqual(400)
    expect(server.sessions.size).toBe(0)
  })
})
