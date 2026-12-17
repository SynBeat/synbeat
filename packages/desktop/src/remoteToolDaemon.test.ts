import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { parseRemoteToolCall, remoteToolCallJson } from '@synbeat/types'
import type { RemoteToolCall, RemoteToolOperation } from '@synbeat/types'
import { RemoteToolClient, RemoteToolError } from '../../harness/src/remote-tool-client.js'
import { PrivateStore } from './privateStore.js'
import { RemoteToolDaemon, RemoteToolDenied, toolRunKey } from './remoteToolDaemon.js'
import { remoteToolExecutor } from './remoteToolExecutor.js'

// Only generated fixture storage bypasses the external Windows ACL helper.
// This verifies protocol/journal logic, not OS sandbox enforcement.
const fixtures = vi.hoisted(() => new Set<string>())
vi.mock('@synbeat/local-workspace', async original => {
  const module = await original<typeof import('@synbeat/local-workspace')>()
  const allowed = (path: string) => [...fixtures].some(root => { const part = relative(root, path); return !part || !isAbsolute(part) && part !== '..' && !part.startsWith('..\\') && !part.startsWith('../') })
  return { ...module, ensurePrivateDirectory: (path: string) => { if (allowed(path)) mkdirSync(path, { recursive: true }); else module.ensurePrivateDirectory(path) }, assertPrivateStorage: (path: string) => { if (!allowed(path)) module.assertPrivateStorage(path) } }
})
const scope = { organizationId: 'org', userId: 'user', agentId: 'agent', sessionId: 'session', runId: 'run', nodeId: 'node', nodeEpoch: 'epoch-1', consentId: 'consent', workspaceRef: 'workspace' }
const call = (id = 'one'): RemoteToolCall => parseRemoteToolCall({ version: 1, id, scope, deadlineAt: Date.now() + 60_000, operation: { operation: 'command', command: 'synthetic-effect', scope: 'workspace', timeoutMs: 1000 } })
const stores: PrivateStore[] = [], daemons: RemoteToolDaemon[] = []
function store() { const root = mkdtempSync(join(tmpdir(), 'ax-tool-rpc-')); fixtures.add(root); const db = new PrivateStore(root); stores.push(db); return { root, db } }
function daemon(db: PrivateStore, execute: (op: RemoteToolOperation, signal: AbortSignal) => Promise<{ output: string }> = vi.fn(async () => ({ output: 'done' })), lease = () => Date.now() + 45_000) {
  let enabled = true
  const instance = new RemoteToolDaemon({ journal: db, authorize: async input => {
    if (!enabled || JSON.stringify(input.scope) !== JSON.stringify(scope)) throw new RemoteToolDenied('Local consent or scope mismatch.')
    return { leaseUntil: lease(), execute }
  } }); daemons.push(instance)
  return { instance, execute, revoke: () => { enabled = false } }
}
afterEach(async () => {
  await Promise.all(daemons.splice(0).map(item => item.close()))
  for (const db of stores.splice(0)) db.close()
  for (const root of fixtures) rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  fixtures.clear(); vi.useRealTimers()
})
describe('stateless tool daemon and durable receipts', () => {
  it('reads the complete project reference only through the sandbox even in read-only mode',async()=>{
    const {root}=store(),sandboxFile=vi.fn(async()=>({base64:Buffer.from('- project fact\n'+'a'.repeat(70000)).toString('base64')}))
    const execute=remoteToolExecutor({workspace:root,readOnly:true,readRoots:[],executable:process.execPath,sandboxFile})
    const result=JSON.parse((await execute({operation:'read',path:'AGENTS.md',purpose:'project_memory'},new AbortController().signal)).output)
    expect(result.content).toHaveLength(70015);expect(result.sha256).toBe(createHash('sha256').update(result.content).digest('hex'))
    expect(sandboxFile).toHaveBeenCalledWith({operation:'read',path:'AGENTS.md'},expect.any(AbortSignal))
  })
  it('does not return project secrets, oversized, binary, malformed, missing or unsandboxed content',async()=>{
    const {root}=store(),signal=new AbortController().signal,op={operation:'read' as const,path:'AGENTS.md',purpose:'project_memory' as const}
    for(const bytes of [Buffer.from('api_key=sk-1234567890abcdefghijklmnop'),Buffer.alloc(128*1024+1,97),Buffer.from([0]),Buffer.from([0xff])]){
      const execute=remoteToolExecutor({workspace:root,readOnly:true,readRoots:[],executable:process.execPath,sandboxFile:async()=>({base64:bytes.toString('base64')})})
      await expect(execute(op,signal)).rejects.toBeInstanceOf(RemoteToolDenied)
    }
    for(const sandboxFile of [undefined,async()=>{throw new Error('ENOENT fixture')}]){
      const execute=remoteToolExecutor({workspace:root,readOnly:true,readRoots:[],executable:process.execPath,sandboxFile})
      await expect(execute(op,signal)).rejects.toBeInstanceOf(RemoteToolDenied)
    }
  })
  it('continues with empty project memory after a confirmed missing optional file',async()=>{
    const {root}=store(),signal=new AbortController().signal
    const execute=remoteToolExecutor({workspace:root,readOnly:true,readRoots:[],executable:process.execPath,sandboxFile:async()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'})}})
    expect(JSON.parse((await execute({operation:'read',path:'AGENTS.md',purpose:'project_memory'},signal)).output)).toMatchObject({version:1,content:''})
  })
  it('reports explicit owner refusal as denied without starting a computer command',async()=>{
    const {db,root}=store(),workspace=join(root,'workspace');mkdirSync(workspace)
    const execute=remoteToolExecutor({workspace,readOnly:false,readRoots:[],executable:process.execPath,approve:async()=>false})
    const {instance}=daemon(db,execute)
    const result=await instance.dispatch({...call(),operation:{operation:'command',scope:'computer',command:'fixture-must-not-execute',timeoutMs:1000}})
    expect(result).toMatchObject({status:'denied',error:expect.stringContaining('not approved')})
  })
  it('recovers a crash between durable delivery and execution claim without replaying it', async () => {
    const { db, root } = store(), input = call()
    db.rememberToolDelivery(input); db.close()
    const reopened = new PrivateStore(root); stores.push(reopened)
    reopened.recoverToolDeliveries()
    expect(reopened.toolDeliveries()[0].result).toMatchObject({ status: 'uncertain' })
    const { instance, execute } = daemon(reopened)
    expect(await instance.dispatch(input)).toMatchObject({ status: 'uncertain' })
    await expect(instance.dispatch(call('different-id'))).rejects.toThrow('requires review')
    expect(execute).not.toHaveBeenCalled()
  })
  it('serializes duplicate deliveries and returns the same durable reply after restart', async () => {
    const { db, root } = store()
    let finish!: (value: { output: string }) => void
    const execute = vi.fn(() => new Promise<{ output: string }>(resolve => { finish = resolve }))
    const { instance } = daemon(db, execute), input = call()
    const first = instance.dispatch(input), second = instance.dispatch(JSON.parse(JSON.stringify(input)))
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1))
    finish({ output: 'changed exactly once' })
    expect(await second).toEqual(await first)
    await instance.close(); db.close()
    const reopened = new PrivateStore(root); stores.push(reopened)
    const resumed = daemon(reopened)
    expect(await resumed.instance.dispatch(input)).toMatchObject({ status: 'completed', output: 'changed exactly once' })
    expect(resumed.execute).not.toHaveBeenCalled()
  })
  it('never replays a claimed operation with unknown effects after restart', async () => {
    const { db, root } = store(), input = call()
    db.claimToolCall(input.id, createHash('sha256').update(remoteToolCallJson(input)).digest('hex'), toolRunKey(input), true)
    db.close()
    const reopened = new PrivateStore(root); stores.push(reopened)
    const { instance, execute } = daemon(reopened)
    await expect(instance.dispatch(call('new-id-after-restart'))).rejects.toThrow('requires review')
    expect(await instance.dispatch(input)).toMatchObject({ status: 'uncertain', error: expect.stringContaining('not replayed') })
    expect((await instance.dispatch(input)).status).toBe('uncertain')
    expect(execute).not.toHaveBeenCalled()
  })
  it('persists cancellation before delivery so a delayed command cannot start', async () => {
    const { db } = store(), { instance, execute } = daemon(db), input = call()
    await instance.cancel(input)
    expect(await instance.dispatch(input)).toMatchObject({ status: 'denied', error: 'Cancelled before execution.' })
    expect(execute).not.toHaveBeenCalled()
  })
  it('keeps oversized or failed execution results uncertain and never reruns them', async () => {
    const { db } = store(), execute = vi.fn(async () => ({ output: '测'.repeat(400_000) })), { instance } = daemon(db, execute), input = call()
    const result = await instance.dispatch(input)
    expect(result.status).toBe('uncertain')
    expect(await instance.dispatch(input)).toEqual(result)
    expect(execute).toHaveBeenCalledTimes(1)
  })
  it('rejects altered arguments and expired or revoked authority even for cached replies', async () => {
    const { db } = store(), { instance, execute, revoke } = daemon(db), input = call()
    await instance.dispatch(input)
    await expect(instance.dispatch({ ...input, operation: { ...input.operation, command: 'changed' } })).rejects.toThrow('different arguments')
    for (const key of ['organizationId', 'userId', 'agentId', 'sessionId', 'runId', 'nodeId', 'nodeEpoch', 'consentId', 'workspaceRef'] as const) {
      await expect(instance.dispatch({ ...input, scope: { ...scope, [key]: key === 'nodeEpoch' ? 'epoch-2' : 'other' } })).rejects.toThrow('scope mismatch')
    }
    await expect(instance.dispatch({ ...input, deadlineAt: Date.now() - 1 })).rejects.toThrow('expired')
    revoke(); await expect(instance.dispatch(input)).rejects.toThrow('scope mismatch')
    expect(execute).toHaveBeenCalledTimes(1)
  })
  it('retains the busy slot until a stopped executor actually settles and discards its late output', async () => {
    const { db } = store()
    let finish!: (value: { output: string }) => void
    const execute = vi.fn(() => new Promise<{ output: string }>(resolve => { finish = resolve }))
    const { instance } = daemon(db, execute), input = call()
    const pending = instance.dispatch(input)
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1))
    await expect(instance.cancel({ ...input, operation: { ...input.operation, command: 'different' } })).rejects.toThrow('does not match')
    await instance.cancel(input)
    const result = await pending
    expect(result.status).toBe('uncertain')
    await expect(instance.dispatch(call('two'))).rejects.toThrow('busy')
    finish({ output: 'late success' })
    await vi.waitFor(async () => expect(await instance.dispatch(input)).toEqual(result))
    expect(db.claimToolCall(input.id, result.digest, toolRunKey(input), true).result).toEqual(result)
  })
  it('aborts when its locally verified connection lease expires', async () => {
    const { db } = store(); vi.useFakeTimers()
    const expires = Date.now() + 500
    const execute = vi.fn((_op: unknown, signal: AbortSignal) => new Promise<{ output: string }>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })))
    const { instance } = daemon(db, execute, () => expires), pending = instance.dispatch(call())
    await vi.advanceTimersByTimeAsync(1000)
    expect((await pending).status).toBe('uncertain')
    expect(execute).toHaveBeenCalledTimes(1)
  })
  it('waits for the executor to stop even when its final receipt cannot be written', async () => {
    const { db } = store()
    let finish!: (value: { output: string }) => void
    const execute = vi.fn(() => new Promise<{ output: string }>(resolve => { finish = resolve }))
    const instance = new RemoteToolDaemon({ journal: {
      claimToolCall: (...args: Parameters<PrivateStore['claimToolCall']>) => db.claimToolCall(...args),
      finishToolCall: () => { throw new Error('Synthetic receipt disk failure.') },
    }, authorize: async () => ({ leaseUntil: Date.now() + 45_000, execute }) })
    daemons.push(instance)
    const pending = instance.dispatch(call())
    const failed = expect(pending).rejects.toThrow('receipt disk failure')
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1))
    let closed = false
    const closing = instance.close().then(() => { closed = true })
    await failed
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(closed).toBe(false)
    finish({ output: 'late output' })
    await closing
    expect(closed).toBe(true)
  })
  it('round trips cloud calls without automatic network retries and rejects forged results', async () => {
    const { db } = store(), { instance, execute } = daemon(db)
    const transport = { execute: vi.fn(async (input: RemoteToolCall) => JSON.parse(JSON.stringify(await instance.dispatch(JSON.parse(JSON.stringify(input)))))) }
    const client = new RemoteToolClient(scope, Date.now() + 60_000, transport)
    const operation = call().operation
    expect(await client.execute('model-call', operation)).toEqual({ output: 'done' })
    expect(await client.execute('model-call', operation)).toEqual({ output: 'done' })
    expect(execute).toHaveBeenCalledTimes(1)
    const dropped = { execute: vi.fn(async (input: RemoteToolCall) => { await instance.dispatch(input); throw new Error('reply lost') }) }
    const loss = new RemoteToolClient(scope, Date.now() + 60_000, dropped)
    await expect(loss.execute('another-call', operation)).rejects.toMatchObject({ status: 'uncertain' })
    expect(dropped.execute).toHaveBeenCalledTimes(1)
    expect(loss.requiresReview).toBe(true)
    await expect(loss.execute('new-id-same-command', operation)).rejects.toMatchObject({ status: 'denied' })
    expect(dropped.execute).toHaveBeenCalledTimes(1)
    const forged = new RemoteToolClient(scope, Date.now() + 60_000, { execute: async input => ({ version: 1, id: input.id, digest: '0'.repeat(64), status: 'completed', output: 'forged' }) })
    await expect(forged.execute('forged', operation)).rejects.toBeInstanceOf(RemoteToolError)
  })
})

describe('remote tools preserve the native authority boundary', () => {
  it('requires a sandbox file delegate instead of reading workspace files in the host', async () => {
    const { root } = store(), workspace = join(root, 'workspace'); mkdirSync(workspace); writeFileSync(join(workspace, 'note.txt'), 'private fixture')
    const context = { workspace, readOnly: false, readRoots: [], executable: process.execPath }
    const operation = { operation: 'read' as const, path: 'note.txt' }, signal = new AbortController().signal
    await expect(remoteToolExecutor(context)(operation, signal)).rejects.toThrow('no host filesystem fallback')
    const sandboxFile = vi.fn(async () => ({ base64: Buffer.from('one\ntwo\nthree').toString('base64') }))
    expect(await remoteToolExecutor({ ...context, sandboxFile })({ ...operation, offset: 2, limit: 1 }, signal)).toEqual({ output: 'two\n[truncated; request a line range]' })
    expect(sandboxFile).toHaveBeenCalledWith(operation, signal)
  })
  it('requires explicit device approval outside the workspace and refuses commands in read-only sessions', async () => {
    const { root } = store(), workspace = join(root, 'workspace'); mkdirSync(workspace)
    const path = join(root, 'outside.txt'); writeFileSync(path, 'outside fixture')
    const approve = vi.fn(async () => false), sandboxCommand = vi.fn(async () => 'sandbox output')
    const context = { workspace, readOnly: false, readRoots: [], executable: process.execPath, approve, sandboxCommand }, signal = new AbortController().signal
    await expect(remoteToolExecutor(context)({ operation: 'read', path }, signal)).rejects.toThrow('not approved')
    expect(approve).toHaveBeenCalledTimes(1)
    await expect(remoteToolExecutor(context)({ operation: 'command', command: 'echo fixture', scope: 'computer', timeoutMs: 1000 }, signal)).rejects.toThrow('not approved')
    expect(sandboxCommand).not.toHaveBeenCalled()
    expect(await remoteToolExecutor(context)({ operation: 'command', command: 'echo fixture', scope: 'workspace', timeoutMs: 1000 }, signal)).toEqual({ output: 'sandbox output' })
    await expect(remoteToolExecutor({ ...context, readOnly: true })({ operation: 'command', command: 'echo fixture', scope: 'workspace', timeoutMs: 1000 }, signal)).rejects.toThrow('read-only')
    expect(readFileSync(path, 'utf8')).toBe('outside fixture')
  })
  it('uses the current saved mode on each tool and keeps read-only authority', async () => {
    const { root } = store(), workspace = join(root, 'workspace'); mkdirSync(workspace)
    const path = join(root, 'outside.txt'), signal = new AbortController().signal
    let mode:'request'|'auto'|'full'='request'
    const approve=vi.fn(async()=>false)
    const context={workspace,readOnly:false,readRoots:[],executable:process.execPath,approve,getPermissionMode:()=>mode}
    const execute=remoteToolExecutor(context),operation={operation:'write' as const,path,content:'fixture'}
    await expect(execute(operation,signal)).rejects.toThrow('not approved')
    mode='full'
    await execute(operation,signal)
    expect(readFileSync(path,'utf8')).toBe('fixture')
    mode='request'
    await expect(execute({...operation,content:'denied'},signal)).rejects.toThrow('not approved')
    mode='auto'
    expect(await execute({operation:'read',path},signal)).toEqual({output:'fixture'})
    await expect(execute(operation,signal)).rejects.toThrow('not approved')
    mode='full'
    await expect(remoteToolExecutor({...context,readOnly:true})(operation,signal)).rejects.toThrow('read-only')
    expect(approve).toHaveBeenCalledTimes(3)
  })
})
