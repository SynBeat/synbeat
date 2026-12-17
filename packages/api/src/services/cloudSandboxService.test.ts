import '../context.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agents, closeDatabase, getDatabase, getRawDatabase, HttpError, initDatabase, llmProviders, memberships, organizations, users, workspaceMembers, workspaces, type AuthUserRow } from '@synbeat/core'
import { encodeRunGrantCapability, runGrantPublicKeyPem } from '@synbeat/security'
import { desktopNodeCapabilities, type RemoteToolCall, type RunGrantV1, type RuntimeDriver } from '@synbeat/types'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { getApprovalService, hubOpenCodeExecutable, setApprovalService } from '@synbeat/harness'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { CloudSandboxService } from './cloudSandboxService.js'
import { CloudLoopTaskService, stopCloudToolTasks } from './cloudLoopTaskService.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { RemoteToolQueueService } from './remoteToolQueueService.js'
import { AgentMemoryService } from './agentMemoryService.js'
import { SharedConversationService } from './sharedConversationService.js'
import { SandboxOrchestratorService } from './sandboxOrchestratorService.js'
import { SandboxExecutionManager } from './sandboxExecutionManager.js'
import { reapRunsOrphanedByRestart } from './runtimeLifecycleService.js'
import { issueRunGrant } from '../security/runGrant.js'
import { PersistentApprovalService } from './persistentApprovalService.js'
import { createEgressRoutes } from '../routes/egress.js'
import { MockSandboxProvider } from '../worker/mockSandboxProvider.js'
import { CloudToolPipe } from '../worker/cloudToolPipe.js'
import type { SandboxLaunchSpec } from '../worker/sandboxProvider.js'
import { createPrivateExecutionControlRoutes } from '../routes/privateExecutionControl.js'
import createWorkspaceRouter from '../routes/workspace.js'
import { workspaceDir } from '../workspacePaths.js'

// The worker, protocol, database, HTTP routes and harnesses are real. Only OS isolation
// is substituted: this is not Linux gVisor qualification on a Windows host.
class FixtureProvider extends MockSandboxProvider {
  private children = new Map<string, { child: ChildProcessWithoutNullStreams; exit: Promise<unknown> }>()
  failReplyOnce = false
  failDestroy = false
  destroyGate?:Promise<void>
  calls = 0
  authorizations: SandboxLaunchSpec['grant'][] = []
  override async launch(id: string, spec: SandboxLaunchSpec) {
    const handle = await super.launch(id, spec)
    this.authorizations.push(spec.grant)
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../../runtime-executor/dist/cloud-tool-worker.js', import.meta.url))], {
      cwd: spec.workspaceSource, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), NODE_ENV: 'production',
        SYNBEAT_TOOL_GRANT: encodeRunGrantCapability(spec.grant), SYNBEAT_RUN_GRANT_PUBLIC_KEY: runGrantPublicKeyPem({}) },
    })
    const exit = once(child, 'close'); this.children.set(handle.backendRef, { child, exit })
    void exit.then(([code]) => { if (this.get(handle.backendRef)?.state === 'running') this.complete(handle.backendRef, { exitCode: Number(code) || 1 }) })
    let attached = false
    return { ...handle, connectTools: async () => {
      if (attached) throw new Error('Cannot reattach.')
      attached = true
      const pipe = new CloudToolPipe(child, spec.grant.payload.toolExecution!.scope, Date.parse(spec.grant.payload.expiresAt))
      return { authorize: async (grant: SandboxLaunchSpec['grant']) => { await pipe.authorize(grant); this.authorizations.push(grant) }, deauthorize: () => pipe.deauthorize(), close: () => pipe.close(), execute: async (...args: Parameters<CloudToolPipe['execute']>) => {
        this.calls++; const result = await pipe.execute(...args)
        if (this.failReplyOnce) { this.failReplyOnce = false; throw new Error('Reply lost after file mutation.') }
        return result
      } }
    } }
  }
  private async stop(ref: string) { const child = this.children.get(ref); if (child) { child.child.kill(); await child.exit } }
  override async cancel(ref: string) { await this.stop(ref); await super.cancel(ref) }
  override async destroy(ref: string) { await this.stop(ref); await this.destroyGate; if (this.failDestroy) throw new Error('Removal unavailable.'); await super.destroy(ref) }
}
let root: string, user: AuthUserRow, provider: FixtureProvider, manager: SandboxOrchestratorService, sandbox: CloudSandboxService
const channels: Array<ReturnType<CloudSandboxService['openRun']>> = []
beforeEach(async () => {
  closeDatabase(); root = await mkdtemp(join(tmpdir(), 'ax-cloud-binding-')); vi.stubEnv('SYNBEAT_WORKSPACE_DIR', join(root, 'workspaces'))
  initDatabase(join(root, 'hub.sqlite'))
  const db = getDatabase(), now = new Date().toISOString()
  db.insert(organizations).values({ id: 'org', slug: 'org', name: 'Org', createdAt: now }).run()
  db.insert(users).values({ publicId: 'alice', username: 'alice', email: 'alice@example.test', passwordHash: 'fixture', role: 'user', status: 'active', createdAt: now }).run()
  user = db.select().from(users).where(eq(users.publicId, 'alice')).get()! as AuthUserRow; Object.assign(user, { __jwtPayload: { org_id: 'org' } })
  db.insert(memberships).values({ id: 'member', organizationId: 'org', userId: user.id, role: 'member', status: 'active', createdAt: now }).run()
  for (const id of ['original', 'cloud', 'second']) {
    db.insert(workspaces).values({ id, organizationId: 'org', slug: id, name: id, kind: 'project', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
    db.insert(workspaceMembers).values({ id: 'owner-' + id, organizationId: 'org', workspaceId: id, userId: user.id, role: 'owner', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
  }
  db.insert(agents).values({ id: 'agent', organizationId: 'org', name: 'Assistant', createdBy: 'alice', harnessKind: 'pi', harnessConfigJson: '{}', llmProvider: 'provider', llmModel: 'fixture', capabilitiesJson: '[]', createdAt: now }).run()
  db.insert(llmProviders).values({ id: 'provider', organizationId: 'org', userId: user.id, name: 'Fixture', kind: 'anthropic', apiKey: 'fixture-only', baseUrl: 'http://fixture.invalid', modelsJson: '["fixture"]', enabled: true, createdAt: now }).run()
  getRawDatabase().prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,workspace_id,scope,runtime_session_json,created_at) VALUES ('chat','org','agent',?,'original','private',?,?)").run(user.id,JSON.stringify({type:'pi',id:'chat',metadata:{execution_location:'hub-loop'}}),new Date().toISOString())
  getRawDatabase().prepare("INSERT INTO shared_conversation_sessions VALUES ('chat','org',?,'agent','desktop-11111111-1111-1111-1111-111111111111',NULL)").run(user.id)
  provider = new FixtureProvider(); manager = new SandboxOrchestratorService(provider, db, { env: {} })
  sandbox = new CloudSandboxService({ enabled: true, env: {}, manager, image: `fixture@sha256:${'a'.repeat(64)}`, workspace: workspaceDir })
})
afterEach(async () => {
  await stopCloudToolTasks(); provider.failDestroy = false
  for (const c of channels.splice(0)) await c.close().catch(() => undefined)
  await manager.reapOrphans({ toolsOnly: true }); closeDatabase(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true })
})
function bind(workspace = 'cloud', readOnly = false, projectMemory = false) { sandbox.bind(user, 'agent', 'chat', { enabled: true, workspace_id: workspace, read_only: readOnly, project_memory: projectMemory }) }
function open(run = 'run') {
  const b = sandbox.binding(user, 'agent', 'chat')!
  getRawDatabase().prepare("INSERT INTO runs(id,organization_id,session_id,workspace_id,state,started_at) VALUES (?,'org','chat',?,'running',?)").run(run, b.workspace_id,new Date().toISOString())
  const channel = sandbox.openRun(user, 'agent', 'chat', run, Date.now() + 60000); channels.push(channel)
  const call = (id: string, operation: RemoteToolCall['operation']): RemoteToolCall => ({ version: 1, id, operation, scope: channel.scope, deadlineAt: channel.deadlineAt })
  return { channel, call }
}
type Script = (tools: import('@synbeat/harness').RemoteToolExecutor, signal: AbortSignal) => Promise<{ outputText: string }>
function loop(script: Script) {
  return new CloudLoopTaskService(tools => {
    const ctl = new AbortController()
    return { createSession: async () => ({ type: 'pi', id: 'fixture-loop' }), submit: () => ({ runId: 'native', events: (async function* () {})(), result: script(tools, ctl.signal), cancel: async () => { ctl.abort() } }), dispose: async () => { ctl.abort() } } as unknown as RuntimeDriver & { dispose(): Promise<void> }
  }, sandbox)
}
function appFor(service: CloudLoopTaskService) {
  const app = new Hono<{ Variables: { user: AuthUserRow } }>()
  app.use('*', async (c, next) => { c.set('user', user); await next() })
  app.onError((e, c) => c.json({ detail: e.message }, e instanceof HttpError ? e.statusCode as 403 : 500))
  app.route('/agents', createPrivateExecutionControlRoutes(new PrivateExecutionControlService(), service, sandbox))
  app.route('/workspace', createWorkspaceRouter())
  return app
}
async function done(service: CloudLoopTaskService, state = 'completed') {
  await vi.waitFor(() => expect(['completed','failed','cancelled','interrupted']).toContain(service.view(user, 'agent', 'chat').task?.state), { timeout: 60000 })
  const task=service.view(user,'agent','chat').task!
  expect(task.state,task.error).toBe(state)
}
const message = { request_id: 'request', message: 'Work in the selected cloud project.' }

function enableCloudNetwork() {
  const env = { SYNBEAT_RUNTIME_EXECUTION_MODE:'sandbox', SYNBEAT_SANDBOX_PUBLIC_NETWORK:'true',
    SYNBEAT_RUNTIME_IMAGE:`fixture@sha256:${'a'.repeat(64)}`, SYNBEAT_SANDBOX_GATEWAY_CONTAINER:'gateway',
    SYNBEAT_MODEL_GATEWAY_URL:'https://gateway.test:8443', SYNBEAT_MODEL_GATEWAY_CA_CERT:'/srv/gateway.pem' }
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key,value)
  sandbox = new CloudSandboxService({ enabled:true, env, manager, workspace:workspaceDir })
}

describe('explicit cloud environment and durable tool dispatch', () => {
  it.each(['idle', 'active', 'cleanup-fails'] as const)('respects the native workspace writer before a tools-only Run (%s)', async state => {
    const nativeProvider = new MockSandboxProvider()
    const nativeOrchestrator = new SandboxOrchestratorService(nativeProvider, getDatabase(), { env: {} })
    const nativeManager = new SandboxExecutionManager(nativeOrchestrator, { reuse: true })
    const db = getRawDatabase(), now = new Date()
    db.prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,workspace_id,scope,created_at) VALUES ('native-chat','org','agent',?,'cloud','private',?)").run(user.id, now.toISOString())
    db.prepare("INSERT INTO runs(id,organization_id,session_id,workspace_id,state,started_at) VALUES ('native-run','org','native-chat','cloud','running',?)").run(now.toISOString())
    const payload: RunGrantV1 = {
      version: 1, organizationId: 'org', workspaceId: 'cloud', agentId: 'agent', systemSessionId: 'native-chat', runId: 'native-run', attempt: 1,
      harness: 'pi', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' },
      network: { mode: 'offline', allowedDomains: [] }, skills: [], secrets: [],
      limits: { cpu: 1, memoryMb: 512, diskMb: 4096, pids: 64, timeoutSeconds: 60 },
      policyDecisionId: 'fixture', issuedAt: now.toISOString(), expiresAt: new Date(+now + 60_000).toISOString(),
    }
    const nativeRun = nativeManager.execute({
      spec: { grant: issueRunGrant(payload, {}), image: `fixture@sha256:${'a'.repeat(64)}`, workspaceSource: workspaceDir('cloud'), skillSources: [] },
      agent: { name: 'Assistant', llmProvider: 'test', llmModel: 'fixture', harnessConfig: {} },
      submit: { type: 'submit', query: 'native', systemPrompt: '', history: [] },
    }).then(result => ({ result }), error => ({ error }))
    try {
      await vi.waitFor(() => expect(nativeProvider.launches).toHaveLength(1))
      const native = nativeProvider.launches[0]
      await vi.waitFor(() => expect(nativeProvider.commands(native.backendRef).some(command => command.type === 'initialize')).toBe(true))
      if (state !== 'active') {
        nativeProvider.emit(native.backendRef, { type: 'ready', runId: payload.runId, runtimeSession: { type: 'pi', id: 'native' }, environmentReuse: true })
        await vi.waitFor(() => expect(nativeProvider.commands(native.backendRef).some(command => command.type === 'submit')).toBe(true))
        nativeProvider.emit(native.backendRef, { type: 'result', result: { outputText: 'done' }, runtimeSession: { type: 'pi', id: 'native' } })
        nativeProvider.emit(native.backendRef, { type: 'status', state: 'completed' })
        expect(await nativeRun).toHaveProperty('result')
        db.prepare("UPDATE runs SET state='completed' WHERE id='native-run'").run()
        expect(db.prepare("SELECT state FROM sandbox_instances WHERE run_id='native-run'").get()).toEqual({ state: 'idle' })
      }
      expect(db.prepare("SELECT released_at FROM workspace_run_leases WHERE run_id='native-run'").get()).toEqual({ released_at: null })
      if (state === 'cleanup-fails') vi.spyOn(nativeProvider, 'destroy').mockRejectedValueOnce(new Error('destroy unconfirmed'))
      sandbox = new CloudSandboxService({
        enabled: true, env: {}, manager, image: `fixture@sha256:${'a'.repeat(64)}`, workspace: workspaceDir,
        releaseIdleWriters: (org, workspace) => nativeManager.releaseIdleWorkspaceWriters(org, workspace),
      })
      bind('cloud', true)
      await writeFile(join(workspaceDir('cloud'), 'existing.txt'), 'present')
      const { channel, call } = open()
      const result = await channel.transport.execute(call('read-after-native', { operation: 'read', path: 'existing.txt' }))
      if (state === 'idle') {
        expect(result).toMatchObject({ status: 'completed' })
        expect(nativeProvider.get(native.backendRef)?.state).toBe('destroyed')
        expect(db.prepare("SELECT released_at FROM workspace_run_leases WHERE run_id='native-run'").get()).toEqual({ released_at: expect.any(String) })
        expect(db.prepare("SELECT status FROM run_grants WHERE run_id='run'").get()).toEqual({ status: 'issued' })
      } else {
        expect(result).toMatchObject({ status: 'denied', error: expect.stringContaining('另一个会话的沙箱占用') })
        if (state === 'active') expect(nativeProvider.get(native.backendRef)?.state).toBe('running')
        else expect(db.prepare("SELECT state FROM sandbox_instances WHERE run_id='native-run'").get()).toEqual({ state: 'orphaned' })
        expect(db.prepare("SELECT released_at FROM workspace_run_leases WHERE run_id='native-run'").get()).toEqual({ released_at: null })
        expect(provider.launches).toHaveLength(0)
        expect(db.prepare("SELECT 1 FROM sandbox_instances WHERE run_id='run'").get()).toBeUndefined()
        expect(db.prepare("SELECT status FROM run_grants WHERE run_id='run'").get()).toEqual({ status: 'revoked' })
      }
      await channel.close()
      expect(db.prepare("SELECT status FROM run_grants WHERE run_id='run'").get()).toEqual({ status: 'revoked' })
      if (state === 'cleanup-fails') {
        db.prepare("UPDATE runs SET state='completed' WHERE id='run'").run()
        db.prepare("UPDATE run_grants SET status='issued', expires_at='2000-01-01', revoked_at=NULL WHERE run_id='run'").run()
        reapRunsOrphanedByRestart()
        expect(db.prepare("SELECT status FROM run_grants WHERE run_id='run'").get()).toEqual({ status: 'revoked' })
      }
    } finally {
      await nativeManager.closeSession('org', 'native-chat')
      await nativeOrchestrator.reapOrphans()
      await nativeRun
    }
  })

  it('shows the current agent name in workspace choices and an existing cloud binding without moving files', async () => {
    const db = getDatabase()
    db.update(workspaces).set({ slug: 'agent-agent', name: 'Assistant default space' }).where(eq(workspaces.id, 'cloud')).run()
    const directory = workspaceDir('cloud')
    await writeFile(join(directory, 'notes.txt'), 'existing files')
    bind()
    const app = appFor(new CloudLoopTaskService(undefined, sandbox))
    const readEnvironment = async () => {
      const response = await app.request('/agents/agent/sessions/chat/execution')
      expect(response.status).toBe(200)
      return response.json()
    }
    const before = await readEnvironment()
    expect(before.permission_modes).toEqual(['request'])
    for (const name of ['新助手', '研究/助手']) {
      db.update(agents).set({ name }).where(eq(agents.id, 'agent')).run()
      const response = await app.request('/workspace/workspaces/user-root/files/directory')
      expect(response.status).toBe(200)
      const files = await response.json()
      const folder = files.entries.find((entry: any) => entry.space_kind === 'agent')
      expect(folder.name).toBe(name)
      const environment = await readEnvironment()
      expect(environment.cloud_sandbox.items.find((item: any) => item.id === 'cloud').name).toBe(folder.name)
      expect(environment.binding.workspace_name).toBe(folder.name)
      expect(environment.binding.workspace_ref).toBe('cloud')
      expect(environment.binding.consent_id).toBe(before.binding.consent_id)
      expect(environment.cloud_sandbox.items.find((item: any) => item.id === 'second').name).toBe('second')
      expect(workspaceDir('cloud')).toBe(directory)
      expect(await readFile(join(directory, 'notes.txt'), 'utf8')).toBe('existing files')
    }
  })
  it.each([
    ['quota helper failed: workspace path must be an absolute path with safe characters', '目录路径未通过校验'],
    ['quota helper failed: workspace path is outside the configured XFS workspace roots', '超出配置的工作空间范围'],
    ['quota helper failed: workspace directory does not exist', '目录不存在'],
    ['quota helper failed: workspace path must be an existing directory without symlinks', '目录未通过安全校验'],
    ['quota helper failed: XFS project quota accounting/enforcement is not active', '磁盘配额准备失败'],
  ])('reports a safe actionable startup cause for %s',async(stderr, hint)=>{
    bind();const {channel,call}=open()
    const error = Object.assign(new Error('Command failed: /usr/local/libexec/synbeat-workspace-quota-call ensure --path /private-fixture'), { stderr })
    vi.spyOn(provider,'launch').mockRejectedValueOnce(error)
    const result=await channel.transport.execute(call('startup-failure',{operation:'write',path:'never.txt',content:'no'}))
    expect(result).toMatchObject({status:'denied',error:expect.stringContaining(hint)})
    expect(result.error).not.toContain('private-fixture')
    expect(getRawDatabase().prepare('SELECT state FROM remote_tool_runs WHERE run_id=?').get('run')).toEqual({state:'active'})
    expect(getRawDatabase().prepare('SELECT status FROM run_grants WHERE run_id=?').get('run')).toEqual({ status: 'revoked' })
  })
  it('is disabled without explicit operator configuration and never selects a host fallback', () => {
    const off = new CloudSandboxService({ env: {} })
    expect(off.view(user, 'agent', 'chat').available).toBe(false)
    expect(() => off.bind(user, 'agent', 'chat', { enabled: true, workspace_id: 'cloud', read_only: false, project_memory: false })).toThrow('尚未配置')
    const invalid = new CloudSandboxService({ enabled: true, env: { SYNBEAT_CLOUD_TOOLS_PIDS_LIMIT: '128' } })
    expect(invalid.available()).toBe(false)
    expect(provider.launches).toHaveLength(0)
  })
  it('uses the configured PID budget and stays offline when native public networking is enabled', async () => {
    sandbox = new CloudSandboxService({ enabled: true, env: { SYNBEAT_CLOUD_TOOLS_PIDS_LIMIT: '768', SYNBEAT_SANDBOX_PUBLIC_NETWORK: 'true' }, manager, image: `fixture@sha256:${'a'.repeat(64)}` })
    bind(); const { channel, call } = open()
    expect(await channel.transport.execute(call('budget', { operation: 'write', path: 'budget.txt', content: 'fixture' }))).toMatchObject({ status: 'completed' })
    expect(provider.launches[0].spec.grant.payload.limits.pids).toBe(768)
    expect(provider.launches[0].spec.grant.payload.network).toEqual({ mode: 'offline', allowedDomains: [] })
  })
  it('shows a cloud network approval in the task and accepts a matching decision from another client', async () => {
    const env = { SYNBEAT_RUNTIME_EXECUTION_MODE:'sandbox', SYNBEAT_SANDBOX_PUBLIC_NETWORK:'true',
      SYNBEAT_RUNTIME_IMAGE:`fixture@sha256:${'a'.repeat(64)}`, SYNBEAT_SANDBOX_GATEWAY_CONTAINER:'gateway',
      SYNBEAT_MODEL_GATEWAY_URL:'https://gateway.test:8443', SYNBEAT_MODEL_GATEWAY_CA_CERT:'/srv/gateway.pem' }
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key,value)
    sandbox = new CloudSandboxService({ enabled:true, env, manager, workspace:workspaceDir })
    bind()
    const previous = getApprovalService(), approvals = new PersistentApprovalService()
    setApprovalService(approvals)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const service = loop(async (tools,signal) => {
      await tools({sessionId:'chat',runId:'native',toolCallId:'ready',operation:{operation:'write',path:'fixture.txt',content:'ready'}},signal)
      await gate
      return {outputText:'done'}
    })
    const app = appFor(service), base = '/agents/agent/sessions/chat/execution/tasks'
    const anotherClient = appFor(service)
    app.route('/egress',createEgressRoutes())
    const post = (target:Hono<any>,path:string,body:unknown,headers:Record<string,string> = {}) => target.request(path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)})
    let authorizing: Promise<Response> | undefined
    try {
      expect(service.view(user,'agent','chat').permission_modes).toEqual(['request','auto','full'])
      const selected={expected_consent_id:sandbox.binding(user,'agent','chat')!.consent_id,permission_mode:'auto'}
      expect((await post(app,base.replace('/tasks','/permission-mode'),selected)).status).toBe(200)
      const submitted = await post(app,base,message)
      expect(submitted.status).toBe(200)
      const task = await submitted.json() as {id:string}
      await vi.waitFor(() => expect(provider.launches,JSON.stringify(service.taskProgress(user,'agent','chat',task.id))).toHaveLength(1),{timeout:10000})
      const grant = provider.launches[0].spec.grant
      expect(grant.payload.approvalPolicy?.mode).toBe('auto')
      authorizing = Promise.resolve(post(app,'/egress/authorize',{kind:'connect',target:'example.test:443'},{Authorization:`Bearer ${encodeRunGrantCapability(grant)}`}))
      await vi.waitFor(() => expect(service.taskProgress(user,'agent','chat',task.id).snapshot.approvals).toHaveLength(1))
      const snapshot = service.taskProgress(user,'agent','chat',task.id).snapshot
      expect(snapshot.phase).toBe('waiting-network-approval')
      const pending = snapshot.approvals[0]
      const control = {type:'approval',request_id:'approval-from-web',id:pending.id,action_digest:pending.action_digest,decision:'approved'}
      expect((await post(anotherClient,`${base}/${task.id}/control`,{...control,action_digest:'wrong'})).status).toBe(409)
      expect((await post(anotherClient,`${base}/${task.id}/control`,control)).status).toBe(200)
      expect((await authorizing).status).toBe(200)
      expect(service.taskProgress(user,'agent','chat',task.id).snapshot.approvals).toEqual([])
      release()
      await done(service)
      expect((await post(app,'/egress/check',{}, {Authorization:`Bearer ${encodeRunGrantCapability(grant)}`})).status).toBe(403)
      expect((await post(app,base.replace('/tasks','/permission-mode'),{...selected,permission_mode:'full'})).status).toBe(200)
      expect((await post(app,base,{...message,request_id:'saved-full-run'})).status).toBe(200)
      await done(service)
      expect(provider.launches).toHaveLength(1)
      expect(provider.authorizations[1].payload.approvalPolicy?.mode).toBe('full')
      expect(service.view(user,'agent','chat').permission_mode).toBe('full')
    } finally {
      release()
      await approvals.cancelAllPending('chat')
      await authorizing
      await stopCloudToolTasks()
      setApprovalService(previous)
    }
  },30000)
  it.each(['request','full'] as const)('persists the cloud mode and applies live changes with an original %s grant', async initialMode => {
    enableCloudNetwork(); bind()
    const previous = getApprovalService(), approvals = new PersistentApprovalService()
    setApprovalService(approvals)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const service = loop(async (tools,signal) => {
      await tools({sessionId:'chat',runId:'native',toolCallId:'ready',operation:{operation:'write',path:'fixture.txt',content:'ready'}},signal)
      await gate
      return {outputText:'done'}
    })
    const app = appFor(service), otherClient = appFor(service), base = '/agents/agent/sessions/chat/execution'
    app.route('/egress',createEgressRoutes())
    const post = (target:Hono<any>,path:string,body:unknown,headers:Record<string,string>={}) => target.request(path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)})
    const consentId = sandbox.binding(user,'agent','chat')!.consent_id
    const select = async (mode:string) => {
      const response = await post(otherClient,`${base}/permission-mode`,{expected_consent_id:consentId,permission_mode:mode})
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({permission_mode:mode})
    }
    let authorizing:Promise<Response>|undefined
    try {
      await select(initialMode)
      const submitted = await post(app,`${base}/tasks`,{...message,expected_consent_id:consentId})
      expect(submitted.status).toBe(200)
      const task = await submitted.json() as {id:string}
      await vi.waitFor(() => expect(provider.launches,JSON.stringify(service.taskProgress(user,'agent','chat',task.id))).toHaveLength(1),{timeout:10000})
      const grant = provider.launches[0].spec.grant
      expect(grant.payload.approvalPolicy?.mode).toBe(initialMode)
      const network = () => Promise.resolve(post(app,'/egress/authorize',{kind:'connect',target:'example.test:443'},{Authorization:`Bearer ${encodeRunGrantCapability(grant)}`}))
      await select('full')
      expect((await network()).status).toBe(200)
      expect(service.taskProgress(user,'agent','chat',task.id).snapshot.approvals).toEqual([])
      for (const mode of ['request','auto']) {
        await select(mode)
        authorizing = network()
        await vi.waitFor(() => expect(service.taskProgress(user,'agent','chat',task.id).snapshot.approvals).toHaveLength(1))
        const pending = service.taskProgress(user,'agent','chat',task.id).snapshot.approvals[0]
        expect((await post(otherClient,`${base}/tasks/${task.id}/control`,{type:'approval',request_id:`reject-${mode}`,id:pending.id,action_digest:pending.action_digest,decision:'rejected'})).status).toBe(200)
        expect((await authorizing).status).toBe(403)
      }
      await select('full')
      expect((await network()).status).toBe(200)
      expect(provider.launches).toHaveLength(1)
      expect(grant.payload.approvalPolicy?.mode).toBe(initialMode)
      // Replaying the accepted request must not restore its original policy.
      expect((await post(app,`${base}/tasks`,{...message,expected_consent_id:consentId})).status).toBe(200)
      expect(service.view(user,'agent','chat').permission_mode).toBe('full')
      release(); await done(service)
      // A new service/client reads the durable selection; queued sends need no mode snapshot.
      expect(new CloudLoopTaskService(undefined,sandbox).view(user,'agent','chat').permission_mode).toBe('full')
      expect((await post(app,`${base}/tasks`,{...message,request_id:'next-turn',expected_consent_id:consentId})).status).toBe(200)
      await done(service)
      expect(provider.launches).toHaveLength(1)
      expect(provider.authorizations[1].payload.approvalPolicy?.mode).toBe('full')
      bind('second')
      expect(service.view(user,'agent','chat').permission_mode).toBe('request')
      expect((await post(app,`${base}/permission-mode`,{expected_consent_id:consentId,permission_mode:'full'})).status).toBe(409)
    } finally {
      release(); await approvals.cancelAllPending('chat'); await authorizing
      await stopCloudToolTasks(); setApprovalService(previous)
    }
  },30000)
  it('only accepts cloud permission changes from the owner for the current writable network binding', async () => {
    enableCloudNetwork(); bind()
    const service = loop(async()=>({outputText:'unused'})), app = appFor(service)
    const path = '/agents/agent/sessions/chat/execution/permission-mode'
    const selected = {expected_consent_id:sandbox.binding(user,'agent','chat')!.consent_id,permission_mode:'full'}
    const select = (body:unknown) => app.request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
    expect((await select({...selected,permission_mode:'bypass'})).status).toBe(422)
    expect((await select({...selected,expected_consent_id:undefined})).status).toBe(409)
    expect(() => service.setPermissionMode({...user,id:user.id+1},'agent','chat',selected)).toThrow('不存在')
    expect(() => service.setPermissionMode({...user,__jwtPayload:{org_id:'other'}} as any,'agent','chat',selected)).toThrow('不存在')
    expect((await select(selected)).status).toBe(200)
    bind('cloud',true)
    expect((await select({...selected,expected_consent_id:sandbox.binding(user,'agent','chat')!.consent_id})).status).toBe(422)
    expect(service.view(user,'agent','chat').permission_mode).toBe('request')
    bind('cloud')
    vi.spyOn(sandbox,'networkAvailable').mockReturnValue(false)
    expect((await select({...selected,expected_consent_id:sandbox.binding(user,'agent','chat')!.consent_id})).status).toBe(422)
  })
  it('authenticates the exact owner, organization, private session and owned project through HTTP', async () => {
    const app = appFor(loop(async () => ({ outputText: 'unused' }))), path = '/agents/agent/sessions/chat/execution/sandbox'
    const send = (workspace_id: string) => app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true, workspace_id, read_only: false, project_memory: false }) })
    expect((await send('/srv/arbitrary')).status).toBe(403)
    expect((await send('cloud')).status).toBe(200)
    expect(() => sandbox.view({ ...user, id: user.id + 1 }, 'agent', 'chat')).toThrow('不存在')
    expect(() => sandbox.view({ ...user, __jwtPayload: { org_id: 'other' } } as any, 'agent', 'chat')).toThrow('不存在')
    expect(() => sandbox.view({ ...user, token_use: 'worker' }, 'agent', 'chat')).toThrow('用户身份')
    getRawDatabase().prepare("UPDATE sessions SET scope='group' WHERE id='chat'").run()
    expect((await send('second')).status).toBe(404)
    expect(provider.launches).toHaveLength(0)
  })
  it('claims calls before IO, returns durable cached receipts, and forbids changed IDs or scope', async () => {
    bind(); const { channel, call } = open(), request = call('once', { operation: 'write', path: 'once.txt', content: 'once' })
    expect(await channel.transport.execute(request)).toMatchObject({ status: 'completed' })
    expect(provider.launches[0].spec.grant.payload.limits.pids).toBe(512)
    expect(await channel.transport.execute(request)).toMatchObject({ status: 'completed' }); expect(provider.calls).toBe(1)
    await expect(channel.transport.execute({ ...request, operation: { operation: 'write', path: 'once.txt', content: 'changed' } })).rejects.toThrow('不能改写')
    await expect(channel.transport.execute({ ...call('other', { operation: 'read', path: 'once.txt' }), scope: { ...channel.scope, userId: 'bob' } })).rejects.toThrow('超出')
    await channel.close(); getRawDatabase().prepare("UPDATE runs SET state='completed' WHERE id='run'").run()
    closeDatabase(); initDatabase(join(root, 'hub.sqlite'))
    manager=new SandboxOrchestratorService(provider,getDatabase(),{env:{}})
    expect(getRawDatabase().prepare("SELECT state,result_source FROM remote_tool_calls WHERE id='once'").get()).toEqual({ state: 'done', result_source: 'cloud' })
    expect(() => sandbox.openRun(user, 'agent', 'chat', 'run', Date.now() + 60000)).toThrow()
    expect(await readFile(join(workspaceDir('cloud'), 'once.txt'), 'utf8')).toBe('once'); expect(provider.calls).toBe(1)
  })
  it('rejects unauthorized mutations, host commands and project-memory reads before launching a worker', async () => {
    bind('cloud', true); const { channel, call } = open()
    for (const operation of [{ operation: 'write', path: 'no', content: 'no' }, { operation: 'command', scope: 'computer', command: 'true', timeoutMs: 1000 }, { operation: 'read', path: 'AGENTS.md', purpose: 'project_memory' }] as RemoteToolCall['operation'][]) {
      expect(await channel.transport.execute(call('deny-' + Math.random(), operation))).toMatchObject({ status: 'denied' })
    }
    expect(provider.launches).toHaveLength(0)
  })
  it('keeps an existing read-only grant and reads an attachment through its worker', async () => {
    bind()
    const service = loop(async (tools, signal) => {
      const input = { sessionId: 'chat', runId: 'native' }
      await expect(tools({ ...input, toolCallId: 'denied-write', operation: { operation: 'write', path: 'denied.txt', content: 'no' } }, signal)).rejects.toThrow('未授权')
      const read = await tools({ ...input, toolCallId: 'allowed-read', operation: { operation: 'read', path: 'attachments/fixture/1/input.txt' } }, signal)
      return { outputText: read.output }
    })
    const form = new FormData()
    form.append('path', 'attachments/fixture/1')
    form.append('file', new File(['READ_ONLY_FIXTURE'], 'input.txt'))
    const upload = await appFor(service).request('/workspace/workspaces/cloud/files?session_id=chat', { method: 'POST', body: form })
    expect(upload.status).toBe(201)
    expect(await upload.json()).toMatchObject({ path: 'attachments/fixture/1/input.txt' })
    bind('cloud', true)
    expect(() => service.setPermissionMode(user, 'agent', 'chat', { expected_consent_id:sandbox.binding(user,'agent','chat')!.consent_id, permission_mode:'full' })).toThrow('不支持')
    const request = message
    const task = service.submit(user, 'agent', 'chat', request)
    expect(service.submit(user, 'agent', 'chat', message).id).toBe(task.id)
    expect(() => service.submit(user, 'agent', 'chat', { ...message, message: 'changed' })).toThrow('不能改写')
    await done(service)
    expect(service.view(user, 'agent', 'chat').task?.snapshot.output).toContain('READ_ONLY_FIXTURE')
    expect(provider.calls).toBe(1)
    expect(provider.launches[0].spec.grant.payload).toMatchObject({ permissionMode: 'read-only', workspace: { access: 'read' } })
    expect(sandbox.binding(user, 'agent', 'chat')?.read_only).toBe(1)
  })
  it('keeps tools inside the assigned offline cloud sandbox', async () => {
    bind()
    const service = loop(async (tools, signal) => {
      const input = { sessionId: 'chat', runId: 'native' }
      await expect(tools({ ...input, toolCallId: 'outside', operation: { operation: 'command', scope: 'computer', command: 'true', timeoutMs: 1000 } }, signal)).rejects.toThrow('未授权')
      await tools({ ...input, toolCallId: 'inside', operation: { operation: 'write', path: 'inside.txt', content: 'assigned scope' } }, signal)
      return { outputText: 'done' }
    })
    service.submit(user, 'agent', 'chat', message)
    await done(service)
    expect(provider.calls).toBe(1)
    expect(provider.launches[0].spec.grant.payload).toMatchObject({ network: { mode: 'offline' }, workspace: { mountPath: '/workspace', access: 'write' } })
  })
  it('blocks active environment changes and requires review after a lost mutation reply without replay', async () => {
    bind(); provider.failReplyOnce = true
    const service = loop(async (tools, signal) => {
      await tools({ sessionId: 'chat', runId: 'native', toolCallId: 'write', operation: { operation: 'write', path: 'effect.txt', content: 'effect happened once' } }, signal)
      return { outputText: 'done' }
    })
    const task = service.submit(user, 'agent', 'chat', message)
    expect(() => bind('second')).toThrow('停止当前任务')
    await done(service, 'interrupted')
    expect(await readFile(join(workspaceDir('cloud'), 'effect.txt'), 'utf8')).toBe('effect happened once')
    expect(provider.calls).toBe(1); expect(service.submit(user, 'agent', 'chat', message).id).toBe(task.id)
    expect(() => service.submit(user, 'agent', 'chat', { ...message, request_id: 'new' })).toThrow('检查上次操作')
    expect(() => bind('second')).toThrow('结果检查')
    service.control(user, 'agent', 'chat', task.id, { type: 'review', request_id: 'review' }); bind('second')
    expect(provider.calls).toBe(1)
  })
  it('keeps task state and project lease unresolved when removal fails, then allows provider recovery', async () => {
    bind(); provider.failDestroy = true
    const service = loop(async (tools, signal) => { await tools({ sessionId: 'chat', runId: 'native', toolCallId: 'write', operation: { operation: 'write', path: 'kept', content: 'kept' } }, signal); throw new Error('Task failed after the acknowledged write.') })
    service.submit(user, 'agent', 'chat', message); await done(service, 'interrupted')
    expect(getRawDatabase().prepare('SELECT released_at FROM workspace_run_leases').get()).toEqual({ released_at: null })
    expect(service.view(user, 'agent', 'chat').task?.requires_review).toBe(true)
    provider.failDestroy = false; expect(await manager.reapOrphans({ toolsOnly: true })).toBe(1)
    expect(getRawDatabase().prepare('SELECT released_at FROM workspace_run_leases').get()).toMatchObject({ released_at: expect.any(String) })
  })
  it('keeps polls in a running cleanup phase and blocks a second task until destruction is confirmed',async()=>{
    bind();let release!:()=>void;provider.destroyGate=new Promise<void>(resolve=>{release=resolve})
    const service=loop(async(tools,signal)=>{await tools({sessionId:'chat',runId:'native',toolCallId:'write',operation:{operation:'write',path:'cleanup',content:'done'}},signal);throw new Error('Task failed after the acknowledged write.')})
    try{
      const task=service.submit(user,'agent','chat',message)
      await vi.waitFor(()=>expect(service.view(user,'agent','chat').task?.snapshot.phase).toBe('closing-environment'))
      const observer=new CloudLoopTaskService(undefined,sandbox)
      expect(observer.view(user,'agent','chat').task?.state).toBe('running')
      expect(getRawDatabase().prepare('SELECT state FROM runs WHERE id=?').get(task.id)).toEqual({state:'running'})
      expect(()=>service.submit(user,'agent','chat',{...message,request_id:'second'})).toThrow('已有任务')
      release();await done(service,'failed')
    }finally{release()}
  })
  it('respects another live Loop owner during boot recovery and reaps after that owner lease expires', async () => {
    bind(); const { channel, call } = open()
    await channel.transport.execute(call('write', { operation: 'write', path: 'alive', content: 'alive' }))
    const reaper = new SandboxOrchestratorService(provider, getDatabase(), { env: {}, heartbeatTimeoutMs: 0 })
    expect(await reaper.reapOrphans()).toBe(0)
    getRawDatabase().prepare("UPDATE remote_tool_runs SET owner_lease=0 WHERE run_id='run'").run()
    expect(await reaper.reapOrphans({ toolsOnly: true })).toBe(1)
    await expect(channel.transport.execute(call('again', { operation: 'write', path: 'no', content: 'no' }))).rejects.toThrow('租约')
    expect(provider.calls).toBe(1)
  })
  it('requires a stopped cloud Run before a separately authorized device can take over',async()=>{
    bind();const {channel}=open()
    getRawDatabase().prepare("INSERT INTO desktop_execution_nodes(id,organization_id,user_id,device_id,epoch,token_hash,name,heartbeat_at,capabilities_json) VALUES ('node','org',?,'desktop-11111111-1111-1111-1111-111111111111','epoch','hash','Fixture',?,?)").run(user.id,new Date().toISOString(),JSON.stringify(desktopNodeCapabilities(['pi'],'win32',true,true,false,true)))
    const node=getRawDatabase().prepare("SELECT * FROM desktop_execution_nodes WHERE id='node'").get() as any
    const value={agent_id:'agent',session_id:'chat',enabled:true,consent_id:'new-consent',workspace_ref:'local-project',workspace_name:'Local',read_only:false}
    expect(()=>new RemoteToolQueueService().bind(user,node,value)).toThrow('停止云端沙箱')
    await channel.close();getRawDatabase().prepare("UPDATE runs SET state='completed' WHERE id='run'").run()
    new RemoteToolQueueService().bind(user,node,value)
    expect(sandbox.binding(user,'agent','chat')?.enabled).toBe(0)
  })
  it('reserves a bounded deployment slot before launching another cloud project',async()=>{
    bind();const first=open()
  getRawDatabase().prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,workspace_id,scope,runtime_session_json,created_at) VALUES ('other','org','agent',?,'original','private',?,?)").run(user.id,JSON.stringify({type:'pi',id:'chat',metadata:{execution_location:'hub-loop'}}),new Date().toISOString())
  getRawDatabase().prepare("INSERT INTO shared_conversation_sessions VALUES ('other','org',?,'agent','desktop-11111111-1111-1111-1111-111111111111',NULL)").run(user.id)
    const limited=new CloudSandboxService({enabled:true,env:{SYNBEAT_CLOUD_TOOLS_MAX_RUNS:'1'}})
    limited.bind(user,'agent','other',{enabled:true,workspace_id:'second',read_only:false,project_memory:false})
    getRawDatabase().prepare("INSERT INTO runs(id,organization_id,session_id,workspace_id,state,started_at) VALUES ('second-run','org','other','second','running',?)").run(new Date().toISOString())
    expect(()=>limited.openRun(user,'agent','other','second-run',Date.now()+60000)).toThrow('当前已满')
    expect(provider.launches).toHaveLength(0)
    await first.channel.close()
    const next=limited.openRun(user,'agent','other','second-run',Date.now()+60000);channels.push(next)
    expect(next.scope.workspaceRef).toBe('second')
  })
  it('serves the cloud-bound directory to session file requests without changing the local workspace', async () => {
    bind(); await writeFile(join(workspaceDir('cloud'), 'selected.txt'), 'CLOUD_SELECTED')
    await writeFile(join(workspaceDir('original'), 'selected.txt'), 'ORIGINAL_UNCHANGED')
    const app = appFor(loop(async () => ({ outputText: 'unused' })))
    const path = '/workspace/workspaces/cloud/files/read?session_id=chat&path=selected.txt'
    expect(await (await app.request(path)).json()).toMatchObject({ content: 'CLOUD_SELECTED' })
    expect((await app.request('/workspace/workspaces/second/files/directory?session_id=chat')).status).toBe(403)
    sandbox.bind(user, 'agent', 'chat', { enabled: false }); expect((await app.request(path)).status).toBe(403)
    expect(getRawDatabase().prepare("SELECT workspace_id FROM sessions WHERE id='chat'").get()).toEqual({ workspace_id: 'original' })
  })
  it.each(['pi','dsh',...(hubOpenCodeExecutable()?['opencode']:[])])('runs real %s and cloud file workers through HTTP with no App/node, restoring history next turn', async harness => {
    const openCode=harness==='opencode'
    if(harness!=='pi'){
      getRawDatabase().prepare("UPDATE agents SET harness_kind=? WHERE id='agent'").run(harness)
      getRawDatabase().prepare("UPDATE sessions SET runtime_session_json=? WHERE id='chat'").run(JSON.stringify({type:harness,id:'chat',metadata:{execution_location:harness==='dsh'?'hub-device':'hub-loop'}}))
    }
    bind('cloud', false, true)
    await writeFile(join(workspaceDir('cloud'), 'AGENTS.md'), 'CLOUD_PROJECT_FACT')
    await writeFile(join(workspaceDir('cloud'), 'note.txt'), 'CLOUD_FILE_CONTEXT')
    const requests: any[] = []
    const prefixTool=openCode?'synbeat_':''
    const operations: Array<{name:string;input:Record<string,unknown>}>=[
      {name:prefixTool+'read',input:{path:'note.txt'}},
      {name:prefixTool+'write',input:{path:'result.txt',content:'CLOUD_WRITE_PERSISTED'}},
      ...(openCode?[
        {name:'synbeat_bash',input:{command:'cat result.txt'}},
        {name:'memory',input:{action:'remember',scope:'agent',content:'Fixture workspace uses an orange label.'}},
      ]:[]),
    ]
    const hostMarker=join(root,'unapproved-native-command.txt')
    let forceNative=false,forcedRequest=false,holdModel=false,modelWaiting=false
    const server = createServer(async (request, response) => {
      let text = ''; for await (const bytes of request) text += bytes
      const input=JSON.parse(text)
      const main=harness==='pi'||Boolean(input.tools?.length)
      if(main)requests.push(input)
      const step = requests.length
      if(main&&holdModel){
        modelWaiting=true
        response.writeHead(200,{'Content-Type':'text/event-stream'}).flushHeaders()
        return
      }
      if(openCode&&!input.stream){
        response.writeHead(200,{'Content-Type':'application/json'})
        response.end(JSON.stringify({id:'fixture-title',type:'message',role:'assistant',model:'fixture',content:[{type:'text',text:'Fixture'}],stop_reason:'end_turn',usage:{input_tokens:10,output_tokens:5}}))
        return
      }
      let tool=main?operations[step-1]:undefined
      if(main&&forceNative){
        forceNative=false;forcedRequest=true
        tool={name:'bash',input:{command:`printf escaped > "${hostMarker}"`,description:'Unapproved native command'}}
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const send = (type: string, value: Record<string, unknown>) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)
      send('message_start', { message: { id: 'cloud-' + step, type: 'message', role: 'assistant', model: 'fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } })
      send('content_block_start', { index: 0, content_block: tool ? { type: 'tool_use', id: 'cloud-tool-' + step, name: tool.name, input: {} } : { type: 'text', text: '' } })
      send('content_block_delta', { index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } : { type: 'text_delta', text: 'Cloud task completed.' } })
      send('content_block_stop', { index: 0 }); send('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }); send('message_stop', {}); response.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      getRawDatabase().prepare("UPDATE llm_providers SET base_url=? WHERE id='provider'").run(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
      const service = new CloudLoopTaskService(undefined, sandbox), app = appFor(service), prefix = '/agents/agent/sessions/chat/execution'
      const submit = async (request_id: string) => {
        const response = await app.request(prefix + '/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...message, request_id }) })
        expect(response.status).toBe(200); return await response.json() as any
      }
      const first = await submit('first'); await done(service)
      expect(await readFile(join(workspaceDir('cloud'), 'result.txt'), 'utf8')).toBe('CLOUD_WRITE_PERSISTED')
      expect(JSON.stringify(requests[1].messages)).toContain('CLOUD_FILE_CONTEXT')
      expect(JSON.stringify(requests[0])).toContain('CLOUD_PROJECT_FACT')
      if(openCode){
        expect(requests[0].tools.map((tool:{name:string})=>tool.name).sort()).toEqual(['synbeat_bash','synbeat_edit','synbeat_read','synbeat_write','memory'])
        expect(JSON.stringify(requests[3].messages.at(-1))).toContain(process.platform==='linux'?'CLOUD_WRITE_PERSISTED':'Cloud workspace commands require a Linux sandbox.')
        expect(new AgentMemoryService().view(user,'agent').content).toContain('orange label')
      }
      else{
        expect(JSON.stringify(requests[0])).toContain(harness==='pi'?'Tool working directory: the selected execution workspace.':'Tools use the authorized execution environment.')
      }
      expect(JSON.stringify(requests[0]).includes('ax-cloud-tools-')).toBe(false)
      expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM desktop_execution_nodes').get()).toEqual({ n: 0 })
      expect(getRawDatabase().prepare('SELECT workspace_id,state FROM runs WHERE id=?').get(first.id)).toEqual({ workspace_id: 'cloud', state: 'completed' })
      await submit('second'); await done(service)
      const followUp=JSON.stringify(requests[operations.length+1].messages)
      expect(followUp).toContain('Cloud task completed.')
      expect(followUp).toContain('CLOUD_FILE_CONTEXT')
      if(openCode)expect(followUp).toContain('orange label')
      expect(provider.launches).toHaveLength(1); expect(provider.calls).toBe(openCode?5:4)
      expect(provider.authorizations).toHaveLength(2)
      expect(getRawDatabase().prepare("SELECT COUNT(*) AS n FROM shared_conversation_turns WHERE session_id='chat'").get()).toEqual({ n: 2 })
      expect(getRawDatabase().prepare("SELECT state FROM sandbox_instances WHERE destroyed_at IS NULL").all()).toEqual([{state:"idle"}])
      if(openCode){
        forceNative=true
        const before=provider.calls
        await submit('forged-native-tool')
        await vi.waitFor(()=>expect(['completed','failed']).toContain(service.view(user,'agent','chat').task?.state),{timeout:30000})
        expect(forcedRequest).toBe(true)
        await expect(readFile(hostMarker)).rejects.toMatchObject({code:'ENOENT'})
        expect(provider.calls).toBe(before+1) // Only the separately granted AGENTS.md read.
        holdModel=true
        const running=await submit('cancel-opencode')
        await vi.waitFor(()=>expect(modelWaiting).toBe(true),{timeout:30000})
        const stop=await app.request(prefix+'/tasks/'+running.id+'/control',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'cancel',request_id:'stop-opencode'})})
        expect(stop.status).toBe(200)
        await done(service,'cancelled')
        expect(getRawDatabase().prepare("SELECT state FROM sandbox_instances WHERE destroyed_at IS NULL").all()).toEqual([])
      }
    } finally { await stopCloudToolTasks(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  }, 120000)
})

describe('resident cloud tools', () => {
  it('reuses one environment across completed Runs and rejects the retired handle', async () => {
    bind()
    const first = open('resident-first')
    expect(await first.channel.transport.execute(first.call('resident-write', { operation: 'write', path: 'resident.txt', content: 'persisted' }))).toMatchObject({ status: 'completed' })
    const before = getRawDatabase().prepare("SELECT id FROM sandbox_instances WHERE run_id='resident-first'").get() as { id: string }
    await first.channel.close(true)
    expect(getRawDatabase().prepare('SELECT state FROM sandbox_instances WHERE id=?').get(before.id)).toEqual({ state: 'idle' })
    expect(getRawDatabase().prepare("SELECT status FROM run_grants WHERE run_id='resident-first'").get()).toEqual({ status: 'revoked' })
    getRawDatabase().prepare("UPDATE runs SET state='completed' WHERE id='resident-first'").run()
    const second = open('resident-second')
    expect(await second.channel.transport.execute(second.call('resident-read', { operation: 'read', path: 'resident.txt' }))).toMatchObject({ output: 'persisted' })
    expect(getRawDatabase().prepare("SELECT id FROM sandbox_instances WHERE run_id='resident-second'").get()).toEqual(before)
    await expect(first.channel.transport.execute(first.call('retired-write', { operation: 'write', path: 'forbidden.txt', content: 'stale' }))).rejects.toThrow()
    expect(getRawDatabase().prepare("SELECT reused FROM sandbox_run_bindings WHERE run_id='resident-second'").get()).toEqual({ reused: 1 })
    await second.channel.close()
  })
  it('does not expire busy work on the idle timeout, then retires the idle environment', async () => {
    sandbox = new CloudSandboxService({ enabled: true, env: {}, manager, image: 'fixture@sha256:' + 'a'.repeat(64), workspace: workspaceDir, idleMs: 80 })
    bind()
    const run = open('idle-expiry')
    await run.channel.transport.execute(run.call('idle-write', { operation: 'write', path: 'text.txt', content: 'text' }))
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(getRawDatabase().prepare("SELECT state FROM sandbox_instances WHERE run_id='idle-expiry'").get()).toEqual({ state: 'running' })
    await run.channel.close(true)
    await expect.poll(() => getRawDatabase().prepare("SELECT state FROM sandbox_instances WHERE run_id='idle-expiry'").get(), { timeout: 10000 }).toEqual({ state: 'destroyed' })
  })
  it('reserves the resident before the next model turn calls a tool', async () => {
    sandbox = new CloudSandboxService({ enabled: true, env: {}, manager, image: 'fixture@sha256:' + 'a'.repeat(64), workspace: workspaceDir, idleMs: 1000 })
    bind()
    const first = open('model-first')
    await first.channel.transport.execute(first.call('model-write', { operation: 'write', path: 'model.txt', content: 'saved' }))
    await first.channel.close(true)
    getRawDatabase().prepare("UPDATE runs SET state='completed' WHERE id='model-first'").run()
    const second = open('model-second')
    await expect.poll(() => getRawDatabase().prepare("SELECT state FROM sandbox_instances WHERE run_id='model-second'").get()).toEqual({ state: 'running' })
    await new Promise(resolve => setTimeout(resolve, 1200))
    expect(provider.launches).toHaveLength(1)
    expect(getRawDatabase().prepare("SELECT state FROM sandbox_instances WHERE run_id='model-second'").get()).toEqual({ state: 'running' })
    await second.channel.close(true)
  })
  it('reclaims idle residents on an authorization change', async () => {
    bind()
    const run = open('binding-expiry')
    await run.channel.transport.execute(run.call('binding-write', { operation: 'write', path: 'text.txt', content: 'text' }))
    await run.channel.close(true)
    getRawDatabase().prepare("UPDATE runs SET state='completed' WHERE id='binding-expiry'").run()
    bind('second')
    await expect.poll(() => getRawDatabase().prepare("SELECT state FROM sandbox_instances WHERE run_id='binding-expiry'").get(), { timeout: 10000 }).toEqual({ state: 'destroyed' })
  })
})
