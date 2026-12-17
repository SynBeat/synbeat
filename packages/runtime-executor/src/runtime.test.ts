import { sandboxApprovalPolicy, signRunGrant } from '@synbeat/security'
import type {
  ExecutorCommand, ExecutorEvent, RunGrantV1, RuntimeSessionRef, RuntimeStreamEvent, RuntimeSubmitHandle, RuntimeTurnResult,
} from '@synbeat/types'
import { describe, expect, it, vi } from 'vitest'
import { ExecutorApprovalBridge, RuntimeExecutor, type ExecutorGateway } from './runtime.js'

const now = new Date('2026-01-01T00:00:00.000Z')

function payload(): RunGrantV1 {
  return {
    version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session', runId: 'run', attempt: 1,
    harness: 'pi', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' }, skills: [],
    network: { mode: 'model-only', allowedDomains: [] }, secrets: [],
    limits: { cpu: 2, memoryMb: 2048, diskMb: 4096, pids: 256, timeoutSeconds: 60 }, policyDecisionId: 'policy',
    issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  }
}

function initialize(): Extract<ExecutorCommand, { type: 'initialize' }> {
  return {
    type: 'initialize', grant: signRunGrant(payload(), {}),
    agent: { name: 'Agent', llmProvider: 'test', llmModel: 'test-model', harnessConfig: {} },
  }
}

class FakeGateway implements ExecutorGateway {
  readonly session: RuntimeSessionRef = { type: 'pi', id: 'native-session' }
  closed = false
  created = 0
  async createSession(_request: import('@synbeat/types').RuntimeSessionRequest) { this.created++; return this.session }
  submit(_session: RuntimeSessionRef, _request: import('@synbeat/types').RuntimeSubmitRequest): RuntimeSubmitHandle {
    const events: RuntimeStreamEvent[] = [
      { type: 'run.started', runId: 'native-run', source: 'fake', payload: { task: 'hello' } },
      { type: 'text_delta', runId: 'native-run', source: 'fake', delta: 'done', partial: 'done' },
      { type: 'run.completed', runId: 'native-run', source: 'fake' },
    ]
    const stream = async function* () { for (const event of events) yield event }
    const result: RuntimeTurnResult = { outputText: 'done', runtimeSessionId: this.session.id }
    return { runId: 'native-run', events: stream(), result: Promise.resolve(result), cancel: async () => undefined }
  }
  async closeSession() { this.closed = true }
}

class DelayedCloseGateway extends FakeGateway {
  closeStarted!: () => void
  releaseClose!: () => void
  readonly closing = new Promise<void>((resolve) => { this.closeStarted = resolve })
  private readonly released = new Promise<void>((resolve) => { this.releaseClose = resolve })
  override async closeSession() {
    this.closeStarted()
    await this.released
    this.closed = true
  }
}

describe('RuntimeExecutor', () => {
  it('never starts a Harness with a device model-only capability',async()=>{
    const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',gateway=new FakeGateway(),command=initialize()
    command.grant=signRunGrant({...payload(),permissionMode:'read-only',workspace:{access:'read',mountPath:'/workspace'},secrets:[{alias:'model-provider:p',allowedHosts:['model.test']}],
      deviceModel:{nodeId:id,epoch:id,grantId:id,grantVersion:1,grantToken:id,workspaceRef:'project',mode:'device_loop'}},{})
    const executor=new RuntimeExecutor({emit:()=>undefined,gateway,env:{},now:()=>now})
    await expect(executor.handle(command)).rejects.toThrow('cannot initialize an executor')
    expect(gateway.created).toBe(0)
  })
  it('never initializes a Harness from a tools-only authorization', async () => {
    const gateway = new FakeGateway(), command = initialize()
    command.grant = signRunGrant({ ...payload(), harness: 'tools-only', network: { mode: 'offline', allowedDomains: [] },
      toolExecution: { scope: { organizationId: 'org', userId: 'owner', agentId: 'agent', sessionId: 'session', runId: 'run',
        nodeId: 'cloud-sandbox', nodeEpoch: 'epoch', consentId: 'consent', workspaceRef: 'workspace' } } }, {})
    const executor = new RuntimeExecutor({ emit: () => undefined, gateway, env: {}, now: () => now })
    await expect(executor.handle(command)).rejects.toThrow('cannot initialize an Agent Loop')
    expect(gateway.created).toBe(0)
  })
  it('renews only an active native run without changing its signed authorization scope',async()=>{
    let current=new Date(now),finish!:()=>void
    const finished=new Promise<void>(resolve=>{finish=resolve}),gateway=new FakeGateway(),events:ExecutorEvent[]=[]
    vi.spyOn(gateway,'submit').mockImplementation(()=>({runId:'native-run',events:(async function*(){await finished})(),result:finished.then(()=>({outputText:'done'})),cancel:async()=>finish()}))
    const executor=new RuntimeExecutor({emit:event=>events.push(event),gateway,env:{},now:()=>current,localWorkspace:'/native/project',localModelCapability:'owner-capability'})
    const command=initialize();await executor.handle(command)
    const task=executor.handle({type:'submit',query:'long work',systemPrompt:'',history:[]})
    current=new Date(now.getTime()+30000)
    const renewal=signRunGrant({...command.grant.payload,issuedAt:current.toISOString(),expiresAt:new Date(current.getTime()+60000).toISOString()},{})
    await executor.handle({type:'renew',grant:renewal})
    expect(events).toContainEqual({type:'renewed',runId:'run',expiresAt:renewal.payload.expiresAt})
    await expect(executor.handle({type:'renew',grant:signRunGrant({...renewal.payload,permissionMode:'read-only',expiresAt:new Date(current.getTime()+90000).toISOString()},{})})).rejects.toThrow('scope')
    await expect(executor.handle({type:'renew',grant:{...renewal,signature:'invalid'}})).rejects.toThrow('signature')
    current=new Date(now.getTime()+95000)
    await expect(executor.handle({type:'renew',grant:signRunGrant({...renewal.payload,issuedAt:current.toISOString(),expiresAt:new Date(current.getTime()+60000).toISOString()},{})})).rejects.toThrow('lease')
    finish();await task;await executor.handle({type:'shutdown'})
    await expect(executor.handle({type:'renew',grant:renewal})).rejects.toThrow('lease')
  })

  it('acknowledges steering only for the live native turn and rejects stale delivery',async()=>{
    let finish!:()=>void
    const finished=new Promise<void>(resolve=>{finish=resolve})
    const gateway=Object.assign(new FakeGateway(),{sendMessage:vi.fn(async()=>true)})
    vi.spyOn(gateway,'submit').mockImplementation(()=>({runId:'native-run',events:(async function*(){await finished})(),result:finished.then(()=>({outputText:'done'})),cancel:async()=>finish()}))
    const emitted:ExecutorEvent[]=[]
    const executor=new RuntimeExecutor({emit:event=>emitted.push(event),gateway,env:{},now:()=>now})
    await executor.handle(initialize())
    const running=executor.handle({type:'submit',query:'hello',systemPrompt:'',history:[]})
    await executor.handle({type:'message',requestId:'message-1',message:'change direction',mode:'steer'})
    expect(gateway.sendMessage).toHaveBeenCalledWith(gateway.session,'native-run','change direction','steer')
    expect(emitted).toContainEqual({type:'message_ack',requestId:'message-1',accepted:true})
    finish();await running
    await executor.handle({type:'message',requestId:'stale',message:'late',mode:'steer'})
    expect(emitted.at(-1)).toMatchObject({type:'message_ack',requestId:'stale',accepted:false})
  })

  it.each(['request', 'auto', 'full'])('acknowledges signed %s approvals without projecting host bypass into the Harness', async (mode) => {
    const gateway = new FakeGateway(), create = vi.spyOn(gateway, 'createSession')
    const emitted: ExecutorEvent[] = []
    const executor = new RuntimeExecutor({ emit: event => emitted.push(event), gateway, env: {}, now: () => now })
    const command = initialize()
    command.agent.harnessConfig = { permissionMode: 'bypass', nativeToolMode: 'full' }
    command.grant = signRunGrant({ ...payload(), approvalPolicy: sandboxApprovalPolicy(mode) }, {})
    await executor.handle(command)
    expect(create.mock.calls[0]?.[0]).toMatchObject({ workspace: '/workspace', agentConfig: { harnessConfig: {
      permissionMode: 'default', nativeToolMode: undefined, nativeMcp:false, processCwd: '/workspace',
    } } })
    expect(emitted.at(-1)).toMatchObject({ type: 'ready', approvalPolicyVersion: 1 })
    await executor.handle({ type: 'shutdown' })
  })

  it('rejects an unsigned approval policy and refuses to project a cloud grant onto a native host', async () => {
    const make = (localWorkspace?: string) => new RuntimeExecutor({ emit: () => {}, gateway: new FakeGateway(), env: {}, now: () => now, localWorkspace })
    const unsigned = initialize()
    unsigned.agent.harnessConfig = { approvalPolicy: sandboxApprovalPolicy('full') }
    await expect(make().handle(unsigned)).rejects.toThrow('must be signed')
    const signed = { ...initialize(), grant: signRunGrant({ ...payload(), approvalPolicy: sandboxApprovalPolicy('full') }, {}) }
    await expect(make('/native/project').handle(signed)).rejects.toThrow('cannot authorize native host')
  })

  it('requires a new environment when a warm session changes signed approval mode', async () => {
    const gateway = new FakeGateway()
    const executor = new RuntimeExecutor({ emit: () => {}, gateway, env: {}, now: () => now })
    const command = { ...initialize(), keepAlive: true, grant: signRunGrant({ ...payload(), approvalPolicy: sandboxApprovalPolicy('request') }, {}) }
    await executor.handle(command)
    await executor.handle({ type: 'submit', query: 'first', systemPrompt: '', history: [] })
    const changed = { ...command, grant: signRunGrant({ ...payload(), runId: 'second', approvalPolicy: sandboxApprovalPolicy('full') }, {}) }
    await expect(executor.handle(changed)).rejects.toThrow('boundary changed')
    expect(gateway.created).toBe(1)
    await executor.handle({ type: 'shutdown' })
  })

  it('revokes a prepared run on cancel even before a Harness turn has started', async () => {
    const gateway = new FakeGateway(), submit = vi.spyOn(gateway, 'submit')
    const executor = new RuntimeExecutor({ emit: () => {}, gateway, env: {}, now: () => now })
    await executor.handle({ ...initialize(), grant: signRunGrant({ ...payload(), approvalPolicy: sandboxApprovalPolicy('full') }, {}) })
    await executor.handle({ type: 'cancel' })
    await expect(executor.handle({ type: 'submit', query: 'late', systemPrompt: '', history: [] })).rejects.toThrow('fresh RunGrant')
    expect(submit).not.toHaveBeenCalled()
    await executor.handle({ type: 'shutdown' })
  })
  it.each(['pi','dsh','hermes','opencode'] as const)('keeps native %s reuse on the host-gated channel while verifying every signed grant',async harness=>{
    const gateway=new FakeGateway(),create=vi.spyOn(gateway,'createSession')
    const grant=()=>signRunGrant({...payload(),harness,secrets:[{alias:'run-grant',allowedHosts:['model.synbeat.invalid']}],network:{mode:'model-only',allowedDomains:['model.synbeat.invalid']}},{})
    const command={...initialize(),grant:grant(),keepAlive:true,agent:{...initialize().agent,modelGateway:{baseUrl:'https://model.synbeat.invalid/v1',tokenAlias:'run-grant'}}}
    const executor=new RuntimeExecutor({emit:()=>{},gateway,env:{},now:()=>now,localWorkspace:'/native/project',localModelCapability:'host-socket-capability'})
    await executor.handle(command)
    expect(create.mock.calls[0]?.[0].agentConfig.harnessConfig.apiKey).toBe('host-socket-capability')
    expect(create.mock.calls[0]?.[0].agentConfig.harnessKind).toBe(harness)
    await executor.handle({type:'submit',query:'first',systemPrompt:'',history:[]})
    await expect(executor.handle(command)).rejects.toThrow('already been used')
    await executor.handle({...command,grant:signRunGrant({...grant().payload,runId:'second'},{})})
    await executor.handle({type:'submit',query:'second',systemPrompt:'',history:[]})
    expect(gateway.created).toBe(1)
    await executor.handle({type:'shutdown'})
    const invalid=new RuntimeExecutor({emit:()=>{},gateway:new FakeGateway(),env:{},now:()=>now,localWorkspace:'/native/project'})
    await expect(invalid.handle(command)).rejects.toThrow('host-authorized model channel')
  })
  it('projects a logical workspace to the trusted native path for session creation and submit', async () => {
    const gateway = new FakeGateway()
    const create = vi.spyOn(gateway, 'createSession')
    const submit = vi.spyOn(gateway, 'submit')
    const executor = new RuntimeExecutor({ emit: () => {}, gateway, env: {}, now: () => now, localWorkspace: '/native/selected-project' })
    await executor.handle(initialize())
    expect(create.mock.calls[0]?.[0]).toMatchObject({ workspace: '/native/selected-project', agentConfig: { harnessConfig: { processCwd: '/native/selected-project' } } })
    await executor.handle({ type: 'submit', query: 'hello', systemPrompt: '', history: [] })
    expect(submit.mock.calls[0]?.[1]).toMatchObject({ workspace: '/native/selected-project' })
    await executor.handle({ type: 'shutdown' })
  })
  it('rejects relative native paths and unsupported native resource projections', async () => {
    expect(() => new RuntimeExecutor({ emit: () => {}, localWorkspace: 'relative' })).toThrow('absolute')
    const executor = new RuntimeExecutor({ emit: () => {}, gateway: new FakeGateway(), env: {}, now: () => now, localWorkspace: '/native/project' })
    const input = initialize()
    input.grant = signRunGrant({ ...payload(), teamWorkspace: { mountPath: '/team', access: 'read' } }, {})
    await expect(executor.handle(input)).rejects.toThrow('projections are not yet supported')
  })
  it('keeps the native session warm but requires a fresh same-boundary RunGrant for every turn', async () => {
    const emitted: ExecutorEvent[] = []
    const gateway = new FakeGateway()
    const executor = new RuntimeExecutor({ emit: (event) => emitted.push(event), gateway, env: {}, now: () => now })
    const first = { ...initialize(), keepAlive: true }
    await executor.handle(first)
    await executor.handle({ type: 'submit', query: 'first', systemPrompt: 'safe', history: [] })
    expect(gateway.closed).toBe(false)
    await expect(executor.handle({ type: 'submit', query: 'replay', systemPrompt: 'safe', history: [] })).rejects.toThrow('fresh RunGrant')
    await expect(executor.handle(first)).rejects.toThrow('already been used')
    const second = { ...first, grant: signRunGrant({ ...payload(), runId: 'run-2' }, {}) }
    await executor.handle(second)
    await executor.handle({ type: 'submit', query: 'second', systemPrompt: 'new context', history: [] })
    expect(emitted.filter((e) => e.type === 'ready')).toHaveLength(2)
    expect(gateway.created).toBe(1)
    expect(gateway.closed).toBe(false)
    const wrong = { ...first, grant: signRunGrant({ ...payload(), runId: 'run-3', agentId: 'other' }, {}) }
    await expect(executor.handle(wrong)).rejects.toThrow('boundary changed')
    await executor.handle({ type: 'shutdown' })
    expect(gateway.closed).toBe(true)
  })

  it('projects a native Skill only when id, version, digest and absolute path match the grant', async () => {
    const skill = {id:'report',version:'1.0.0',sha256:'a'.repeat(64)}
    const input = {...initialize(),grant:signRunGrant({...payload(),skills:[skill]}, {})}
    const gateway = new FakeGateway(), create = vi.spyOn(gateway,'createSession')
    const executor = new RuntimeExecutor({emit:()=>{},gateway,env:{},now:()=>now,localWorkspace:'/native/project',localSkills:[{...skill,path:'/readonly/skill'}]})
    await executor.handle(input)
    expect(create.mock.calls[0]?.[0].agentConfig.catalogSkills).toEqual([{...skill,path:'/readonly/skill'}])
    await executor.handle({type:'shutdown'})
    for (const projection of [[],[{...skill,version:'2.0.0',path:'/readonly/skill'}],[{...skill,sha256:'b'.repeat(64),path:'/readonly/skill'}],[{...skill,path:'relative'}]]) {
      const invalid = new RuntimeExecutor({emit:()=>{},gateway:new FakeGateway(),env:{},now:()=>now,localWorkspace:'/native/project',localSkills:projection})
      await expect(invalid.handle(input)).rejects.toThrow('exact trusted local projections')
    }
  })

  it.each(['opencode', 'hermes'])('admits registered %s grants and rejects unregistered harnesses', async (kind) => {
    const executor = new RuntimeExecutor({ emit: () => undefined, gateway: new FakeGateway(), env: {}, now: () => now })
    await executor.handle({ ...initialize(), grant: signRunGrant({ ...payload(), harness: kind }, {}) })
    await executor.handle({ type: 'shutdown' })
    const unknown = new RuntimeExecutor({ emit: () => undefined, gateway: new FakeGateway(), env: {}, now: () => now })
    await expect(unknown.handle({ ...initialize(), grant: signRunGrant({ ...payload(), harness: 'unregistered' }, {}) })).rejects.toThrow('not supported')
  })

  it('verifies a grant and streams one complete runtime turn', async () => {
    const emitted: ExecutorEvent[] = []
    const gateway = new FakeGateway()
    const executor = new RuntimeExecutor({ emit: (event) => emitted.push(event), gateway, env: {}, now: () => now })
    await executor.handle(initialize())
    await executor.handle({ type: 'submit', query: 'hello', systemPrompt: 'safe', history: [] })
    expect(emitted.map((event) => event.type)).toEqual([
      'status', 'ready', 'status', 'agent_event', 'agent_event', 'agent_event', 'result', 'status',
    ])
    expect(emitted.find((event) => event.type === 'result')).toMatchObject({ result: { outputText: 'done' } })
    expect(gateway.closed).toBe(true)
  })

  it('rejects a tampered grant and secret-bearing protocol configuration', async () => {
    const executor = new RuntimeExecutor({ emit: () => undefined, gateway: new FakeGateway(), env: {}, now: () => now })
    const tampered = initialize()
    tampered.grant = { ...tampered.grant, payload: { ...tampered.grant.payload, workspaceId: 'other' } }
    await expect(executor.handle(tampered)).rejects.toThrow('signature or lifetime')

    const executor2 = new RuntimeExecutor({ emit: () => undefined, gateway: new FakeGateway(), env: {}, now: () => now })
    const secret = initialize()
    secret.agent.harnessConfig = { apiKey: 'must-not-cross-stdin' }
    await expect(executor2.handle(secret)).rejects.toThrow('Secret-bearing field')

    const executor3 = new RuntimeExecutor({ emit: () => undefined, gateway: new FakeGateway(), env: {}, now: () => now })
    const tokenLimit = initialize()
    tokenLimit.agent.harnessConfig = { maxTokens: 4096 }
    await expect(executor3.handle(tokenLimit)).resolves.toBe(false)
  })

  it('reports completed only after the native session has closed', async () => {
    const emitted: ExecutorEvent[] = []
    const gateway = new DelayedCloseGateway()
    const executor = new RuntimeExecutor({ emit: (event) => emitted.push(event), gateway, env: {}, now: () => now })
    await executor.handle(initialize())
    const submission = executor.handle({ type: 'submit', query: 'hello', systemPrompt: 'safe', history: [] })
    await gateway.closing
    expect(emitted.some((event) => event.type === 'result')).toBe(true)
    expect(emitted.some((event) => event.type === 'status' && event.state === 'completed')).toBe(false)
    gateway.releaseClose()
    await submission
    expect(emitted.at(-1)).toEqual({ type: 'status', state: 'completed' })
  })
})

describe('ExecutorApprovalBridge', () => {
  const input = (toolName: string, sessionId = 'session') => ({ sessionId, toolName, toolInput: { command: 'work' },
    severity: 'high' as const, summary: toolName, timeoutMs: 1_000 })

  it.each(['request', 'auto', 'full'])('executes assigned-environment core tools directly under %s', async mode => {
    const emitted: ExecutorEvent[] = []
    const bridge = new ExecutorApprovalBridge(event => emitted.push(event), () => now.getTime())
    bridge.authorize({ ...payload(), approvalPolicy: sandboxApprovalPolicy(mode) })
    for (const tool of ['write', 'edit', 'bash', 'write_file', 'apply_patch']) {
      const request = await bridge.createRequest(input(tool))
      await expect(bridge.waitForDecision(request.id)).resolves.toBe('approved')
    }
    expect(emitted).toEqual([])
    expect(await bridge.getPendingRequests('session')).toEqual([])
  })

  it.each(['request', 'auto'])('keeps unknown or external-service tools on exact approval under %s', async mode => {
    const emitted: ExecutorEvent[] = []
    const bridge = new ExecutorApprovalBridge(event => emitted.push(event), () => now.getTime())
    bridge.authorize({ ...payload(), approvalPolicy: sandboxApprovalPolicy(mode) })
    const request = await bridge.createRequest(input('mcp.publish'))
    expect(emitted.at(-1)).toMatchObject({ type: 'approval_request', request: { toolName: 'mcp.publish' } })
    expect(bridge.decide(request.id, 'wrong', 'approved')).toBe(false)
    expect(bridge.decide(request.id, request.actionDigest, 'rejected')).toBe(true)
    await expect(bridge.waitForDecision(request.id)).resolves.toBe('rejected')
  })

  it('full approvals cannot override read-only, the session identity, expiry or revocation', async () => {
    let time = now.getTime()
    const emitted: ExecutorEvent[] = []
    const bridge = new ExecutorApprovalBridge(event => emitted.push(event), () => time)
    const grant = { ...payload(), approvalPolicy: sandboxApprovalPolicy('full') }
    bridge.authorize({ ...grant, permissionMode: 'read-only', workspace: { access: 'read', mountPath: '/workspace' } })
    for (const tool of ['write', 'bash', 'mcp.publish']) {
      const request = await bridge.createRequest(input(tool))
      await expect(bridge.waitForDecision(request.id)).resolves.toBe('rejected')
    }
    bridge.authorize(grant)
    const wrongSession = await bridge.createRequest(input('write', 'other-session'))
    await expect(bridge.waitForDecision(wrongSession.id)).resolves.toBe('rejected')
    const external = await bridge.createRequest(input('mcp.publish'))
    await expect(bridge.waitForDecision(external.id)).resolves.toBe('approved')
    const expiresBeforeWait = await bridge.createRequest(input('write'))
    time += 60_000
    await expect(bridge.waitForDecision(expiresBeforeWait.id)).resolves.toBe('rejected')
    time = now.getTime()
    bridge.authorize(grant)
    const early = await bridge.createRequest(input('write'))
    bridge.revoke()
    await expect(bridge.waitForDecision(early.id)).resolves.toBe('rejected')
    const late = await bridge.createRequest(input('write'))
    await expect(bridge.waitForDecision(late.id)).resolves.toBe('rejected')
    expect(emitted).toEqual([])
  })

  it('keeps an outstanding exact approval pending across a verified lease renewal',async()=>{
    const bridge=new ExecutorApprovalBridge(()=>{},()=>now.getTime()),grant={...payload(),approvalPolicy:sandboxApprovalPolicy('request')}
    bridge.authorize(grant)
    const request=await bridge.createRequest(input('mcp.publish')),decision=bridge.waitForDecision(request.id)
    bridge.renew({...grant,expiresAt:new Date(now.getTime()+120000).toISOString()})
    expect(await bridge.getPendingRequests('session')).toHaveLength(1)
    expect(bridge.decide(request.id,request.actionDigest,'approved')).toBe(true)
    expect(await decision).toBe('approved')
  })

  it('revocation unblocks an outstanding approval and prevents a late approval from authorizing the next run', async () => {
    const bridge = new ExecutorApprovalBridge(() => {}, () => now.getTime())
    bridge.authorize({ ...payload(), approvalPolicy: sandboxApprovalPolicy('request') })
    const request = await bridge.createRequest(input('mcp.publish'))
    const decision = bridge.waitForDecision(request.id)
    bridge.revoke()
    await expect(decision).resolves.toBe('rejected')
    bridge.authorize({ ...payload(), runId: 'next', approvalPolicy: sandboxApprovalPolicy('full') })
    expect(bridge.decide(request.id, request.actionDigest, 'approved')).toBe(false)
    expect(await bridge.getPendingRequests('session')).toEqual([])
  })

  it('snapshots the verified policy instead of following later mutation of its input object', async () => {
    const bridge = new ExecutorApprovalBridge(() => {}, () => now.getTime())
    const grant = { ...payload(), approvalPolicy: sandboxApprovalPolicy('request') }
    bridge.authorize(grant)
    grant.approvalPolicy.mode = 'full'
    const request = await bridge.createRequest(input('mcp.publish'))
    expect(await bridge.getPendingRequests('session')).toHaveLength(1)
    bridge.revoke()
    await expect(bridge.waitForDecision(request.id)).resolves.toBe('rejected')
  })

  it('accepts a decision only for the exact action digest, including an early decision', async () => {
    const emitted: ExecutorEvent[] = []
    const bridge = new ExecutorApprovalBridge((event) => emitted.push(event))
    const request = await bridge.createRequest({
      sessionId: 'session', toolName: 'bash', toolInput: { command: 'echo safe' }, severity: 'high', summary: 'Run', timeoutMs: 1_000,
    })
    expect(bridge.decide(request.id, 'wrong', 'approved')).toBe(false)
    expect(bridge.decide(request.id, request.actionDigest, 'approved')).toBe(true)
    await expect(bridge.waitForDecision(request.id)).resolves.toBe('approved')
    expect(emitted.map((event) => event.type)).toEqual(['status', 'approval_request', 'status'])
  })
})
