import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativeRuntimeRunGrant, RuntimeStreamEvent } from '@synbeat/types'
import { canonicalJson, nativeRuntimeInstructionsDigest, nativeRuntimeRequestDigest, signNativeRuntimeRunGrant } from '@synbeat/security'
import { ExecutorApprovalBridge } from './runtime.js'
import { NativeToolError, nativeToolNames, type NativeToolKind } from '@synbeat/types'
import { NativeCodexHost, NativeHostTimeout, type NativeCodexDeviceBinding, type NativeCodexHostOptions } from './nativeCodexHost.js'
import { NativeCodexJournal } from './nativeCodexJournal.js'

const pair = generateKeyPairSync('ed25519')
const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
function fixture(launchModes: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'synbeat-codex-host-')), workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const db = new DatabaseSync(join(root, 'journal.sqlite'))
  const journal = new NativeCodexJournal(db)
  const approvals = new ExecutorApprovalBridge(() => undefined)
  const processes: Array<ReturnType<typeof spawn>> = []
  const hosts: NativeCodexHost[] = []
  const methods: string[] = []
  let now = Date.now()
  const binding: NativeCodexDeviceBinding = {
    connectionId: 'connection', bindingRevision: 1, credentialGeneration: 1, agentId: 'agent', workspaceRef: 'workspace',
    workspace, permissionMode: 'workspace-write', runtimeVersion: '0.163.0-alpha.10.2', binaryDigest: 'a'.repeat(64),
    permissionProfileId: 'synbeat_project', permissionProfileDigest: 'b'.repeat(64), nativeModelId: 'native-model',
    instructions: 'test instructions', enabled: true,
  }
  const grant = (changes: Partial<NativeRuntimeRunGrant> = {}): NativeRuntimeRunGrant => ({
    version: 1, kind: 'native-runtime', organizationId: 'org', ownerUserId: 1, nodeId: 'node', nodeEpoch: 'epoch',
    connectionId: 'connection', bindingRevision: 1, credentialGeneration: 1, agentId: 'agent', systemSessionId: 'session',
    runId: 'run', workspaceRef: 'workspace', permissionMode: 'workspace-write', harness: 'codex',
    runtimeVersion: '0.163.0-alpha.10.2', binaryDigest: 'a'.repeat(64), permissionProfileId: 'synbeat_project',
    permissionProfileDigest: 'b'.repeat(64), nativeModelId: 'native-model', instructionsDigest: nativeRuntimeInstructionsDigest('test instructions'),
    requestDigest: nativeRuntimeRequestDigest('Fixture approval'), issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 45_000).toISOString(), ...changes,
  })
  const launch = vi.fn<NativeCodexHostOptions['launch']>(async () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/codex-native.cjs', import.meta.url)), binding.workspace, launchModes.shift() ?? 'default'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    processes.push(child); child.stderr.resume(); child.on('error', () => undefined)
    const stdin = new PassThrough()
    stdin.on('data', bytes => { try { const msg = JSON.parse(String(bytes)); if (msg.method) methods.push(msg.method) } catch { /* not a frame */ } })
    stdin.pipe(child.stdin)
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
    return { stdin, stdout: child.stdout, exited, stop: async () => {
      stdin.end()
      const timer = setTimeout(() => child.kill(), 500)
      try { await exited } finally { clearTimeout(timer) }
    } }
  })
  const options: NativeCodexHostOptions = {
    identity: { organizationId: 'org', ownerUserId: 1, nodeId: 'node', nodeEpoch: 'epoch' },
    publicKey, journal, approvals, binding: async () => structuredClone(binding), launch,
    checkIntervalMs: 20, controlTimeoutMs: 4000, now: () => now,
  }
  const makeHost = (overrides: Partial<NativeCodexHostOptions> = {}) => { const host = new NativeCodexHost({ ...options, ...overrides }); hosts.push(host); return host }
  const host = makeHost()
  const sign = (payload = grant()) => signNativeRuntimeRunGrant(payload, { SYNBEAT_RUN_GRANT_PRIVATE_KEY: privateKey })
  const start = (payload = grant(), target = host, remoteSubmitted?:()=>boolean) => {
    const events: RuntimeStreamEvent[] = []
    const run = target.start({ grant: sign(payload), query: 'Fixture approval', remoteSubmitted, emit: event => events.push(event) })
    return { run, events }
  }
  const approve = async () => {
    await vi.waitFor(async () => expect(await approvals.getPendingRequests('session')).toHaveLength(1), { timeout: 4000 })
    const request = (await approvals.getPendingRequests('session'))[0]
    expect(approvals.decide(request.id, request.actionDigest!, 'approved')).toBe(true)
  }
  cleanup.push(async () => {
    await Promise.all(hosts.map(host => host.close()))
    approvals.revoke(); db.close()
    for (const child of processes) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    if (!relative(tmpdir(), root).startsWith('synbeat-codex-host-')) throw new Error('Unexpected fixture path.')
    rmSync(root, { recursive: true, force: true })
  })
  return { root, workspace, db, journal, binding, host, grant, sign, start, approve, approvals, launch, methods, processes, makeHost, options, advance: (ms: number) => { now += ms } }
}
describe('native device host with signed authority and durable journal', { timeout: 15_000 }, () => {
  it('reports a writer race after the history check and allows manual resume after release',async()=>{
    const f=fixture(['occupied','default'])
    f.binding.history={id:'fixture-thread',mode:'resume',credentialGeneration:1}
    const blocked=f.start()
    expect((await blocked.run.result).error).toBe('native-tool/codex/busy')
    expect(f.journal.state('run')).toBe('failed')
    expect(f.methods).not.toContain('turn/start')
    const next=f.start(f.grant({runId:'retry'}))
    await f.approve()
    expect((await next.run.result).error).toBeUndefined()
    expect(f.methods.filter(method=>method==='turn/start')).toHaveLength(1)
  })
  it.runIf(process.platform==='win32')('releases the downgraded worker so the same chat can write after sandbox setup',async()=>{
    const f=fixture(['readOnly','default']),host=f.makeHost({idleMs:30000})
    f.binding.permissionProfileId='synbeat_native'
    const onReadOnlyFallback=vi.fn()
    const start=(runId:string)=>host.start({grant:f.sign(f.grant({runId,permissionProfileId:'synbeat_native'})),query:'Fixture approval',emit:()=>{},onReadOnlyFallback})
    expect((await start('one').result).error).toBeUndefined()
    expect(f.journal.state('one')).toBe('completed')
    expect(f.processes[0].exitCode).toBe(0)
    const next=start('two')
    await f.approve()
    expect((await next.result).error).toBeUndefined()
    expect(onReadOnlyFallback).toHaveBeenCalledTimes(1)
    expect(f.methods.filter(method=>method==='thread/resume')).toHaveLength(1)
    expect(f.methods.filter(method=>method==='turn/start')).toHaveLength(2)
  })
  it('dispatches Claude Code only for a matching signed selection and local consent',async()=>{
    const f=fixture(), claude=vi.fn(async()=> 'approved response'), host=f.makeHost({claude})
    const payload=f.grant({harness:'claude-code'})
    const start=(runId:string)=>host.start({grant:f.sign({...payload,runId}),query:'Fixture approval',approvals:f.approvals,emit:()=>{}})
    await expect(start('invalid').result).resolves.toHaveProperty('error')
    expect(claude).not.toHaveBeenCalled()
    f.binding.harness='claude-code'
    await expect(start('valid').result).resolves.toMatchObject({outputText:'approved response'})
    expect(f.journal.state('invalid')).toBe('failed')
    expect(f.journal.state('valid')).toBe('completed')
    expect(claude).toHaveBeenCalledTimes(1)
    expect(f.launch).not.toHaveBeenCalled()
  })
  it('resumes Claude only in the same authorized chat',async()=>{
    const f=fixture()
    f.binding.harness='claude-code'
    const refs:unknown[]=[]
    const host=f.makeHost({claude:async({previous,saveSession})=>{
      refs.push(previous)
      saveSession({type:'claude-code',id:'fixture'})
      return 'ok'
    }})
    for(const runId of ['first','second']){
      const run=host.start({grant:f.sign(f.grant({harness:'claude-code',runId})),query:'Fixture approval',approvals:f.approvals,emit:()=>{}})
      await expect(run.result).resolves.toMatchObject({outputText:'ok'})
    }
    expect(refs).toEqual([undefined,{type:'claude-code',id:'fixture'}])
  })
  it('keeps a remote Claude worker across background turns but drops it on a policy change',async()=>{
    const f=fixture(),close=vi.fn(async()=>{}),created=vi.fn()
    f.binding.harness='claude-code'
    const onDiagnostic=vi.fn()
    const host=f.makeHost({idleMs:300000,onDiagnostic,claude:async({resident,saveSession,writing})=>{
      if(!resident!.worker){
        created()
        resident!.worker={id:'fixture',run:async()=>'',exited:new Promise(()=>{}),close}
      }
      f.advance(17)
      writing()
      saveSession({type:'claude-code',id:'fixture'})
      return 'done'
    }})
    host.setForeground(false)
    const send=async(runId:string)=>{
      const grant=f.grant({harness:'claude-code',runId,permissionProfileDigest:f.binding.permissionProfileDigest})
      const run=host.start({grant:f.sign(grant),query:'Fixture approval',approvals:f.approvals,remoteSubmitted:()=>true,emit:()=>{}})
      expect((await run.result).outputText).toBe('done')
    }
    await send('first')
    f.advance(120_000)
    await send('next')
    expect(created).toHaveBeenCalledTimes(1)
    f.binding.permissionProfileDigest='f'.repeat(64)
    await send('changed')
    expect(created).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(1)
    expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({type:'outcome',runId:'next',reused:true,beforeDispatchMs:17}))
    expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({type:'outcome',runId:'changed',reused:false}))
    await host.close()
    expect(close).toHaveBeenCalledTimes(2)
  })
  it('reopens the linked Claude branch after handoff instead of reusing a stale process or forking again',async()=>{
    const f=fixture(),historyStarted=vi.fn()
    f.binding.harness='claude-code'
    f.binding.history={id:'original',mode:'fork',credentialGeneration:f.binding.credentialGeneration}
    const previousIds:Array<string|undefined>=[]
    const host=f.makeHost({idleMs:30000,historyStarted,claude:async({resident,previous,saveSession})=>{
      expect(resident).toBeUndefined()
      previousIds.push(previous?.id)
      saveSession({type:'claude-code',id:previous?.id??'branch'})
      return 'ok'
    }})
    for(const runId of ['first','after-handoff']){
      const run=host.start({grant:f.sign(f.grant({harness:'claude-code',runId})),query:'Fixture approval',approvals:f.approvals,emit:()=>{}})
      await expect(run.result).resolves.toMatchObject({outputText:'ok'})
      f.binding.history.activeId='branch'
    }
    expect(previousIds).toEqual([undefined,'branch'])
    expect(historyStarted.mock.calls).toEqual([['agent','session','branch'],['agent','session','branch']])
  })
  it('cancels a running Claude Code turn and does not dispatch Codex', async()=>{
    const f=fixture()
    f.binding.harness='claude-code'
    let started!:()=>void
    const ready=new Promise<void>(resolve=>{started=resolve})
    const host=f.makeHost({claude:({signal})=>new Promise<string>((_,reject)=>{
      signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true})
      started()
    })})
    const run=host.start({grant:f.sign(f.grant({harness:'claude-code'})),query:'Fixture approval',approvals:f.approvals,emit:()=>{}})
    await ready
    await run.cancel()
    expect(f.journal.state(run.runId)).toBe('cancelled')
    expect(f.launch).not.toHaveBeenCalled()
  })
  it('streams one Hub run identity, commits after process exit, and resumes the same native thread', async () => {
    const f = fixture(), first = f.start()
    await f.approve()
    expect(await first.run.result).toMatchObject({ outputText: 'accepted once' })
    expect(f.journal.state('run')).toBe('completed')
    expect(first.events.filter(event => event.type === 'run.completed')).toHaveLength(1)
    expect(first.events.every(event => event.runId === 'run')).toBe(true)
    expect(f.processes[0].exitCode).toBe(0)
    const second = f.start(f.grant({ runId: 'run2' }))
    await f.approve(); await second.run.result
    expect(f.methods.filter(method => method === 'thread/start')).toHaveLength(1)
    expect(f.methods.filter(method => method === 'thread/resume')).toHaveLength(1)
  })
  it('refuses a revoked grant immediately before the turn without reporting an unstarted prompt as unknown',async()=>{
    const f=fixture()
    const host=f.makeHost({
      checkIntervalMs:10000,
      binding:async()=>({...f.binding,enabled:!f.methods.includes('thread/start')}),
    })
    const task=f.start(f.grant(),host)
    expect((await task.run.result).error).toBeDefined()
    expect(f.methods).toContain('thread/start')
    expect(f.methods).not.toContain('turn/start')
    expect(f.journal.state('run')).toBe('failed')
    expect(f.processes[0].exitCode).toBe(0)
  })
  it('keeps failed stops quarantined across handoff retries without affecting another key',async()=>{
    const f=fixture(),close=vi.fn(async()=>{throw Error('stop failed')})
    f.binding.harness='claude-code'
    const host=new NativeCodexHost({...f.options,idleMs:30000,claude:async({resident,saveSession})=>{
      resident!.worker={id:'fixture',run:async()=>'',exited:new Promise(()=>{}),close}
      saveSession({type:'claude-code',id:'fixture'})
      return 'done'
    }})
    const grant=f.grant({harness:'claude-code'})
    const run=host.start({grant:f.sign(grant),query:'Fixture approval',approvals:f.approvals,emit:()=>{}})
    expect((await run.result).outputText).toBe('done')
    const key=f.journal.sessionKey(grant,f.workspace)
    expect(await host.releaseForHandoff(key)).toBe(false)
    expect(await host.releaseForHandoff(key)).toBe(false)
    expect(close).toHaveBeenCalledTimes(1)
    expect(await host.releaseForHandoff('unrelated')).toBe(true)
    await expect(host.close()).rejects.toThrow('stop failed')
  })
  it('explains a Claude activity conflict before dispatch without requiring task review',async()=>{
    const f=fixture()
    f.binding.harness='claude-code'
    const host=f.makeHost({claude:async()=>{throw new NativeToolError('claude-code','busy')}})
    const run=host.start({grant:f.sign(f.grant({harness:'claude-code'})),query:'Fixture approval',approvals:f.approvals,emit:()=>{}})
    expect((await run.result).error).toBe('native-tool/claude-code/busy')
    expect(f.journal.state('run')).toBe('failed')
  })
  it('reports only the Claude failure category and keeps uncertain writes under review',async()=>{
    for(const write of [false,true]){
      const f=fixture()
      f.binding.harness='claude-code'
      const host=f.makeHost({claude:async input=>{
        if(write)input.writing()
        throw new NativeToolError('claude-code','disconnected','sensitive cli details')
      }})
      const run=host.start({grant:f.sign(f.grant({harness:'claude-code'})),query:'Fixture approval',approvals:f.approvals,emit:()=>{}})
      expect((await run.result).error).toBe('native-tool/claude-code/disconnected')
      expect(f.journal.state('run')).toBe(write?'unknown':'failed')
    }
  })
  it('reconnects only a confirmed legacy Codex reference for the same owner, chat and folder',()=>{
    const f=fixture(),old=f.grant({credentialGeneration:41})
    const {sessionKey}=f.journal.claim(old,f.workspace)
    f.journal.saveSession(old,sessionKey,{type:'codex',id:'original'})
    const {runId,issuedAt,expiresAt,requestDigest,nodeEpoch,...scope}=f.grant({credentialGeneration:42})
    const candidate=()=>f.journal.reconnectCandidate(scope,f.workspace,[42])
    expect(candidate()?.commit()).toBe(false)
    f.journal.finish(old.runId,'unknown')
    expect(candidate()?.commit()).toBe(false)
    f.journal.releaseReviewed(old.runId)
    for(const change of [{ownerUserId:2},{organizationId:'elsewhere'},{agentId:'another'},{systemSessionId:'other'},{workspaceRef:'other'}]){
      expect(f.journal.reconnectCandidate({...scope,...change},f.workspace,[42])).toBeUndefined()
    }
    expect(f.journal.reconnectCandidate(scope,join(f.workspace,'other'),[42])).toBeUndefined()
    expect(f.journal.reconnectCandidate(scope,f.workspace,[41,42])).toBeUndefined()
    expect(f.journal.reconnectCandidate(scope,f.workspace,[])).toBeUndefined()
    const pending=candidate()!
    expect(pending.id).toBe('original')
    expect(f.journal.matchesConversation(scope,f.workspace)).toBe(false)
    expect(pending.commit()).toBe(true)
    expect(pending.commit()).toBe(false)
    expect(f.journal.handoff(scope,f.workspace)?.ref.id).toBe('original')
    expect(f.journal.state(old.runId)).toBe('cancelled')
    expect(candidate()).toBeUndefined()
  })
  it('only hands off the exact saved scope and reloads the native thread after releasing its worker',async()=>{
    const f=fixture(),host=f.makeHost({idleMs:30000})
    const grant=f.grant()
    const {runId,issuedAt,expiresAt,requestDigest,nodeEpoch,...scope}=grant
    expect(f.journal.matchesConversation(scope,f.workspace)).toBe(true)
    expect(f.journal.handoff(scope,f.workspace)).toBeUndefined()
    const first=f.start(grant,host)
    await f.approve()
    expect((await first.run.result).error).toBeUndefined()
    expect(f.journal.matchesConversation(scope,f.workspace)).toBe(true)
    expect(f.journal.matchesConversation({...scope,credentialGeneration:scope.credentialGeneration+1},f.workspace)).toBe(false)
    const saved=f.journal.handoff(scope,f.workspace)!
    expect(saved.ref.type).toBe('codex')
    expect(saved.key).toBe(f.journal.sessionKey(grant,f.workspace))
    for(const change of [{agentId:'other'},{systemSessionId:'other'},{credentialGeneration:2},{connectionId:'other'},
      {nodeId:'other'},{workspaceRef:'other'},{harness:'claude-code' as const},{bindingRevision:2}]){
      expect(f.journal.handoff({...scope,...change},f.workspace)).toBeUndefined()
    }
    expect(f.journal.handoff(scope,f.root)).toBeUndefined()
    expect(await host.releaseForHandoff(saved.key)).toBe(true)
    expect(f.processes[0].exitCode).toBe(0)
    const next=f.start(f.grant({runId:'after-cli'}),host)
    await f.approve()
    expect((await next.run.result).error).toBeUndefined()
    expect(f.launch).toHaveBeenCalledTimes(2)
    expect(f.methods.filter(m=>m==='thread/resume')).toHaveLength(1)
  })
  it('keeps one Codex process across turns of a chat that continues an imported thread',async()=>{
    const f=fixture(),host=f.makeHost({idleMs:30000})
    f.binding.history={id:'fixture-thread',mode:'resume',credentialGeneration:1}
    const first=f.start(f.grant(),host);await f.approve()
    expect((await first.run.result).error).toBeUndefined()
    f.advance(1000)
    const next=f.start(f.grant({runId:'next'}),host);await f.approve()
    expect((await next.run.result).error).toBeUndefined()
    expect(f.journal.state('next')).toBe('completed')
    expect(f.launch).toHaveBeenCalledTimes(1)
    expect(f.methods.filter(m=>m==='thread/resume')).toHaveLength(1)
    // Handing the chat back to its original client releases the process.
    expect(await host.releaseForHandoff(f.journal.sessionKey(f.grant({runId:'later'}),f.workspace))).toBe(true)
    await vi.waitFor(()=>expect(f.processes[0].exitCode).toBe(0),{timeout:4000})
    // The next turn comes from what is on disk, in a new process.
    const last=f.start(f.grant({runId:'last'}),host);await f.approve()
    expect((await last.run.result).error).toBeUndefined()
    expect(f.launch).toHaveBeenCalledTimes(2)
    expect(f.methods.filter(m=>m==='thread/resume')).toHaveLength(2)
  })
  it('keeps one Codex process across two signed turns with separate approval services',async()=>{
    const f=fixture(),host=f.makeHost({idleMs:30000})
    const first=f.start(f.grant(),host)
    await f.approve()
    await expect(first.run.result).resolves.toMatchObject({outputText:'accepted once'})
    expect(f.processes[0].exitCode).toBeNull()
    const next=new ExecutorApprovalBridge(()=>undefined)
    const run=host.start({grant:f.sign(f.grant({runId:'next'})),query:'Fixture approval',approvals:next,emit:()=>{}})
    await vi.waitFor(async()=>expect(await next.getPendingRequests('session')).toHaveLength(1),{timeout:4000})
    expect(await f.approvals.getPendingRequests('session')).toHaveLength(0)
    const request=(await next.getPendingRequests('session'))[0]
    next.decide(request.id,request.actionDigest!,'approved')
    await expect(run.result).resolves.toMatchObject({outputText:'accepted once'})
    expect(f.launch).toHaveBeenCalledTimes(1)
    expect(f.methods.filter(m=>m==='turn/start')).toHaveLength(2)
    expect(f.methods).not.toContain('thread/resume')
    await host.close()
    expect(f.processes[0].exitCode).toBe(0)
    next.revoke()
  })
  it.each(['workspaceGrantId','launchEnvironment'] as const)('restarts after %s changes without losing the thread',async field=>{
    const f=fixture(),host=f.makeHost({idleMs:30000})
    const first=f.start(f.grant(),host)
    await f.approve();await first.run.result
    f.binding[field]='changed'
    const second=f.start(f.grant({runId:'second'}),host)
    await f.approve();expect((await second.run.result).error).toBeUndefined()
    expect(f.processes[0].exitCode).toBe(0)
    expect(f.launch).toHaveBeenCalledTimes(2)
    expect(f.methods).toContain('thread/resume')
  })
  it('reaps an idle worker and resumes from the saved thread',async()=>{
    const f=fixture(),host=f.makeHost({idleMs:60})
    const first=f.start(f.grant(),host)
    await f.approve();await first.run.result
    await vi.waitFor(()=>expect(f.processes[0].exitCode).toBe(0),{timeout:4000})
    const second=f.start(f.grant({runId:'second'}),host)
    await f.approve();await second.run.result
    expect(f.launch).toHaveBeenCalledTimes(2)
    expect(f.methods).toContain('thread/resume')
  })
  it('compacts the signed existing thread on device without dispatching another prompt',async()=>{
    const f=fixture()
    const compact=(id:string)=>f.host.start({grant:f.sign(f.grant({runId:'native-compact-'+id,requestDigest:nativeRuntimeRequestDigest('/compact')})),query:'/compact',emit:()=>{}})
    expect((await compact('before').result).error).toBeDefined()
    expect(f.launch).not.toHaveBeenCalled()
    const first=f.start();await f.approve();await first.run.result
    expect((await compact('after').result).error).toBeUndefined()
    expect(f.methods.filter(method=>method==='turn/start')).toHaveLength(1)
    expect(f.methods).toContain('thread/resume');expect(f.methods).toContain('thread/compact/start')
    expect(f.journal.state('native-compact-after')).toBe('completed')
  })
  it('rejects wrong owner, epoch, signature and prompt before reading local state or spawning', () => {
    const f = fixture()
    for (const changes of [{ ownerUserId: 2 }, { nodeEpoch: 'other' }, { nodeId: 'other' }, { organizationId: 'other' }, { requestDigest: nativeRuntimeRequestDigest('other') }]) expect(() => f.start(f.grant(changes))).toThrow()
    expect(() => f.host.start({ grant: { ...f.sign(), signature: 'bad' }, query: 'Fixture approval', emit: () => undefined })).toThrow()
    expect(f.launch).not.toHaveBeenCalled()
  })
  it.each([
    { enabled: false }, { bindingRevision: 2 }, { credentialGeneration: 2 }, { binaryDigest: 'c'.repeat(64) },
    { runtimeVersion: '0.1.0' }, { permissionProfileDigest: 'c'.repeat(64) }, { instructions: 'changed' },
    { nativeModelId: 'changed' }, { permissionMode: 'read-only' as const }, { workspaceRef: 'other' },
  ])('refuses changed device state before launch: %j', async changes => {
    const f = fixture(); Object.assign(f.binding, changes)
    expect((await f.start().run.result).error).toBeDefined()
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.journal.state('run')).toBe('failed')
  })
  it('records a Claude preflight rejection without locking the folder or replaying the original request',async()=>{
    const f=fixture()
    f.binding.harness='claude-code'
    const claude=vi.fn<NonNullable<NativeCodexHostOptions['claude']>>(async input=>{input.writing();return 'ok'})
    const binding=vi.fn(f.options.binding).mockRejectedValueOnce(new Error('private path to redact'))
    const host=f.makeHost({binding,claude})
    const start=(runId:string)=>host.start({grant:f.sign(f.grant({runId,harness:'claude-code'})),query:'Fixture approval',approvals:f.options.approvals,emit:()=>{}})
    expect((await start('first').result).error).toBe('Native preflight failed: access')
    expect(binding).toHaveBeenCalledTimes(1)
    expect(f.journal.state('first')).toBe('failed')
    expect((await start('first').result).error).toBeDefined()
    expect(claude).not.toHaveBeenCalled()
    expect((await start('second').result).outputText).toBe('ok')
    expect(claude).toHaveBeenCalledTimes(1)
    expect(f.journal.state('second')).toBe('completed')
  })
  it('revalidates a transient busy resource once, with no competing watchdog or duplicate launch',async()=>{
    const f=fixture()
    const binding=vi.fn(f.options.binding).mockRejectedValueOnce(Object.assign(new Error('busy'),{code:'EBUSY'}))
    const host=f.makeHost({binding,checkIntervalMs:10})
    const first=f.start(f.grant(),host)
    await f.approve()
    expect((await first.run.result).error).toBeUndefined()
    expect(f.launch).toHaveBeenCalledTimes(1)
    expect(f.methods.filter(m=>m==='turn/start')).toHaveLength(1)
  })
  it('finishes the turn but does not keep the worker when its launch inputs change during the run',async()=>{
    const f=fixture()
    let stale=false,noticed=0
    const binding=vi.fn<NativeCodexHostOptions['binding']>(async (...args)=>{if(stale)noticed++;return {...await f.options.binding(...args),...(stale?{stale:true as const}:{})}})
    const host=f.makeHost({binding,idleMs:30000})
    const task=f.start(f.grant(),host)
    await vi.waitFor(async()=>expect(await f.approvals.getPendingRequests('session')).toHaveLength(1),{timeout:4000})
    // Codex's configuration or binary changes on disk while the turn runs, and the
    // watchdog has seen it before the turn ends.
    stale=true
    await vi.waitFor(()=>expect(noticed).toBeGreaterThanOrEqual(2),{timeout:4000})
    await f.approve()
    expect((await task.run.result).error).toBeUndefined()
    expect(f.journal.state('run')).toBe('completed')
    // The turn ran on what it was launched with. The process serves no further turn.
    expect(host.holdsCodexWriter('fixture-thread')).toBe(false)
    await vi.waitFor(()=>expect(f.processes[0].exitCode).toBe(0),{timeout:4000})
  })
  it('does not turn a busy moment at approval time into a refusal',async()=>{
    const f=fixture()
    let armed=false
    const binding=vi.fn<NativeCodexHostOptions['binding']>(async (...args) => {
      if(armed){armed=false;throw Object.assign(new Error('resource busy'),{code:'EBUSY'})}
      return f.options.binding(...args)
    })
    const task=f.start(f.grant(),f.makeHost({binding}))
    await vi.waitFor(async()=>expect(await f.approvals.getPendingRequests('session')).toHaveLength(1),{timeout:4000})
    // The next check is the one that authorizes the owner's decision.
    armed=true
    await f.approve()
    const result=await task.run.result
    expect(result.error).toBeUndefined()
    expect(result.outputText).toBe('accepted once')
  })
  it('does not retry a changed grant or let the watcher race an unfinished first check',async()=>{
    const f=fixture()
    const binding=vi.fn(async()=>{await new Promise(resolve=>setTimeout(resolve,60));return {...f.binding,credentialGeneration:2}})
    const host=f.makeHost({binding,checkIntervalMs:5})
    expect((await f.start(f.grant(),host).run.result).error).toBe('Native preflight failed: account')
    expect(binding).toHaveBeenCalledTimes(1)
    expect(f.journal.state('run')).toBe('failed')
    expect(f.launch).not.toHaveBeenCalled()
  })
  describe.each(Object.keys(nativeToolNames) as NativeToolKind[])('%s recovery',harness=>{
    it('restores the same chat after a device restart and refuses duplicate delivery',async()=>{
      const f=fixture()
      f.binding.harness=harness
      const claude=vi.fn<NonNullable<NativeCodexHostOptions['claude']>>(async({previous,saveSession})=>{
        saveSession(previous??{type:'claude-code',id:'fixture'})
        return 'ok'
      })
      const start=(host:NativeCodexHost,runId:string,nodeEpoch:string)=>host.start({
        grant:f.sign(f.grant({harness,runId,nodeEpoch})),query:'Fixture approval',approvals:f.approvals,emit:()=>{},
      })
      const original=f.makeHost({claude})
      const first=start(original,'first','epoch')
      if(harness==='codex')await f.approve()
      expect((await first.result).error).toBeUndefined()
      await original.close()
      const reopened=new DatabaseSync(join(f.root,'journal.sqlite'))
      try{
        const journal=new NativeCodexJournal(reopened)
        journal.recoverStoppedProcesses()
        const restarted=f.makeHost({claude,journal,identity:{...f.options.identity,nodeEpoch:'new-epoch'}})
        expect((await start(restarted,'first','new-epoch').result).error).toBeDefined()
        const next=start(restarted,'next','new-epoch')
        if(harness==='codex')await f.approve()
        expect((await next.result).error).toBeUndefined()
        expect(journal.state('next')).toBe('completed')
        if(harness==='codex'){
          expect(f.methods.filter(method=>method==='thread/resume')).toHaveLength(1)
          expect(f.methods.filter(method=>method==='turn/start')).toHaveLength(2)
          expect(claude).not.toHaveBeenCalled()
        }else{
          expect(claude.mock.calls.map(([job])=>job.previous?.id)).toEqual([undefined,'fixture'])
          expect(f.launch).not.toHaveBeenCalled()
        }
        await restarted.close()
      }finally{reopened.close()}
    })
    it('keeps interrupted work under review across reconnect and never replays it',async()=>{
      const f=fixture()
      const grant=f.grant({harness})
      f.journal.claim(grant,f.workspace)
      f.journal.recoverStoppedProcesses()
      expect(f.journal.state('run')).toBe('unknown')
      expect(()=>f.journal.claim({...grant,runId:'next',nodeEpoch:'new-epoch'},f.workspace)).toThrow('review')
      await f.host.close()
      expect(()=>f.start(grant)).toThrow('closed')
    })
    it('redacts failed connection checks and never starts a worker after account changes',async()=>{
      const f=fixture()
      f.binding.harness=harness
      const claude=vi.fn(async()=> 'unexpected')
      const binding=vi.fn(f.options.binding).mockRejectedValueOnce(new NativeToolError(harness,'changed','private cli output'))
      const host=f.makeHost({claude,binding})
      const {run,events}=f.start(f.grant({harness}),host)
      expect((await run.result).error).toBe('native-tool/'+harness+'/changed')
      expect(JSON.stringify(events)).not.toContain('private cli output')
      expect(f.journal.state('run')).toBe('failed')
      expect(binding).toHaveBeenCalledTimes(1)
      expect(claude).not.toHaveBeenCalled()
      expect(f.launch).not.toHaveBeenCalled()
    })
  })
  it('keeps separate CLI histories when switching folders and resumes the original on return',async()=>{
    const f=fixture()
    const first=f.start();await f.approve();await first.run.result
    const original={...f.binding}
    f.binding.workspace=f.root
    f.binding.workspaceRef='another'
    const second=f.start(f.grant({runId:'other',workspaceRef:'another'}));await f.approve();await second.run.result
    Object.assign(f.binding,original)
    const back=f.start(f.grant({runId:'back'}));await f.approve();await back.run.result
    expect(f.methods.filter(m=>m==='thread/start')).toHaveLength(2)
    expect(f.methods.filter(m=>m==='thread/resume')).toHaveLength(1)
  })
  it('only promotes a legacy reference after an exact match of the old signed scope',()=>{
    const f=fixture()
    const {runId,issuedAt,expiresAt,requestDigest,nodeEpoch,...scope}=f.grant()
    const hash=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex')
    const key=hash({scope,workspace:f.workspace})
    const conversation=hash([scope.organizationId,scope.ownerUserId,scope.agentId,scope.systemSessionId,scope.workspaceRef])
    f.db.prepare('INSERT INTO native_codex_sessions VALUES (?,?,?)').run(key,conversation,JSON.stringify({type:'codex',id:'legacy'}))
    const update={...scope,nativeModelId:'another'}
    expect(f.journal.handoff(update,f.workspace)).toBeUndefined()
    expect(f.journal.handoff({...scope,credentialGeneration:2},f.workspace)).toBeUndefined()
    expect(f.journal.handoff(scope,f.workspace)?.ref.id).toBe('legacy')
    expect(f.journal.handoff(update,f.workspace)?.ref.id).toBe('legacy')
    expect(f.journal.handoff({...scope,credentialGeneration:2},f.workspace)).toBeUndefined()
  })
  it('reuses the background worker for an acknowledged remote follow-up, then releases it for terminal handoff',async()=>{
    const f=fixture(),onDiagnostic=vi.fn(),host=f.makeHost({idleMs:300000,onDiagnostic})
    host.setForeground(false)
    for(const runId of ['first','followup']){
      if(runId==='followup')f.advance(123_000)
      const job=f.start(f.grant({runId}),host,()=>true)
      await f.approve()
      expect((await job.run.result).error).toBeUndefined()
      expect(host.holdsCodexWriter('fixture-thread')).toBe(true)
    }
    expect(f.launch).toHaveBeenCalledTimes(1)
    expect(f.methods.filter(m=>m==='turn/start')).toHaveLength(2)
    expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({type:'outcome',runId:'first',reused:false,beforeDispatchMs:0}))
    expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({type:'outcome',runId:'followup',reused:true,beforeDispatchMs:0}))
    expect(await host.releaseForHandoff(f.journal.sessionKey(f.grant(),f.workspace))).toBe(true)
    expect(f.processes[0].exitCode).toBe(0)
  })
  it('never revives an expired remote process after sleep or focus changes',async()=>{
    const f=fixture(),host=f.makeHost({idleMs:300000})
    for(const runId of ['first','after-sleep']){
      const job=f.start(f.grant({runId}),host,()=>true)
      await f.approve()
      expect((await job.run.result).error).toBeUndefined()
      if(runId==='first'){
        f.advance(290_000)
        host.setForeground(false)
        host.setForeground(true)
        host.setForeground(false)
        f.advance(10_000)
      }
    }
    expect(f.launch).toHaveBeenCalledTimes(2)
    expect(f.processes[0].exitCode).toBe(0)
    expect(f.methods).toContain('thread/resume')
  })
  it('bounds the remote grace period even if the window loses focus after completion',async()=>{
    const f=fixture(),host=f.makeHost({idleMs:400})
    const job=f.start(f.grant(),host,()=>true)
    await f.approve()
    expect((await job.run.result).error).toBeUndefined()
    host.setForeground(false)
    expect(host.holdsCodexWriter('fixture-thread')).toBe(true)
    await vi.waitFor(()=>expect(f.processes[0].exitCode).toBe(0),{timeout:4000})
  })
  it('does not keep an imported writer in the background even after a remote send',async()=>{
    const f=fixture(),host=f.makeHost({idleMs:300000})
    f.binding.history={id:'fixture-thread',mode:'resume',credentialGeneration:1}
    host.setForeground(false)
    const job=f.start(f.grant(),host,()=>true)
    await f.approve()
    expect((await job.run.result).error).toBeUndefined()
    expect(f.processes[0].exitCode).toBe(0)
  })
  it('keeps an active task alive on blur and releases the writer as soon as the task ends',async()=>{
    const f=fixture(),host=f.makeHost({idleMs:300000})
    const job=f.start(f.grant(),host)
    await vi.waitFor(async()=>expect(await f.approvals.getPendingRequests('session')).toHaveLength(1),{timeout:4000})
    host.setForeground(false)
    await f.approve()
    expect((await job.run.result).error).toBeUndefined()
    expect(f.journal.state('run')).toBe('completed')
    expect(f.processes[0].exitCode).toBe(0)
  })
  it('reloads the same saved thread with a fresh worker after an upgrade or model change',async()=>{
    const f=fixture(),host=f.makeHost({idleMs:30000})
    const initial=f.start(f.grant(),host);await f.approve();await initial.run.result
    expect(host.holdsCodexWriter('fixture-thread')).toBe(true)
    expect(host.holdsCodexWriter('different-thread')).toBe(false)
    const changes={nativeModelId:'new-model',runtimeVersion:'0.164.0',binaryDigest:'d'.repeat(64),permissionProfileDigest:'e'.repeat(64)}
    Object.assign(f.binding,changes)
    const next=f.start(f.grant({...changes,runId:'upgraded'}),host);await f.approve()
    expect((await next.run.result).error).toBeUndefined()
    expect(f.launch).toHaveBeenCalledTimes(2)
    expect(f.methods.filter(m=>m==='thread/start')).toHaveLength(1)
    expect(f.methods.filter(m=>m==='thread/resume')).toHaveLength(1)
    host.setForeground(false)
    await vi.waitFor(()=>expect(f.processes[1].exitCode).toBe(0),{timeout:4000})
  })
  it('never creates a replacement native thread when a conversation scope changes', async () => {
    const f = fixture(), first = f.start(); await f.approve(); await first.run.result
    f.binding.credentialGeneration = 2
    expect((await f.start(f.grant({ runId: 'next', credentialGeneration:2 })).run.result).error).toBe('Native preflight failed: conversation')
    expect(f.journal.state('next')).toBe('failed')
    expect(f.launch).toHaveBeenCalledTimes(1)
  })
  it('kills active work on revocation, clears approval and keeps uncertain outcomes locked', async () => {
    const f = fixture(), first = f.start()
    await vi.waitFor(async () => expect(await f.approvals.getPendingRequests('session')).toHaveLength(1), { timeout: 4000 })
    f.binding.enabled = false
    expect((await first.run.result).error).toContain('review')
    expect(await f.approvals.getPendingRequests('session')).toEqual([])
    expect(f.journal.state('run')).toBe('unknown')
    f.binding.enabled = true
    expect((await f.start(f.grant({ runId: 'next' })).run.result).error).toBeDefined()
    expect(f.launch).toHaveBeenCalledTimes(1)
    expect(first.events.filter(event => event.type === 'run.completed')).toHaveLength(0)
  })
  it('renews unchanged live authority and refuses scope widening or reviving an expired lease', async () => {
    const f = fixture(), task = f.start()
    await vi.waitFor(async () => expect(await f.approvals.getPendingRequests('session')).toHaveLength(1), { timeout: 4000 })
    f.advance(20_000)
    expect(() => task.run.renew(f.sign(f.grant({ nativeModelId: 'other' })))).toThrow('scope')
    task.run.renew(f.sign())
    f.advance(46_000)
    expect(() => task.run.renew(f.sign())).toThrow('lease')
    expect((await task.run.result).error).toBeDefined()
    expect(f.journal.state('run')).toBe('unknown')
  })
  it('starts and renews with a lease the Hub issued ahead of this clock, and still ends it at its own expiry', async () => {
    // The Hub signed every lease at its own "now". Only this computer's clock is behind.
    const f = fixture(), clock = Date.parse(f.grant().issuedAt)
    const lease = (ms: number) => ({ issuedAt: new Date(clock + ms).toISOString(), expiresAt: new Date(clock + ms + 45_000).toISOString() })
    const task = f.start(f.grant(lease(9_400)))
    await vi.waitFor(async () => expect(await f.approvals.getPendingRequests('session')).toHaveLength(1), { timeout: 4000 })
    task.run.renew(f.sign(f.grant(lease(10_000))))
    f.advance(20_000)
    task.run.renew(f.sign(f.grant(lease(29_400))))
    // At the issuer's deadline the unadjusted local clock still has 9.4s left.
    f.advance(45_000)
    expect(() => task.run.renew(f.sign(f.grant(lease(74_400))))).toThrow('lease')
    expect((await task.run.result).error).toBeDefined()
    expect(f.journal.state('run')).toBe('unknown')
    // Further ahead than a clock difference explains is still refused before anything starts.
    const now = Date.parse(f.grant().issuedAt)
    expect(() => f.start(f.grant({ runId: 'far', issuedAt: new Date(now + 60_001).toISOString(), expiresAt: new Date(now + 105_001).toISOString() }))).toThrow('lease')
  })
  it('aborts at the signed duration even if the wall clock is slow and a binding check is pending',async()=>{
    const f=fixture(),clock=Date.parse(f.grant().issuedAt)
    let aborted=false
    const host=f.makeHost({binding:async(_grant,signal)=>new Promise<never>((_,reject)=>{
      signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason)},{once:true})
    })})
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']})
    try{
      const pollStarted=performance.now()
      await vi.advanceTimersByTimeAsync(44_000)
      const grant=f.sign(f.grant({issuedAt:new Date(clock+59_000).toISOString(),expiresAt:new Date(clock+104_000).toISOString()}))
      const task=host.start({grant,pollStarted,query:'Fixture approval',emit:()=>{}})
      await vi.advanceTimersByTimeAsync(999)
      expect(aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(aborted).toBe(true)
      expect((await task.result).error).toBeDefined()
      expect(f.launch).not.toHaveBeenCalled()
    }finally{vi.useRealTimers()}
  })
  it('validates startup and control deadlines independently',()=>{
    const f=fixture()
    expect(()=>f.makeHost({controlTimeoutMs:500,startupTimeoutMs:30000})).not.toThrow()
    for(const startupTimeoutMs of [0,60001,NaN])expect(()=>f.makeHost({startupTimeoutMs})).toThrow('startup deadline')
    expect(()=>f.makeHost({controlTimeoutMs:30000})).toThrow('host deadline')
  })
  it('holds an uncertain launch claim and stops a process that appears after timeout', async () => {
    const f = fixture()
    let finish!: (value: Awaited<ReturnType<NativeCodexHostOptions['launch']>>) => void
    const launch = vi.fn<NativeCodexHostOptions['launch']>(() => new Promise(resolve => { finish = resolve }))
    const host = f.makeHost({ launch, startupTimeoutMs: 500 })
    const task = f.start(f.grant(), host)
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce(), { timeout: 2000 })
    expect((await task.run.result).error).toBeDefined()
    expect(f.journal.state('run')).toBe('unknown')
    const stop = vi.fn(async () => undefined)
    finish({ stdin: new PassThrough(), stdout: new PassThrough(), exited: Promise.resolve(), stop })
    await vi.waitFor(() => expect(stop).toHaveBeenCalled())
  })
  it('never publishes completion when the process boundary cannot confirm termination', async () => {
    const f = fixture()
    const host = f.makeHost({ launch: async (...args) => {
      const child = await f.launch(...args)
      return { ...child, stop: async () => { await child.stop(); throw new Error('Termination unconfirmed') } }
    } })
    const task = f.start(f.grant(), host)
    await f.approve()
    expect((await task.run.result).error).toContain('review')
    expect(f.journal.state('run')).toBe('unknown')
    expect(task.events.filter(event => event.type === 'run.completed')).toHaveLength(0)
    expect(task.events.filter(event => event.type === 'run.failed')).toHaveLength(1)
  })
  // Codex reports a tool's own failure on that item. The turn's status is the outcome.
  for (const mode of ['tool-error', 'tool-pending'])
    it(`keeps a completed turn completed (${mode})`, async () => {
      const f = fixture([mode]), task = f.start()
      expect((await task.run.result).error).toBeUndefined()
      expect((await task.run.result).outputText).toBe('finished anyway')
      expect(f.journal.state('run')).toBe('completed')
      expect(task.events.filter(event => event.type === 'run.completed')).toHaveLength(1)
      // The reader still sees what the tool reported; it is not an uncertain outcome.
      expect(task.events.find(event => event.type === 'tool_result')).toMatchObject({ isError: true })
      expect(() => f.journal.claim(f.grant({ runId: 'next' }), f.workspace)).not.toThrow()
    })
  it('rides out transient local contention during a run instead of stopping it', async () => {
    const f = fixture()
    let contention = false, rejected = 0
    const binding = vi.fn<NativeCodexHostOptions['binding']>(async (...args) => {
      if (contention) {
        rejected++
        throw rejected % 2 ? Object.assign(new Error('resource busy'), { code: 'EBUSY' }) : new NativeHostTimeout()
      }
      return f.options.binding(...args)
    })
    const task = f.start(f.grant(), f.makeHost({ binding, checkGraceMs: 4000 }))
    await vi.waitFor(async () => expect(await f.approvals.getPendingRequests('session')).toHaveLength(1), { timeout: 4000 })
    contention = true
    await vi.waitFor(() => expect(rejected).toBeGreaterThanOrEqual(4), { timeout: 4000 })
    contention = false
    expect(await f.approvals.getPendingRequests('session')).toHaveLength(1)
    await f.approve()
    expect((await task.run.result).error).toBeUndefined()
    expect(f.journal.state('run')).toBe('completed')
  })
  it('still stops with review when local contention outlasts the grace', async () => {
    const f = fixture()
    let contention = false, rejected = 0
    const binding = vi.fn<NativeCodexHostOptions['binding']>(async (...args) => {
      if (contention) { rejected++; throw Object.assign(new Error('resource busy'), { code: 'EBUSY' }) }
      return f.options.binding(...args)
    })
    const task = f.start(f.grant(), f.makeHost({ binding, checkGraceMs: 100 }))
    await vi.waitFor(async () => expect(await f.approvals.getPendingRequests('session')).toHaveLength(1), { timeout: 4000 })
    contention = true
    // The grace runs from the first failure of a row, not from an earlier successful check.
    await vi.waitFor(() => expect(rejected).toBeGreaterThanOrEqual(1), { timeout: 4000 })
    f.advance(150)
    await vi.waitFor(() => expect(rejected).toBeGreaterThanOrEqual(2), { timeout: 4000 })
    expect((await task.run.result).error).toBe('Native review required: check-failed')
    expect(f.journal.state('run')).toBe('unknown')
    expect(await f.approvals.getPendingRequests('session')).toEqual([])
  })
  it('validates the watchdog grace like the other deadlines', () => {
    const f = fixture()
    expect(() => f.makeHost({ checkGraceMs: 0 })).not.toThrow()
    for (const checkGraceMs of [-1, 60001, NaN, 1.5]) expect(() => f.makeHost({ checkGraceMs })).toThrow('grace')
  })
  // The first command of a new Codex process pays for the platform's sandbox set-up
  // before it can run. SynBeat starts a no-op command under the same sandbox as soon as
  // a turn is authorized, so that set-up overlaps the model's first response.
  it('keeps an approval alive past the RPC deadline without starting a background command', async () => {
    const f = fixture()
    f.binding.permissionProfileId = 'synbeat_native'
    // A command that waits for Windows setup must not share a deadline with the chat.
    // The fixture leaves unsolicited command/exec calls unanswered.
    const host = f.makeHost({ startupTimeoutMs: 2000, idleMs: 30000 })
    const launch = (runId: string) => f.start(f.grant({ runId, permissionProfileId: 'synbeat_native' }), host)
    const first = launch('first')
    await vi.waitFor(async () => expect(await f.approvals.getPendingRequests('session')).toHaveLength(1), { timeout: 4000 })
    const [pending] = await f.approvals.getPendingRequests('session')
    await new Promise(resolve => setTimeout(resolve, 2100))
    expect((await f.approvals.getPendingRequests('session')).map(item => item.id)).toEqual([pending.id])
    expect(f.approvals.decide(pending.id, pending.actionDigest!, 'approved')).toBe(true)
    expect(await first.run.result).toMatchObject({ outputText: 'accepted once' })
    f.advance(1000)
    const next = launch('next')
    await f.approve()
    expect(await next.run.result).toMatchObject({ outputText: 'accepted once' })
    expect(f.methods).not.toContain('command/exec')
    expect(f.methods.filter(m => m === 'turn/start')).toHaveLength(2)
    expect(f.launch).toHaveBeenCalledOnce()
  })
  // Inside its sandbox a turn keeps network access off and writes inside the folder and
  // its temporary directory. A tool that needs more asks the owner of the device. One
  // approval covers one run and is not remembered. Where SynBeat did not define the
  // sandbox, nothing may exceed it: the owner would have no way to see what a profile allows.
  describe('approval of what exceeds the sandbox', () => {
    const inline=(f:ReturnType<typeof fixture>)=>{f.binding.permissionProfileId='synbeat_native'}
    const launch=(f:ReturnType<typeof fixture>,host:NativeCodexHost)=>f.start(f.grant({permissionProfileId:'synbeat_native'}),host)
    const pendingApproval=async(f:ReturnType<typeof fixture>)=>{await vi.waitFor(async()=>expect(await f.approvals.getPendingRequests('session')).toHaveLength(1),{timeout:4000});return (await f.approvals.getPendingRequests('session'))[0]}
    it.each([['network','codex.network','Codex requests network access to registry.npmjs.org.'],['expand','codex.permissions','Codex requests write C:\\cache.']])('lets the owner decide when a command needs more (%s)',async(mode,toolName,summary)=>{
      const f=fixture([mode as string])
      inline(f)
      const task=launch(f,f.makeHost({ownerMayExpandSandbox:true}))
      const request=await pendingApproval(f)
      expect(request.toolName).toBe(toolName)
      expect(request.summary).toBe(summary)
      expect(request.toolInput).toMatchObject(mode==='network'?{networkApprovalContext:{host:'registry.npmjs.org',protocol:'https'}}:{additionalPermissions:{fileSystem:{write:['C:\\cache']}}})
      await f.approve()
      expect((await task.run.result).outputText).toBe('accepted once')
      expect(f.journal.state('run')).toBe('completed')
    })
    it.each([['network'],['expand']])('refuses without asking when SynBeat did not define the sandbox (%s)',async mode=>{
      const f=fixture([mode as string])
      // The fixture's default binding names a profile SynBeat did not define, so the option is off.
      const task=f.start(f.grant())
      expect((await task.run.result).outputText).toBe('declined')
      expect(await f.approvals.getPendingRequests('session')).toEqual([])
      // A refused tool is a known result. The turn itself completed.
      expect(f.journal.state('run')).toBe('completed')
      expect(task.events.find(event=>event.type==='tool_result')).toMatchObject({isError:true})
    })
    it('never asks for a read-only turn',async()=>{
      const f=fixture(['readOnly'])
      inline(f);f.binding.permissionMode='read-only'
      const task=f.start(f.grant({permissionProfileId:'synbeat_native',permissionMode:'read-only'}),f.makeHost({ownerMayExpandSandbox:true}))
      expect((await task.run.result).error).toBeUndefined()
      expect(await f.approvals.getPendingRequests('session')).toEqual([])
      expect(f.journal.state('run')).toBe('completed')
    })
  })
  // What a result awaiting review holds. The scope is decided by one fact: whether the
  // process tree was confirmed stopped. While it was not, the agent and the folder stay
  // held, because the work may still be running. Once it was, only the chat whose turn
  // may have changed files waits for its owner.
  describe('review scope of the native journal', () => {
    const other = (f: ReturnType<typeof fixture>, runId: string, session = 'other-session') => f.journal.claim(f.grant({ runId, systemSessionId: session }), f.workspace)
    it('holds only its own conversation once the process is confirmed stopped', () => {
      const f = fixture()
      f.journal.claim(f.grant(), f.workspace)
      f.journal.finish('run', 'unknown')
      expect(f.journal.unconfirmedStop('run')).toBe(false)
      expect(() => other(f, 'other-chat')).not.toThrow()
      // Several chats of one agent may each wait for review.
      f.journal.finish('other-chat', 'completed')
      expect(() => other(f, 'third-chat', 'third-session')).not.toThrow()
      f.journal.finish('third-chat', 'completed', true)
      // The chat whose result awaits review does not continue until its owner closes it.
      expect(() => f.journal.claim(f.grant({ runId: 'same-chat' }), f.workspace)).toThrow('review')
      f.journal.releaseReviewed('run')
      expect(() => f.journal.claim(f.grant({ runId: 'same-chat' }), f.workspace)).not.toThrow()
    })
    it('keeps holding the agent and the folder while a stop is unconfirmed', () => {
      const f = fixture()
      f.journal.claim(f.grant(), f.workspace)
      f.journal.finish('run', 'unknown', true)
      expect(f.journal.unconfirmedStop('run')).toBe(true)
      // Another chat of the same agent, another agent in the same folder, the same agent elsewhere.
      expect(() => other(f, 'other-chat')).toThrow('review')
      expect(() => f.journal.claim(f.grant({ runId: 'another-agent', agentId: 'someone-else' }), f.workspace)).toThrow('review')
      expect(() => f.journal.claim(f.grant({ runId: 'other-folder', workspaceRef: 'other' }), join(f.root, 'elsewhere'))).toThrow('review')
      // An unrelated agent in another folder is not held.
      expect(() => f.journal.claim(f.grant({ runId: 'unrelated', agentId: 'someone-else', workspaceRef: 'other' }), join(f.root, 'elsewhere'))).not.toThrow()
      f.journal.releaseReviewed('run')
      expect(f.journal.unconfirmedStop('run')).toBe(false)
      expect(() => other(f, 'after-review')).not.toThrow()
    })
    it('treats an attempt found running after a restart as unconfirmed', () => {
      const f = fixture()
      f.journal.claim(f.grant(), f.workspace)
      f.journal.recoverStoppedProcesses()
      expect(f.journal.state('run')).toBe('unknown')
      expect(f.journal.unconfirmedStop('run')).toBe(true)
      expect(() => other(f, 'other-chat')).toThrow('review')
    })
    it('keeps rows written before the distinction existed as unconfirmed', () => {
      const f = fixture()
      const root = mkdtempSync(join(tmpdir(), 'synbeat-codex-legacy-'))
      cleanup.push(async () => rmSync(root, { recursive: true, force: true }))
      const db = new DatabaseSync(join(root, 'journal.sqlite'))
      cleanup.push(async () => db.close())
      db.exec("CREATE TABLE native_codex_attempts (run_id TEXT PRIMARY KEY, boundary TEXT NOT NULL, session_key TEXT NOT NULL, agent_key TEXT NOT NULL, workspace_key TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('running','completed','cancelled','failed','unknown')));" +
        "CREATE UNIQUE INDEX native_codex_agent_busy ON native_codex_attempts(agent_key) WHERE state IN ('running','unknown');")
      const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')
      const agent = digest(['org', 1, 'agent']), workspace = digest(['org', 1, 'workspace-path'])
      db.prepare("INSERT INTO native_codex_attempts VALUES ('legacy','boundary','session',?,?,'unknown')").run(agent, workspace)
      const journal = new NativeCodexJournal(db)
      expect(journal.unconfirmedStop('legacy')).toBe(true)
      expect(() => journal.claim({ ...f.grant(), runId: 'next' } as NativeRuntimeRunGrant, 'workspace-path')).toThrow('review')
      journal.releaseReviewed('legacy')
      // The legacy index was replaced, not lost: one running attempt per agent.
      db.prepare("INSERT INTO native_codex_attempts VALUES ('running','boundary','session',?,?,'running',0)").run(agent, workspace)
      expect(() => db.prepare("INSERT INTO native_codex_attempts VALUES ('second','boundary','session',?,?,'running',0)").run(agent, workspace)).toThrow()
    })
  })
  it('serializes different Agents that target the same workspace', () => {
    const f = fixture()
    f.journal.claim(f.grant(), f.workspace)
    expect(() => f.journal.claim(f.grant({ runId: 'other-run', agentId: 'other-agent', systemSessionId: 'other-session' }), f.workspace)).toThrow('active')
  })
})
