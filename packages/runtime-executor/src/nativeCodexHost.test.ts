import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativeRuntimeRunGrant, RuntimeStreamEvent } from '@synbeat/types'
import { nativeRuntimeInstructionsDigest, nativeRuntimeRequestDigest, signNativeRuntimeRunGrant } from '@synbeat/security'
import { ExecutorApprovalBridge } from './runtime.js'
import { ClaudeSessionConflict, NativeCodexHost, type NativeCodexDeviceBinding, type NativeCodexHostOptions } from './nativeCodexHost.js'
import { NativeCodexJournal } from './nativeCodexJournal.js'

const pair = generateKeyPairSync('ed25519')
const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
function fixture() {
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
    const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/codex-native.cjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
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
  const start = (payload = grant(), target = host) => {
    const events: RuntimeStreamEvent[] = []
    const run = target.start({ grant: sign(payload), query: 'Fixture approval', emit: event => events.push(event) })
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
    const host=f.makeHost({claude:async()=>{throw new ClaudeSessionConflict(true)}})
    const run=host.start({grant:f.sign(f.grant({harness:'claude-code'})),query:'Fixture approval',approvals:f.approvals,emit:()=>{}})
    expect((await run.result).error).toBe('Claude session in use')
    expect(f.journal.state('run')).toBe('failed')
  })
  it('only hands off the exact saved scope and reloads the native thread after releasing its worker',async()=>{
    const f=fixture(),host=f.makeHost({idleMs:30000})
    const grant=f.grant()
    const {runId,issuedAt,expiresAt,requestDigest,nodeEpoch,...scope}=grant
    expect(f.journal.handoff(scope,f.workspace)).toBeUndefined()
    const first=f.start(grant,host)
    await f.approve()
    expect((await first.run.result).error).toBeUndefined()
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
  it('does not retry a changed grant or let the watcher race an unfinished first check',async()=>{
    const f=fixture()
    const binding=vi.fn(async()=>{await new Promise(resolve=>setTimeout(resolve,60));return {...f.binding,credentialGeneration:2}})
    const host=f.makeHost({binding,checkIntervalMs:5})
    expect((await f.start(f.grant(),host).run.result).error).toBe('Native preflight failed: account')
    expect(binding).toHaveBeenCalledTimes(1)
    expect(f.journal.state('run')).toBe('failed')
    expect(f.launch).not.toHaveBeenCalled()
  })
  it('persists one-time claims and refuses duplicate task replay after a completed run', async () => {
    const f = fixture(), first = f.start(); await f.approve(); await first.run.result
    await f.host.close()
    const reopened = new DatabaseSync(join(f.root, 'journal.sqlite'))
    try {
      const restarted = f.makeHost({ journal: new NativeCodexJournal(reopened) })
      expect((await f.start(f.grant(), restarted).run.result).error).toBeDefined()
      expect(f.launch).toHaveBeenCalledTimes(1)
      await restarted.close()
    } finally { reopened.close() }
  })
  it('restores a completed conversation after a new authenticated device epoch', async () => {
    const f = fixture(), first = f.start(); await f.approve(); await first.run.result; await f.host.close()
    const host = f.makeHost({ identity: { ...f.options.identity, nodeEpoch: 'new-epoch' } })
    const next = f.start(f.grant({ runId: 'next', nodeEpoch: 'new-epoch' }), host)
    await f.approve(); expect((await next.run.result).error).toBeUndefined()
    expect(f.methods).toContain('thread/resume')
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
  it('never creates a replacement native thread when a conversation scope changes', async () => {
    const f = fixture(), first = f.start(); await f.approve(); await first.run.result
    f.binding.nativeModelId = 'other-model'
    expect((await f.start(f.grant({ runId: 'next', nativeModelId: 'other-model' })).run.result).error).toBeDefined()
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
  it('blocks work after logout and records crash leftovers without automatic replay', async () => {
    const f = fixture()
    f.journal.claim(f.grant(), f.workspace)
    f.journal.recoverStoppedProcesses()
    expect(f.journal.state('run')).toBe('unknown')
    expect(() => f.journal.claim(f.grant({ runId: 'next' }), f.workspace)).toThrow('review')
    await f.host.close()
    expect(() => f.start()).toThrow('closed')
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
  it('serializes different Agents that target the same workspace', () => {
    const f = fixture()
    f.journal.claim(f.grant(), f.workspace)
    expect(() => f.journal.claim(f.grant({ runId: 'other-run', agentId: 'other-agent', systemSessionId: 'other-session' }), f.workspace)).toThrow('active')
  })
})
