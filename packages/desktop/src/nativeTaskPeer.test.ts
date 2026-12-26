import { generateKeyPairSync } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExecutionNodeRegistration, NativeRuntimeRunGrant, NativeRuntimeTaskDelivery } from '@synbeat/types'
import { nativeRuntimeInstructionsDigest, nativeRuntimeRequestDigest, signNativeRuntimeRunGrant } from '@synbeat/security'
import { NativeCodexHost, NativeCodexJournal } from '../../runtime-executor/src/native-codex.js'
import { LocalRuntimeApprovals } from './localToolApprovals.js'
import { NativeTaskReceipts, type NativeTaskOutcome } from './nativeTaskReceipts.js'
import { checkNativeBatch, DesktopNativeTaskPeer, type NativeTaskHost } from './nativeTaskPeer.js'

const pair = generateKeyPairSync('ed25519')
const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
function fixture(options: { host?: Partial<NativeTaskHost>; timeout?: number; busy?: string[]; permissionMode?:()=> 'request'|'full'; reviewScope?: boolean; remote?:()=>Promise<import('@synbeat/types').NativeRemoteReply> } = {}) {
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
  const makePeer = () => new DesktopNativeTaskPeer(receipts, { organizationId: 'org', publicUserId: 'public-user', openHost, remote:options.remote,
    permissionMode:options.permissionMode,busyAgents: () => options.busy ?? [], now: () => now, controlTimeoutMs: options.timeout ?? 500, reviewScope: options.reviewScope })
  const peers = [makePeer()], peer = peers[0]
  cleanup.push(async () => { for (const p of peers) await p.close().catch(() => undefined); db.close() })
  return { db, receipts, peer, registration, grant, sign, delivery, start, renew, cancel, host, openHost, send, results, complete,
    advance: (ms: number) => { now += ms }, connect: () => peer.connected(registration, send),
    reopen: () => { const p = makePeer(); peers.push(p); return p } }
}

describe('desktop native task consumer', () => {
  it('recognizes the exact remote submit receipt even when the signed task arrives first',async()=>{
    let response:import('@synbeat/types').NativeRemoteReply={status:503,body:{}}
    const f=fixture({remote:async()=>response})
    await f.connect()
    const item=f.delivery()
    f.peer.accept([item])
    const submitted=f.start.mock.calls[0][0].remoteSubmitted!
    const command={id:'remote',agentId:'agent',sessionId:'session',connectionId:'connection',bindingRevision:1,
      harness:'codex',action:{kind:'submit',requestId:'req',workspaceGrantId:'grant',message:'hello'}} as const
    await f.peer.remote(command)
    expect(submitted()).toBe(false)
    response={status:201,body:item.task}
    await f.peer.remote({...command,action:{kind:'view'}})
    await f.peer.remote({...command,sessionId:'other'})
    expect(submitted()).toBe(false)
    await f.peer.remote(command)
    expect(submitted()).toBe(true)
    f.complete()
  })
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
  it.each([{harness:'codex',ahead:3500},{harness:'claude-code',ahead:3500},
    {harness:'codex',ahead:9400},{harness:'claude-code',ahead:9400},
    {harness:'codex',ahead:59_000},{harness:'claude-code',ahead:59_000}] as const)('starts a $harness task at once when its lease is issued $ahead ms ahead of this clock', async ({harness,ahead})=>{
    // The Hub signed this lease now. Only this computer's clock is behind.
    const f=fixture()
    await f.connect()
    const clock=Date.parse(f.grant().issuedAt)
    const item=f.delivery({harness,issuedAt:new Date(clock+ahead).toISOString(),expiresAt:new Date(clock+ahead+45000).toISOString()})
    f.peer.accept([item])
    expect(f.start).toHaveBeenCalledOnce()
    expect(f.receipts.get('run')).toBeDefined()
    f.complete('run','completed')
  })
  it.each([9400,59_000])('expires controls and refuses late renewal with a %i ms slow clock',async ahead=>{
    const f=fixture();await f.connect()
    const clock=Date.parse(f.grant().issuedAt)
    const issued=(elapsed:number)=>({issuedAt:new Date(clock+elapsed+ahead).toISOString(),expiresAt:new Date(clock+elapsed+ahead+45_000).toISOString()})
    const first=f.delivery(issued(0))
    f.peer.accept([first])
    const approvals=f.start.mock.calls[0][0].approvals
    const request=await approvals.createRequest({sessionId:'session',toolName:'command',toolInput:{},summary:'command',severity:'high',timeoutMs:5000})
    f.advance(10_000)
    f.peer.accept([{task:first.task,renewal:f.sign(f.grant(issued(10_000)))}])
    f.advance(40_000)
    expect((await f.peer.views('agent','session'))[0].controllable).toBe(true)
    f.advance(5000)
    expect((await f.peer.views('agent','session'))[0]).toMatchObject({controllable:false,approvals:[]})
    expect(await f.peer.delta('agent','session','run',0)).toMatchObject({controllable:false,approvals:[]})
    await expect(f.peer.decide('agent','session','run',request.id,request.actionDigest,'approved')).rejects.toThrow('stale')
    f.peer.accept([{task:first.task,renewal:f.sign(f.grant(issued(55_000)))}])
    expect(f.renew).toHaveBeenCalledTimes(1)
    await Promise.resolve() // stop() dispatches cancellation on the next microtask.
    expect(f.cancel).toHaveBeenCalledOnce()
  })
  it('rejects a lease issued further ahead than a clock difference explains, before a receipt or process', async()=>{
    const f=fixture(); await f.connect()
    const clock=Date.parse(f.grant().issuedAt)
    const item=f.delivery({issuedAt:new Date(clock+60_001).toISOString(),expiresAt:new Date(clock+60_001+45_000).toISOString()})
    expect(()=>f.peer.accept([item])).toThrow('Invalid native task lease')
    expect(f.receipts.get('run')).toBeUndefined(); expect(f.start).not.toHaveBeenCalled()
  })
  it('renews a running task at once when the Hub issues the renewal ahead of this clock', async()=>{
    const f=fixture(); await f.connect(); const first=f.delivery(); f.peer.accept([first])
    f.advance(1000)
    const clock=Date.parse(f.grant().issuedAt)
    const ahead={issuedAt:new Date(clock+9400).toISOString(),expiresAt:new Date(clock+9400+45_000).toISOString()}
    // A rejection here used to stop every running task as uncertain.
    f.peer.accept([{ task: first.task, renewal: f.sign(f.grant(ahead)) }])
    expect(f.renew).toHaveBeenCalledTimes(1)
    expect(f.cancel).not.toHaveBeenCalled()
    expect(f.receipts.get('run')?.state).not.toBe('unknown')
    f.complete()
  })
  it('ignores a reply that is not a batch without touching running tasks', async()=>{
    expect(()=>checkNativeBatch(undefined as never)).toThrow('Invalid native batch')
    expect(()=>checkNativeBatch(Array.from({length:81},()=>({}) as never))).toThrow('Invalid native batch')
    checkNativeBatch([])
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
    f.advance(22_000)
    await f.peer.prepare(s,'codex')
    expect(send).toHaveBeenCalledTimes(2)
    // A new submission using a warm configuration must not move its expiry.
    f.advance(8_000)
    expect(f.peer.recentHarness(s)).toBeUndefined()
    await f.peer.prepare(s,'codex')
    expect(send).toHaveBeenCalledTimes(3)
  })
  it.each(['codex','claude-code'] as const)('checks %s locally on remote focus and sends only the final configuration on a capable Hub',async harness=>{
    const initial={credentialGeneration:1,runtimeVersion:'1',binaryDigest:'a',permissionProfileId:'p',permissionProfileDigest:'b',nativeModelId:'m',instructionsDigest:'c'}
    const updated={...initial,permissionProfileDigest:'new'}
    const warm=vi.fn(async()=>({harness,configuration:initial})),prepare=vi.fn(async()=>updated)
    const f=fixture({host:{warm,prepare}})
    const s={agentId:'agent',sessionId:'session',workspaceGrantId:'folder',connectionId:'connection',bindingRevision:1}
    const send=vi.fn(async(_path:string,_body:unknown)=>f.delivery().task)
    await f.peer.connected(f.registration,send)
    f.peer.accept([],[],true)
    await f.peer.warm(s,true,harness)
    expect(warm).toHaveBeenCalledWith(s,harness)
    expect(send).not.toHaveBeenCalled()
    expect(f.peer.recentHarness(s)).toBeUndefined()
    const submit=await f.peer.prepare(s,harness)
    expect(prepare).toHaveBeenCalledTimes(1)
    await submit!('req','hello')
    expect(send.mock.calls).toEqual([['/native-tasks/submit',{version:1,...s,configuration:updated,request_id:'req',message:'hello'}]])
    // A later warm on a legacy connection must still publish its configuration.
    f.advance(1_000)
    f.peer.accept([],[],false)
    await f.peer.warm(s,true,harness)
    expect(send).toHaveBeenLastCalledWith('/native-configurations',{version:1,...s,configuration:initial})
  })
  it.each([true,false])('does not let a delayed warm conflict abort a real send (prepared submit: %s)',async fast=>{
    const configuration={credentialGeneration:1,runtimeVersion:'1',binaryDigest:'a',permissionProfileId:'p',permissionProfileDigest:'b',nativeModelId:'m',instructionsDigest:'c'}
    const s={agentId:'agent',sessionId:'session',workspaceGrantId:'folder',connectionId:'connection',bindingRevision:1}
    const f=fixture({host:{warm:async()=>({harness:'codex',configuration}),prepare:async()=>configuration}})
    let rejectHint!:(reason:Error)=>void,started!:()=>void
    const inFlight=new Promise<void>(resolve=>{started=resolve})
    const send=vi.fn(async(_path:string,_body:unknown):Promise<unknown>=>f.delivery().task)
      .mockImplementationOnce(()=>new Promise((_,reject)=>{rejectHint=reject;started()}))
    await f.peer.connected(f.registration,send)
    f.peer.accept([],[],fast)
    const warm=f.peer.warm(s,true)
    await inFlight
    const result=f.peer.prepare(s,'codex')
    await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(1)
    rejectHint(Object.assign(Error('old grant'),{status:409}))
    await expect(warm).rejects.toThrow('old grant')
    const submit=await result
    if(fast)await expect(submit!('req','hello')).resolves.toMatchObject({id:'run'})
    else expect(submit).toBeUndefined()
    expect(send.mock.calls.map(([url])=>url)).toEqual(['/native-configurations',fast?'/native-tasks/submit':'/native-configurations'])
  })
  it('uses one authenticated request for a cold launch only when the Hub advertises support',async()=>{
    const configuration={credentialGeneration:1,runtimeVersion:'1',binaryDigest:'a',permissionProfileId:'p',permissionProfileDigest:'b',nativeModelId:'m',instructionsDigest:'c'}
    const f=fixture({host:{prepare:async()=>configuration}})
    const send=vi.fn(async(_path:string,_body:unknown)=>f.delivery().task)
    await f.peer.connected(f.registration,send)
    const selection={agentId:'agent',sessionId:'session',workspaceGrantId:'folder',connectionId:'connection',bindingRevision:1}
    f.peer.accept([],[],true)
    const submit=await f.peer.prepare(selection,'codex')
    expect(send).not.toHaveBeenCalled()
    await expect(submit!('req','hello')).resolves.toMatchObject({id:'run'})
    expect(send).toHaveBeenCalledWith('/native-tasks/submit',{version:1,...selection,configuration,request_id:'req',message:'hello'})
    const uncertain=await f.peer.prepare(selection,'codex')
    send.mockRejectedValueOnce(Error('lost acknowledgement'))
    await expect(uncertain!('other','world')).rejects.toThrow('lost acknowledgement')
    expect(send).toHaveBeenCalledTimes(2)
    f.peer.accept([],[])
    expect(await f.peer.prepare(selection,'codex')).toBeUndefined()
    expect(send).toHaveBeenLastCalledWith('/native-configurations',{version:1,...selection,configuration})
  })
  it('refreshes a late warm hit from the publication time even when delivery is delayed',async()=>{
    vi.useFakeTimers()
    try{
      const config={credentialGeneration:1,runtimeVersion:'1',binaryDigest:'a',permissionProfileId:'p',permissionProfileDigest:'b',nativeModelId:'m',instructionsDigest:'c'}
      const f=fixture({host:{warm:async()=>({harness:'codex',configuration:config}),prepare:async()=>config}})
      const send=vi.fn(async()=>({}))
      await f.peer.connected(f.registration,send)
      const s={agentId:'agent',sessionId:'session',workspaceGrantId:'folder',connectionId:'connection',bindingRevision:1}
      await f.peer.warm(s,true)
      f.advance(29_000)
      await f.peer.prepare(s,'codex')
      f.advance(1250)
      await vi.advanceTimersByTimeAsync(1250)
      expect(send).toHaveBeenCalledTimes(1)
      f.peer.accept([f.delivery()])
      f.advance(1250)
      await vi.advanceTimersByTimeAsync(1250)
      expect(send).toHaveBeenCalledTimes(2)
      expect(f.peer.recentHarness(s)).toBe('codex')
      f.complete()
    }finally{vi.useRealTimers()}
  })
  it('retries a failed renewal publication and lets the signed lease, not a lost request, bound the run',async()=>{
    vi.useFakeTimers()
    try{
      const configuration={credentialGeneration:1,runtimeVersion:'1',binaryDigest:'a',permissionProfileId:'p',permissionProfileDigest:'b',nativeModelId:'m',instructionsDigest:'c'}
      const f=fixture({host:{prepare:async()=>configuration}})
      let offline=false
      const publications=vi.fn(async()=>{if(offline)throw new Error('Hub unreachable');return {}})
      const send=vi.fn(async(path:string,body:unknown)=>{
        if(path==='/native-configurations')return publications()
        const id=decodeURIComponent(path.split('/')[2]),receipt=f.receipts.get(id)!
        return {...JSON.parse(receipt.task_json),state:(body as {outcome:string}).outcome,endedAt:new Date().toISOString(),requiresReview:receipt.state==='unknown'}
      })
      await f.peer.connected(f.registration,send)
      await f.peer.prepare({agentId:'agent',sessionId:'session',workspaceGrantId:'folder',connectionId:'connection',bindingRevision:1},'codex')
      f.peer.accept([f.delivery()])
      expect(f.receipts.get('run')?.state).toBe('claimed')
      // The Hub stops answering while the task runs. Each failed publication asks again
      // with backoff, well inside the 45s lease.
      const tick=async(ms:number)=>{f.advance(ms);await vi.advanceTimersByTimeAsync(1300)}
      offline=true
      await tick(15_500);await tick(1_500);await tick(2_500)
      expect(publications).toHaveBeenCalledTimes(4)
      expect(f.cancel).not.toHaveBeenCalled()
      // Still an ordinary running task: nothing was marked uncertain or sent to review.
      expect(f.receipts.get('run')).toMatchObject({ state: 'claimed', review: 0 })
      // The link returns: the next retry succeeds and nothing needs review.
      offline=false
      await tick(4_500)
      expect(publications).toHaveBeenCalledTimes(5)
      expect(f.cancel).not.toHaveBeenCalled()
      f.complete()
      await vi.waitFor(() => expect(f.receipts.get('run')?.state).toBe('completed'))
    }finally{vi.useRealTimers()}
  })
  it('ends a task at lease expiry when its renewal never reaches the Hub',async()=>{
    vi.useFakeTimers()
    try{
      const configuration={credentialGeneration:1,runtimeVersion:'1',binaryDigest:'a',permissionProfileId:'p',permissionProfileDigest:'b',nativeModelId:'m',instructionsDigest:'c'}
      const f=fixture({host:{prepare:async()=>configuration}})
      let offline=false
      const send=vi.fn(async(path:string,body:unknown)=>{
        if(path==='/native-configurations'){if(offline)throw new Error('Hub unreachable');return {}}
        const id=decodeURIComponent(path.split('/')[2]),receipt=f.receipts.get(id)!
        return {...JSON.parse(receipt.task_json),state:(body as {outcome:string}).outcome,endedAt:new Date().toISOString(),requiresReview:receipt.state==='unknown'}
      })
      await f.peer.connected(f.registration,send)
      await f.peer.prepare({agentId:'agent',sessionId:'session',workspaceGrantId:'folder',connectionId:'connection',bindingRevision:1},'codex')
      f.peer.accept([f.delivery()])
      offline=true
      f.advance(46_000);await vi.advanceTimersByTimeAsync(1300)
      expect(f.cancel).toHaveBeenCalledTimes(1)
      expect(f.receipts.get('run')?.state).toBe('unknown')
    }finally{vi.useRealTimers()}
  })
  it('streams a small suffix without loading history and recovers a missed cursor',async()=>{
    const f=fixture();await f.connect();f.peer.accept([f.delivery()])
    expect(f.peer.workingAgents()).toEqual(['agent'])
    f.start.mock.calls[0][0].onReadOnlyFallback?.()
    const emit=f.start.mock.calls[0][0].emit
    emit({type:'text_delta',runId:'run',source:'codex',delta:'a'.repeat(128000)})
    emit({type:'tool_call',runId:'run',source:'codex',toolCallId:'one',toolName:'read',arguments:'t'.repeat(16000)})
    const spy=vi.spyOn(f.receipts,'views')
    const initial=await f.peer.delta('agent','session','run',0)
    expect(initial?.status.codexReadOnly).toBe(true)
    expect(initial?.output).toHaveLength(128000)
    expect(initial?.tools).toHaveLength(1)
    emit({type:'text_delta',runId:'run',source:'codex',delta:'hello'})
    const patch=await f.peer.delta('agent','session','run',initial!.cursor)
    expect(patch).toMatchObject({append:true,output:'hello',status:{codexReadOnly:true}})
    expect(patch?.tools).toBeUndefined()
    expect(JSON.stringify(patch).length).toBeLessThan(500)
    expect(JSON.stringify(initial).length).toBeGreaterThan(144000)
    expect(await f.peer.delta('agent','other','run',0)).toBeUndefined()
    const phone=await f.peer.delta('agent','session','run',initial!.cursor)
    expect(phone).toMatchObject({append:true,output:'hello'})
    expect(phone?.tools).toBeUndefined()
    emit({type:'reasoning_delta',runId:'run',source:'codex',delta:'more'})
    emit({type:'text_delta',runId:'run',source:'codex',delta:'!'})
    for(const cursor of [phone!.cursor,patch!.cursor]){
      const update=await f.peer.delta('agent','session','run',cursor)
      expect(update).toMatchObject({append:true,output:'!',reasoning:'more'})
      expect(update?.tools).toBeUndefined()
    }
    for(let i=0;i<64;i++)await f.peer.delta('agent','session','run',i+1)
    const resync=await f.peer.delta('agent','session','run',initial!.cursor)
    expect(resync?.append).toBe(false)
    expect(resync?.output).toHaveLength(128006)
    expect(resync?.tools).toHaveLength(1)
    emit({type:'run.completed',runId:'run',source:'codex',finalText:'replacement'})
    expect(await f.peer.delta('agent','session','run',resync!.cursor)).toMatchObject({append:false,output:'replacement'})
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
  // What a result awaiting review holds depends on one fact: whether the device confirmed
  // that the process tree stopped. Only then is the work known to be over, and only the
  // chat whose turn may have changed files waits for its owner.
  it('holds only its own chat once the process is confirmed stopped, and says so in its report', async () => {
    const f=fixture({reviewScope:true,host:{quarantined:()=>false}});await f.connect();f.peer.accept([f.delivery()])
    f.complete('run','unknown');await vi.waitFor(()=>expect(f.receipts.get('run')?.state).toBe('unknown'))
    expect(f.receipts.blocks('agent','workspace','session')).toBe(true)
    expect(f.receipts.blocks('agent','workspace')).toBe(false)
    expect(f.receipts.blocks('agent','workspace','other-session')).toBe(false)
    expect(f.peer.busyAgents()).toEqual([])
    await vi.waitFor(()=>expect(f.receipts.get('run')?.reported).toBe(1))
    expect(f.send.mock.calls[0]).toEqual(['/native-tasks/run/report',{version:1,outcome:'unknown',stopped:true}])
    // Another chat of the same agent in the same folder runs at once.
    f.peer.accept([f.delivery({runId:'other',systemSessionId:'other-session'})])
    expect(f.start).toHaveBeenCalledTimes(2);expect(f.receipts.get('other')?.state).toBe('claimed')
    f.complete('other')
  })
  it('keeps the agent and the folder held, and reports no stop, while the process may still be running', async () => {
    const f=fixture({reviewScope:true,host:{quarantined:()=>true}});await f.connect();f.peer.accept([f.delivery()])
    f.complete('run','unknown');await vi.waitFor(()=>expect(f.receipts.get('run')?.state).toBe('unknown'))
    expect(f.receipts.blocks('agent','workspace')).toBe(true)
    expect(f.receipts.blocks('agent','workspace','other-session')).toBe(true)
    expect(f.peer.busyAgents()).toEqual(['agent'])
    await vi.waitFor(()=>expect(f.receipts.get('run')?.reported).toBe(1))
    expect(f.send.mock.calls[0]).toEqual(['/native-tasks/run/report',{version:1,outcome:'unknown'}])
  })
  it('reports a stop only to a Hub that understands it', async () => {
    const f=fixture({host:{quarantined:()=>false}});await f.connect();f.peer.accept([f.delivery()])
    f.complete('run','unknown');await vi.waitFor(()=>expect(f.receipts.get('run')?.reported).toBe(1))
    expect(f.send.mock.calls[0]).toEqual(['/native-tasks/run/report',{version:1,outcome:'unknown'}])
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
  it('preserves the review lock on its own chat when Hub rejects a late local success as unknown', async () => {
    const f = fixture({ reviewScope: true, host: { quarantined: () => false } }); f.send.mockImplementation(async () => ({ ...f.delivery().task, state: 'unknown', requiresReview: true }))
    await f.connect(); f.peer.accept([f.delivery()]); f.complete()
    await vi.waitFor(() => expect(f.receipts.get('run')?.reported).toBe(1))
    expect(f.receipts.get('run')).toMatchObject({ state: 'completed', review: 1, quarantine: 0 })
    // The process finished. The chat waits for its owner; the agent's other chats and folders do not.
    expect(f.peer.blocks('agent', 'workspace', 'session')).toBe(true)
    expect(f.peer.blocks('agent', 'workspace', 'other-session')).toBe(false)
    expect(f.peer.blocks('agent', 'other')).toBe(false)
    expect(f.send.mock.calls[0][1]).toEqual({ version: 1, outcome: 'completed', stopped: true })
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
