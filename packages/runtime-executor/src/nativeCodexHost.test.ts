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
import { NativeCodexHost, type NativeCodexDeviceBinding, type NativeCodexHostOptions } from './nativeCodexHost.js'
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
    expect(f.journal.state('run')).toBeUndefined()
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
  it('holds an uncertain launch claim and stops a process that appears after timeout', async () => {
    const f = fixture()
    let finish!: (value: Awaited<ReturnType<NativeCodexHostOptions['launch']>>) => void
    const launch = vi.fn<NativeCodexHostOptions['launch']>(() => new Promise(resolve => { finish = resolve }))
    const host = f.makeHost({ launch, controlTimeoutMs: 500 })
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
