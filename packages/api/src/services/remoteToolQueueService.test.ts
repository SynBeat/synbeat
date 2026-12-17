import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { initDatabase, closeDatabase, getDatabase, getRawDatabase, organizations, users, memberships, workspaces, workspaceMembers, agents, type AuthUserRow } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { desktopNodeCapabilities, remoteToolCallJson, type RemoteToolCall } from '@synbeat/types'
import { RemoteToolQueueService } from './remoteToolQueueService.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { HubConversationService } from './hubConversationService.js'
import type { ExecutionNode } from './executionNodeService.js'

let sessionId: string, clock: number, user: AuthUserRow, node: ExecutionNode, queue: RemoteToolQueueService
const handles: Array<ReturnType<RemoteToolQueueService['openRun']>> = []
const device = 'desktop-11111111-1111-1111-1111-111111111111'
const bind = (consent = 'consent', readOnly = false) => queue.bind(user, node, { agent_id: 'agent', session_id: sessionId, enabled: true, consent_id: consent, workspace_ref: 'opaque-workspace', workspace_name: 'Fixture', read_only: readOnly })
function open(id = 'cloud-run', readOnly = false) {
  getRawDatabase().prepare("INSERT INTO runs(id,organization_id,session_id,state,started_at) VALUES (?,'org',?,'running',?)").run(id, sessionId, new Date(clock).toISOString())
  const handle = queue.openRun(user, 'agent', sessionId, id, { deadlineAt: clock + 60_000, readOnly }); handles.push(handle); return handle
}
const poll = (active: string[] = []) => queue.poll(user, node, { version: 1, active, busyAgents: [] })
const call = (run: ReturnType<typeof open>, id = 'call', operation: RemoteToolCall['operation'] = { operation: 'write', path: 'report.txt', content: 'fixture' }): RemoteToolCall => ({ version: 1, id, scope: run.scope, deadlineAt: run.deadlineAt, operation })
function completed(input: RemoteToolCall, output = 'done') { return { version: 1, id: input.id, digest: createHash('sha256').update(remoteToolCallJson(input)).digest('hex'), status: 'completed', output } }
beforeEach(() => {
  closeDatabase(); initDatabase(':memory:'); clock = Date.now(); queue = new RemoteToolQueueService(() => clock)
  const db = getDatabase(), raw = getRawDatabase(), now = new Date(clock).toISOString()
  db.insert(organizations).values({ id: 'org', slug: 'org', name: 'Org', createdAt: now }).run()
  db.insert(users).values({ publicId: 'alice', username: 'alice', email: 'alice@example.test', passwordHash: 'x', role: 'user', status: 'active', createdAt: now }).run()
  user = db.select().from(users).where(eq(users.publicId, 'alice')).get()! as AuthUserRow
  Object.assign(user, { __jwtPayload: { org_id: 'org' } })
  db.insert(memberships).values({ id: 'member', organizationId: 'org', userId: user.id, role: 'member', status: 'active', createdAt: now }).run()
  db.insert(workspaces).values({ id: 'workspace', organizationId: 'org', slug: 'workspace', name: 'Project', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
  db.insert(workspaceMembers).values({ id: 'owner', organizationId: 'org', workspaceId: 'workspace', userId: user.id, role: 'owner', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
  db.insert(agents).values({ id: 'agent', organizationId: 'org', name: 'Assistant', createdBy: 'alice', harnessKind: 'pi', harnessConfigJson: '{}', capabilitiesJson: '[]', createdAt: now }).run()
  sessionId = new HubConversationService().create(user, 'agent', { request_id: 'remote-tool-fixture' }).session.id
  raw.prepare("INSERT INTO desktop_execution_nodes(id,organization_id,user_id,device_id,epoch,token_hash,name,heartbeat_at,capabilities_json) VALUES ('node','org',?,?,'epoch','hash','Windows',?,?)").run(user.id, device, now, JSON.stringify(desktopNodeCapabilities(['pi', 'dsh'], 'darwin', true, true)))
  node = raw.prepare("SELECT * FROM desktop_execution_nodes WHERE id='node'").get() as ExecutionNode
})
afterEach(() => { for (const h of handles.splice(0)) h.close(); closeDatabase() })

describe('durable cloud tool queue', () => {
  it('does not upgrade an old workspace grant into Windows user execution consent', () => {
    bind()
    const caps=desktopNodeCapabilities(['pi'],'win32',true,true,false,false)
    getRawDatabase().prepare('UPDATE desktop_execution_nodes SET capabilities_json=? WHERE id=?').run(JSON.stringify(caps),node.id)
    expect(queue.view(user,'agent',sessionId).binding?.online).toBe(false)
    expect(()=>bind()).toThrow('本机执行权限')
    expect(()=>open('not-consented')).toThrow('单独允许')
    getRawDatabase().prepare('UPDATE desktop_execution_nodes SET capabilities_json=? WHERE id=?').run(JSON.stringify({...caps,localExecutionConsent:'accepted'}),node.id)
    expect(queue.view(user,'agent',sessionId).binding?.online).toBe(true)
    const run=open('consented');expect(()=>run.assertActive()).not.toThrow()
    getRawDatabase().prepare('UPDATE desktop_execution_nodes SET capabilities_json=? WHERE id=?').run(JSON.stringify(caps),node.id)
    expect(()=>run.assertActive()).toThrow()
  })
  it('requires a project-memory grant even on a read-only tool channel and stops it when the option is cleared',async()=>{
    bind('consent',true);const denied=open('not-opted-in',true)
    await expect(denied.transport.execute(call(denied,'automatic',{operation:'read',path:'AGENTS.md',purpose:'project_memory'}))).rejects.toThrow('未允许')
    denied.close()
    const value={agent_id:'agent',session_id:sessionId,enabled:true,consent_id:'project',workspace_ref:'opaque-workspace',workspace_name:'Fixture',read_only:true,project_memory:true}
    queue.bind(user,node,value)
    const run=open('project',true);expect(run.projectMemory).toBe(true);expect(poll()[0].run.projectMemory).toBe(true)
    const input=call(run,'allowed',{operation:'read',path:'AGENTS.md',purpose:'project_memory'}),pending=run.transport.execute(input)
    expect(poll()[0].call).toEqual(input);queue.report(user,node,input.id,completed(input,'snapshot'));expect((await pending).output).toBe('snapshot')
    queue.bind(user,node,{...value,project_memory:false})
    expect(()=>run.assertActive()).toThrow();await expect(run.transport.execute(input)).rejects.toThrow('不能继续读取缓存结果')
    expect(queue.view(user,'agent',sessionId).binding?.projectMemory).toBe(false)
    expect(()=>queue.bind(user,node,{...value,project_memory:'true'})).toThrow('格式无效')
  })
  it.each(['cancelled','lease','grant','owner','closed','review'])('guards cloud-owned services with the exact active Run channel (%s)',reason=>{
    bind();const run=open('guarded',true)
    expect(run.assertActive()).toEqual({readOnly:true})
    if(reason==='cancelled')getRawDatabase().prepare("UPDATE runs SET state='cancel_requested' WHERE id='guarded'").run()
    if(reason==='lease')clock+=16000
    if(reason==='grant')bind('new-consent')
    if(reason==='owner')getRawDatabase().prepare("UPDATE remote_tool_runs SET owner_nonce='different-owner' WHERE run_id='guarded'").run()
    if(reason==='closed')run.close()
    if(reason==='review')getRawDatabase().prepare("UPDATE remote_tool_runs SET state='review' WHERE run_id='guarded'").run()
    expect(()=>run.assertActive()).toThrow()
  })
  it('requires independent device consent, a real running Run and an online device', () => {
    expect(() => open()).toThrow('单独允许')
    bind()
    expect(() => queue.openRun(user, 'agent', sessionId, 'invented', { deadlineAt: clock + 60_000 })).toThrow('规范 Run')
    getRawDatabase().prepare("UPDATE desktop_execution_nodes SET heartbeat_at='2000-01-01'").run()
    expect(() => open('offline')).toThrow('在线 App')
  })
  it('delivers the same immutable call after lost polling and persists the result across service instances', async () => {
    bind(); const run = open(), input = call(run), promise = run.transport.execute(input)
    expect(poll()[0].call).toEqual(input); expect(poll()[0].call).toEqual(input)
    const restartedApi = new RemoteToolQueueService(() => clock)
    const result = completed(input), ack = restartedApi.report(user, node, input.id, result)
    expect(ack.status).toBe('completed'); expect(await promise).toEqual(result)
    expect(await run.transport.execute(input)).toEqual(result)
    expect(() => restartedApi.report(user, node, input.id, completed(input, 'rewrite'))).toThrow('不能改写')
    await expect(run.transport.execute({ ...input, operation: { operation: 'write', path: 'different', content: 'bad' } })).rejects.toThrow('不能改写')
    getRawDatabase().prepare("UPDATE workspace_members SET status='removed'").run()
    await expect(run.transport.execute(input)).rejects.toThrow('不能继续读取缓存结果')
  })
  it('cancels queued calls definitely and never delivers them', async () => {
    bind(); const run = open(), controller = new AbortController(), pending = run.transport.execute(call(run), controller.signal)
    controller.abort(); expect((await pending).status).toBe('denied'); expect(poll()[0].call).toBeUndefined()
  })
  it('keeps dispatched cancellation uncertain despite late success and fences further mutations', async () => {
    bind(); const run = open(), input = call(run), controller = new AbortController(), pending = run.transport.execute(input, controller.signal)
    poll(); controller.abort(); expect((await pending).status).toBe('uncertain')
    expect(poll()[0].cancel).toBe(true)
    expect(queue.report(user, node, input.id, completed(input)).status).toBe('uncertain')
    expect(await run.transport.execute(input)).toMatchObject({ status: 'uncertain' })
    await expect(run.transport.execute(call(run, 'fresh-id'))).rejects.toThrow('需要检查')
    const read = call(run, 'inspection', { operation: 'read', path: 'report.txt' }), reading = run.transport.execute(read)
    poll(); queue.report(user, node, read.id, completed(read, 'inspect')); expect((await reading).status).toBe('completed')
  })
  it.each(['epoch', 'consent', 'membership', 'canonical', 'owner', 'device-stop'])('ends authority after %s changes and never reopens the Run', async cause => {
    bind(); const run = open(), input = call(run), pending = run.transport.execute(input); poll()
    const db = getRawDatabase()
    if (cause === 'epoch') db.prepare("UPDATE desktop_execution_nodes SET epoch='replacement'").run()
    if (cause === 'consent') bind('replacement')
    if (cause === 'membership') db.prepare("UPDATE workspace_members SET status='removed'").run()
    if (cause === 'canonical') db.prepare("UPDATE runs SET state='completed' WHERE id=?").run(run.scope.runId)
    if (cause === 'owner') clock += 15_001
    if (cause === 'device-stop') queue.poll(user, node, { version: 1, active: [], stopped: [run.scope.runId], busyAgents: [] })
    expect((await pending).status).toBe('uncertain')
    expect(db.prepare('SELECT state FROM remote_tool_runs WHERE run_id=?').get(run.scope.runId)).toEqual({ state: 'stopped' })
    if (cause === 'owner') expect(() => queue.openRun(user, 'agent', sessionId, run.scope.runId, { deadlineAt: clock + 60_000 })).toThrow('不能重新打开')
  })
  it('narrows to read-only and defers dispatch while the local agent is busy', async () => {
    bind('consent', true); const run = open()
    expect(await run.transport.execute(call(run))).toMatchObject({status:'denied',error:expect.stringContaining('只读')})
    const read = call(run, 'read', { operation: 'read', path: 'report.txt' }), pending = run.transport.execute(read)
    expect(queue.poll(user, node, { version: 1, active: [], busyAgents: ['agent'] })[0].call).toBeUndefined()
    expect(poll()[0].call?.id).toBe('read'); queue.report(user, node, 'read', completed(read)); await pending
  })
  it('keeps full local-loop and cloud-tool consent mutually exclusive', () => {
    getRawDatabase().prepare("UPDATE agents SET harness_kind='dsh' WHERE id='agent'").run()
    sessionId = new HubConversationService().create(user, 'agent', { request_id: 'device-loop-fixture' }).session.id
    const local = new PrivateExecutionControlService(() => clock), value = { agent_id: 'agent', session_id: sessionId, enabled: true, consent_id: 'local', workspace_ref: 'local-agent:agent', workspace_name: 'Fixture' }
    bind(); expect(() => local.bind(user, node, value)).toThrow('关闭此会话的云端')
    queue.bind(user, node, { ...value, enabled: false, read_only: false }); local.bind(user, node, value)
    expect(() => bind()).toThrow('关闭此会话的本机')
  })
  it('checks user/org/worker scope and enforces one cloud tool Run per device', async () => {
    bind(); const run = open()
    expect(() => open('parallel')).toThrow('其他任务')
    expect(() => queue.view({ ...user, id: user.id + 1 }, 'agent', sessionId)).toThrow('不存在')
    expect(() => queue.view({ ...user, __jwtPayload: { org_id: 'other' } } as any, 'agent', sessionId)).toThrow('不存在')
    expect(() => queue.view({ ...user, token_use: 'worker' }, 'agent', sessionId)).toThrow('用户身份')
    await expect(run.transport.execute({ ...call(run), scope: { ...run.scope, userId: String(user.id) } })).rejects.toThrow('授权')
    const input = call(run), pending = run.transport.execute(input); poll()
    expect(() => queue.report({ ...user, id: user.id + 1 }, node, input.id, completed(input))).toThrow('设备授权')
    run.close(); await pending
  })
})
