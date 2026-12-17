import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeRunGrantCapability, runGrantPublicKeyPem, signRunGrant } from '@synbeat/security'
import { remoteToolCallJson, type RemoteToolCall, type RemoteToolResult, type RunGrantV1 } from '@synbeat/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudToolPipe } from './cloudToolPipe.js'

const scope = { organizationId: 'org', userId: 'owner', agentId: 'agent', sessionId: 'session', runId: 'run',
  nodeId: 'cloud-sandbox', nodeEpoch: 'epoch', consentId: 'consent', workspaceRef: 'workspace' }
const pipes: CloudToolPipe[] = []
afterEach(async () => { for (const pipe of pipes.splice(0)) await pipe.close(); vi.useRealTimers() })
function fixture() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() })
  const deadlineAt = Date.now() + 60000
  const pipe = new CloudToolPipe(child as unknown as ChildProcessWithoutNullStreams, scope, deadlineAt); pipes.push(pipe)
  const call: RemoteToolCall = { version: 1, id: 'call-1', scope, deadlineAt, operation: { operation: 'read', path: 'text.txt' } }
  const result: RemoteToolResult = { version: 1, id: call.id, digest: createHash('sha256').update(remoteToolCallJson(call)).digest('hex'), status: 'completed', output: 'hello' }
  return { child, pipe, call, result }
}

describe('cloud tool attach protocol', () => {
  it('ignores late renewal acknowledgements and results after cancellation',async()=>{
    const {pipe,child,call,result}=fixture(),controller=new AbortController()
    call.operation={operation:'command',scope:'workspace',command:'build',timeoutMs:1800000}
    result.digest=createHash('sha256').update(remoteToolCallJson(call)).digest('hex')
    const pending=pipe.execute(call,controller.signal)
    const grant={payloadDigest:'a'.repeat(64),payload:{toolExecution:{scope},expiresAt:new Date(call.deadlineAt+60000).toISOString()}}
    const renewal=pipe.renew(grant as Parameters<typeof pipe.renew>[0])
    const outcomes=Promise.allSettled([pending,renewal])
    controller.abort()
    child.stdout.write(JSON.stringify({type:'renewed',digest:grant.payloadDigest})+'\n'+JSON.stringify(result)+'\n')
    expect((await outcomes).map(x=>x.status)).toEqual(['rejected','rejected'])
    expect(child.kill).toHaveBeenCalledOnce()
    await expect(pipe.execute({...call,id:'next'})).rejects.toThrow('unavailable')
  })
  it.each([true,false])('routes coalesced command and renewal replies, control first %s',async controlFirst=>{
    const {child,pipe,call,result}=fixture()
    call.operation={operation:'command',command:'build',scope:'workspace',timeoutMs:1800000}
    result.digest=createHash('sha256').update(remoteToolCallJson(call)).digest('hex')
    const pending=pipe.execute(call)
    const grant=signRunGrant({version:1,organizationId:'org',workspaceId:'workspace',agentId:'agent',systemSessionId:'session',
      runId:'run',attempt:1,harness:'tools-only',permissionMode:'workspace-write',workspace:{access:'write',mountPath:'/workspace'},
      toolExecution:{scope},skills:[],secrets:[],network:{mode:'offline',allowedDomains:[]},
      limits:{cpu:1,memoryMb:256,diskMb:64,pids:32,timeoutSeconds:120},policyDecisionId:'test-policy',
      issuedAt:new Date().toISOString(),expiresAt:new Date(call.deadlineAt+60000).toISOString()},{})
    const renewed=pipe.renew(grant)
    const lines=[JSON.stringify({type:'renewed',digest:grant.payloadDigest}),JSON.stringify(result)]
    child.stdout.write((controlFirst?lines:lines.reverse()).join('\n')+'\n')
    await renewed
    expect(await pending).toEqual(result)
  })
  it('accepts fragmented valid replies and refuses a duplicate dispatch', async () => {
    const { child, pipe, call, result } = fixture()
    let sent = ''; child.stdin.on('data', data => { sent += data })
    const pending = pipe.execute(call), json = JSON.stringify(result) + '\n'
    child.stdout.write(json.slice(0, 10)); child.stdout.write(json.slice(10))
    expect(await pending).toEqual(result)
    expect(sent).toBe(remoteToolCallJson(call) + '\n')
    await expect(pipe.execute(call)).rejects.toThrow('already dispatched')
  })
  it.each(['digest', 'id', 'json', 'extra-line', 'oversized'])('retires on %s protocol corruption without replay', async kind => {
    const { child, pipe, call, result } = fixture()
    const rejected = expect(pipe.execute(call)).rejects.toThrow('outcome may be unknown')
    child.stdout.write(kind === 'json' ? '{broken}\n' : kind === 'extra-line' ? JSON.stringify(result) + '\n{}\n'
      : kind === 'oversized' ? Buffer.alloc(8 * 1024 * 1024 + 1) : JSON.stringify({ ...result, [kind]: kind === 'id' ? 'wrong' : 'a'.repeat(64) }) + '\n')
    await rejected
    expect(child.kill).toHaveBeenCalledOnce()
    await expect(pipe.execute({ ...call, id: 'new' })).rejects.toThrow('unavailable')
  })
  it('validates scope and concurrent calls before writing to attach', async () => {
    const { child, pipe, call, result } = fixture()
    await expect(pipe.execute({ ...call, scope: { ...scope, sessionId: 'other' } })).rejects.toThrow('scope')
    const pending = pipe.execute(call)
    await expect(pipe.execute({ ...call, id: 'second' })).rejects.toThrow('busy')
    child.stdout.write(JSON.stringify(result) + '\n'); await pending
  })
  it('aborts outstanding IO and will not reuse the same container channel', async () => {
    const { pipe, call, child } = fixture(), controller = new AbortController()
    const pending = expect(pipe.execute(call, controller.signal)).rejects.toThrow('outcome may be unknown')
    controller.abort(); await pending
    expect(child.kill).toHaveBeenCalledOnce()
    await expect(pipe.execute({ ...call, id: 'another' })).rejects.toThrow('unavailable')
  })
  it('retires after an uncertain result', async () => {
    const { child, pipe, call, result } = fixture()
    const pending = pipe.execute(call)
    child.stdout.write(JSON.stringify({ ...result, status: 'uncertain', output: undefined, error: 'Partial mutation.' }) + '\n')
    expect(await pending).toMatchObject({ status: 'uncertain' })
    await expect(pipe.execute({ ...call, id: 'later' })).rejects.toThrow('unavailable')
  })
  it('retires a silent worker at the signed deadline', async () => {
    vi.useFakeTimers()
    const { pipe, call, child } = fixture()
    const rejected = expect(pipe.execute(call)).rejects.toThrow('outcome may be unknown')
    await vi.advanceTimersByTimeAsync(60001); await rejected
    expect(child.kill).toHaveBeenCalledOnce()
  })
  it('speaks to the compiled model-free worker in an isolated temporary project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synbeat-cloud-pipe-')), now = Date.now()
    const payload: RunGrantV1 = { version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session',
      runId: 'run', attempt: 1, harness: 'tools-only', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' },
      toolExecution: { scope }, skills: [], secrets: [], network: { mode: 'offline', allowedDomains: [] },
      limits: { cpu: 1, memoryMb: 256, diskMb: 64, pids: 32, timeoutSeconds: 60 }, policyDecisionId: 'test-policy',
      issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60000).toISOString() }
    const grant = signRunGrant(payload, {})
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../../runtime-executor/dist/cloud-tool-worker.js', import.meta.url))], {
      cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), SYNBEAT_TOOL_GRANT: encodeRunGrantCapability(grant),
        SYNBEAT_RUN_GRANT_PUBLIC_KEY: runGrantPublicKeyPem({}), NODE_ENV: 'production' },
    })
    const exit = once(child, 'close'), pipe = new CloudToolPipe(child, scope, Date.parse(payload.expiresAt)); pipes.push(pipe)
    try {
      const call: RemoteToolCall = { version: 1, id: 'write', scope, deadlineAt: Date.parse(payload.expiresAt), operation: { operation: 'write', path: 'project.txt', content: 'fixture only' } }
      expect(await pipe.execute(call)).toMatchObject({ status: 'completed' })
      expect(await pipe.execute({ ...call, id: 'read', operation: { operation: 'read', path: 'project.txt' } })).toMatchObject({ output: 'fixture only' })
      expect(await readFile(join(root, 'project.txt'), 'utf8')).toBe('fixture only')
      expect(await pipe.execute({ ...call, id: 'outside', operation: { operation: 'read', path: '../outside' } })).toMatchObject({ status: 'denied' })
      for (let index = 0; index < 40; index++) {
        await pipe.deauthorize()
        await expect(pipe.execute({ ...call, id: 'idle-' + index })).rejects.toThrow('unavailable')
        const runId = 'rotation-' + index
        const next = signRunGrant({ ...payload, runId, toolExecution: { scope: { ...scope, runId, nodeEpoch: runId } } }, {})
        await pipe.authorize(next)
        expect(await pipe.execute({ ...call, id: 'read-' + index, scope: next.payload.toolExecution!.scope,
          operation: { operation: 'read', path: 'project.txt' } })).toMatchObject({ output: 'fixture only' })
      }
      await pipe.deauthorize()
      await expect(pipe.authorize(grant)).rejects.toThrow('control channel ended')

    } finally { await pipe.close(); await exit; await rm(root, { recursive: true, force: true }) }
  })
  it.runIf(process.platform === 'linux')('keeps one real foreground shell alive across two signed renewals',async()=>{
    const root=await mkdtemp(join(tmpdir(),'synbeat-long-shell-')),start=Date.now()
    const issue=(seconds:number)=>signRunGrant({
      version:1,organizationId:'org',workspaceId:'workspace',agentId:'agent',systemSessionId:'session',
      runId:'run',attempt:1,harness:'tools-only',permissionMode:'workspace-write',workspace:{access:'write',mountPath:'/workspace'},
      toolExecution:{scope},skills:[],secrets:[],network:{mode:'offline',allowedDomains:[]},
      limits:{cpu:1,memoryMb:256,diskMb:64,pids:32,timeoutSeconds:seconds},policyDecisionId:'test-policy',
      issuedAt:new Date().toISOString(),expiresAt:new Date(start+seconds*1000).toISOString(),
    },{})
    const child=spawn(process.execPath,[fileURLToPath(new URL('../../../runtime-executor/dist/cloud-tool-worker.js',import.meta.url))],{
      cwd:root,stdio:['pipe','pipe','pipe'],env:{SYNBEAT_TOOL_GRANT:encodeRunGrantCapability(issue(5)),
        SYNBEAT_RUN_GRANT_PUBLIC_KEY:runGrantPublicKeyPem({}),NODE_ENV:'production'},
    })
    const exit=once(child,'close'),pipe=new CloudToolPipe(child,scope,start+5000)
    try {
      const running=pipe.execute({version:1,id:'long',scope,deadlineAt:start+5000,
        operation:{operation:'command',scope:'workspace',command:'echo $$ >> starts; sleep 8; printf finished',timeoutMs:15000}})
      const renewal=(async()=>{
        await new Promise(resolve=>setTimeout(resolve,2000))
        await pipe.renew(issue(7))
        await new Promise(resolve=>setTimeout(resolve,2000))
        await pipe.renew(issue(20))
      })()
      const [result]=await Promise.all([running,renewal])
      expect(result).toMatchObject({status:'completed',output:'finished'})
      expect((await readFile(join(root,'starts'),'utf8')).trim()).toMatch(/^\d+$/)
    } finally {await pipe.close();await exit;await rm(root,{recursive:true,force:true})}
  },25000)
  it('renews an active worker grant without restarting the worker and rejects widened renewal boundaries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synbeat-cloud-pipe-renew-')), now = Date.now()
    const payload: RunGrantV1 = { version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session',
      runId: 'run-renew', attempt: 1, harness: 'tools-only', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' },
      toolExecution: { scope: { ...scope, runId: 'run-renew' } }, skills: [], secrets: [], network: { mode: 'offline', allowedDomains: [] },
      limits: { cpu: 1, memoryMb: 256, diskMb: 64, pids: 32, timeoutSeconds: 60 }, policyDecisionId: 'test-policy',
      issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60000).toISOString() }
    const grant = signRunGrant(payload, {})
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../../runtime-executor/dist/cloud-tool-worker.js', import.meta.url))], {
      cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), SYNBEAT_TOOL_GRANT: encodeRunGrantCapability(grant),
        SYNBEAT_RUN_GRANT_PUBLIC_KEY: runGrantPublicKeyPem({}), NODE_ENV: 'production' },
    })
    const exit = once(child, 'close'), pipe = new CloudToolPipe(child, payload.toolExecution!.scope, Date.parse(payload.expiresAt)); pipes.push(pipe)
    try {
      const call1: RemoteToolCall = { version: 1, id: 'write-1', scope: payload.toolExecution!.scope, deadlineAt: Date.parse(payload.expiresAt), operation: { operation: 'write', path: 'notes.txt', content: 'phase-1' } }
      expect(await pipe.execute(call1)).toMatchObject({ status: 'completed' })

      const renewedExpiresAt = new Date(now + 120000).toISOString()
      const renewed = signRunGrant({ ...payload, limits: { ...payload.limits, timeoutSeconds: 120 }, issuedAt: new Date(now).toISOString(), expiresAt: renewedExpiresAt }, {})
      await pipe.renew(renewed)

      // Old deadline is rejected immediately after renewal; new deadline executes cleanly in the same worker.
      await expect(pipe.execute({ ...call1, id: 'stale-read', operation: { operation: 'read', path: 'notes.txt' } })).rejects.toThrow('scope')
      expect(await pipe.execute({ ...call1, id: 'read-2', deadlineAt: Date.parse(renewedExpiresAt), operation: { operation: 'read', path: 'notes.txt' } })).toMatchObject({ status: 'completed', output: 'phase-1' })

      // Non-advancing renewal is refused before hitting the worker.
      await expect(pipe.renew(grant)).rejects.toThrow('advance the deadline')

      // Changing any boundary field (e.g. memoryMb) causes the compiled worker to reject and retire.
      const widened = signRunGrant({ ...payload, limits: { ...payload.limits, memoryMb: 512, timeoutSeconds: 180 }, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 180000).toISOString() }, {})
      await expect(pipe.renew(widened)).rejects.toThrow('control channel ended')
    } finally { await pipe.close(); await exit; await rm(root, { recursive: true, force: true }) }
  })
})
