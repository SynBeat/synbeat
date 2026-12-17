import { closeDatabase, getDatabase, initDatabase, runGrants, runs } from '@synbeat/core'
import { InMemoryApprovalService } from '@synbeat/harness'
import { encodeRunGrantCapability, sandboxApprovalPolicy } from '@synbeat/security'
import type { RunApprovalPolicy, RunGrantV1 } from '@synbeat/types'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { issueRunGrant } from '../security/runGrant.js'
import { createEgressRoutes } from './egress.js'

function issue(mode: RunApprovalPolicy['mode'] = 'request', egress = true) {
  const now = new Date()
  const payload: RunGrantV1 = {
    version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session', runId: 'run', attempt: 1,
    harness: 'pi', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' }, skills: [],
    approvalPolicy: sandboxApprovalPolicy(mode), network: { mode: 'model-only', allowedDomains: ['gateway.example'], ...(egress ? {egress: {proxyOrigin: 'https://gateway.example'}} : {}) },
    secrets: [], limits: { cpu: 1, memoryMb: 512, diskMb: 512, pids: 64, timeoutSeconds: 60 }, policyDecisionId: 'policy',
    issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  }
  return encodeRunGrantCapability(issueRunGrant(payload, {}))
}
async function until(check: () => Promise<boolean>) { for (let i=0;i<100;i++) { if(await check())return; await new Promise(resolve=>setTimeout(resolve,5)) } throw new Error('condition timed out') }
describe('egress authorization', () => {
  let service: InMemoryApprovalService
  beforeEach(() => {
    vi.stubEnv('SYNBEAT_SANDBOX_PUBLIC_NETWORK','true');vi.stubEnv('SYNBEAT_RUNTIME_EXECUTION_MODE','sandbox');vi.stubEnv('SYNBEAT_MODEL_GATEWAY_URL','https://gateway.example/model');vi.stubEnv('SYNBEAT_HUB_PUBLIC_URL','https://hub.example')
    closeDatabase();initDatabase(':memory:')
    getDatabase().insert(runs).values({id:'run',organizationId:'org',sessionId:'session',workspaceId:'workspace',attempt:1,state:'running'}).run()
    service=new InMemoryApprovalService()
  })
  afterEach(()=>{vi.unstubAllEnvs();closeDatabase()})
  const call=(service:InMemoryApprovalService,token:string,action='authorize',target='public.example:443')=>createEgressRoutes(()=>service).request(`http://hub/${action}`,{
    method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({kind:'connect',target}),
  })
  it.each(['request','auto'] as const)('requires exact network approval for %s and returns protected Hub destinations',async mode=>{
    const token=issue(mode)
    const response=call(service,token)
    await until(async()=>Boolean((await service.getPendingRequests('session')).length))
    const request=(await service.getPendingRequests('session'))[0]!
    expect(request).toMatchObject({toolName:'network_connection',toolInput:{kind:'connect',method:'CONNECT',target:'public.example:443'}})
    await service.approve(request.id)
    expect(await (await response).json()).toMatchObject({runId:'run',protectedHosts:expect.arrayContaining(['hub.example'])})
  })
  it('allows full mode without individual approvals but requires live public-network authority',async()=>{
    const create=vi.spyOn(service,'createRequest'), token=issue('full')
    expect((await call(service,token)).status).toBe(200);expect(create).not.toHaveBeenCalled()
    getDatabase().update(runGrants).set({status:'revoked'}).where(eq(runGrants.runId,'run')).run()
    expect((await call(service,token,'check')).status).toBe(403)
  })
  it('rejects an active model-only capability without separately granted egress',async()=>{
    expect((await call(service,issue('full',false))).status).toBe(403)
    expect(await service.getPendingRequests('session')).toEqual([])
  })
  it('rejects network access and cancels its pending approval when the Run is cancelled',async()=>{
    const response=call(service,issue())
    await until(async()=>Boolean((await service.getPendingRequests('session')).length))
    getDatabase().update(runs).set({state:'cancelled'}).where(eq(runs.id,'run')).run()
    expect((await response).status).toBe(403)
    expect(await service.getPendingRequests('session')).toEqual([])
  })
  it('does not use an approval after the grant has been revoked',async()=>{
    const response=call(service,issue())
    await until(async()=>Boolean((await service.getPendingRequests('session')).length))
    const request=(await service.getPendingRequests('session'))[0]!
    getDatabase().update(runGrants).set({status:'revoked'}).where(eq(runGrants.runId,'run')).run()
    await service.approve(request.id)
    expect((await response).status).toBe(403)
  })
  it('fails closed on operator disable, malformed targets and mismatched Run identity',async()=>{
    const token=issue('full')
    expect((await call(service,token,'authorize','user:pass@public.example:443')).status).toBe(400)
    vi.stubEnv('SYNBEAT_SANDBOX_PUBLIC_NETWORK','false');expect((await call(service,token,'check')).status).toBe(403)
    vi.stubEnv('SYNBEAT_SANDBOX_PUBLIC_NETWORK','true')
    getDatabase().update(runs).set({sessionId:'other-session'}).where(eq(runs.id,'run')).run()
    expect((await call(service,token,'check')).status).toBe(403)
  })
})
