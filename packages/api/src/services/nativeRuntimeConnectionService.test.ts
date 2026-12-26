import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { closeDatabase, getDatabase, getRawDatabase, HttpError, initDatabase, type AuthUserRow } from '@synbeat/core'
import { NATIVE_RUNTIME_UNSUPPORTED } from '@synbeat/types'
import { NativeRuntimeConnectionService } from './nativeRuntimeConnectionService.js'
import { assertAgentUsesManagedRuntime } from './runtimeBindingGuard.js'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { createAgentRuntimeBindingRoutes, createNativeRuntimeConnectionRoutes } from '../routes/nativeRuntimeConnections.js'
import { buildAgentConfig } from './sessionRuntimeService.js'
import { buildAgentConfig as workerConfig } from '../worker/executor.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { CloudLoopTaskService } from './cloudLoopTaskService.js'

const now = Date.parse('2026-11-20T00:00:00Z')
const device = 'desktop-11111111-1111-1111-1111-111111111111'
const alice = { id: 1, username: 'alice', role: 'user', __jwtPayload: { org_id: 'org' } } as unknown as AuthUserRow
const bob = { id: 2, username: 'bob', role: 'admin', __jwtPayload: { org_id: 'org' } } as unknown as AuthUserRow
const foreign = { ...alice, __jwtPayload: { org_id: 'other' } } as unknown as AuthUserRow
let service: NativeRuntimeConnectionService, root: string, path: string
function insert(table: string, value: Record<string, string | number | null>) {
  const columns = Object.keys(value)
  getRawDatabase().prepare('INSERT INTO ' + table + '(' + columns.join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')').run(...Object.values(value))
}
const register = () => service.register(alice, { device_id: device, harness_kind: 'codex' })
const bind = (id: string | null, revision = 0) => service.bind(alice, 'agent', { connection_id: id, expected_revision: revision })
beforeEach(() => {
  closeDatabase()
  root = mkdtempSync(join(tmpdir(), 'synbeat-connections-')); path = join(root, 'hub.sqlite')
  initDatabase(path); service = new NativeRuntimeConnectionService(() => now)
  insert('agents', { id: 'agent', organization_id: 'org', name: 'Assistant', harness_kind: 'pi', llm_provider: 'existing-provider', llm_model: 'existing-model', created_by: 'alice', created_at: 'now', updated_at: 'now' })
  insert('desktop_execution_nodes', { id: 'node', organization_id: 'org', user_id: 1, device_id: device, epoch: 'epoch', token_hash: 'private-node-token', name: 'Alice PC', heartbeat_at: new Date(now).toISOString() })
  insert('sessions', { id: 'session', organization_id: 'org', agent_id: 'agent', user_id: 1, scope: 'private', runtime_session_json: JSON.stringify({ type: 'pi', id: 'session', metadata: { execution_location: 'hub-loop' } }), created_at: 'now' })
})
afterEach(() => { closeDatabase(); rmSync(root, { recursive: true, force: true }) })

describe('durable native runtime ownership and binding', () => {
  it('registers only metadata, deduplicates the same host and persists across reopen', () => {
    const connection = register()
    expect(register().id).toBe(connection.id)
    expect(connection).toMatchObject({ ownerUserId: 1, status: 'online', host: { nodeId: 'node', online: true } })
    expect(JSON.stringify(connection)).not.toMatch(/token|epoch|credential/)
    bind(connection.id)
    closeDatabase(); initDatabase(path)
    expect(service.binding(alice, 'agent')).toMatchObject({ revision: 1, access: { connectionId: connection.id } })
    expect(service.list(alice)).toHaveLength(1)
    expect(() => assertAgentUsesManagedRuntime('org', 'agent')).toThrow(NATIVE_RUNTIME_UNSUPPORTED)
    expect(() => assertAgentUsesManagedRuntime('other', 'agent')).not.toThrow()
  })
  it('does not allow another account, organization, admin or worker to use a personal connection', () => {
    const connection = register()
    expect(service.list(bob)).toEqual([])
    expect(service.list(foreign)).toEqual([])
    expect(() => service.revoke(bob, connection.id)).toThrow('不存在')
    expect(() => service.binding(bob, 'agent')).toThrow('不存在')
    expect(() => service.binding(foreign, 'agent')).toThrow('不存在')
    expect(() => service.register(bob, { device_id: device, harness_kind: 'codex' })).toThrow('这台电脑')
    for (const worker of [{ ...alice, token_use: 'worker' }, { ...alice, __jwtPayload: { org_id: 'org', token_use: 'worker' } }]) {
      expect(() => service.list(worker as AuthUserRow)).toThrow('用户身份')
    }
    insert('agents', { id: 'bob-agent', organization_id: 'org', name: 'Bob', harness_kind: 'pi', created_by: 'bob', created_at: 'now', updated_at: 'now' })
    expect(() => service.bind(bob, 'bob-agent', { connection_id: connection.id, expected_revision: 0 })).toThrow('不存在')
  })
  it('allows separate Claude Code and Codex connections on the same device',()=>{
    const codex=register()
    const claude=service.register(alice,{device_id:device,harness_kind:'claude-code'})
    expect(claude.harnessKind).toBe('claude-code')
    expect(claude.id).not.toBe(codex.id)
    expect(service.register(alice,{device_id:device,harness_kind:'claude-code'}).id).toBe(claude.id)
    expect(service.list(alice)).toHaveLength(2)
  })
  it('rejects supplied credentials, ready flags and unsupported harnesses', () => {
    for (const extra of [{ token: 'secret' }, { status: 'ready' }, { authMode: 'native_login' }, { harness_kind: 'claude' }]) {
      expect(() => service.register(alice, { device_id: device, harness_kind: 'codex', ...extra })).toThrow()
    }
    expect(() => bind('missing')).toThrow('不存在')
    expect(() => service.bind(alice, 'agent', { connection_id: null })).toThrow('版本')
    expect(() => service.bind(alice, 'agent', { connection_id: null, expected_revision: 0, providerId: 'silent-fallback' })).toThrow()
  })
  it('uses revision checks and tombstones when explicitly switching back to managed models', () => {
    const connection = register()
    expect(bind(connection.id).revision).toBe(1)
    expect(bind(connection.id, 1).revision).toBe(1)
    expect(() => bind(null, 0)).toThrow('已变化')
    expect(bind(null, 1)).toMatchObject({ revision: 2, access: null })
    expect(() => bind(connection.id, 0)).toThrow('已变化')
    expect(() => assertAgentUsesManagedRuntime('org', 'agent')).not.toThrow()
    expect(getRawDatabase().prepare("SELECT llm_provider,llm_model FROM agents WHERE id='agent'").get()).toEqual({ llm_provider: 'existing-provider', llm_model: 'existing-model' })
  })
  it('revokes without fallback, and re-enrollment never reconnects an old binding', () => {
    const connection = register(); bind(connection.id)
    service.revoke(alice, connection.id)
    expect(service.binding(alice, 'agent').connection?.status).toBe('revoked')
    expect(() => assertAgentUsesManagedRuntime('org', 'agent')).toThrow()
    const replacement = register()
    expect(replacement.id).not.toBe(connection.id)
    expect(service.binding(alice, 'agent').access?.connectionId).toBe(connection.id)
    expect(bind(replacement.id, 1).access?.connectionId).toBe(replacement.id)
  })
  it('reports offline nodes without claiming native readiness and rejects revoked nodes', () => {
    const connection = register()
    getRawDatabase().prepare("UPDATE desktop_execution_nodes SET heartbeat_at='2000-01-01',revoked=1").run()
    expect(service.list(alice)[0]).toMatchObject({ status: 'offline' })
    expect(() => bind(connection.id)).toThrow('撤销')
  })
  it('allows recovery to managed mode even if the old connection record is missing', () => {
    const connection = register(); bind(connection.id)
    getRawDatabase().prepare('DELETE FROM native_runtime_connections WHERE id=?').run(connection.id)
    expect(service.binding(alice, 'agent')).toMatchObject({ connection: null, access: { connectionId: connection.id } })
    expect(() => assertAgentUsesManagedRuntime('org', 'agent')).toThrow()
    expect(bind(null, 1).access).toBeNull()
  })
  it.each(['running', 'cancel_requested', 'cancel_failed'])('refuses switching while a managed run is %s', state => {
    const connection = register()
    insert('runs', { id: 'run', organization_id: 'org', session_id: 'session', state, started_at: 'now' })
    expect(() => bind(connection.id)).toThrow('在途任务')
    expect(service.binding(alice, 'agent').revision).toBe(0)
  })
  it('refuses switching for queued device work or unresolved remote tool outcomes', () => {
    const connection = register()
    insert('private_execution_tasks', { id: 'task', organization_id: 'org', user_id: 1, agent_id: 'agent', session_id: 'session', node_id: 'node', consent_id: 'consent', workspace_ref: 'workspace', request_id: 'request', message: 'work', state: 'queued', created_at: 'now' })
    expect(() => bind(connection.id)).toThrow('在途任务')
    getRawDatabase().prepare("UPDATE private_execution_tasks SET state='completed'").run()
    insert('cloud_tool_tasks', { id: 'cloud', organization_id: 'org', user_id: 1, agent_id: 'agent', session_id: 'session', node_id: 'node', consent_id: 'consent', workspace_ref: 'workspace', request_id: 'request2', request_json: '{}', message: 'work', state: 'interrupted', snapshot_json: '{}', created_at: 'now' })
    expect(() => bind(connection.id)).toThrow('待确认')
    getRawDatabase().prepare('UPDATE cloud_tool_tasks SET reviewed=1').run()
    expect(bind(connection.id).revision).toBe(1)
  })
  it('fences stale managed snapshots at the database and publishes the binding in Agent reads', () => {
    const adapter = new HubDatabaseAdapter(getDatabase(), 'org')
    const stale = adapter.getAgent('agent')
    expect(stale.nativeRuntimeConnectionId).toBeNull()
    const connection = register(); bind(connection.id)
    expect(adapter.getAgent('agent').nativeRuntimeConnectionId).toBe(connection.id)
    expect(adapter.listAgents()[0].nativeRuntimeConnectionId).toBe(connection.id)
    expect(() => buildAgentConfig(adapter.getAgent('agent'), { getLlmProvider: () => { throw new Error('must not resolve Provider') } })).toThrow(NATIVE_RUNTIME_UNSUPPORTED)
    expect(() => workerConfig(adapter.getAgent('agent'))).toThrow(NATIVE_RUNTIME_UNSUPPORTED)
    expect(() => insert('runs', { id: 'stale', organization_id: 'org', session_id: 'session', state: 'running', started_at: 'now' })).toThrow('原生连接')
    insert('runs', { id: 'history', organization_id: 'org', session_id: 'session', state: 'completed', started_at: 'now' })
    expect(() => getRawDatabase().prepare("UPDATE runs SET state='running' WHERE id='history'").run()).toThrow('原生连接')
    bind(null, 1)
    expect(() => insert('runs', { id: 'new', organization_id: 'org', session_id: 'session', state: 'running', started_at: 'now' })).not.toThrow()
  })
  it('rejects cloud and device submissions before resolving any Provider', () => {
    bind(register().id)
    expect(() => new PrivateExecutionControlService().submit(alice, 'agent', 'session', { request_id: 'request', message: 'work' })).toThrow(NATIVE_RUNTIME_UNSUPPORTED)
    expect(() => new CloudLoopTaskService().submit(alice, 'agent', 'session', { request_id: 'request', message: 'work' })).toThrow(NATIVE_RUNTIME_UNSUPPORTED)
  })
  it.each([
    { table: 'private_execution_tasks', column: 'state', state: 'queued', fields: { id: 'task', user_id: 1, session_id: 'session', node_id: 'node', consent_id: 'consent', workspace_ref: 'workspace', request_id: 'request', message: 'work' } },
    { table: 'cloud_tool_tasks', column: 'state', state: 'running', fields: { id: 'task', user_id: 1, session_id: 'session', node_id: 'node', consent_id: 'consent', workspace_ref: 'workspace', request_id: 'request', request_json: '{}', message: 'work', snapshot_json: '{}' } },
    { table: 'desktop_execution_runs', column: 'state', state: 'queued', fields: { run_id: 'task', room_id: 'room', node_id: 'node', payload_json: '{}', expires_at: 'later' } },
    { table: 'remote_tool_runs', column: 'state', state: 'active', fields: { run_id: 'task', user_id: 1, session_id: 'session', node_id: 'node', epoch: 'epoch', consent_id: 'consent', workspace_ref: 'workspace', scope_json: '{}', read_only: 0, deadline_at: 1, owner_nonce: 'owner', owner_lease: 1 } },
    ...['queued', 'retry_wait', 'running', 'cancel_requested'].map(state => ({ table: 'team_room_agent_jobs', column: 'status', state, fields: { id: 'task', room_id: 'room', message_id: 'message', requested_by_user_id: 1 } })),
  ])('fences $table in state $state before and after switching', ({ table, column, state, fields }) => {
    const connection = register()
    const row = { ...fields, organization_id: 'org', agent_id: 'agent', created_at: 'now', [column]: state } as Record<string, string | number | null>
    insert(table, row)
    expect(() => bind(connection.id)).toThrow('在途任务')
    getRawDatabase().prepare('UPDATE ' + table + ' SET ' + column + '=?').run('completed')
    bind(connection.id)
    expect(() => getRawDatabase().prepare('UPDATE ' + table + ' SET ' + column + '=?').run(state)).toThrow('原生连接')
    getRawDatabase().prepare('DELETE FROM ' + table).run()
    expect(() => insert(table, row)).toThrow('原生连接')
    bind(null, 1)
    expect(() => insert(table, row)).not.toThrow()
  })
  it('exposes ownership-checked HTTP routes for registration, binding, and revocation', async () => {
    const app = new Hono()
    app.use('*', async (c, next) => { c.set('user', alice); await next() })
    app.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 400 : 500))
    app.route('/api/hub/runtime', createNativeRuntimeConnectionRoutes())
    app.route('/api/agents', createAgentRuntimeBindingRoutes())
    const created = await app.request('/api/hub/runtime/native-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_id: device, harness_kind: 'codex' }) })
    expect(created.status).toBe(201)
    const connection = await created.json()
    const response = await app.request('/api/agents/agent/runtime-binding', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ connection_id: connection.id, expected_revision: 0 }) })
    expect(response.status).toBe(200)
    expect((await response.json()).access.connectionId).toBe(connection.id)
    expect((await app.request('/api/hub/runtime/native-connections/' + connection.id, { method: 'DELETE' })).status).toBe(200)
    expect((await (await app.request('/api/agents/agent/runtime-binding')).json()).connection.status).toBe('revoked')
  })
})
