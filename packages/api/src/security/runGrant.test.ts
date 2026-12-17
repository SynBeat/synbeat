import type { RunGrantV1 } from '@synbeat/types'
import {createHash} from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { sandboxApprovalPolicy, sandboxPermissionMode, signRunGrant, verifySignedRunGrant } from './runGrant.js'

function payload(): RunGrantV1 {
  return {
    version: 1,
    organizationId: 'org-1',
    workspaceId: 'workspace-1',
    agentId: 'agent-1',
    systemSessionId: 'session-1',
    runId: 'run-1',
    attempt: 1,
    harness: 'pi',
    permissionMode: 'workspace-write',
    workspace: { access: 'write', mountPath: '/workspace' },
    skills: [{ id: 'skill-1', version: '1.0.0', sha256: 'a'.repeat(64) }],
    network: { mode: 'model-only', allowedDomains: [] },
    secrets: [],
    limits: { cpu: 2, memoryMb: 2048, diskMb: 4096, pids: 256, timeoutSeconds: 60 },
    policyDecisionId: 'policy-1',
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-01T00:01:00.000Z',
  }
}

describe('run grants', () => {
  const env = { SYNBEAT_RUN_GRANT_SECRET: 'test-secret' } as NodeJS.ProcessEnv
  it('binds device model capabilities without allowing tools or cloud approval policy',()=>{
    const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const p:RunGrantV1={...payload(),skills:[],permissionMode:'read-only',workspace:{access:'read',mountPath:'/workspace'},secrets:[{alias:'model-provider:p',allowedHosts:['model.test']}],
      deviceModel:{nodeId:id,epoch:id,grantId:id,grantVersion:1,grantToken:id,workspaceRef:'project',mode:'device_loop'}}
    const signed=signRunGrant(p,env)
    expect(verifySignedRunGrant(signed,env,new Date('2026-01-01T00:00:30Z'))).toBe(true)
    expect(verifySignedRunGrant({...signed,payload:{...p,deviceModel:{...p.deviceModel!,grantVersion:2}}},env,new Date('2026-01-01T00:00:30Z'))).toBe(false)
    for(const change of [{approvalPolicy:sandboxApprovalPolicy('full')},{skills:payload().skills},{permissionMode:'workspace-write'},
      {executionTarget:{kind:'desktop-node',nodeId:id,roomId:'room'}},{deviceModel:{...p.deviceModel,epoch:'bad'}}])expect(()=>signRunGrant({...p,...change} as RunGrantV1,env)).toThrow()
  })

  function tools(): RunGrantV1 {
    return { ...payload(), harness: 'tools-only', skills: [], network: { mode: 'offline', allowedDomains: [] },
      toolExecution: { scope: { organizationId: 'org-1', userId: 'owner', agentId: 'agent-1', sessionId: 'session-1', runId: 'run-1',
        nodeId: 'cloud-sandbox', nodeEpoch: 'epoch', consentId: 'consent', workspaceRef: 'workspace-1' }, projectMemory: true } }
  }
  it('restricts device MCP grants to pinned network tools without model or filesystem projection',()=>{
    const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',config={transport:'http' as const,url:'https://docs.example.com/mcp'}
    const p:RunGrantV1={...tools(),approvalPolicy:sandboxApprovalPolicy('request'),network:{mode:'restricted',allowedDomains:['gateway.example'],egress:{proxyOrigin:'https://gateway.example'}},
      toolExecution:{mcpOnly:true,scope:{...tools().toolExecution!.scope,nodeId:id,nodeEpoch:id}},
      mcps:[{id:'docs',name:'Docs',version:'1',...config,sha256:createHash('sha256').update(JSON.stringify(config)).digest('hex'),authority:{versionId:'v1',reviewRevision:1,catalogEpoch:1,grantId:id,source:'workspace_pool'}}]}
    expect(verifySignedRunGrant(signRunGrant(p,env),env,new Date('2026-01-01T00:00:30Z'))).toBe(true)
    for(const patch of [{secrets:[{alias:'model',allowedHosts:['model.test']}]},{mcps:[]},
      {toolExecution:{...p.toolExecution,projectMemory:true}},{toolExecution:{...p.toolExecution,scope:{...p.toolExecution!.scope,nodeId:'cloud-sandbox'}}}])expect(()=>signRunGrant({...p,...patch} as RunGrantV1,env)).toThrow()
  })

  it('preserves legacy metadata digests but requires SQL MCP endpoint digests and receipts',()=>{
    const mcp={id:'docs',name:'Docs',version:'1',transport:'http' as const,url:'https://docs.example.com/mcp',sha256:'b'.repeat(64)}
    expect(verifySignedRunGrant(signRunGrant({...payload(),mcps:[mcp]},env),env,new Date('2026-01-01T00:00:30Z'))).toBe(true)
    expect(()=>signRunGrant({...tools(),mcps:[mcp]},env)).toThrow()
    expect(()=>signRunGrant({...payload(),mcps:[{...mcp,authority:{versionId:'version-1',reviewRevision:1,catalogEpoch:1,grantId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',source:'workspace_pool'}}]},env)).toThrow('MCP configuration digest')
  })

  it('signs a bounded tools-only scope independently of Harness and desktop credentials', () => {
    const grant = signRunGrant(tools(), env)
    expect(verifySignedRunGrant(grant, env, new Date('2026-01-01T00:00:30Z'))).toBe(true)
    const changed = { ...grant, payload: { ...grant.payload, toolExecution: { ...grant.payload.toolExecution!, projectMemory: false } } }
    expect(verifySignedRunGrant(changed, env, new Date('2026-01-01T00:00:30Z'))).toBe(false)
    expect(() => signRunGrant({ ...tools(), toolExecution: undefined }, env)).toThrow('signed tool scope')
  })
  it('signs exact read-only skill artifacts without widening model or host authority',()=>{
    const skill={...payload().skills[0],authority:{versionId:'version-1',reviewRevision:1,catalogEpoch:1,grantId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',source:'agent_portable' as const}}
    const grant=signRunGrant({...tools(),skills:[skill]},env)
    expect(verifySignedRunGrant(grant,env,new Date('2026-01-01T00:00:30Z'))).toBe(true)
    expect(verifySignedRunGrant({...grant,payload:{...grant.payload,skills:[{...skill,authority:{...skill.authority,reviewRevision:2}}]}},env,new Date('2026-01-01T00:00:30Z'))).toBe(false)
    for(const skills of [[{...skill,sha256:'bad'}],[skill,skill],[{...skill,authority:{...skill.authority,source:'another_agent'}}],Array(65).fill(skill)])expect(()=>signRunGrant({...tools(),skills} as RunGrantV1,env)).toThrow()
  })
  it('allows a read-only group mount alongside a writable working copy without widening read-only runs',()=>{
    const base=tools(),copy:RunGrantV1={...base,teamWorkspace:{access:'read',mountPath:'/team'},
      toolExecution:{...base.toolExecution!,projectMemory:false,scope:{...base.toolExecution!.scope,consentId:base.runId},room:{roomId:'room',jobId:base.runId}}}
    expect(verifySignedRunGrant(signRunGrant(copy,env),env,new Date('2026-01-01T00:00:30Z'))).toBe(true)
    expect(()=>signRunGrant({...copy,permissionMode:'read-only',workspace:{access:'read',mountPath:'/workspace'},teamWorkspace:{access:'write',mountPath:'/team'}},env)).toThrow()
    expect(()=>signRunGrant({...copy,teamWorkspace:{access:'invalid',mountPath:'/team'}} as unknown as RunGrantV1,env)).toThrow()
  })

  it.each(['request', 'auto', 'full'] as const)('allows only the approved gateway in tools-only mode %s', mode => {
    const network = { mode: 'restricted' as const, allowedDomains: ['gateway.example'], egress: { proxyOrigin: 'https://gateway.example' } }
    const approvalPolicy = sandboxApprovalPolicy(mode)
    const grant = signRunGrant({ ...tools(), approvalPolicy, network }, env)
    expect(verifySignedRunGrant(grant, env, new Date('2026-01-01T00:00:30Z'))).toBe(true)
    expect(() => signRunGrant({ ...tools(), network }, env)).toThrow('signed cloud policy')
    expect(() => signRunGrant({ ...tools(), approvalPolicy, network: { ...network, allowedDomains: ['gateway.example', 'unrelated.example'] } }, env)).toThrow('Tools-only grants')
    expect(() => signRunGrant({ ...tools(), approvalPolicy, network, permissionMode: 'read-only', workspace: { access: 'read', mountPath: '/workspace' } }, env)).toThrow('Tools-only grants')
  })

  it.each([
    { harness: 'pi' }, { workspaceId: 'another' }, { permissionMode: 'read-only' },
    { network: { mode: 'model-only', allowedDomains: [] } }, { network: { mode: 'offline', allowedDomains: ['model'] } },
    { secrets: [{ alias: 'model', allowedHosts: ['model'] }] },
    { executionTarget: { kind: 'desktop-node', nodeId: 'node', roomId: 'room' } },
    { teamWorkspace: { access: 'read', mountPath: '/team' } }, { relay: { roomId: 'room' } },
    { approvalPolicy: sandboxApprovalPolicy('request') }, { approvalPolicy: sandboxApprovalPolicy('auto') }, { approvalPolicy: sandboxApprovalPolicy('full') },
    { expiresAt: '2026-01-01T00:11:00Z' }, { limits: { ...payload().limits, timeoutSeconds: 601 } },
  ])('refuses wider or inconsistent tools-only authority %j', patch => {
    expect(() => signRunGrant({ ...tools(), ...patch } as RunGrantV1, env)).toThrow('Tools-only grants')
  })

  it('signs exact immutable payloads and rejects tampering or expiry', () => {
    const grant = signRunGrant(payload(), env)
    expect(verifySignedRunGrant(grant, env, new Date('2026-01-01T00:00:30.000Z'))).toBe(true)
    expect(verifySignedRunGrant({ ...grant, payload: { ...grant.payload, workspaceId: 'other' } }, env, new Date('2026-01-01T00:00:30.000Z'))).toBe(false)
    expect(verifySignedRunGrant(grant, env, new Date('2026-01-01T00:01:00.000Z'))).toBe(false)
  })

  it('narrows legacy permissions and refuses bypass', () => {
    expect(sandboxPermissionMode('explore')).toBe('read-only')
    expect(sandboxPermissionMode('accept_edits')).toBe('workspace-write')
    expect(() => sandboxPermissionMode('bypass')).toThrow('cannot be represented')
  })

  it.each(['request', 'auto', 'full'])('signs %s approval independently of the assigned resources', (mode) => {
    const resourceBoundary = payload()
    const signed = signRunGrant({ ...resourceBoundary, approvalPolicy: sandboxApprovalPolicy(mode) }, env)
    expect(verifySignedRunGrant(signed, env, new Date('2026-01-01T00:00:30.000Z'))).toBe(true)
    const { approvalPolicy, ...resources } = signed.payload
    expect(resources).toEqual(resourceBoundary)
    expect(approvalPolicy).toEqual({ version: 1, mode, scope: 'assigned-environment' })
    const changed = { ...signed, payload: { ...signed.payload, approvalPolicy: sandboxApprovalPolicy(mode === 'full' ? 'request' : 'full') } }
    expect(verifySignedRunGrant(changed, env, new Date('2026-01-01T00:00:30.000Z'))).toBe(false)
  })

  it('refuses ambiguous policy versions, host scopes and Hub-issued desktop approvals', () => {
    const approvalPolicy = sandboxApprovalPolicy('full')
    for (const policy of [null, { ...approvalPolicy, version: 2 }, { ...approvalPolicy, mode: 'bypass' },
      { ...approvalPolicy, scope: 'host' }, { ...approvalPolicy, writableRoots: ['/'] }]) {
      expect(() => signRunGrant({ ...payload(), approvalPolicy: policy as RunGrantV1['approvalPolicy'] }, env)).toThrow('Invalid sandbox approval policy')
    }
    expect(() => signRunGrant({ ...payload(), approvalPolicy,
      executionTarget: { kind: 'desktop-node', nodeId: 'node', roomId: 'room' } }, env)).toThrow('desktop execution target')
    expect(() => sandboxApprovalPolicy('bypass')).toThrow('Unsupported sandbox approval mode')
  })

  it('retains a read-only or offline resource ceiling even with full approvals', () => {
    const signed = signRunGrant({ ...payload(), permissionMode: 'read-only', workspace: { access: 'read', mountPath: '/workspace' },
      approvalPolicy: sandboxApprovalPolicy('full'), network: { mode: 'offline', allowedDomains: [] } }, env)
    expect(verifySignedRunGrant(signed, env, new Date('2026-01-01T00:00:30.000Z'))).toBe(true)
    expect(signed.payload.permissionMode).toBe('read-only')
    expect(signed.payload.network.mode).toBe('offline')
    expect(() => signRunGrant({ ...signed.payload, workspace: { access: 'write', mountPath: '/workspace' } }, env)).toThrow('cannot authorize writable workspace mounts')
    expect(() => signRunGrant({ ...signed.payload, teamWorkspace: { access: 'write', mountPath: '/team' } }, env)).toThrow('cannot authorize writable workspace mounts')
  })

  it('requires separately signed egress authority, an HTTPS origin and its exact gateway host', () => {
    const base = { ...payload(), approvalPolicy: sandboxApprovalPolicy('full') }
    const network = { mode: 'model-only' as const, allowedDomains: ['gateway.example'], egress: { proxyOrigin: 'https://gateway.example' } }
    const grant = signRunGrant({ ...base, network }, env)
    expect(verifySignedRunGrant(grant, env, new Date('2026-01-01T00:00:30.000Z'))).toBe(true)
    for (const origin of ['http://gateway.example', 'https://gateway.example/', 'https://user:pass@gateway.example', 'https://other.example']) {
      expect(() => signRunGrant({ ...base, network: { ...network, egress: { proxyOrigin: origin } } }, env)).toThrow()
    }
    expect(() => signRunGrant({ ...payload(), network }, env)).toThrow('signed cloud policy')
    expect(() => signRunGrant({ ...base, network: { ...network, mode: 'offline' } }, env)).toThrow('signed cloud policy')
  })
})
