import { generateKeyPairSync } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExecutionNodeRegistration, NativeRuntimeRunGrant, NativeRuntimeTaskDelivery } from '@synbeat/types'
import { nativeRuntimeInstructionsDigest, nativeRuntimeRequestDigest, signNativeRuntimeRunGrant } from '@synbeat/security'
import { NativeCodexHost, NativeCodexJournal } from '../../runtime-executor/src/native-codex.js'
import { LocalRuntimeApprovals } from './localToolApprovals.js'
import { NativeTaskReceipts, type NativeTaskOutcome } from './nativeTaskReceipts.js'
import { waitForNativeDelivery, DesktopNativeTaskPeer, type NativeTaskHost } from './nativeTaskPeer.js'

const pair = generateKeyPairSync('ed25519')
const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
function fixture(options: { host?: Partial<NativeTaskHost>; timeout?: number; busy?: string[]; permissionMode?:()=> 'request'|'full' } = {}) {
  const db = new DatabaseSync(':memory:'), receipts = new NativeTaskReceipts(db)
  let now = Date.now()
  const registration: ExecutionNodeRegistration = { version: 2, nodeId: 'node', epoch: 'epoch', token: 'token', publicKey, leaseMs: 45_000,
    nativeIdentity: { organizationId: 'org', ownerUserId: 7, publicUserId: 'public-user' } }
  const grant = (changes: Partial<NativeRuntimeRunGrant> = {}): NativeRuntimeRunGrant => ({
    version: 1, kind: 'native-runtime', organizationId: 'org', ownerUserId: 7, nodeId: 'node', nodeEpoch: 'epoch',
    connectionId: 'connection', bindingRevision: 1, credentialGeneration: 1, agentId: 'agent', systemSessionId: 'session',
    runId: 'run', workspaceRef: 'workspace', permissionMode: 'workspace-write', harness: 'codex', runtimeVersion: '0.163.0',
    binaryDigest: 'a'.repeat(64), permissionProfileId: 'synbeat_project', permissionProfileDigest: 'b'.repeat(64), nativeModelId: 'fixture',
    instructionsDigest: nativeRuntimeInstructionsDigest('instructions'), requestDigest: nativeRuntimeRequestDigest('hello'),
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 45_000).toISOString(), ...changes,
  })
  const sign = (g = grant()) => signNativeRuntimeRunGrant(g, { SYNBEAT_RUN_GRANT_PRIVATE_KEY: privateKey })
  const delivery = (changes: Partial<NativeRuntimeRunGrant> = {}): NativeRuntimeTaskDelivery => {
    const g = grant(changes)
    return { task: { id: g.runId, agentId: g.agentId, sessionId: g.systemSessionId, connectionId: g.connectionId, nodeId: g.nodeId,
      workspaceRef: g.workspaceRef, state: 'running', createdAt: '2026-11-21T00:00:00.000Z', endedAt: null, requiresReview: false }, start: { query: 'hello', grant: sign(g) } }
  }
  const results = new Map<string, { resolve(value?: unknown): void; outcome?: NativeTaskOutcome }>()
  const complete = (id = 'run', outcome: NativeTaskOutcome = 'completed') => { const run = results.get(id)!; run.outcome = outcome; run.resolve({ outputText: 'must stay on device' }) }
  const renew = vi.fn(), cancel = vi.fn(async (id: string) => complete(id, 'cancelled'))
  const start = vi.fn<NativeTaskHost['start']>(input => {
    expect(receipts.get(input.grant.payload.runId)?.state).toBe('claimed')
    let resolve!: (value?: unknown) => void
    const result = new Promise(done => { resolve = done })
    results.set(input.grant.payload.runId, { resolve })
    return { runId: input.grant.payload.runId, result, renew, cancel: () => cancel(input.grant.payload.runId) }
  })
  const host: NativeTaskHost = { start, outcome: id => results.get(id)?.outcome, recoverStopped: vi.fn(async () => {}),
    close: vi.fn(async () => { for (const [id, run] of results) if (!run.outcome) complete(id, 'cancelled') }), ...options.host }
  const openHost = vi.fn(async () => host)
  const send = vi.fn(async (path: string, body: unknown) => {
    const id = decodeURIComponent(path.split('/')[2]), receipt = receipts.get(id)!
    return { ...JSON.parse(receipt.task_json), state: (body as { outcome: string }).outcome, endedAt: new Date(now).toISOString(), requiresReview: receipt.state === 'unknown' }
  })
  const makePeer = () => new DesktopNativeTaskPeer(receipts, { organizationId: 'org', publicUserId: 'public-user', openHost,
    permissionMode:options.permissionMode,busyAgents: () => options.busy ?? [], now: () => now, controlTimeoutMs: options.timeout ?? 500 })
  const peers = [makePeer()], peer = peers[0]
  cleanup.push(async () => { for (const p of peers) await p.close().catch(() => undefined); db.close() })
  return { db, receipts, peer, registration, grant, sign, delivery, start, renew, cancel, host, openHost, send, results, complete,
    advance: (ms: number) => { now += ms }, connect: () => peer.connected(registration, send),
    reopen: () => { const p = makePeer(); peers.push(p); return p } }
}

describe('desktop native task consumer', () => {
  it('lets a new message through after a confirmed preflight rejection, without reviewing or replaying the old one',async()=>{
    const f=fixture(),journal=new NativeCodexJournal(f.db)
    const claude=vi.fn(async()=> 'new reply')
    const host=new NativeCodexHost({
      publicKey,journal,approvals:new LocalRuntimeApprovals('session'),claude,
      identity:{organizationId:'org',ownerUserId:7,nodeId:'node',nodeEpoch:'epoch'},
      binding:async grant=>({...grant,enabled:grant.runId!=='first',workspace:process.cwd(),instructions:'instructions'}),
      launch:async()=>{throw Error('Unexpected Codex launch')},
    })
    f.host.start=input=>host.start(input)
    f.host.outcome=id=>journal.state(id) as NativeTaskOutcome|undefined
    f.host.close=()=>host.close()
    await f.connect()
    const first=f.delivery({harness:'claude-code',runId:'first'})
    f.peer.accept([first])
    await vi.waitFor(()=>expect(f.receipts.get('first')?.reported).toBe(1))
    expect(f.receipts.views('agent','session')[0]).toMatchObject({
      task:{state:'failed',requiresReview:false},content:{error:'Native preflight failed: access'},
    })
    expect(f.receipts.blocks('agent','workspace')).toBe(false)
    expect(claude).not.toHaveBeenCalled()
    f.peer.accept([first,f.delivery({harness:'claude-code',runId:'second'})])
    await vi.waitFor(()=>expect(f.receipts.get('second')?.state).toBe('completed'))
    expect(claude).toHaveBeenCalledTimes(1)
  })
  it.each(['codex','claude-code'] as const)('waits for a %s lease issued 3.5s ahead without accepting early', async harness=>{
    const f=fixture()
    await f.connect()
    let clock=Date.parse(f.grant().issuedAt)
    const item=f.delivery({harness,issuedAt:new Date(clock+3500).toISOString(),expiresAt:new Date(clock+48500).toISOString()})
    expect(()=>f.peer.accept([item])).toThrow('Invalid native task lease')
    expect(f.receipts.get('run')).toBeUndefined()
    await waitForNativeDelivery([item],()=>clock,async ms=>{expect(ms).toBe(3510);f.advance(ms);clock+=ms})
    f.peer.accept([item])
    expect(f.start).toHaveBeenCalledOnce()
    f.complete('run','completed')
  })
  it('does not wait indefinitely for an invalid future lease', async()=>{
    const f=fixture(),sleep=vi.fn(async()=>{})
    await waitForNativeDelivery([f.delivery()],()=>0,sleep)
    expect(sleep).not.toHaveBeenCalled()
  })
  it('closes reviewed uncertainty without erasing the local outcome or replaying the task', async () => {
    const f = fixture(); await f.connect(); const delivery = f.delivery(); f.peer.accept([delivery])
    expect(() => f.peer.assertReviewable('run')).toThrow()
    f.complete('run','unknown'); await vi.waitFor(() => expect(f.receipts.get('run')?.state).toBe('unknown'))
    expect(f.receipts.blocks('agent','workspace')).toBe(true)
    expect(f.peer.workingAgents()).toEqual([])
    const reviewed = {...delivery.task,state:'cancelled' as const,requiresReview:false,reviewedAt:new Date().toISOString()}
    expect(() => f.receipts.reviewed({...reviewed,sessionId:'other'})).toThrow()
    expect(() => f.receipts.reviewed({...reviewed,reviewedAt:'invalid'})).toThrow()
    expect(()=>f.receipts.reviewed(reviewed,()=>{throw Error('release failed')})).toThrow('release failed')
    expect(f.receipts.blocks('agent','workspace')).toBe(true)
    expect(f.receipts.views('agent','session')[0].task.requiresReview).toBe(true)
    f.db.exec("CREATE TRIGGER block_review BEFORE UPDATE ON native_task_receipts BEGIN SELECT RAISE(ABORT,'write failed'); END")
    const release=vi.fn()
    expect(()=>f.receipts.reviewed(reviewed,release)).toThrow('write failed')
    expect(release).not.toHaveBeenCalled()
    f.db.exec('DROP TRIGGER block_review')
    f.peer.assertReviewable('run'); f.receipts.reviewed(reviewed); f.receipts.reviewed(reviewed)
    f.receipts.requireReview('run'); f.receipts.acknowledge('run','unknown')
    expect(f.receipts.get('run')?.state).toBe('unknown')
    expect(f.receipts.blocks('agent','workspace')).toBe(false); expect(f.receipts.busyAgents()).toEqual([])
    expect(f.receipts.views('agent','session')[0].task).toMatchObject({state:'cancelled',requiresReview:false,reviewedAt:reviewed.reviewedAt})
    f.peer.accept([delivery]); expect(f.start).toHaveBeenCalledTimes(1)
    f.peer.accept([f.delivery({runId:'next'})]); expect(f.start).toHaveBeenCalledTimes(2)
  })
  it('reads the saved permission for each native request while the same task runs',async()=>{
    let mode:'request'|'full'='request'
    const f=fixture({permissionMode:()=>mode});await f.connect();f.peer.accept([f.delivery()])
    const approvals=f.start.mock.calls[0][0].approvals!
    const input={sessionId:'session',toolName:'codex.command',toolInput:{command:'test'},severity:'high' as const,summary:'test',timeoutMs:1000}
    mode='full'
    const allowed=await approvals.createRequest(input)
    expect(await approvals.waitForDecision(allowed.id)).toBe('approved')
    mode='request'
    const pending=await approvals.createRequest(input)
    expect((await approvals.getPendingRequests('session')).map(item=>item.id)).toEqual([pending.id])
    expect(f.cancel).not.toHaveBeenCalled()
  })
  it('only reuses a confirmed configuration for the same selection and configuration within the short window',async()=>{
    const config={credentialGeneration:1,runtimeVersion:'1',binaryDigest:'a',permissionProfileId:'p',permissionProfileDigest:'b',nativeModelId:'m',instructionsDigest:'c'}
    const f=fixture({host:{warm:async()=>({harness:'codex',configuration:config}),prepare:async()=>({...config})}})
    const send=vi.fn(async()=>({}))
    await f.peer.connected(f.registration,send)
    const s={agentId:'agent',sessionId:'session',workspaceGrantId:'folder',connectionId:'tool',bindingRevision:1}
    await f.peer.warm(s)
    expect(send).not.toHaveBeenCalled()
    await f.peer.warm(s,true)
    expect(f.peer.recentHarness(s)).toBe('codex')
    for(const change of [{bindingRevision:2},{connectionId:'other'},{workspaceGrantId:'other'},{agentId:'other'},{sessionId:'other'}])
      expect(f.peer.recentHarness({...s,...change})).toBeUndefined()
    await f.peer.prepare(s,'codex')
    expect(send).toHaveBeenCalledTimes(1)
    config.credentialGeneration++
    await f.peer.prepare(s,'codex')
    expect(send).toHaveBeenCalledTimes(2)
    f.advance(12001)
    expect(f.peer.recentHarness(s)).toBeUndefined()
    await f.peer.prepare(s,'codex')
    expect(send).toHaveBeenCalledTimes(3)
  })
  it('streams a small suffix without loading history and recovers a missed cursor',async()=>{
    const f=fixture();await f.connect();f.peer.accept([f.delivery()])
    expect(f.peer.workingAgents()).toEqual(['agent'])
    const emit=f.start.mock.calls[0][0].emit
    emit({type:'text_delta',runId:'run',source:'codex',delta:'a'.repeat(128000)})
    emit({type:'tool_call',runId:'run',source:'codex',toolCallId:'one',toolName:'read',arguments:'t'.repeat(16000)})
    const spy=vi.spyOn(f.receipts,'views')
    const initial=await f.peer.delta('agent','session','run',0)
    expect(initial?.output).toHaveLength(128000)
    expect(initial?.tools).toHaveLength(1)
    emit({type:'text_delta',runId:'run',source:'codex',delta:'hello'})
    const patch=await f.peer.delta('agent','session','run',initial!.cursor)
    expect(patch).toMatchObject({append:true,output:'hello'})
    expect(patch?.tools).toBeUndefined()
    expect(JSON.stringify(patch).length).toBeLessThan(500)
    expect(JSON.stringify(initial).length).toBeGreaterThan(144000)
    expect(await f.peer.delta('agent','other','run',0)).toBeUndefined()
    const resync=await f.peer.delta('agent','session','run',initial!.cursor)
    expect(resync?.append).toBe(false)
    expect(resync?.output).toHaveLength(128005)
    expect(spy).not.toHaveBeenCalled()
    f.complete('run','completed')
  })
  it('shows bounded local output without trusting completion events or uploading content', async () => {
    const f = fixture(); await f.connect(); f.peer.accept([f.delivery()])
    const input = f.start.mock.calls[0][0]
    input.emit({ type: 'text_delta', runId: 'other', source: 'codex', delta: 'wrong task' })
    input.emit({ type: 'text_delta', runId: 'run', source: 'codex', delta: 'local only' })
    input.emit({ type: 'reasoning_delta', runId: 'run', source: 'codex', delta: 'summary' })
    input.emit({ type: 'tool_call', runId: 'run', source: 'codex', toolCallId: 'tool', toolName: 'command', arguments: 'x'.repeat(20_000) })
    input.emit({ type: 'tool_result', runId: 'run', source: 'codex', toolCallId: 'tool', toolName: 'command', content: 'output', isError: false })
    input.emit({ type: 'run.completed', runId: 'run', source: 'codex', finalText: 'final local answer' })
    const view = (await f.peer.views('agent', 'session'))[0]
    expect(view.task.state).toBe('running')
    expect(view.content).toMatchObject({ outputText: 'final local answer', reasoningSummary: 'summary', truncated: true, tools: [{ state: 'completed', result: 'output' }] })
    expect(view.content.tools[0].arguments).toHaveLength(16_000)
    expect(await f.peer.views('agent', 'wrong')).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
    f.complete('run', 'unknown'); await vi.waitFor(() => expect(f.receipts.get('run')?.state).toBe('unknown'))
    input.emit({ type: 'text_delta', runId: 'run', source: 'codex', delta: 'late' })
    const saved = f.receipts.views('agent', 'session')[0]
    expect(saved.task).toMatchObject({ state: 'unknown', requiresReview: true })
    expect(saved.content.reviewAfter).toBe(Date.parse(f.grant().expiresAt))
    expect(saved.content.outputText).toBe('final local answer')
    expect(saved.content.streamText).toBe('local only')
    expect(saved.content.timeline).toEqual([{kind:'text',end:10},{kind:'thinking',end:7},{kind:'tool',index:0}])
    expect(f.send.mock.calls[0][1]).toEqual({ version: 1, outcome: 'unknown' })
  })
  it.each(['expired', 'stopped', 'completed'])('rejects stale approvals after the task is %s', async reason => {
    const f = fixture(); await f.connect(); f.peer.accept([f.delivery()])
    const approvals = f.start.mock.calls[0][0].approvals
    await expect(approvals.createRequest({ sessionId: 'wrong', toolName: 'command', toolInput: {}, summary: 'wrong', severity: 'high', timeoutMs: 5000 })).rejects.toThrow('scope')
    const request = await approvals.createRequest({ sessionId: 'session', toolName: 'command', toolInput: { command: 'example' }, summary: 'command', severity: 'high', timeoutMs: 5000 })
    const decision = approvals.waitForDecision(request.id)
    if (reason === 'expired') f.advance(45_001)
    if (reason === 'stopped') f.peer.cancel('agent', 'session', 'run')
    if (reason === 'completed') { f.complete(); await vi.waitFor(() => expect(f.receipts.get('run')?.state).toBe('completed')) }
    await expect(f.peer.decide('agent', 'session', 'run', request.id, request.actionDigest, 'approved')).rejects.toThrow()
    expect((await f.peer.views('agent', 'session'))[0].approvals).toEqual([])
    await f.peer.close()
    expect(await decision).toBe('rejected')
    await expect(approvals.createRequest({ sessionId: 'session', toolName: 'command', toolInput: {}, summary: 'late', severity: 'high', timeoutMs: 5000 })).rejects.toThrow()
  })
  it('accepts an exact one-time owner approval and rejects duplicate or cross-task decisions', async () => {
    const f = fixture(); await f.connect(); f.peer.accept([f.delivery()])
    const approvals = f.start.mock.calls[0][0].approvals
    const request = await approvals.createRequest({ sessionId: 'session', toolName: 'command', toolInput: { command: 'example' }, summary: 'command', severity: 'high', timeoutMs: 5000 })
    await expect(f.peer.decide('other', 'session', 'run', request.id, request.actionDigest, 'approved')).rejects.toThrow()
    await expect(f.peer.decide('agent', 'session', 'run', request.id, 'wrong', 'approved')).rejects.toThrow()
    await f.peer.decide('agent', 'session', 'run', request.id, request.actionDigest, 'approved')
    expect(await approvals.waitForDecision(request.id)).toBe('approved')
    await expect(f.peer.decide('agent', 'session', 'run', request.id, request.actionDigest, 'approved')).rejects.toThrow()
  })
  it('shows Hub uncertainty even when the local host recorded completion', async () => {
    const f = fixture(); await f.connect(); f.peer.accept([f.delivery()]); f.complete()
    await vi.waitFor(() => expect(f.receipts.get('run')?.reported).toBe(1))
    f.receipts.acknowledge('run', 'unknown')
    expect((await f.peer.views('agent', 'session'))[0]).toMatchObject({ task: { state: 'unknown', requiresReview: true }, controllable: false, approvals: [] })
  })
  it('claims durably before start, renews the same boundary, and reports only the durable outcome', async () => {
    const f = fixture(); await f.connect(); const first = f.delivery()
    f.peer.accept([first]); f.peer.accept([first])
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.peer.pollInput()).toEqual({ version: 1, active: ['run'] })
    expect(f.peer.blocks('other-agent', 'workspace')).toBe(true)
    f.advance(1000)
    f.peer.accept([{ task: first.task, renewal: f.sign() }])
    expect(f.renew).toHaveBeenCalledTimes(1)
    f.peer.accept([{ task: first.task, renewal: f.sign() }])
    expect(f.renew).toHaveBeenCalledTimes(1)
    f.complete()
    await vi.waitFor(() => expect(f.receipts.get('run')?.reported).toBe(1))
    expect(f.send.mock.calls[0]).toEqual(['/native-tasks/run/report', { version: 1, outcome: 'completed' }])
    expect(f.peer.busyAgents()).toEqual([])
    f.peer.accept([first]); expect(f.start).toHaveBeenCalledTimes(1)
  })
  it('retries the same report without restarting when the acknowledgement is lost', async () => {
    const f = fixture(); f.send.mockRejectedValueOnce(new Error('lost response')); await f.connect()
    f.peer.accept([f.delivery()]); f.complete()
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1))
    await f.peer.flush(); expect(f.send).toHaveBeenCalledTimes(1)
    f.advance(1001); await f.peer.flush()
    expect(f.receipts.get('run')?.reported).toBe(1)
    expect(f.send.mock.calls[1]).toEqual(f.send.mock.calls[0])
    expect(f.start).toHaveBeenCalledTimes(1)
  })
  it('keeps older Hubs disabled and rejects a mismatched authenticated owner', async () => {
    const f = fixture(); await f.peer.connected({ ...f.registration, nativeIdentity: undefined }, f.send)
    expect(f.peer.pollInput()).toBeUndefined(); expect(f.openHost).not.toHaveBeenCalled()
    const other = f.reopen()
    await expect(other.connected({ ...f.registration, nativeIdentity: { ...f.registration.nativeIdentity!, publicUserId: 'someone-else' } }, f.send)).rejects.toThrow('identity')
    expect(f.openHost).not.toHaveBeenCalled()
  })
  it.each([{ ownerUserId: 8 }, { organizationId: 'other' }, { nodeEpoch: 'other' }, { nodeId: 'other' }, { requestDigest: nativeRuntimeRequestDigest('other') }])('rejects wrong authority before a receipt or process: %j', async changes => {
    const f = fixture(); await f.connect()
    const delivery = f.delivery(changes)
    expect(() => f.peer.accept([delivery])).toThrow(/scope|digest|Ambiguous/)
    expect(f.receipts.get('run')).toBeUndefined(); expect(f.start).not.toHaveBeenCalled()
  })
  it('validates the entire batch before claiming, including signatures and query digests', async () => {
    const f = fixture(); await f.connect(); const bad = f.delivery({ runId: 'bad' })
    bad.start!.grant.signature = 'bad'
    expect(() => f.peer.accept([f.delivery(), bad])).toThrow()
    expect(f.start).not.toHaveBeenCalled(); expect(f.receipts.get('run')).toBeUndefined()
    const changed = f.delivery(); changed.start!.query = 'changed'
    expect(() => f.peer.accept([changed])).toThrow('digest')
    expect(() => f.peer.accept([f.delivery(), f.delivery()])).toThrow('Ambiguous')
  })
  it.each([{ credentialGeneration: 2 }, { bindingRevision: 2 }, { nativeModelId: 'other' }, { permissionProfileDigest: 'c'.repeat(64) }])('stops and retains the lock on changed renewal authority: %j', async changes => {
    const f = fixture(); await f.connect(); const first = f.delivery(); f.peer.accept([first]); f.advance(1)
    expect(() => f.peer.accept([{ task: first.task, renewal: f.sign(f.grant(changes)) }])).toThrow('boundary')
    await vi.waitFor(() => expect(f.receipts.get('run')?.state).toBe('unknown'))
    expect(f.renew).not.toHaveBeenCalled(); expect(f.peer.busyAgents()).toEqual(['agent'])
  })
  it('rejects an expired lease and a newer lease with shortened expiry', async () => {
    const f = fixture(); await f.connect(); const first = f.delivery(); f.peer.accept([first]); f.advance(1000)
    expect(() => f.peer.accept([{ task: first.task, renewal: f.sign(f.grant({ expiresAt: first.start!.grant.payload.expiresAt })) }])).toThrow('shrink')
    await vi.waitFor(() => expect(f.receipts.get('run')?.state).toBe('unknown'))
    f.advance(50_000)
    expect(() => f.peer.accept([first])).toThrow('lease')
  })
  it('passes cancellation to the host and waits for its durable stopped outcome', async () => {
    const f = fixture(); await f.connect(); const first = f.delivery(); f.peer.accept([first])
    f.peer.accept([{ task: { ...first.task, state: 'cancelling' } }])
    await vi.waitFor(() => expect(f.receipts.get('run')?.state).toBe('cancelled'))
    expect(f.cancel).toHaveBeenCalledOnce()
    expect(f.send.mock.calls[0][1]).toEqual({ version: 1, outcome: 'cancelled' })
  })
  it('stops missing active deliveries and never infers success from result text', async () => {
    const f = fixture({ host: { outcome: () => undefined } }); await f.connect(); f.peer.accept([f.delivery()])
    f.complete(); await vi.waitFor(() => expect(f.receipts.get('run')?.state).toBe('unknown'))
    const second = f.delivery({ runId: 'run2', agentId: 'agent2', workspaceRef: 'workspace2' })
    f.peer.accept([second]); f.peer.accept([])
    await vi.waitFor(() => expect(f.receipts.get('run2')?.state).toBe('unknown'))
    expect(f.cancel).toHaveBeenCalledWith('run2')
  })
  it('will not turn renewal-only deliveries into a new start', async () => {
    const f = fixture(); await f.connect(); f.peer.accept([{ task: f.delivery().task, renewal: f.sign() }])
    expect(f.start).not.toHaveBeenCalled(); expect(f.receipts.get('run')).toBeUndefined()
  })
  it.each(['agent', 'workspace', 'external'])('refuses conflicting %s work locally before launching', async conflict => {
    const f = fixture({ busy: conflict === 'external' ? ['agent2'] : [] }); await f.connect()
    f.peer.accept([f.delivery()])
    f.peer.accept([{ task: f.delivery().task }, f.delivery({ runId: 'run2', agentId: conflict === 'agent' ? 'agent' : 'agent2', workspaceRef: conflict === 'workspace' ? 'workspace' : 'workspace2' })])
    expect(f.start).toHaveBeenCalledTimes(1); expect(f.receipts.get('run2')?.state).toBe('failed')
  })
  it('preserves the review lock when Hub rejects a late local success as unknown', async () => {
    const f = fixture(); f.send.mockImplementation(async () => ({ ...f.delivery().task, state: 'unknown', requiresReview: true }))
    await f.connect(); f.peer.accept([f.delivery()]); f.complete()
    await vi.waitFor(() => expect(f.receipts.get('run')?.reported).toBe(1))
    expect(f.receipts.get('run')).toMatchObject({ state: 'completed', review: 1 })
    expect(f.peer.blocks('agent', 'other')).toBe(true)
    expect(f.send.mock.calls[0][1]).toEqual({ version: 1, outcome: 'completed' })
  })
  it('does not acknowledge a response for another task', async () => {
    const f = fixture(); f.send.mockImplementation(async () => ({ ...f.delivery().task, id: 'other', state: 'completed' }))
    await f.connect(); f.peer.accept([f.delivery()]); f.complete()
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce())
    expect(f.receipts.get('run')?.reported).toBe(0)
  })
  it('waits for supervisor recovery before claiming and never replays an interrupted receipt', async () => {
    let recover!: () => void
    const f = fixture({ host: { recoverStopped: () => new Promise(resolve => { recover = resolve }) } })
    f.receipts.claim(f.grant(), f.delivery().task)
    const connecting = f.connect(); await vi.waitFor(() => expect(recover).toBeTypeOf('function'))
    expect(f.peer.pollInput()).toBeUndefined(); expect(f.receipts.get('run')?.state).toBe('claimed')
    recover(); await connecting
    expect(f.receipts.get('run')?.state).toBe('unknown')
    f.peer.accept([f.delivery()]); expect(f.start).not.toHaveBeenCalled()
  })
  it('never uploads old-epoch receipts with a new login token', async () => {
    const f = fixture(); f.receipts.claim(f.grant(), f.delivery().task); f.registration.epoch = 'new-epoch'
    await f.connect(); await f.peer.flush()
    expect(f.receipts.get('run')?.state).toBe('unknown'); expect(f.send).not.toHaveBeenCalled()
    expect(f.peer.blocks('other', 'workspace')).toBe(true)
  })
  it('remains disabled when process recovery fails', async () => {
    const f = fixture({ host: { recoverStopped: async () => { throw new Error('old process alive') } } })
    f.receipts.claim(f.grant(), f.delivery().task)
    await expect(f.connect()).rejects.toThrow('old process')
    expect(f.receipts.get('run')?.state).toBe('claimed'); expect(f.peer.pollInput()).toBeUndefined()
    expect(f.host.close).toHaveBeenCalled()
  })
  it('marks uncertain starts unknown and disables subsequent dispatch', async () => {
    const f = fixture({ host: { start: () => { throw new Error('partial launch') } } }); await f.connect()
    f.peer.accept([f.delivery()])
    expect(f.receipts.get('run')?.state).toBe('unknown'); expect(f.peer.pollInput()).toBeUndefined()
    expect(f.host.close).toHaveBeenCalled()
  })
  it('closes without late writes even when the host never settles', async () => {
    const f = fixture({ timeout: 20, host: { close: () => new Promise(() => {}) } })
    f.cancel.mockImplementation(() => new Promise(() => {}))
    await f.connect(); f.peer.accept([f.delivery()])
    await expect(f.peer.close()).rejects.toThrow('shutdown')
    expect(f.receipts.get('run')?.state).toBe('unknown')
    const finish = vi.spyOn(f.receipts, 'finish'); f.complete()
    await Promise.resolve(); await Promise.resolve()
    expect(finish).not.toHaveBeenCalled(); expect(f.peer.pollInput()).toBeUndefined()
  })
})
