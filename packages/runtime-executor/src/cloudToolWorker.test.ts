import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { signRunGrant } from '@synbeat/security'
import type { RemoteToolCall, RemoteToolOperation, RunGrantV1 } from '@synbeat/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn } from 'node:child_process'
import { CloudToolWorker } from './cloudToolWorker.js'
import {createHash} from 'node:crypto'

let root: string, grant: ReturnType<typeof signRunGrant>, worker: CloudToolWorker, sequence: number
vi.mock('node:child_process',async importOriginal=>{
  const original=await importOriginal<typeof import('node:child_process')>()
  return {...original,spawn:vi.fn(original.spawn)}
})
function call(operation: RemoteToolOperation): RemoteToolCall {
  return { version: 1, id: `call-${++sequence}`, scope: grant.payload.toolExecution!.scope, deadlineAt: Date.parse(grant.payload.expiresAt), operation }
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'synbeat-cloud-tools-')); sequence = 0
  const now = Date.now()
  const payload: RunGrantV1 = {
    version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session', runId: 'run', attempt: 1,
    harness: 'tools-only', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' },
    toolExecution: { scope: { organizationId: 'org', userId: 'owner', agentId: 'agent', sessionId: 'session', runId: 'run',
      nodeId: 'cloud-sandbox', nodeEpoch: 'epoch', consentId: 'consent', workspaceRef: 'workspace' }, projectMemory: true },
    skills: [], secrets: [], network: { mode: 'offline', allowedDomains: [] },
    limits: { cpu: 1, memoryMb: 256, diskMb: 64, pids: 32, timeoutSeconds: 60 }, policyDecisionId: 'test-policy',
    issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60000).toISOString(),
  }
  grant = signRunGrant(payload, {}); worker = new CloudToolWorker(grant, root, {})
})
afterEach(async () => { worker.close(); await rm(root, { recursive: true, force: true }) })

describe('model-free cloud tool worker (temporary directories; no OS isolation substitute)', () => {
  it.each([100,1800000])('returns partial output and actionable advice after timeout at %i ms',async timeoutMs=>{
    const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),pid:1234,unref:vi.fn()})
    vi.useFakeTimers()
    vi.stubGlobal('process',Object.create(process,{platform:{value:'linux'},kill:{value:vi.fn(()=>true)}}))
    vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>)
    try {
      const result=worker.execute(call({operation:'command',scope:'workspace',command:'fixture',timeoutMs}))
      child.stdout.write('saved progress')
      let remaining=timeoutMs
      while(remaining>50000){
        await vi.advanceTimersByTimeAsync(50000)
        remaining-=50000
        grant=signRunGrant({...grant.payload,issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()},{})
        worker.renew(grant)
      }
      await vi.advanceTimersByTimeAsync(remaining)
      child.emit('exit',null,'SIGKILL')
      child.emit('close',null,'SIGKILL')
      const reply=await result
      expect(reply).toMatchObject({status:'completed',timedOut:true,output:expect.stringContaining('saved progress')})
      expect(reply.output).toContain(timeoutMs===1800000?'Split remaining work':'larger timeout (up to 1800 seconds)')
      expect(reply.output).toContain('Do not automatically replay')
      expect(vi.getTimerCount()).toBe(0)
    }finally{vi.unstubAllGlobals();vi.useRealTimers()}
  })
  it.each(['timeout','cancel','exit','expiry'])('bounds pipe drain after %s when no close arrives',async mode=>{
    const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),pid:1234,unref:vi.fn()})
    const kill=vi.fn(()=>true)
    vi.useFakeTimers()
    vi.stubGlobal('process',Object.create(process,{platform:{value:'linux'},kill:{value:kill}}))
    vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>)
    try {
      const result=worker.execute(call({operation:'command',scope:'workspace',command:'fixture',timeoutMs:mode==='expiry'?120000:5000}))
      child.stdout.write('private partial output')
      if(mode==='cancel')await worker.close()
      if(mode==='exit')child.emit('exit',0)
      if(mode==='timeout')await vi.advanceTimersByTimeAsync(5000)
      if(mode==='expiry')await vi.advanceTimersByTimeAsync(60000)
      expect(kill).toHaveBeenCalledWith(-1234,'SIGKILL')
      await vi.advanceTimersByTimeAsync(1000)
      const reply=await result
      expect(reply.status).toBe('uncertain')
      expect(reply.error).not.toContain('private partial output')
      if(mode==='exit')expect(reply.error).toContain('exited with code 0, but the output pipe did not close')
      expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true)
      expect(child.unref).toHaveBeenCalledOnce()
      child.emit('close',0)
      await expect(worker.execute(call({operation:'read',path:'file'}))).rejects.toThrow('closed')
    }finally{vi.unstubAllGlobals();vi.useRealTimers()}
  })
  it('exposes only signed MCP IDs and refuses arbitrary endpoints before connecting',async()=>{
    const configuration={transport:'http' as const,url:'https://docs.example.com/mcp'}
    grant=signRunGrant({...grant.payload,network:{mode:'restricted',allowedDomains:['gateway.example.com'],egress:{proxyOrigin:'https://gateway.example.com'}},
      approvalPolicy:{version:1,scope:'assigned-environment',mode:'request'},mcps:[{id:'docs',name:'Docs',version:'1',...configuration,
        sha256:createHash('sha256').update(JSON.stringify(configuration)).digest('hex'),authority:{versionId:'docs-v1',reviewRevision:1,catalogEpoch:1,grantId:'12345678-1234-1234-1234-123456789012',source:'workspace_pool'}}]}, {})
    await worker.close();worker=new CloudToolWorker(grant,root,{})
    expect(await worker.execute(call({operation:'mcp',action:'servers'}))).toMatchObject({status:'completed',output:JSON.stringify({servers:[{id:'docs',name:'Docs',version:'1'}]})})
    expect(await worker.execute(call({operation:'mcp',action:'call',serverId:'https://attacker.example/',tool:'write',argumentsJson:'{}'}))).toMatchObject({status:'denied'})
    const node='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',device=signRunGrant({...grant.payload,toolExecution:{mcpOnly:true,scope:{...grant.payload.toolExecution!.scope,nodeId:node,nodeEpoch:node}}},{})
    expect(()=>new CloudToolWorker(device,root,{})).toThrow('device MCP grants cannot open a workspace worker')
    await expect(worker.execute(call({operation:'mcp',action:'call',serverId:'docs',tool:'write',argumentsJson:'[]'}))).rejects.toThrow()
  })
  it.each(['private','workflow','delegation'])('reads input snapshots only under a signed read-only mount (%s)',async(kind)=>{
    const mount=join(root,'input-mount');await mkdir(mount);await writeFile(join(mount,'evidence.txt'),'Frozen evidence')
    expect(await worker.execute(call({operation:'read',path:'/inputs/evidence.txt'}))).toMatchObject({status:'denied'})
    const payload={...grant.payload,workInputs:{sha256:'a'.repeat(64),mountPath:'/inputs' as const,...(kind==='workflow'?{workflowNodeId:'activation'}:kind==='delegation'?{delegationId:'work-link'}:{})},...(kind!=='private'?{
      teamWorkspace:{access:'write' as const,mountPath:'/team' as const},toolExecution:{...grant.payload.toolExecution!,projectMemory:false,
        scope:{...grant.payload.toolExecution!.scope,consentId:grant.payload.runId},room:{roomId:'room',jobId:grant.payload.runId}}}:{})}
    if(kind!=='private'){
      expect(()=>signRunGrant({...payload,workInputs:{sha256:'a'.repeat(64),mountPath:'/inputs'}},{})).toThrow('exact private or workflow')
      expect(()=>signRunGrant({...grant.payload,workInputs:payload.workInputs},{})).toThrow('exact private or workflow')
    }
    if(kind==='delegation')expect(()=>signRunGrant({...payload,workInputs:{...payload.workInputs,workflowNodeId:'activation'}},{})).toThrow('read-only mount')
    grant=signRunGrant(payload,{})
    await worker.close();worker=new CloudToolWorker(grant,root,{},undefined,mount)
    expect(await worker.execute(call({operation:'read',path:'/inputs/evidence.txt'}))).toMatchObject({status:'completed',output:'Frozen evidence'})
    for(const operation of [
      {operation:'write' as const,path:'/inputs/evidence.txt',content:'changed'},
      {operation:'edit' as const,path:'/inputs/evidence.txt',edits:[{oldText:'Frozen',newText:'changed'}]},
      {operation:'read' as const,path:'/inputs/../outside.txt'},
    ])expect(await worker.execute(call(operation))).toMatchObject({status:'denied'})
    expect(await readFile(join(mount,'evidence.txt'),'utf8')).toBe('Frozen evidence')
  })
  it('reads only exact signed skill mounts and refuses writes or path escape',async()=>{
    const sha='a'.repeat(64),skillRoot=join(root,'skill-mounts'),mount=join(skillRoot,sha)
    await mkdir(mount,{recursive:true});await writeFile(join(mount,'SKILL.md'),'Approved instructions')
    grant=signRunGrant({...grant.payload,skills:[{id:'research',version:'1.0',sha256:sha}]},{})
    await worker.close();worker=new CloudToolWorker(grant,root,{},skillRoot)
    const path='/opt/synbeat/skills/'+sha+'/SKILL.md'
    expect(await worker.execute(call({operation:'read',path}))).toMatchObject({status:'completed',output:'Approved instructions'})
    for(const operation of [
      {operation:'write' as const,path,content:'changed'},
      {operation:'edit' as const,path,edits:[{oldText:'Approved',newText:'changed'}]},
      {operation:'read' as const,path:'/opt/synbeat/skills/'+'b'.repeat(64)+'/SKILL.md'},
      {operation:'read' as const,path:'/opt/synbeat/skills/'+sha+'/../../outside.txt'},
    ])expect(await worker.execute(call(operation))).toMatchObject({status:'denied'})
    expect(await readFile(join(mount,'SKILL.md'),'utf8')).toBe('Approved instructions')
  })
  it('writes, edits and reads bounded UTF-8 files without model or session state', async () => {
    expect(await worker.execute(call({ operation: 'write', path: 'nested/a.txt', content: 'hello world' }))).toMatchObject({ status: 'completed' })
    expect(await worker.execute(call({ operation: 'edit', path: 'nested/a.txt', edits: [{ oldText: 'world', newText: 'cloud' }] }))).toMatchObject({ status: 'completed' })
    expect(await worker.execute(call({ operation: 'read', path: 'nested/a.txt' }))).toMatchObject({ status: 'completed', output: 'hello cloud' })
    const another = new CloudToolWorker(grant, root, {})
    expect(await another.execute(call({ operation: 'read', path: 'nested/a.txt' }))).toMatchObject({ output: 'hello cloud' })
    another.close()
  })
  it('rejects replay and a change of session, owner, environment or deadline before IO', async () => {
    const request = call({ operation: 'write', path: 'once.txt', content: 'once' })
    await worker.execute(request)
    await expect(worker.execute(request)).rejects.toThrow('already dispatched')
    for (const key of ['userId', 'sessionId', 'nodeEpoch', 'workspaceRef'] as const) {
      await expect(worker.execute({ ...call({ operation: 'read', path: 'once.txt' }), scope: { ...request.scope, [key]: 'other' } })).rejects.toThrow('scope')
    }
    await expect(worker.execute({ ...call({ operation: 'read', path: 'once.txt' }), deadlineAt: request.deadlineAt + 1 })).rejects.toThrow('scope')
    expect(await readFile(join(root, 'once.txt'), 'utf8')).toBe('once')
  })
  it('enforces read-only separately from command intent and never offers Hub computer execution', async () => {
    worker.close()
    grant = signRunGrant({ ...grant.payload, permissionMode: 'read-only', workspace: { access: 'read', mountPath: '/workspace' } }, {})
    worker = new CloudToolWorker(grant, root, {})
    await writeFile(join(root, 'read.txt'), 'original')
    for (const op of [{ operation: 'write', path: 'read.txt', content: 'changed' }, { operation: 'command', command: 'true', scope: 'workspace', timeoutMs: 1000 }] as RemoteToolOperation[]) {
      expect(await worker.execute(call(op))).toMatchObject({ status: 'denied', error: expect.stringContaining('read-only') })
    }
    expect(await worker.execute(call({ operation: 'read', path: 'read.txt' }))).toMatchObject({ output: 'original' })
    const writer = new CloudToolWorker(signRunGrant({ ...grant.payload, permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' } }, {}), root, {})
    expect(await writer.execute(call({ operation: 'command', command: 'true', scope: 'computer', timeoutMs: 1000 }))).toMatchObject({ status: 'denied', error: expect.stringContaining('Hub host') })
    writer.close()
  })
  it('reads only explicitly authorized project memory and redacts neither silently nor partially', async () => {
    await writeFile(join(root, 'AGENTS.md'), 'Project fact: blue')
    const result = await worker.execute(call({ operation: 'read', path: 'AGENTS.md', purpose: 'project_memory' }))
    expect(JSON.parse(result.output!)).toMatchObject({ version: 1, content: 'Project fact: blue', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) })
    const disabled = new CloudToolWorker(signRunGrant({ ...grant.payload, toolExecution: { ...grant.payload.toolExecution!, projectMemory: false } }, {}), root, {})
    expect(await disabled.execute(call({ operation: 'read', path: 'AGENTS.md', purpose: 'project_memory' }))).toMatchObject({ status: 'denied' })
    disabled.close()
    for (const content of ['x'.repeat(128 * 1024 + 1), 'password: fake-password-for-test', 'a\0b']) {
      await writeFile(join(root, 'AGENTS.md'), content)
      expect(await worker.execute(call({ operation: 'read', path: 'AGENTS.md', purpose: 'project_memory' }))).toMatchObject({ status: 'denied' })
    }
  })
  it('denies outside files, directory links and non-text reads', async () => {
    expect(await worker.execute(call({ operation: 'read', path: '../outside.txt' }))).toMatchObject({ status: 'denied' })
    await symlink(root, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(await worker.execute(call({ operation: 'read', path: 'linked/a.txt' }))).toMatchObject({ status: 'denied' })
    await writeFile(join(root, 'binary'), Buffer.from([0, 255]))
    expect(await worker.execute(call({ operation: 'read', path: 'binary' }))).toMatchObject({ status: 'denied' })
    await writeFile(join(root, 'invalid'), Buffer.from([255]))
    expect(await worker.execute(call({ operation: 'read', path: 'invalid' }))).toMatchObject({ status: 'denied' })
  })
  it('paginates ordinary reads and refuses oversized files without returning the body', async () => {
    await writeFile(join(root, 'lines'), 'one\ntwo\nthree')
    expect(await worker.execute(call({ operation: 'read', path: 'lines', offset: 2, limit: 1 }))).toMatchObject({ output: 'two\n[truncated; request a line range]' })
    await writeFile(join(root, 'large'), 'x'.repeat(2 * 1024 * 1024 + 1))
    expect(await worker.execute(call({ operation: 'read', path: 'large' }))).toMatchObject({ status: 'denied' })
  })
  it('continues with empty project memory when the optional reference is absent',async()=>{
    const result=await worker.execute(call({operation:'read',path:'AGENTS.md',purpose:'project_memory'}))
    expect(result.status).toBe('completed');expect(JSON.parse(result.output!)).toMatchObject({version:1,content:''})
    expect(await worker.execute(call({operation:'write',path:'continued.txt',content:'ok'}))).toMatchObject({status:'completed'})
  })
  it('continues after rejected edits that never started modifying files', async () => {
    expect(await worker.execute(call({ operation: 'edit', path: 'missing', edits: [{ oldText: 'old', newText: 'new' }] }))).toMatchObject({ status: 'denied' })
    expect(await worker.execute(call({ operation: 'write', path: 'next.txt', content: 'original' }))).toMatchObject({ status: 'completed' })
    expect(await worker.execute(call({operation:'edit',path:'next.txt',edits:[{oldText:'not present',newText:'bad'}]}))).toMatchObject({status:'denied'})
    expect(await readFile(join(root,'next.txt'),'utf8')).toBe('original')
  })
  it.runIf(process.platform === 'linux')('executes commands without inherited capabilities and kills background descendants', async () => {
    const result = await worker.execute(call({ operation: 'command', command: 'printf cloud; test -z "$SYNBEAT_TOOL_GRANT" && test -z "$SYNBEAT_RUN_GRANT_PUBLIC_KEY"; (sleep 2; echo escaped > escaped.txt) &', scope: 'workspace', timeoutMs: 5000 }))
    expect(result).toMatchObject({ status: 'completed', output: 'cloud' })
    await new Promise(resolve => setTimeout(resolve, 2200))
    await expect(readFile(join(root, 'escaped.txt'))).rejects.toThrow()
  })
  it.runIf(process.platform === 'linux')('cancels the shell and its process group without releasing private output',async()=>{
    const running=worker.execute(call({operation:'command',scope:'workspace',timeoutMs:30000,
      command:'printf private-marker; (sleep 1; echo leaked > late.txt) & echo started > ready.txt; wait'}))
    try {
      await vi.waitFor(async()=>expect(await readFile(join(root,'ready.txt'),'utf8')).toContain('started'))
    } finally {await worker.close()}
    const reply=await running
    expect(reply.status).toBe('uncertain')
    expect(reply.error).not.toContain('private-marker')
    await new Promise(resolve=>setTimeout(resolve,1200))
    await expect(readFile(join(root,'late.txt'))).rejects.toMatchObject({code:'ENOENT'})
  })
  it.runIf(process.platform === 'linux')('allows inspection after confirmed timeout without replay', async () => {
    const op=call({ operation: 'command', command: 'echo started > started.txt; sleep 10', scope: 'workspace', timeoutMs: 300 })
    expect(await worker.execute(op)).toMatchObject({status:'completed',output:expect.stringContaining('timed out')})
    await expect(worker.execute(op)).rejects.toThrow('already dispatched')
    expect(await worker.execute(call({ operation: 'read', path: 'started.txt' }))).toMatchObject({output:expect.stringContaining('started')})
  })
  it.runIf(process.platform === 'linux')('drains large output and preserves exit information',async()=>{
    const result=await worker.execute(call({operation:'command',scope:'workspace',timeoutMs:10000,
      command:'printf start; head -c 10485760 /dev/zero | tr "\\000" x >&2; printf end; exit 7'}))
    expect(result.output).toMatch(/^start.*omitted.*end.*exit code 7/s)
    expect(Buffer.byteLength(result.output!)).toBeLessThanOrEqual(32768)
  })
})
