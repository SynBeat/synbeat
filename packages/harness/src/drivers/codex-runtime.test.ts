import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import type { AgentConfig, RuntimeSessionRef } from '@synbeat/types'
import { InMemoryApprovalService } from '../approval-service.js'
import { collectRuntimeEvents, terminalRuntimeEvents, unsupportedFeatureClaims } from '../conformance/runtime-driver-conformance.js'
import { CodexRuntimeDriver, type CodexRuntimeOptions } from './codex-runtime.js'
import type { CodexClient, CodexHandlers, CodexRecord } from './codex-client.js'

const workspace = resolve('codex-test-workspace')
const agent: AgentConfig = { id: 'agent', name: 'Agent', harnessKind: 'codex', harnessConfig: { kind: 'codex' }, llmProvider: 'must-not-use', llmModel: 'legacy-model', capabilities: [], createdBy: 'alice', createdAt: 'now' }
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close().catch(() => undefined) })
function fixture(overrides: Partial<CodexRuntimeOptions> = {}) {
  const approvals = new InMemoryApprovalService()
  const authorize = vi.fn<CodexRuntimeOptions['authorize']>(async () => undefined)
  const calls: Array<{ method: string; params: CodexRecord }> = []
  let handlers!: CodexHandlers, turnIndex = 0
  let onCall: ((method: string, params: CodexRecord) => Promise<unknown> | undefined) | undefined
  let interrupt = true
  const client: CodexClient = {
    request: vi.fn(async (method, params) => {
      calls.push({ method, params })
      const custom = onCall?.(method, params)
      if (custom) return custom
      if (method === 'initialize') return { userAgent: 'fixture-codex' }
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.threadId || 'thread', status: { type: 'idle' } }, cwd: params.cwd, approvalPolicy: 'on-request', approvalsReviewer: 'user', activePermissionProfile: params.permissions ? { id: params.permissions } : null }
      if (method === 'turn/start') return { turn: { id: 'turn-' + ++turnIndex, status: 'inProgress', items: [] } }
      if (method === 'turn/interrupt') {
        if (interrupt) queueMicrotask(() => notify('turn/completed', { turn: { id: params.turnId, status: 'interrupted' } }))
        return {}
      }
      if (method === 'turn/steer') return { turnId: params.expectedTurnId }
      throw new Error('Unexpected method: ' + method)
    }),
    notify: vi.fn(), close: vi.fn(async () => undefined),
  }
  const open = vi.fn<CodexRuntimeOptions['open']>(async (_scope, value) => { handlers = value; return client })
  const options: CodexRuntimeOptions = { connectionId: 'connection', hostId: 'device', ownerId: 'alice', permissionMode: 'workspace-write', approvals, authorize, open, controlTimeoutMs: 500, cancelTimeoutMs: 100, ...overrides }
  const driver = new CodexRuntimeDriver(options)
  let ref: RuntimeSessionRef
  const create = async (previous?: RuntimeSessionRef) => {
    ref = await driver.createSession({ agentConfig: agent, systemSessionId: 'system', workspace, ...(previous ? { runtimeSession: previous } : {}) })
    return ref
  }
  const notify = (method: string, params: CodexRecord = {}) => handlers.notification(method, { threadId: 'thread', turnId: 'turn-' + turnIndex, ...params })
  const submit = async (query = 'hello') => {
    const handle = driver.submit(ref, { query })
    await tick()
    return handle
  }
  const requestApproval = (params: CodexRecord = {}, method = 'item/commandExecution/requestApproval', signal = new AbortController().signal) =>
    handlers.request(method, { threadId: 'thread', turnId: 'turn-' + turnIndex, itemId: 'command', command: 'test', cwd: workspace, ...params }, signal)
  const command = () => notify('item/started', { item: { id: 'command', type: 'commandExecution', command: 'test', cwd: workspace, status: 'inProgress' } })
  const complete = (status = 'completed') => notify('turn/completed', { turn: { id: 'turn-' + turnIndex, status } })
  cleanup.push(async () => { if (ref) await driver.closeSession(ref) })
  return {
    driver, options, approvals, authorize, open, client, calls, create, submit, notify, command, complete, requestApproval,
    setCall: (value: typeof onCall) => { onCall = value },
    setInterrupt: (value: boolean) => { interrupt = value },
    lose: () => handlers.failure(new Error('native secret must not be surfaced')),
  }
}
async function pending(approvals: InMemoryApprovalService) {
  await vi.waitFor(async () => expect(await approvals.getPendingRequests('system')).toHaveLength(1))
  return (await approvals.getPendingRequests('system'))[0]
}

describe('Codex native RuntimeDriver', () => {
  it('delivers reasoning summaries and text before the native turn completes',async()=>{
    const f=fixture();await f.create();const handle=await f.submit(),events:Array<{type:string}>=[]
    const consume=(async()=>{for await(const event of handle.events)events.push(event)})()
    f.notify('item/reasoning/summaryTextDelta',{itemId:'reason',delta:'checking'})
    f.notify('item/agentMessage/delta',{itemId:'answer',delta:'answer'})
    await tick()
    expect(events.map(e=>e.type)).toEqual(['run.started','reasoning_delta','text_delta'])
    f.complete();await consume
    expect(events.at(-1)?.type).toBe('run.completed')
  })
  it.each(['resume','fork'] as const)('uses a validated on-disk source for %s and keeps the requested permissions',async mode=>{
    const f=fixture({history:{id:'source',mode}})
    f.setCall((method,params)=>{
      if(method==='thread/read')return Promise.resolve({thread:{id:'source',cwd:workspace,status:{type:'idle'}}})
      if(method==='thread/fork')return Promise.resolve({thread:{id:'branch',status:{type:'idle'}},cwd:workspace,approvalPolicy:params.approvalPolicy,approvalsReviewer:params.approvalsReviewer})
    })
    expect((await f.create()).id).toBe(mode==='resume'?'source':'branch')
    expect(f.calls.at(-1)).toMatchObject({method:'thread/'+mode,params:{threadId:'source',approvalPolicy:'on-request',approvalsReviewer:'user',cwd:workspace}})
  })
  it.each(['active','different folder'])('refuses to take over a Codex conversation that is %s',async problem=>{
    const f=fixture({history:{id:'source',mode:'resume'}})
    f.setCall(method=>method==='thread/read'?Promise.resolve({thread:{id:'source',cwd:problem==='active'?workspace:resolve('other'),status:{type:problem==='active'?'active':'idle'}}}):undefined)
    if(problem==='active')await expect(f.create()).rejects.toMatchObject({reason:'busy'})
    else await expect(f.create()).rejects.toThrow('unavailable')
    expect(f.calls.some(call=>call.method==='thread/resume'||call.method==='turn/start')).toBe(false)
  })
  it('waits for the native compaction item and matching terminal turn on the resumed thread',async()=>{
    const f=fixture(),ref=await f.create()
    f.setCall(method=>method==='thread/compact/start'?Promise.resolve({}):undefined)
    const handle=f.driver.startCompaction(ref);await tick()
    expect(f.calls.at(-1)).toEqual({method:'thread/compact/start',params:{threadId:ref.id}})
    f.notify('turn/started',{turn:{id:'compact-turn'}})
    expect(await f.requestApproval()).toEqual({decision:'decline'})
    f.notify('turn/completed',{turnId:'other',turn:{id:'other',status:'completed'}})
    f.notify('item/completed',{turnId:'compact-turn',item:{id:'compaction',type:'contextCompaction'}})
    f.notify('turn/completed',{turnId:'compact-turn',turn:{id:'compact-turn',status:'completed'}})
    expect(await handle.result).toEqual({runtimeSessionId:ref.id,outputText:''})
    expect(f.calls.some(call=>call.method==='turn/start')).toBe(false)
  })
  it('withdraws approval when its tool ends even without serverRequest/resolved', async () => {
    const f = fixture()
    await f.create(); const handle = await f.submit(); f.command()
    const decision = f.requestApproval()
    await pending(f.approvals)
    f.notify('item/completed', { item: { id: 'command', type: 'commandExecution', status: 'declined' } })
    expect(await decision).toEqual({ decision: 'decline' })
    expect(await f.approvals.getPendingRequests('system')).toEqual([])
    f.complete(); await handle.result
  })
  it.each(['workspace','full'] as const)('confirms the locally selected unattended %s profile at thread and turn boundaries',async unattended=>{
    const permissionProfile={id:'synbeat_native',digest:'a'.repeat(64),inlineSandbox:true,unattended}
    expect(()=>fixture({permissionMode:'read-only',permissionProfile})).toThrow('unattended')
    const sandbox=unattended==='full'?{type:'dangerFullAccess'}:{type:'workspaceWrite',networkAccess:true,writableRoots:[]}
    const f=fixture({permissionProfile})
    f.setCall(method=>method==='thread/start'?Promise.resolve({thread:{id:'thread'},cwd:workspace,approvalPolicy:'never',approvalsReviewer:'user',sandbox}):undefined)
    await f.create()
    expect(f.calls[1].params).toMatchObject({approvalPolicy:'never',sandbox:unattended==='full'?'danger-full-access':'workspace-write'})
    const handle=await f.submit()
    expect(f.calls.find(c=>c.method==='turn/start')?.params).toMatchObject({approvalPolicy:'never',sandboxPolicy:sandbox})
    f.complete();await handle.result
    const mismatch=fixture({permissionProfile})
    mismatch.setCall(method=>method==='thread/start'?Promise.resolve({thread:{id:'thread'},cwd:workspace,approvalPolicy:'never',approvalsReviewer:'user',
      sandbox:unattended==='workspace'?{type:'dangerFullAccess'}:{type:'workspaceWrite',writableRoots:[],networkAccess:true}}):undefined)
    await expect(mismatch.create()).rejects.toThrow('sandbox')
  })
  it.each(['read-only','workspace-write'] as const)('shares %s threads without persisting a host-only profile',async permissionMode=>{
    const f=fixture({permissionMode,permissionProfile:{id:'synbeat_native',digest:'a'.repeat(64),inlineSandbox:true}})
    const sandbox=permissionMode==='read-only'?{type:'readOnly',networkAccess:false}:
      {type:'workspaceWrite',writableRoots:[],networkAccess:false}
    f.setCall(method=>method==='thread/start'?Promise.resolve({thread:{id:'thread'},cwd:workspace,approvalPolicy:'on-request',approvalsReviewer:'user',sandbox}):undefined)
    await f.create()
    expect(f.calls[1].params.sandbox).toEqual(permissionMode)
    expect(f.calls[1].params.runtimeWorkspaceRoots).toEqual([workspace])
    const handle=await f.submit()
    expect(f.calls.find(c=>c.method==='turn/start')?.params.sandboxPolicy).toEqual(sandbox)
    expect(JSON.stringify(f.calls)).not.toContain('synbeat_native')
    f.complete();await handle.result
  })
  it.each(['resume','fork'] as const)('narrows inherited Desktop roots on %s and checks the effective sandbox',async mode=>{
    for (const ignored of [false,true]) {
      const f=fixture({history:{id:'original',mode},permissionProfile:{id:'synbeat_native',digest:'a'.repeat(64),inlineSandbox:true}})
      const extra=resolve('visualizations')
      f.setCall((method,params)=>{
        if(method==='thread/read')return Promise.resolve({thread:{id:'original',cwd:workspace}})
        if(method!=='thread/'+mode)return
        expect(params.runtimeWorkspaceRoots).toEqual([workspace])
        const roots=ignored?[workspace,extra]:params.runtimeWorkspaceRoots
        return Promise.resolve({thread:{id:mode==='fork'?'branch':'original'},cwd:workspace,runtimeWorkspaceRoots:roots,
          approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:{type:'workspaceWrite',writableRoots:ignored?[extra]:[],
          networkAccess:false}})
      })
      if(ignored)await expect(f.create()).rejects.toMatchObject({reason:'sandbox'})
      else expect((await f.create()).id).toBe(mode==='fork'?'branch':'original')
      expect(f.calls.some(c=>c.method==='turn/start')).toBe(false)
    }
  })
  it('keeps a Windows downgrade read-only across turns and re-negotiates when the same thread is restored',async()=>{
    const f=fixture({permissionProfile:{id:'synbeat_native',digest:'a'.repeat(64),inlineSandbox:true,allowReadOnlyFallback:true}})
    const readOnly={type:'readOnly',networkAccess:false}
    const write={type:'workspaceWrite',writableRoots:[],networkAccess:false}
    f.setCall(method=>method==='thread/start'||method==='thread/resume'?Promise.resolve({
      thread:{id:'thread'},cwd:workspace,runtimeWorkspaceRoots:[workspace],approvalPolicy:'on-request',approvalsReviewer:'user',
      sandbox:method==='thread/start'?readOnly:write
    }):undefined)
    const ref=await f.create()
    expect(f.driver.isReadOnlyFallback(ref)).toBe(true)
    for(const id of ['a','b']){
      const turn=await f.submit(id)
      expect(f.calls.at(-1)?.params.sandboxPolicy).toEqual(readOnly)
      f.command()
      expect(await f.requestApproval()).toEqual({decision:'decline'})
      f.notify('item/started',{item:{id:'file',type:'fileChange',changes:[{path:'file.txt'}]}})
      expect(await f.requestApproval({itemId:'file'},'item/fileChange/requestApproval')).toEqual({decision:'decline'})
      expect(f.authorize.mock.calls.some(([,action])=>action==='approval')).toBe(false)
      f.complete();await turn.result
    }
    await f.driver.closeSession(ref)
    const resumed=await f.create(ref)
    expect(resumed.id).toBe(ref.id)
    expect(f.calls.find(c=>c.method==='thread/resume')?.params.runtimeWorkspaceRoots).toEqual([workspace])
    expect(f.driver.isReadOnlyFallback(resumed)).toBe(false)
    const turn=await f.submit()
    expect(f.calls.at(-1)?.params.sandboxPolicy).toEqual(write)
    f.complete();await turn.result
  })
  it.each([
    {allow:false,sandbox:{type:'readOnly',networkAccess:false}},
    {allow:true,sandbox:{type:'readOnly',networkAccess:true}},
    {allow:true,sandbox:{type:'readOnly',networkAccess:false,writableRoots:['other']}},
    {allow:true,sandbox:{type:'readOnly'}},
    {allow:true,sandbox:{type:'readOnly',networkAccess:false},roots:[workspace,resolve('extra')]},
  ])('rejects an unverified read-only fallback %j',async({allow,sandbox,roots})=>{
    const f=fixture({permissionProfile:{id:'synbeat_native',digest:'a'.repeat(64),inlineSandbox:true,allowReadOnlyFallback:allow}})
    f.setCall(method=>method==='thread/start'?Promise.resolve({thread:{id:'thread'},cwd:workspace,approvalPolicy:'on-request',approvalsReviewer:'user',sandbox,runtimeWorkspaceRoots:roots}):undefined)
    await expect(f.create()).rejects.toMatchObject({reason:'sandbox'})
    expect(f.calls.some(c=>c.method==='turn/start')).toBe(false)
  })
  it.each([{networkAccess:true},{writableRoots:['other']},{type:'dangerFullAccess'}])('refuses a broader native sandbox %j',async change=>{
    const f=fixture({permissionProfile:{id:'synbeat_native',digest:'a'.repeat(64),inlineSandbox:true}})
    f.setCall(method=>method==='thread/start'?Promise.resolve({thread:{id:'thread'},cwd:workspace,approvalPolicy:'on-request',approvalsReviewer:'user',
      sandbox:{type:'workspaceWrite',writableRoots:[],networkAccess:false,...change}}):undefined)
    await expect(f.create()).rejects.toThrow('native sandbox')
    expect(f.calls.some(c=>c.method==='turn/start')).toBe(false)
  })
  it('uses an explicit named profile without mixing legacy sandbox fields, and binds its digest on restore', async () => {
    const permissionProfile = { id: 'synbeat_project', digest: 'a'.repeat(64) }
    const f = fixture({ permissionProfile }), ref = await f.create()
    expect(f.calls[0].params.capabilities).toEqual({ experimentalApi: true })
    expect(f.calls[1].params.permissions).toBe(permissionProfile.id)
    expect(f.calls[1].params).not.toHaveProperty('sandbox')
    const handle = await f.submit()
    const start = f.calls.find(call => call.method === 'turn/start')!
    expect(start.params.permissions).toBe(permissionProfile.id)
    expect(start.params).not.toHaveProperty('sandboxPolicy')
    expect(f.authorize).toHaveBeenCalledWith(expect.objectContaining({ permissionProfileId: permissionProfile.id, permissionProfileDigest: permissionProfile.digest }), 'turn', expect.any(AbortSignal), undefined)
    f.complete(); await handle.result; await f.driver.closeSession(ref)
    const changed = fixture({ permissionProfile: { ...permissionProfile, digest: 'b'.repeat(64) } })
    await expect(changed.create(ref)).rejects.toThrow('different native scope')
    expect(changed.open).not.toHaveBeenCalled()
  })
  it.each([
    { activePermissionProfile: null },
    { activePermissionProfile: { id: 'another_profile' } },
    { approvalsReviewer: 'auto_review' },
    { approvalPolicy: 'never' },
    { cwd: undefined },
  ])('rejects a host that did not apply the requested permission scope: %j', async mismatch => {
    const f = fixture({ permissionProfile: { id: 'synbeat_project', digest: 'a'.repeat(64) } })
    f.setCall(method => method === 'thread/start' ? Promise.resolve({
      thread: { id: 'thread', status: { type: 'idle' } }, cwd: workspace, approvalPolicy: 'on-request',
      approvalsReviewer: 'user', activePermissionProfile: { id: 'synbeat_project' }, ...mismatch,
    }) : undefined)
    await expect(f.create()).rejects.toThrow('did not confirm')
    expect(f.client.close).toHaveBeenCalledOnce()
    expect(f.calls.filter(call => call.method === 'thread/start')).toHaveLength(1)
    expect(f.calls.some(call => call.method === 'turn/start')).toBe(false)
  })
  it('retains streamed text on empty completion and emits completed-only commentary exactly once',async()=>{
    const f=fixture()
    await f.create()
    const handle=await f.submit(),events=collectRuntimeEvents(handle)
    f.notify('item/completed',{item:{id:'before',type:'agentMessage',phase:'commentary',text:'Checking'}})
    f.notify('item/agentMessage/delta',{itemId:'answer',delta:'Answer'})
    f.notify('item/completed',{item:{id:'answer',type:'agentMessage',phase:'final_answer',text:''}})
    f.complete()
    expect((await events).flatMap(e=>e.type==='text_delta'?[e.delta]:[])).toEqual(['Checking','Answer'])
    expect((await handle.result).outputText).toBe('Answer')
  })
  it('keeps the native model and host separate from the legacy Provider, and maps one terminal event', async () => {
    const f = fixture({ model: 'native-model', instructions: 'native instructions' })
    const ref = await f.create()
    expect(f.calls[1]).toEqual({ method: 'thread/start', params: { cwd: workspace, sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user', model: 'native-model', developerInstructions: 'native instructions' } })
    const handle = await f.submit(), events = collectRuntimeEvents(handle)
    f.notify('item/started', { item: { id: 'comment', type: 'agentMessage', text: '', phase: 'commentary' } })
    f.notify('item/agentMessage/delta', { itemId: 'comment', delta: 'Checking...' })
    f.notify('item/reasoning/summaryTextDelta', { itemId: 'reason', delta: 'summary' })
    f.notify('item/reasoning/textDelta', { itemId: 'reason', delta: 'raw not exposed' })
    f.command(); f.command()
    f.notify('item/completed', { item: { id: 'command', type: 'commandExecution', status: 'completed', exitCode: 0, aggregatedOutput: 'ok' } })
    f.notify('item/completed', { item: { id: 'command', type: 'commandExecution', status: 'completed' } })
    f.notify('item/agentMessage/delta', { itemId: 'answer', delta: 'partial' })
    f.notify('item/completed', { item: { id: 'answer', type: 'agentMessage', text: 'authoritative answer', phase: 'final_answer' } })
    f.notify('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 999, outputTokens: 999 }, last: { inputTokens: 12, outputTokens: 4, cachedInputTokens: 3 } } })
    f.complete(); f.complete(); f.notify('item/agentMessage/delta', { itemId: 'answer', delta: 'late' })
    const stream = await events
    expect(terminalRuntimeEvents(stream)).toHaveLength(1)
    expect(stream.filter(e => e.type === 'tool_started')).toHaveLength(1)
    expect(stream.filter(e => e.type === 'tool_result')).toHaveLength(1)
    expect(stream.filter(e => e.type === 'reasoning_delta')).toEqual([expect.objectContaining({ delta: 'summary' })])
    expect(await handle.result).toMatchObject({ outputText: 'authoritative answer', usage: { input: 12, output: 4, cacheRead: 3 }, runtimeSessionId: 'thread' })
    expect(JSON.stringify(f.calls)).not.toContain('legacy-model')
    expect(JSON.stringify(f.calls)).not.toContain('must-not-use')
    expect(f.calls.find(c => c.method === 'turn/start')?.params).not.toHaveProperty('developerInstructions')
    expect(() => f.driver.submit(ref, { query: 'x', systemPrompt: 'different instructions' })).toThrow('instructions changed')
    expect(unsupportedFeatureClaims(f.driver)).toEqual([])
    expect(f.driver.features.toolCancellation.status).toBe('unsupported')
  })
  it('buffers events before turn/start acknowledgement, ignoring other turns and threads', async () => {
    const f = fixture(); await f.create()
    f.setCall((method) => {
      if (method !== 'turn/start') return
      f.notify('item/agentMessage/delta', { threadId: 'foreign', turnId: 'early', itemId: 'foreign', delta: 'wrong' })
      f.notify('item/agentMessage/delta', { turnId: 'stale', itemId: 'stale', delta: 'wrong' })
      f.notify('item/completed', { turnId: 'early', item: { id: 'answer', type: 'agentMessage', text: 'early result' } })
      f.notify('turn/completed', { turn: { id: 'early', status: 'completed' }, turnId: 'early' })
      return Promise.resolve({ turn: { id: 'early', status: 'inProgress' } })
    })
    const handle = await f.submit()
    expect(await handle.result).toMatchObject({ outputText: 'early result' })
    expect(terminalRuntimeEvents(await collectRuntimeEvents(handle))).toHaveLength(1)
  })
  it('uses exact thread/turn scope and only one-time approval through the existing service', async () => {
    const f = fixture(); await f.create()
    const handle = await f.submit(); f.command()
    expect(await f.requestApproval({ turnId: 'another-turn' })).toEqual({ decision: 'decline' })
    expect(await f.requestApproval({ threadId: 'another-thread' })).toEqual({ decision: 'decline' })
    const decision = f.requestApproval({ networkApprovalContext: { host: 'example.test', protocol: 'https' } })
    const approval = await pending(f.approvals)
    expect(approval).toMatchObject({ toolName: 'codex.network', toolInput: { threadId: 'thread', turnId: 'turn-1', item: { command: 'test' } } })
    expect(approval.actionDigest).toBeTruthy()
    await f.approvals.approve(approval.id)
    expect(await decision).toEqual({ decision: 'accept' })
    expect(f.authorize.mock.calls.filter(call => call[1] === 'approval')).toHaveLength(2)
    f.complete(); await handle.result
  })
  // The sandbox of a turn keeps network access off and writes inside the folder and its
  // temporary directory. A tool that needs more asks its owner. What the owner sees has
  // to say exactly what is asked for; one approval covers one run and is not remembered.
  it('names the hosts a command asks to reach', async () => {
    const f = fixture(); await f.create()
    const handle = await f.submit(); f.command()
    const decision = f.requestApproval({ networkApprovalContext: { host: 'registry.npmjs.org', protocol: 'https' } })
    const approval = await pending(f.approvals)
    expect(approval).toMatchObject({ toolName: 'codex.network', summary: 'Codex requests network access to registry.npmjs.org.' })
    await f.approvals.approve(approval.id)
    expect(await decision).toEqual({ decision: 'accept' })
    f.complete(); await handle.result
  })
  it('tells its owner what a command asks beyond the sandbox, and caps how much text it shows', async () => {
    const f = fixture(); await f.create()
    const handle = await f.submit(); f.command()
    const paths = Array.from({ length: 8 }, (_, index) => 'C:\\cache\\' + index)
    const decision = f.requestApproval({ additionalPermissions: { network: { enabled: true }, fileSystem: { write: paths, read: ['C:\\Users\\me\\.config'] } } })
    const approval = await pending(f.approvals)
    expect(approval.toolName).toBe('codex.permissions')
    expect(approval.summary).toBe('Codex requests network access to any host; read C:\\Users\\me\\.config; write C:\\cache\\0, C:\\cache\\1, C:\\cache\\2, C:\\cache\\3, C:\\cache\\4 and 3 more.')
    await f.approvals.approve(approval.id)
    expect(await decision).toEqual({ decision: 'accept' })
    f.complete(); await handle.result
  })
  it('asks its owner for the permissions a tool needs and grants them for this turn only', async () => {
    const f = fixture(); await f.create()
    const handle = await f.submit(); f.command()
    const permissions = { network: { enabled: true }, fileSystem: { write: ['C:\\cache'] } }
    const decision = f.requestApproval({ itemId: 'tool', startedAtMs: 0, cwd: workspace, permissions }, 'item/permissions/requestApproval')
    const approval = await pending(f.approvals)
    expect(approval).toMatchObject({ toolName: 'codex.permissions', summary: 'Codex requests network access to any host; write C:\\cache.' })
    expect(f.authorize.mock.calls.filter(call => call[1] === 'approval')).toHaveLength(1)
    await f.approvals.approve(approval.id)
    expect(await decision).toEqual({ permissions, scope: 'turn' })
    expect(f.authorize.mock.calls.filter(call => call[1] === 'approval')).toHaveLength(2)
    // Asking and answering does not disturb the turn.
    f.complete(); await handle.result
  })
  it('grants nothing when the owner refuses, when the turn is read-only, or when nothing recognizable is asked', async () => {
    const f = fixture(); await f.create()
    const handle = await f.submit(); f.command()
    const ask = (params: Record<string, unknown>) => f.requestApproval({ itemId: 'tool', startedAtMs: 0, cwd: workspace, ...params }, 'item/permissions/requestApproval')
    const refused = ask({ permissions: { network: { enabled: true } } })
    await f.approvals.reject((await pending(f.approvals)).id)
    expect(await refused).toEqual({ permissions: {}, scope: 'turn' })
    const empty = ask({ permissions: {} })
    expect(await empty).toEqual({ permissions: {}, scope: 'turn' })
    expect(await f.approvals.getPendingRequests('system')).toEqual([])
    f.complete(); await handle.result
    const ro = fixture({ permissionProfile: { id: 'synbeat_native', digest: 'a'.repeat(64), inlineSandbox: true, allowReadOnlyFallback: true } })
    ro.setCall(method => method === 'thread/start' ? Promise.resolve({ thread: { id: 'thread' }, cwd: workspace, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } }) : undefined)
    await ro.create()
    const turn = await ro.submit(); ro.command()
    expect(await ro.requestApproval({ itemId: 'tool', startedAtMs: 0, cwd: workspace, permissions: { network: { enabled: true } } }, 'item/permissions/requestApproval')).toEqual({ permissions: {}, scope: 'turn' })
    expect(await ro.approvals.getPendingRequests('system')).toEqual([])
    ro.complete(); await turn.result
  })
  it('revalidates the host after a human decision and denies unsupported persistent choices', async () => {
    const f = fixture(); await f.create()
    const handle = await f.submit(); f.command()
    const decision = f.requestApproval()
    const approval = await pending(f.approvals)
    f.authorize.mockImplementation(async (_scope, action) => { if (action === 'approval') throw new Error('revoked') })
    await f.approvals.approve(approval.id)
    expect(await decision).toEqual({ decision: 'decline' })
    f.authorize.mockResolvedValue(undefined)
    const second = f.requestApproval({ availableDecisions: ['acceptForSession', 'decline'] })
    await f.approvals.approve((await pending(f.approvals)).id)
    expect(await second).toEqual({ decision: 'decline' })
    f.complete(); await handle.result
  })
  it('clears pending approval when the server resolves it and never sends a late accept', async () => {
    const f = fixture(); await f.create()
    const handle = await f.submit(); f.command()
    const controller = new AbortController()
    const decision = f.requestApproval({}, undefined, controller.signal)
    const approval = await pending(f.approvals)
    controller.abort()
    await f.approvals.approve(approval.id)
    expect(await decision).toEqual({ decision: 'decline' })
    expect(await f.approvals.getPendingRequests('system')).toHaveLength(0)
    f.complete(); await handle.result
  })
  it('cleans up an approval created after its turn was cancelled', async () => {
    const f = fixture(); await f.create()
    const handle = await f.submit(); f.command()
    const original = f.approvals.createRequest.bind(f.approvals)
    let release!: () => void
    vi.spyOn(f.approvals, 'createRequest').mockImplementation(async input => { await new Promise<void>(resolve => { release = resolve }); return original(input) })
    const decision = f.requestApproval()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    await handle.cancel(); release()
    expect(await decision).toEqual({ decision: 'decline' })
    expect(await f.approvals.getPendingRequests('system')).toHaveLength(0)
  })
  it.each([true, false])('distinguishes confirmed tools from unfinished actions on interrupt (completed=%s)', async completed => {
    const f = fixture(); await f.create()
    const handle = await f.submit(), events = collectRuntimeEvents(handle)
    f.command()
    if (completed) f.notify('item/completed', { item: { id: 'command', type: 'commandExecution', status: 'completed', exitCode: 0 } })
    await handle.cancel()
    const [end] = terminalRuntimeEvents(await events)
    expect(end.type).toBe('run.cancelled')
    expect(end.type === 'run.cancelled' && Boolean(end.unconfirmedTools)).toBe(!completed)
  })
  it('waits for the actual interrupted terminal event, not the interrupt RPC response', async () => {
    const f = fixture(); await f.create(); f.setInterrupt(false)
    const handle = await f.submit(), events = collectRuntimeEvents(handle)
    let cancelled = false
    const cancellation = handle.cancel().then(() => { cancelled = true })
    await tick()
    expect(f.calls.filter(c => c.method === 'turn/interrupt')).toHaveLength(1)
    expect(cancelled).toBe(false)
    expect(handle.cancel()).toBe(handle.cancel())
    f.complete('interrupted'); await cancellation
    expect(terminalRuntimeEvents(await events)).toEqual([expect.objectContaining({ type: 'run.cancelled' })])
    const next = await f.submit(); f.complete(); await next.result
  })
  it('keeps the confirmed interrupt when the process closes before the RPC acknowledgement',async()=>{
    const f=fixture(),ref=await f.create()
    const handle=await f.submit()
    let reject!: (reason:Error)=>void
    f.setCall(method=>method==='turn/interrupt'?new Promise((_,fail)=>{reject=fail}):undefined)
    const stopping=handle.cancel()
    await tick()
    f.complete('interrupted')
    await f.driver.closeSession(ref)
    reject(Error('process closed'))
    await expect(stopping).resolves.toBeUndefined()
    expect(terminalRuntimeEvents(await collectRuntimeEvents(handle))[0].type).toBe('run.cancelled')
  })
  it('does not fabricate cancellation when the native turn completes first', async () => {
    const f = fixture(); await f.create(); f.setInterrupt(false)
    const handle = await f.submit()
    const cancellation = handle.cancel()
    await tick(); f.complete('completed'); await cancellation
    expect(terminalRuntimeEvents(await collectRuntimeEvents(handle))).toEqual([expect.objectContaining({ type: 'run.completed' })])
  })
  it('does not start a turn when cancellation arrives during authorization', async () => {
    const f = fixture(), ref = await f.create()
    let release!: () => void
    f.authorize.mockImplementation(async (_scope, action) => { if (action === 'turn') await new Promise<void>(resolve => { release = resolve }) })
    const handle = f.driver.submit(ref, { query: 'hello' })
    const cancellation = handle.cancel(); release(); await cancellation
    expect(f.calls.some(c => c.method === 'turn/start')).toBe(false)
    expect(terminalRuntimeEvents(await collectRuntimeEvents(handle))[0].type).toBe('run.cancelled')
  })
  it('reports uncertain interruption as failed and retires the process boundary', async () => {
    const f = fixture({ cancelTimeoutMs: 20 }), ref = await f.create(); f.setInterrupt(false)
    const handle = await f.submit()
    await expect(handle.cancel()).rejects.toThrow('not confirmed')
    expect(await handle.result).toMatchObject({ error: expect.stringContaining('may be unknown') })
    expect(terminalRuntimeEvents(await collectRuntimeEvents(handle))[0].type).toBe('run.failed')
    expect(f.client.close).toHaveBeenCalledOnce()
    expect(() => f.driver.submit(ref, { query: 'retry' })).toThrow('unavailable')
  })
  it('preserves uncertain tool outcomes on process loss without replay or raw diagnostics', async () => {
    const f = fixture(); await f.create()
    const handle = await f.submit(); f.command(); f.lose()
    const stream = await collectRuntimeEvents(handle)
    expect(stream).toContainEqual(expect.objectContaining({ type: 'tool_result', isError: true, content: expect.stringContaining('unknown') }))
    expect(terminalRuntimeEvents(stream)).toEqual([expect.objectContaining({type:'run.failed',code:'native-tool/codex/disconnected'})])
    expect(JSON.stringify(stream)).not.toContain('native secret')
    expect(f.calls.filter(c => c.method === 'turn/start')).toHaveLength(1)
  })
  it('steers only the current run using expectedTurnId and never queues unsupported follow-ups', async () => {
    const f = fixture(), ref = await f.create(), handle = await f.submit()
    await expect(f.driver.sendMessage(ref, 'foreign', 'steer', 'steer')).rejects.toThrow()
    await expect(f.driver.sendMessage(ref, handle.runId, 'next', 'follow_up')).rejects.toThrow('follow-up')
    await f.driver.sendMessage(ref, handle.runId, 'focus here', 'steer')
    expect(f.calls.find(c => c.method === 'turn/steer')?.params).toMatchObject({ expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'focus here' }] })
    f.complete()
    expect(await collectRuntimeEvents(handle)).toContainEqual(expect.objectContaining({ type: 'message.delivered', message: 'focus here' }))
  })
  it('restores only the same authorized idle native context and never creates a replacement thread', async () => {
    const f = fixture(), ref = await f.create()
    await f.driver.closeSession(ref)
    const other = fixture()
    await other.create(ref)
    expect(other.calls.some(c => c.method === 'thread/start')).toBe(false)
    expect(other.calls.find(c => c.method === 'thread/resume')?.params).toMatchObject({ threadId: ref.id, excludeTurns: true })
    const foreign = fixture({ ownerId: 'bob' })
    await expect(foreign.create(ref)).rejects.toThrow('different native scope')
    expect(foreign.open).not.toHaveBeenCalled()
    const failed = fixture()
    failed.setCall(method => method === 'thread/resume' ? Promise.reject(new Error('missing')) : undefined)
    await expect(failed.create(ref)).rejects.toThrow()
    expect(failed.calls.some(c => c.method === 'thread/start')).toBe(false)
    expect(failed.client.close).toHaveBeenCalledOnce()
  })
  it('refuses restored active work and an unauthorized native host', async () => {
    const original = fixture(), ref = await original.create(); await original.driver.closeSession(ref)
    const active = fixture()
    active.setCall(method => method === 'thread/resume' ? Promise.resolve({ thread: { id: 'thread', status: { type: 'active' } } }) : undefined)
    await expect(active.create(ref)).rejects.toThrow('review')
    const denied = fixture(); denied.authorize.mockRejectedValue(new Error('revoked'))
    await expect(denied.create()).rejects.toThrow('revoked')
    expect(denied.open).not.toHaveBeenCalled()
  })
  it('denies unsupported interactive requests without allowing native credential refresh', async () => {
    const f = fixture(); await f.create()
    const handle = await f.submit()
    await expect(f.requestApproval({}, 'account/chatgptAuthTokens/refresh')).rejects.toThrow('Unsupported')
    expect((await handle.result).error).toContain('does not support')
    expect(await f.approvals.getPendingRequests('system')).toHaveLength(0)
  })
  it('enforces a turn deadline and bounds unsolicited event floods', async () => {
    const timed = fixture({ maxTurnMs: 15 }); await timed.create()
    const timeout = await timed.submit()
    expect((await timeout.result).error).toContain('deadline')
    const flood = fixture(); await flood.create()
    const handle = await flood.submit()
    for (let i = 0; i < 10; i++) flood.notify('item/agentMessage/delta', { itemId: 'answer', delta: 'x'.repeat(1024 * 1024) })
    expect((await handle.result).error).toContain('event limit')
  })
})
