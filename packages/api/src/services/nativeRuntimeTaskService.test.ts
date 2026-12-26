import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { closeDatabase, getDatabase, getRawDatabase, HttpError, initDatabase, type AuthUserRow } from '@synbeat/core'
import { nativeRuntimeGrantBoundary, nativeRuntimeInstructionsDigest, verifyNativeRuntimeRunGrant } from '@synbeat/security'
import { desktopNodeCapabilities } from '@synbeat/types'
import { NativeCodexHost, NativeCodexJournal, ExecutorApprovalBridge } from '../../../runtime-executor/dist/index.js'
import { createAgentRuntimeBindingRoutes } from '../routes/nativeRuntimeConnections.js'
import { createExecutionNodeRoutes } from '../routes/executionNodes.js'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { NativeRemoteRelay } from './nativeRemote.js'
import { NativeRuntimeConnectionService } from './nativeRuntimeConnectionService.js'
import { ExecutionNodeService, type ExecutionNode } from './executionNodeService.js'
import { NativeRuntimeTaskService, type NativeRuntimeConfiguration } from './nativeRuntimeTaskService.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { DeviceWorkspaceService } from './deviceWorkspaceService.js'

const pair = generateKeyPairSync('ed25519')
const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const alice = { id: 1, username: 'alice', role: 'user', __jwtPayload: { org_id: 'org' } } as unknown as AuthUserRow
const bob = { id: 2, username: 'bob', role: 'admin', __jwtPayload: { org_id: 'org' } } as unknown as AuthUserRow
const device = 'desktop-11111111-1111-1111-1111-111111111111'
let root: string, dbPath: string, now: number, connectionId: string
let service: NativeRuntimeTaskService, connections: NativeRuntimeConnectionService, configuration: NativeRuntimeConfiguration
const insert = (table: string, values: Record<string, string | number | null>) => {
  const keys = Object.keys(values)
  getRawDatabase().prepare('INSERT INTO ' + table + '(' + keys.join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')').run(...Object.values(values))
}
const node = () => getRawDatabase().prepare("SELECT * FROM desktop_execution_nodes WHERE id='node'").get() as ExecutionNode
const request = () => ({ request_id: 'request', message: 'Fixture approval', connection_id: connectionId, binding_revision: 1, workspace_grant_id: 'consent' })
const submit = () => service.submit(alice, 'agent', 'session', request())
const poll = (active: string[] = []) => service.poll(alice, node(), { version: 1, active })
const get = (id: string) => service.get(alice, 'agent', 'session', id)
const report = (id: string, outcome: string) => service.report(alice, node(), id, { version: 1, outcome })
const advance = (ms: number) => { now += ms; getRawDatabase().prepare('UPDATE desktop_execution_nodes SET heartbeat_at=?').run(new Date(now).toISOString()) }
beforeEach(() => {
  closeDatabase(); now = Date.now()
  vi.stubEnv('SYNBEAT_RUN_GRANT_PRIVATE_KEY', privateKey)
  root = mkdtempSync(join(tmpdir(), 'synbeat-native-task-')); dbPath = join(root, 'hub.sqlite'); initDatabase(dbPath)
  configuration = { credentialGeneration: 1, runtimeVersion: '0.163.0-alpha.10.2', binaryDigest: 'a'.repeat(64),
    permissionProfileId: 'synbeat_project', permissionProfileDigest: 'b'.repeat(64), nativeModelId: 'native-model', instructionsDigest: nativeRuntimeInstructionsDigest('fixture instructions') }
  service = new NativeRuntimeTaskService({ now: () => now, resolveConfiguration: () => configuration })
  connections = new NativeRuntimeConnectionService(() => now)
  insert('agents', { id: 'agent', organization_id: 'org', name: 'Assistant', harness_kind: 'pi', created_by: 'alice', created_at: 'now', updated_at: 'now' })
  insert('desktop_execution_nodes', { id: 'node', organization_id: 'org', user_id: 1, device_id: device, epoch: 'epoch', token_hash: createHash('sha256').update('node-token').digest('hex'), name: 'PC', heartbeat_at: new Date(now).toISOString() })
  insert('sessions', { id: 'session', organization_id: 'org', agent_id: 'agent', user_id: 1, scope: 'private', runtime_session_json: JSON.stringify({ type: 'pi', id: 'session', metadata: { execution_location: 'hub-loop' } }), created_at: 'now' })
  insert('agent_device_workspace_grants', { id: 'consent', organization_id: 'org', user_id: 1, agent_id: 'agent', node_id: 'node', workspace_ref: 'workspace', workspace_name: 'Project', read_only: 0, project_memory: 0 })
  connectionId = connections.register(alice, { device_id: device, harness_kind: 'codex' }).id
  connections.bind(alice, 'agent', { connection_id: connectionId, expected_revision: 0 })
})
afterEach(() => {
  closeDatabase(); vi.unstubAllEnvs()
  if (!relative(tmpdir(), root).startsWith('synbeat-native-task-')) throw new Error('Unexpected fixture path')
  rmSync(root, { recursive: true, force: true })
})

describe('Hub native task authority and delivery', () => {
  it('selects a native directory without a managed provider and blocks switching during native work', () => {
    const db = getRawDatabase(), directories = new DeviceWorkspaceService(() => now)
    const id = '11111111-1111-4111-8111-111111111111', next = '22222222-2222-4222-8222-222222222222'
    db.prepare("UPDATE desktop_execution_nodes SET capabilities_json=? WHERE id='node'").run(JSON.stringify(desktopNodeCapabilities(['pi'],'win32',false,true,false,true)))
    db.prepare("UPDATE agent_device_workspace_grants SET id=? WHERE id='consent'").run(id)
    insert('agent_device_workspace_grants', { id: next, organization_id: 'org', user_id: 1, agent_id: 'agent', node_id: 'node', workspace_ref: 'other-workspace', workspace_name: 'Other', read_only: 1, project_memory: 0 })
    expect(() => directories.select(alice, 'agent', 'session', id, 'device_loop')).toThrow('Codex')
    directories.select(alice, 'agent', 'session', id, 'cloud_loop')
    expect(db.prepare('SELECT enabled,workspace_ref FROM remote_tool_bindings WHERE session_id=?').get('session')).toMatchObject({ enabled: 1, workspace_ref: 'workspace' })
    service.submit(alice, 'agent', 'session', { ...request(), workspace_grant_id: id })
    expect(() => directories.select(alice, 'agent', 'session', next, 'cloud_loop')).toThrow('停止当前任务')
  })
  const preparation = () => ({ version: 1, agentId: 'agent', sessionId: 'session', connectionId, bindingRevision: 1, workspaceGrantId: 'consent', configuration })
  it('uses fresh authenticated device configuration without a test resolver and expires it', () => {
    service = new NativeRuntimeTaskService({ now: () => now })
    expect(() => submit()).toThrow('启动器')
    service.prepare(alice, node(), preparation())
    const task = submit()
    expect(poll()[0].start?.grant.payload).toMatchObject(configuration)
    advance(20000)
    service.prepare(alice, node(), preparation())
    poll([task.id])
    advance(30000)
    expect(get(task.id).state).toBe('running')
    advance(16000)
    expect(get(task.id).state).toBe('unknown')
  })
  it('rejects foreign, stale and path-bearing device configuration and invalidates changed runtime bits', () => {
    service = new NativeRuntimeTaskService({ now: () => now })
    expect(() => service.prepare(bob, node(), preparation())).toThrow()
    for (const extra of [{ ready: true }, { bindingRevision: 2 }, { workspaceGrantId: 'missing' }, { configuration: { ...configuration, cwd: root } }, { configuration: { ...configuration, binaryDigest: 'invalid' } }]) {
      expect(() => service.prepare(alice, node(), { ...preparation(), ...extra })).toThrow()
    }
    service.prepare(alice, node(), preparation())
    const task = submit(); poll()
    service.prepare(alice, node(), { ...preparation(), configuration: { ...configuration, credentialGeneration: 2 } })
    expect(get(task.id).state).toBe('unknown')
  })
  it('keeps production disabled and refuses unsigned queueing even with a test launcher', () => {
    expect(() => new NativeRuntimeTaskService().submit(alice, 'agent', 'session', request())).toThrow('启动器')
    vi.stubEnv('SYNBEAT_RUN_GRANT_PRIVATE_KEY', '')
    expect(() => submit()).toThrow()
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM native_runtime_tasks').get()).toEqual({ n: 0 })
  })
  it('rejects foreign owners, workers and client-supplied runtime authority', () => {
    for (const user of [bob, { ...alice, __jwtPayload: { org_id: 'other' } }, { ...alice, token_use: 'worker' }, { ...alice, __jwtPayload: { org_id: 'org', token_use: 'worker' } }]) {
      expect(() => service.submit(user as AuthUserRow, 'agent', 'session', request())).toThrow()
    }
    for (const extra of [{ ready: true }, { binaryDigest: 'c'.repeat(64) }, { providerId: 'provider' }, { token: 'secret' }, { workspace: root }, { binding_revision: 2 }, { workspace_grant_id: 'missing' }]) {
      expect(() => service.submit(alice, 'agent', 'session', { ...request(), ...extra })).toThrow()
    }
  })
  it('persists exact idempotency and never mints managed model grants', () => {
    const task = submit()
    expect(submit()).toEqual(task)
    expect(() => service.submit(alice, 'agent', 'session', { ...request(), message: 'changed' })).toThrow('改写')
    closeDatabase(); initDatabase(dbPath)
    expect(submit().id).toBe(task.id)
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM run_grants').get()).toEqual({ n: 0 })
    expect(JSON.stringify(task)).not.toMatch(/message|configuration|credential|token|signature|epoch/)
  })
  it('claims once, renews only acknowledged tasks and preserves every signed boundary field', () => {
    const task = submit(), start = poll()[0].start!
    expect(verifyNativeRuntimeRunGrant(start.grant, publicKey, now)).toBe(true)
    expect(start.grant.payload).toMatchObject({ connectionId, bindingRevision: 1, nodeEpoch: 'epoch', runId: task.id, workspaceRef: 'workspace', nativeModelId: 'native-model' })
    expect(start.query).toBe(request().message)
    advance(1000)
    expect(poll()[0]).toMatchObject({ task: { state: 'running' } })
    expect(poll()[0].start).toBeUndefined()
    expect(poll()[0].renewal).toBeUndefined()
    const renewal = poll([task.id])[0].renewal!
    expect(verifyNativeRuntimeRunGrant(renewal, publicKey, now)).toBe(true)
    expect(nativeRuntimeGrantBoundary(renewal.payload)).toBe(nativeRuntimeGrantBoundary(start.grant.payload))
    expect(poll([task.id])[0].renewal).toBeUndefined()
  })
  it('does not replay a lost delivery or revive a lease gap after the Hub restarts', () => {
    const task = submit(); poll()
    closeDatabase(); initDatabase(dbPath); advance(45_001)
    expect(poll([task.id])[0]).toEqual({ task: expect.objectContaining({ state: 'unknown', requiresReview: true }) })
    expect(submit().state).toBe('unknown')
    expect(report(task.id, 'completed').state).toBe('unknown')
    expect(() => connections.bind(alice, 'agent', { connection_id: null, expected_revision: 1 })).toThrow('在途任务')
    expect(() => service.submit(alice, 'agent', 'session', { ...request(), request_id: 'new' })).toThrow('待检查')
  })
  it('cancels before dispatch without launch and stops renewing after in-flight cancellation', () => {
    const queued = submit()
    expect(service.cancel(alice, 'agent', 'session', queued.id).state).toBe('cancelled')
    expect(poll()).toEqual([])
    const running = service.submit(alice, 'agent', 'session', { ...request(), request_id: 'second' }); poll()
    expect(service.cancel(alice, 'agent', 'session', running.id).state).toBe('cancelling')
    advance(1000)
    expect(poll([running.id])[0]).toEqual({ task: expect.objectContaining({ state: 'cancelling' }) })
    expect(report(running.id, 'cancelled').state).toBe('cancelled')
    expect(report(running.id, 'cancelled').state).toBe('cancelled')
    expect(() => report(running.id, 'completed')).toThrow('改写')
  })
  it.each(['queued', 'running'] as const)('invalidates a %s task on connection revocation without losing native intent', state => {
    const task = submit(); if (state === 'running') poll()
    connections.revoke(alice, connectionId)
    expect(get(task.id).state).toBe(state === 'queued' ? 'cancelled' : 'unknown')
    expect(connections.binding(alice, 'agent').access?.connectionId).toBe(connectionId)
    expect(poll([task.id])[0].renewal).toBeUndefined()
  })
  it.each(['DELETE FROM agent_device_workspace_grants', 'UPDATE agent_device_workspace_grants SET read_only=1', 'UPDATE agent_runtime_bindings SET revision=2', 'UPDATE desktop_execution_nodes SET revoked=1'])('durably invalidates authority: %s', sql => {
    const task = submit(); poll(); getRawDatabase().exec(sql)
    expect(getRawDatabase().prepare('SELECT state FROM native_runtime_tasks WHERE id=?').get(task.id)).toEqual({ state: 'unknown' })
    expect(get(task.id).requiresReview).toBe(true)
  })
  it('a re-registered device cannot claim, renew or report tasks from its previous login', () => {
    const task = submit(), oldNode = node(); poll()
    new ExecutionNodeService(() => now).register(alice, device, 'PC')
    expect(get(task.id).state).toBe('unknown')
    expect(() => service.poll(alice, oldNode, { version: 1, active: [task.id] })).toThrow('设备授权')
    expect(() => poll([task.id])).toThrow('实例')
    expect(() => report(task.id, 'completed')).toThrow('尚未领取')
    expect(poll()).toEqual([])
  })
  it.each([
    { credentialGeneration: 2 }, { runtimeVersion: '0.164.0' }, { binaryDigest: 'c'.repeat(64) },
    { permissionProfileId: 'different' }, { permissionProfileDigest: 'd'.repeat(64) }, { nativeModelId: 'different' }, { instructionsDigest: 'e'.repeat(64) },
  ])('refuses renewal when the trusted host configuration changes: %j', change => {
    const task = submit(); poll(); Object.assign(configuration, change); advance(1000)
    expect(poll([task.id])[0]).toEqual({ task: expect.objectContaining({ state: 'unknown' }) })
  })
  it('does not grant more filesystem authority than current workspace consent', () => {
    getRawDatabase().prepare('UPDATE agent_device_workspace_grants SET read_only=1').run()
    submit()
    expect(poll()[0].start?.grant.payload.permissionMode).toBe('read-only')
  })
  it('bounds total task duration, including continually renewed tasks', () => {
    const task = submit(); poll()
    for (let i = 0; i < 59; i++) { advance(30_000); expect(poll([task.id])[0].task.state).toBe('running') }
    advance(30_000)
    expect(poll([task.id])[0].task.state).toBe('unknown')
  })
  it('keeps unknown outcomes locked across Agents sharing a workspace', () => {
    const task = submit(); poll(); report(task.id, 'unknown')
    insert('agents', { id: 'second', organization_id: 'org', name: 'Second', harness_kind: 'pi', created_by: 'alice', created_at: 'now', updated_at: 'now' })
    insert('sessions', { id: 'second-session', organization_id: 'org', agent_id: 'second', user_id: 1, scope: 'private', runtime_session_json: JSON.stringify({ type: 'pi', id: 'second-session', metadata: { execution_location: 'hub-loop' } }), created_at: 'now' })
    insert('agent_device_workspace_grants', { id: 'second-consent', organization_id: 'org', user_id: 1, agent_id: 'second', node_id: 'node', workspace_ref: 'workspace', workspace_name: 'Project', read_only: 0, project_memory: 0 })
    connections.bind(alice, 'second', { connection_id: connectionId, expected_revision: 0 })
    expect(() => service.submit(alice, 'second', 'second-session', { ...request(), request_id: 'second', workspace_grant_id: 'second-consent' })).toThrow('待检查')
  })
  it('does not reuse a native request in the managed path after switching sources', () => {
    const task = submit(); poll(); report(task.id, 'completed')
    connections.bind(alice, 'agent', { connection_id: null, expected_revision: 1 })
    expect(() => new PrivateExecutionControlService(() => now).submit(alice, 'agent', 'session', request())).toThrow('原生执行')
  })
  it('preserves the database execution fence even if binding metadata is removed', () => {
    const task = submit(); poll()
    getRawDatabase().prepare('DELETE FROM agent_runtime_bindings').run()
    expect(get(task.id).state).toBe('unknown')
    insert('runs', { id: 'old', organization_id: 'org', session_id: 'session', state: 'completed', started_at: 'now' })
    expect(() => getRawDatabase().prepare("UPDATE runs SET state='running' WHERE id='old'").run()).toThrow('原生任务')
    expect(() => insert('private_execution_tasks', { id: 'managed', organization_id: 'org', user_id: 1, agent_id: 'agent', session_id: 'session', node_id: 'node', consent_id: 'consent', workspace_ref: 'workspace', request_id: 'new', message: 'work', state: 'queued', created_at: 'now' })).toThrow('原生任务')
  })
  it('drops unclaimed expired work and refuses to dispatch into a closed session', () => {
    const task = submit(); advance(30 * 60_000)
    expect(poll()[0].task.state).toBe('cancelled')
    expect(submit().id).toBe(task.id)
    const next = service.submit(alice, 'agent', 'session', { ...request(), request_id: 'next' })
    getRawDatabase().prepare("UPDATE sessions SET closed_at='closed' WHERE id='session'").run()
    expect(poll()[0].task).toMatchObject({ id: next.id, state: 'cancelled' })
  })
  it('rejects unsolicited results, local details and malformed or foreign poll identities', () => {
    const task = submit()
    expect(() => report(task.id, 'completed')).toThrow('尚未领取')
    poll()
    for (const input of [{ version: 1, outcome: 'completed', output: 'private' }, { version: 1, outcome: 'unknown', credential: 'secret' }, { version: 1, outcome: 'running' }]) expect(() => service.report(alice, node(), task.id, input)).toThrow('格式')
    expect(() => service.poll(bob, node(), { version: 1, active: [] })).toThrow('授权')
    expect(() => service.poll(alice, node(), { version: 1, active: [task.id, task.id] })).toThrow('格式')
    expect(() => poll(['foreign-task'])).toThrow('不存在')
    expect(() => service.cancel(bob, 'agent', 'session', task.id)).toThrow('不存在')
  })
})

describe('native task HTTP and device host integration', { timeout: 15_000 }, () => {
  const app = (tasks: NativeRuntimeTaskService) => {
    const router = new Hono()
    router.use('*', async (c, next) => { c.set('user', alice); await next() })
    router.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 400 : 500))
    router.route('/api/agents', createAgentRuntimeBindingRoutes(tasks))
    router.route('/api/hub/runtime', createExecutionNodeRoutes(new HubDatabaseAdapter(getDatabase(), 'org'), fetch, tasks))
    return router
  }
  it('reports only bounded durations from one relay, without disclosing the command or response',async()=>{
    const log=vi.spyOn(console,'info').mockImplementation(()=>{})
    try{
      const relay=new NativeRemoteRelay(true)
      const target={organizationId:'hidden-org',userId:2,nodeId:'hidden-device',epoch:'epoch',connectionId:'cli',bindingRevision:1,harness:'codex' as const}
      const control=new AbortController()
      relay.poll(target)
      const wait=relay.wait(()=>target,control.signal)
      const reply=relay.exchange('agent','session',{connectionId:'cli',bindingRevision:1,action:{kind:'submit',message:'hidden-query',requestId:'req',workspaceGrantId:'grant'}},control.signal,()=>target)
      const [cmd]=await wait
      expect(cmd.measure).toBe(true)
      const body={output:'hidden-result'}
      await expect(relay.answer(target,cmd.id,{status:201,body,timings:{path:'private'}})).rejects.toThrow('格式')
      await relay.answer(target,cmd.id,{status:201,body,timings:{desktopMs:13,prepareMs:7}})
      expect(await reply).toEqual({status:201,body})
      expect(log).toHaveBeenLastCalledWith('native-relay',expect.objectContaining({action:'submit',status:201,desktopMs:13,prepareMs:7,
        queueMs:expect.any(Number),firstReplyMs:expect.any(Number),totalMs:expect.any(Number)}))
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/hidden|private|grant|epoch/)
    }finally{log.mockRestore()}
  })
  it('leaves a phone command for the listening long poll instead of claiming it on the short poll',async()=>{
    const router=app(service),base='/api/agents/agent/sessions/session/native-tasks/remote'
    const headers={'Content-Type':'application/json','x-synbeat-node-epoch':'epoch','x-synbeat-node-token':'node-token','x-synbeat-native-remote':'1'}
    const pollRemote=async()=>await (await router.request('/api/hub/runtime/nodes/node/poll',{method:'POST',headers,
      body:JSON.stringify({commandCursors:{},native_execution:{version:1,active:[]}})})).json()
    expect(await pollRemote()).toMatchObject({remote:[],remoteWait:true})
    const listening=router.request('/api/hub/runtime/nodes/node/native-tasks/remote-wait',{method:'POST',headers,body:'{}'})
    const device={organizationId:'org',userId:alice.id,nodeId:'node',epoch:'epoch'}
    await vi.waitFor(()=>expect(service.remote.waiting(device)).toBe(true))
    const phone=router.request(base,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({connectionId,bindingRevision:1,action:{kind:'view'}})})
    // The short poll saw the device and advertised the long poll, but took nothing.
    const polled=await pollRemote()
    expect(polled.remoteWait).toBe(true);expect(polled.remote??[]).toEqual([])
    const batch=await (await listening).json()
    expect(batch.remote).toHaveLength(1)
    expect(batch.remote[0].action).toEqual({kind:'view'})
    expect((await router.request('/api/hub/runtime/nodes/node/native-tasks/remote/'+batch.remote[0].id,{method:'POST',headers,
      body:JSON.stringify({status:200,body:{items:[]}})})).status).toBe(200)
    expect((await phone).status).toBe(200)
    expect(service.remote.waiting(device)).toBe(false)
    // Without a listener the short poll claims again immediately.
    const next=router.request(base,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({connectionId,bindingRevision:1,action:{kind:'folders'}})})
    const claimed=await vi.waitFor(async()=>{const polled=await pollRemote();expect(polled.remote).toHaveLength(1);return polled.remote![0]})
    expect(claimed.action).toEqual({kind:'folders'})
    expect((await router.request('/api/hub/runtime/nodes/node/native-tasks/remote/'+claimed.id,{method:'POST',headers,
      body:JSON.stringify({status:200,body:{items:[]}})})).status).toBe(200)
    expect((await next).status).toBe(200)
  })
  it('relays a private request only once to the bound authenticated desktop and rechecks its owner',async()=>{
    const router=app(service),base='/api/agents/agent/sessions/session/native-tasks/remote'
    const headers={'Content-Type':'application/json','x-synbeat-node-epoch':'epoch','x-synbeat-node-token':'node-token','x-synbeat-native-remote':'1'}
    const pollRemote=async()=>await (await router.request('/api/hub/runtime/nodes/node/poll',{method:'POST',headers,
      body:JSON.stringify({commandCursors:{},native_execution:{version:1,active:[]}})})).json()
    const send=(action:object={kind:'folders'},revision=1)=>router.request(base,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({connectionId,bindingRevision:revision,action})})
    const answer=(id:string,token='node-token')=>router.request('/api/hub/runtime/nodes/node/native-tasks/remote/'+id,{
      method:'POST',headers:{...headers,'x-synbeat-node-token':token},body:JSON.stringify({status:200,body:{items:['folder']}})})
    expect((await send()).status).toBe(503)
    expect(await pollRemote()).toMatchObject({remote:[],remoteWait:true})
    const waitPath='/api/hub/runtime/nodes/node/native-tasks/remote-wait'
    const wait=(signal?:AbortSignal)=>router.request(waitPath,{method:'POST',headers,body:'{}',signal})
    const aborted=new AbortController()
    const cancelled=wait(aborted.signal)
    aborted.abort()
    expect(await (await cancelled).json()).toEqual({remote:[]})
    const listening=wait()
    const phone=send({kind:'view'})
    const firstBatch=await (await listening).json()
    expect(firstBatch.remote).toHaveLength(1)
    expect(firstBatch.remote[0].action).toEqual({kind:'view'})
    expect((await pollRemote()).remote).toEqual([])
    expect((await answer(firstBatch.remote[0].id)).status).toBe(200)
    expect((await phone).status).toBe(200)
    expect((await send({kind:'view',path:'local file'})).status).toBe(422)
    expect((await send({kind:'warm',workspaceGrantId:'grant',message:'draft'})).status).toBe(422)
    expect((await send({kind:'permission',mode:'bypass'})).status).toBe(422)
    expect((await send({kind:'projects',path:'local file'})).status).toBe(422)
    const projectFiles={kind:'projectFiles',workspaceGrantId:'grant',operation:'directory',path:''}
    for(const invalid of [{operation:'edit',path:'note.txt'},{operation:'read'},{path:'.git'},{path:'../outside'},{path:'C:/tool'},{root:'outside'}])
      expect((await send({...projectFiles,...invalid})).status).toBe(422)
    expect((await send({kind:'history',workspaceGrantId:'grant',operation:'preview',path:'file'})).status).toBe(422)
    expect((await send({kind:'history',workspaceGrantId:'grant',operation:'resume'})).status).toBe(422)
    expect((await router.request(base.replace('/session/','/native-draft/'),{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({connectionId,bindingRevision:1,action:{kind:'submit',workspaceGrantId:'grant',requestId:'draft',message:'hello'}})})).status).toBe(422)
    expect((await send({kind:'projects',projectId:'../other'})).status).toBe(422)
    expect((await send({kind:'codexFork',workspaceGrantId:'grant',threadId:'foreign'})).status).toBe(422)
    expect((await send({kind:'codexWriter',workspaceGrantId:'grant',path:'project'})).status).toBe(422)
    expect((await send({kind:'review',taskId:'other'})).status).toBe(422)
    expect((await send({kind:'submit',message:'hi',requestId:'once',workspaceGrantId:'grant',permission:'full'})).status).toBe(422)
    expect((await send({kind:'folders'},2)).status).toBe(409)
    for(const user of [bob,{...alice,token_use:'worker'},{...alice,__jwtPayload:{org_id:'another'}}])
      expect(()=>service.remoteTarget(user,'agent','session')).toThrow()
    const next=async(action:object={kind:'folders'},sessionId='session',long=false)=>{
      let id=''
      await vi.waitFor(async()=>{
        const {remote}=await pollRemote()
        expect(remote).toHaveLength(1)
        expect(remote[0]).toMatchObject({harness:'codex',agentId:'agent',connectionId,sessionId,bindingRevision:1,action})
        expect(remote[0].longStream).toBe(long?true:undefined)
        id=remote[0].id
      })
      return id
    }
    const draftFiles=router.request(base.replace('/session/','/native-draft/'),{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({connectionId,bindingRevision:1,action:projectFiles})})
    expect((await answer(await next(projectFiles,'native-draft'))).status).toBe(200)
    expect((await draftFiles).headers.get('cache-control')).toBe('no-store')
    const pending=send(),id=await next()
    expect((await pollRemote()).remote).toEqual([])
    expect((await answer(id,'wrong')).status).toBe(403)
    expect((await answer(id)).status).toBe(200)
    const response=await pending
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({items:['folder']})
    expect((await answer(id)).status).toBe(404)
    for(const action of [
      {kind:'warm',workspaceGrantId:'grant'},
      {kind:'history',workspaceGrantId:'grant',operation:'list'},
      {kind:'projects'},
      {kind:'projects',projectId:'d7616dbe-e874-450f-928b-106d40dfede9'},
      {kind:'codexWriter',workspaceGrantId:'grant'},
      {kind:'codexFork',workspaceGrantId:'grant',sourceSessionId:'previous-session'},
    ]){
      const request=send(action),requestId=await next(action)
      expect((await answer(requestId)).status).toBe(200)
      expect((await request).status).toBe(200)
    }
    const follow={kind:'view',follow:'task',cursor:0}
    const live=await router.request(base+'?stream=2',{method:'POST',headers:{'Content-Type':'application/json',Accept:'text/event-stream'},
      body:JSON.stringify({connectionId,bindingRevision:1,action:follow})})
    const streamId=await next(follow,'session',true)
    const frame=(more:boolean)=>router.request('/api/hub/runtime/nodes/node/native-tasks/remote/'+streamId,{
      method:'POST',headers,body:JSON.stringify({status:200,body:{delta:{id:'task',output:more?'a':'b'}},...(more?{more:true}:{})})})
    expect((await frame(true)).status).toBe(200)
    expect((await frame(false)).status).toBe(200)
    const frames=await live.text()
    expect(frames).toMatch(/native.progress.*"output":"a".*native.end.*"output":"b"/s)
    const revoked=await router.request(base,{method:'POST',headers:{'Content-Type':'application/json',Accept:'text/event-stream'},
      body:JSON.stringify({connectionId,bindingRevision:1,action:follow})})
    const revokedId=await next(follow)
    const stale=send(),staleId=await next()
    getRawDatabase().prepare("UPDATE sessions SET user_id=2 WHERE id='session'").run()
    const denied=await router.request('/api/hub/runtime/nodes/node/native-tasks/remote/'+revokedId,{
      method:'POST',headers,body:JSON.stringify({status:200,body:{delta:{output:'sensitive'}},more:true})})
    expect(denied.status).toBeGreaterThanOrEqual(400)
    const ended=await revoked.text()
    expect(ended).toContain('native.end')
    expect(ended).not.toMatch(/native.progress|sensitive/)
    expect((await answer(revokedId)).status).toBe(404)
    await answer(staleId)
    expect((await stale).status).toBeGreaterThanOrEqual(400)
  })
  it('uses authenticated node polling and bounded owner-only HTTP endpoints', async () => {
    const router = app(service), base = '/api/agents/agent/sessions/session/native-tasks'
    const post = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request()) }
    expect((await app(new NativeRuntimeTaskService()).request(base, post)).status).toBe(503)
    const created = await router.request(base, post), task = await created.json()
    expect(created.status).toBe(201); expect(created.headers.get('cache-control')).toBe('no-store')
    const pollRequest = { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-synbeat-node-epoch': 'epoch', 'x-synbeat-node-token': 'node-token' }, body: JSON.stringify({ commandCursors: {}, native_execution: { version: 1, active: [] } }) }
    expect((await router.request('/api/hub/runtime/nodes/node/poll', { ...pollRequest, headers: { ...pollRequest.headers, 'x-synbeat-node-token': 'invalid' } })).status).toBe(403)
    const response = await router.request('/api/hub/runtime/nodes/node/poll', pollRequest)
    const delivery = (await response.json()).native_tasks[0]
    expect(delivery.start.grant.payload.runId).toBe(task.id)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect((await router.request(base + '/' + task.id + '/cancel', { method: 'POST' })).status).toBe(200)
    const finished = await router.request('/api/hub/runtime/nodes/node/native-tasks/' + task.id + '/report', { ...pollRequest, body: JSON.stringify({ version: 1, outcome: 'cancelled' }) })
    expect((await finished.json()).state).toBe('cancelled')
    expect((await router.request(base, { ...post, body: '{' })).status).toBe(422)
    expect((await router.request(base, { ...post, body: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(413)
  })
  it('requires the node token for production configuration publication', async () => {
    const tasks = new NativeRuntimeTaskService(), router = app(tasks)
    const preparation = { version: 1, agentId: 'agent', sessionId: 'session', connectionId, bindingRevision: 1, workspaceGrantId: 'consent', configuration }
    const path = '/api/hub/runtime/nodes/node/native-configurations'
    const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(preparation) }
    expect((await router.request(path, init)).status).toBe(403)
    const valid = { ...init, headers: { ...init.headers, 'x-synbeat-node-token': 'node-token', 'x-synbeat-node-epoch': 'epoch' } }
    expect((await router.request(path, valid)).status).toBe(200)
    expect((await router.request('/api/agents/agent/sessions/session/native-tasks', { ...init, body: JSON.stringify(request()) })).status).toBe(201)
    expect((await router.request(path, { ...valid, body: JSON.stringify({ ...preparation, token: 'must-not-be-stored' }) })).status).toBe(422)
  })
  it('runs a Hub-issued lease through the real host, stdio fixture, approval and durable report', async () => {
    const task = submit(), delivery = poll()[0].start!, workspace = join(root, 'workspace')
    mkdirSync(workspace)
    const db = new DatabaseSync(join(root, 'device.sqlite')), journal = new NativeCodexJournal(db)
    const approvals = new ExecutorApprovalBridge(() => undefined)
    const host = new NativeCodexHost({
      identity: { organizationId: 'org', ownerUserId: 1, nodeId: 'node', nodeEpoch: 'epoch' }, publicKey, journal, approvals, now: () => now,
      binding: async () => ({ ...configuration, connectionId, bindingRevision: 1, agentId: 'agent', workspaceRef: 'workspace', workspace, permissionMode: 'workspace-write', instructions: 'fixture instructions', enabled: true }),
      // This deterministic Node fixture has no executable tools or native credentials.
      launch: async () => {
        const child = spawn(process.execPath, [fileURLToPath(new URL('../../../runtime-executor/src/fixtures/codex-native.cjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        child.stderr.resume()
        const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
        return { stdin: child.stdin, stdout: child.stdout, exited, stop: async () => {
          child.stdin.end(); const timer = setTimeout(() => child.kill(), 500)
          try { await exited } finally { clearTimeout(timer) }
        } }
      },
    })
    try {
      const run = host.start({ ...delivery, emit: () => undefined })
      await vi.waitFor(async () => expect(await approvals.getPendingRequests('session')).toHaveLength(1), { timeout: 5000 })
      advance(1000); run.renew(poll([task.id])[0].renewal!)
      const pending = (await approvals.getPendingRequests('session'))[0]
      expect(approvals.decide(pending.id, pending.actionDigest!, 'approved')).toBe(true)
      expect((await run.result).outputText).toBe('accepted once')
      expect(journal.state(task.id)).toBe('completed')
      expect(report(task.id, journal.state(task.id)!).state).toBe('completed')
      expect(submit().id).toBe(task.id); expect(poll()).toEqual([])
    } finally { await host.close(); approvals.revoke(); db.close() }
  })
})
