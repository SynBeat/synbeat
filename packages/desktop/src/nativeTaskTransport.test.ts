import '../../api/src/context.js'
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { closeDatabase, getDatabase, getRawDatabase, HttpError, initDatabase, type AuthUserRow } from '../../core/dist/index.js'
import { nativeRuntimeInstructionsDigest } from '@synbeat/security'
import type { ExecutionNodeRegistration, RuntimeStreamEvent } from '@synbeat/types'
import { NativeCodexHost, NativeCodexJournal, ExecutorApprovalBridge } from '../../runtime-executor/dist/index.js'
import { NativeRuntimeTaskService } from '../../api/src/services/nativeRuntimeTaskService.js'
import { NativeRuntimeConnectionService } from '../../api/src/services/nativeRuntimeConnectionService.js'
import { HubDatabaseAdapter } from '../../api/src/db/adapter.js'
import { createExecutionNodeRoutes } from '../../api/src/routes/executionNodes.js'
import { createAgentRuntimeBindingRoutes } from '../../api/src/routes/nativeRuntimeConnections.js'
import { DesktopPrivateData } from './privateData.js'
import { DesktopGroupNode } from './groupNode.js'
import type { NativeTaskOutcome } from './nativeTaskReceipts.js'

// Only these generated fixture directories bypass OS ACL setup; real paths retain production checks.
const fixtures = vi.hoisted(() => new Set<string>())
vi.mock('@synbeat/local-workspace', async original => {
  const actual = await original<typeof import('@synbeat/local-workspace')>()
  const allowed = (path: string) => [...fixtures].some(root => { const p = relative(root, path); return !p || !isAbsolute(p) && p !== '..' && !p.startsWith('..\\') && !p.startsWith('../') })
  return { ...actual, ensurePrivateDirectory: (path: string) => { if (allowed(path)) mkdirSync(path, { recursive: true }); else actual.ensurePrivateDirectory(path) }, assertPrivateStorage: (path: string) => { if (!allowed(path)) actual.assertPrivateStorage(path) } }
})
vi.mock('../../api/src/routes/desktopModel.js', () => ({ createDesktopModelRoutes: () => { throw new Error('Native task must not call managed model routes.') } }))
vi.mock('../../api/src/services/nodeArtifactService.js', () => ({ publishNodeArtifacts: () => { throw new Error('No publication expected.') } }))

describe('native task desktop HTTP transport', { timeout: 60_000 }, () => {
  it.each(['approve', 'local-cancel', 'hub-cancel', 'phone-approve', 'phone-cancel', 'phone-after-tool'])('uses real node registration, local UI controls, host and durable reporting (%s)', async mode => {
    const phone=mode.startsWith('phone-'),cancel=!mode.endsWith('approve')
    const afterTool=mode==='phone-after-tool',review=cancel&&!afterTool
    const workspaceRef=phone?'local-space:project':'workspace'
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'synbeat-native-transport-')))
    fixtures.add(root)
    const pair = generateKeyPairSync('ed25519')
    vi.stubEnv('SYNBEAT_RUN_GRANT_PRIVATE_KEY', pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
    closeDatabase(); initDatabase(join(root, 'hub.sqlite'))
    const alice = { id: 1, publicId: 'public-alice', username: 'alice', role: 'user', __jwtPayload: { org_id: 'org' } } as unknown as AuthUserRow
    const identity = { user_id: 'public-alice', organization_id: 'org', username: 'alice', role: 'user', membership_role: 'member', email: '' }
    const device = 'desktop-11111111-1111-1111-1111-111111111111'
    const configuration = { credentialGeneration: 1, runtimeVersion: '0.163.0-alpha.10.2', binaryDigest: 'a'.repeat(64), permissionProfileId: 'synbeat_project', permissionProfileDigest: 'b'.repeat(64), nativeModelId: 'native-model', instructionsDigest: nativeRuntimeInstructionsDigest('fixture instructions') }
    const tasks = new NativeRuntimeTaskService(), connections = new NativeRuntimeConnectionService()
    const router = new Hono()
    router.use('*', async (c, next) => { c.set('user', alice); await next() })
    router.onError((error, c) => c.json({ detail: error.message }, error instanceof HttpError ? error.statusCode as 400 : 500))
    router.route('/api/hub/runtime', createExecutionNodeRoutes(new HubDatabaseAdapter(getDatabase(), 'org'), fetch, tasks))
    router.route('/api/agents', createAgentRuntimeBindingRoutes(tasks))
    const workspace = join(root, 'workspace'); mkdirSync(workspace)
    const db = new DatabaseSync(join(root, 'journal.sqlite')), journal = new NativeCodexJournal(db)
    const approvals = new ExecutorApprovalBridge(() => undefined), events: RuntimeStreamEvent[] = []
    const processes: Array<ReturnType<typeof spawn>> = [], reports: unknown[] = [], pollBodies: Array<Record<string, unknown>> = []
    let registration!: ExecutionNodeRegistration, connectionId = '', host: NativeCodexHost | undefined, lostReport = false, renewals = 0
    const readHub=vi.fn((path:string)=>phone&&path==='/api/hub/runtime/devices'
      ? Promise.resolve(Response.json({grants:[{id:'consent',agent_id:'agent',workspace_id:workspaceRef,
          device_id:registration.nodeId,online:true,usable:true,workspace_name:'Project',read_only:false,project_memory:false,file_access:false}]}))
      : Promise.resolve(router.request(path)))
    const publications:unknown[]=[]
    const data = new DesktopPrivateData({ stateRoot: join(root, 'private'), filesRoot: join(root, 'files'), user: identity, readHub,
      writeHub: (path, input) => Promise.resolve(router.request(path, { method: input.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input.body) })) })
    data.enableNativeTasks(async reg => {
      registration = reg
      expect(reg.nativeIdentity).toEqual({ organizationId: 'org', ownerUserId: 1, publicUserId: 'public-alice' })
      host = new NativeCodexHost({
        identity: { organizationId: 'org', ownerUserId: reg.nativeIdentity!.ownerUserId, nodeId: reg.nodeId, nodeEpoch: reg.epoch }, publicKey: reg.publicKey, journal, approvals,
        binding: async () => ({ ...configuration, connectionId, bindingRevision: 1, agentId: 'agent', workspaceRef, workspace, permissionMode: 'workspace-write', instructions: 'fixture instructions', enabled: true }),
        // Deterministic protocol fixture: no credentials, model calls or executable tool.
        launch: async () => {
          const child = spawn(process.execPath, [fileURLToPath(new URL('../../runtime-executor/src/fixtures/codex-native.cjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
          processes.push(child); child.stderr.resume()
          const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
          return { stdin: child.stdin, stdout: child.stdout, exited, stop: async () => {
            child.stdin.end(); const timer = setTimeout(() => child.kill(), 500)
            try { await exited } finally { clearTimeout(timer) }
          } }
        },
      })
      return {
        warm: async()=>({harness:'codex',configuration}),
        prepare: async () => configuration,
        start: input => {
          const run = host!.start({ ...input, emit: event => { events.push(event); input.emit(event) } })
          return { ...run, renew: grant => { run.renew(grant); renewals++ } }
        },
        outcome: id => journal.state(id) as NativeTaskOutcome | undefined,
        recoverStopped: async () => { expect(processes).toHaveLength(0); journal.recoverStoppedProcesses() },
        close: () => host!.close(),
      }
    })
    const managed = vi.fn(async () => { throw new Error('Native tasks must never enter the managed executor.') })
    const node = new DesktopGroupNode({ stateRoot: join(root, 'groups'), filesRoot: join(root, 'group-files'), user: identity, deviceId: device,
      nativeTasks: data.nativeTasks, factory: () => managed,
      request: async (path, init) => {
        const body = JSON.parse(String(init?.body || '{}'))
        if(path.endsWith('/native-configurations'))publications.push(body)
        if (path.endsWith('/poll')) pollBodies.push(body)
        const response = await router.request(path, init)
        if (path.includes('/native-tasks/') && path.endsWith('/report')) {
          reports.push(body)
          // Hub commits but the first response is lost. Only the report may be retried.
          if (!lostReport) { lostReport = true; throw new Error('lost acknowledgement') }
        }
        return response
      },
    })
    try {
      await node.start()
      const raw = getRawDatabase()
      raw.prepare("INSERT INTO agents(id,organization_id,name,harness_kind,created_by,created_at,updated_at) VALUES ('agent','org','Agent','pi','alice','now','now')").run()
      raw.prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,scope,runtime_session_json,created_at) VALUES ('session','org','agent',1,'private',?,'now')").run(JSON.stringify({ type: 'pi', id: 'session', metadata: { execution_location: 'hub-loop' } }))
      raw.prepare("INSERT INTO agent_device_workspace_grants(id,organization_id,user_id,agent_id,node_id,workspace_ref,workspace_name,read_only,project_memory) VALUES ('consent','org',1,'agent',?,?,'Project',0,0)").run(registration.nodeId,workspaceRef)
      connectionId = connections.register(alice, { device_id: device, harness_kind: 'codex' }).id
      connections.bind(alice, 'agent', { connection_id: connectionId, expected_revision: 0 })
      data.store.saveProfile({ id: 'agent', name: 'Agent', harnessKind: 'pi', harnessConfigJson: '{}', llmProvider: 'unused', llmModel: 'unused', capabilitiesJson: '[]', avatarDataUrl: null, createdBy: 'alice', createdAt: 'now', updatedAt: 'now', revision: 1 })
      data.store.markSharedAgent('agent')
      data.store.importHubConversation('agent', { id: 'session', title: null, created_at: 'now', workspace_id: 'workspace', execution_kind: 'hub-loop' })
      data.store.saveWorkspaceGrant('agent', 'consent', registration.nodeId, workspaceRef, 'fixture-identity', false, false)
      const base = '/api/agents/agent/sessions/session/native-tasks'
      const localBase = '/api/desktop/private/agents/agent/sessions/session/native-tasks'
      const local = async (path = localBase, body?: unknown) => (await data.handle(new Request('https://local.test' + path, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })))!
      const message = afterTool ? 'Fixture interrupt after tool' : cancel ? 'Fixture cancellation' : 'Fixture approval'
      expect((await local(localBase, { request_id:'stale', message, workspace_grant_id:'consent', expected_connection_id:'different-tool' })).status).toBe(409)
      const remote=async(action:object)=>router.request(base+'/remote',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({connectionId,bindingRevision:1,action})})
      if(phone){
        await vi.waitFor(()=>expect(pollBodies.length).toBeGreaterThan(0),{timeout:10000})
        expect((await remote({kind:'view'})).status).toBe(403)
        data.store.nativeConsent(connectionId,'codex-native-v1',true)
        const folders=await remote({kind:'folders'})
        expect(await folders.json()).toMatchObject({items:[{id:'consent',workspace_id:workspaceRef}]})
        expect((await remote({kind:'submit',requestId:'bad',message,workspaceGrantId:'missing'})).status).toBe(409)
      }
      const fast=mode==='approve'
      if(fast){
        // Disabling phone access must not disrupt local warm-up or execution.
        data.store.remoteNativeAccess(connectionId,false)
        const warm=await local(localBase+'?warm=1',{connection_id:connectionId,revision:1,workspace_grant_id:'consent',publish:true})
        expect(warm.status).toBe(200)
        expect(publications).toHaveLength(1)
        expect(JSON.stringify(publications)).not.toContain(message)
        readHub.mockClear()
      }
      const created = phone?await remote({kind:'submit',requestId:'request',message,workspaceGrantId:'consent'}):await local(localBase, { request_id: 'request', message, workspace_grant_id: 'consent',...(fast?{expected_connection_id:connectionId,expected_revision:1}:{}) })
      if(fast){
        expect(readHub).not.toHaveBeenCalled()
        expect(publications).toHaveLength(1)
      }
      expect(created.status).toBe(201)
      const task = await created.json()
      expect((await local(localBase, { request_id: 'request', message, workspace_grant_id: 'consent' })).status).toBe(201)
      expect((await local(localBase, { request_id: 'request', message, workspace_grant_id: 'consent', ready: true })).status).toBe(422)
      await vi.waitFor(async () => expect((await (await local()).json()).items[0]?.approvals).toHaveLength(1), { timeout: 20_000 })
      const shown = (await (phone?await remote({kind:'view'}):await local()).json()).items[0]
      const approval = shown.approvals[0]
      expect(shown).toMatchObject({ task: { id: task.id, state: 'running' }, requestText: message, controllable: true })
      expect(shown.content.tools).toHaveLength(1)
      const decisionPath = localBase + '/' + task.id + '/approvals/' + approval.id
      expect((await local(decisionPath, { decision: 'approved' })).status).toBe(422)
      expect((await local(decisionPath, { decision: 'approved', action_digest: 'f'.repeat(64) })).status).toBe(409)
      expect((await local(decisionPath.replace('/sessions/session/', '/sessions/other/'), { decision: 'approved', action_digest: approval.actionDigest })).status).toBe(409)
      expect((await (await local(localBase.replace('/agents/agent/', '/agents/other/'))).json()).items).toEqual([])
      expect(data.store.nativeTasks.get(task.id)?.state).toBe('claimed')
      expect(node.hasActiveWork).toBe(true); expect(data.hasActiveWork).toBe(true)
      await vi.waitFor(() => expect(renewals).toBeGreaterThan(0), { timeout: 20_000 })
      if(phone){
        const page=await (await remote({kind:'view',follow:task.id,cursor:0})).json()
        expect(page.delta?.id??page.items?.[0].task.id).toBe(task.id)
        if(!cancel){
          const stream=await router.request(base+'/remote',{method:'POST',headers:{'Content-Type':'application/json',Accept:'text/event-stream'},
            body:JSON.stringify({connectionId,bindingRevision:1,action:{kind:'view',follow:task.id,cursor:0}})})
          expect(stream.headers.get('content-type')).toContain('text/event-stream')
          const reader=stream.body!.getReader()
          try{
            const frame=new TextDecoder().decode((await reader.read()).value)
            expect(frame).toContain('event: native.progress')
            expect(frame).toContain(approval.id)
          }finally{await reader.cancel()}
        }
        const action={kind:'decision',taskId:task.id,approvalId:approval.id,decision:'approved'}
        expect((await remote({...action,digest:'f'.repeat(64)})).status).toBe(409)
        if(afterTool){
          expect((await remote({...action,digest:approval.actionDigest})).status).toBe(200)
          await vi.waitFor(()=>expect(events.some(event=>event.type==='tool_result')).toBe(true),{timeout:10000})
        }
        expect((await remote(cancel?{kind:'cancel',taskId:task.id}:{...action,digest:approval.actionDigest})).status).toBe(200)
      }
      else if (mode === 'hub-cancel') expect((await router.request(base + '/' + task.id + '/cancel', { method: 'POST' })).status).toBe(200)
      else if (mode === 'local-cancel') expect((await local(localBase + '/' + task.id + '/cancel', {})).status).toBe(200)
      else {
        expect((await local(decisionPath, { decision: 'approved', action_digest: approval.actionDigest })).status).toBe(200)
      }
      await vi.waitFor(() => expect(data.store.nativeTasks.get(task.id)?.reported).toBe(1), { timeout: 20_000 })
      const outcome = review ? 'unknown' : cancel ? 'cancelled' : 'completed'
      expect(journal.state(task.id), JSON.stringify(events.filter(event=>event.type.startsWith('run.')))).toBe(outcome)
      expect(tasks.get(alice, 'agent', 'session', task.id)).toMatchObject({ state: outcome, requiresReview: review })
      expect(processes).toHaveLength(1); expect(processes[0].exitCode).toBe(0)
      expect(reports).toEqual([{ version: 1, outcome }, { version: 1, outcome }])
      expect(pollBodies.some(body => (body.native_execution as { active: string[] } | undefined)?.active.includes(task.id))).toBe(true)
      expect(managed).not.toHaveBeenCalled()
      if (!cancel) expect(events.some(event => event.type === 'run.completed')).toBe(true)
      expect(await approvals.getPendingRequests('session')).toEqual([])
      const finished = (await (await local()).json()).items[0]
      expect(finished).toMatchObject({ task: { state: outcome }, approvals: [], controllable: false })
      expect(Boolean(finished.content.reviewAfter)).toBe(review)
      if (!cancel) expect(finished.content.outputText).toBe('accepted once')
      expect((await local(decisionPath, { decision: 'approved', action_digest: approval.actionDigest })).status).toBe(409)
      if(phone){
        const current=await (await remote({kind:'view'})).json()
        expect(current.items[0]).toEqual(finished)
        expect(await (await remote({kind:'view',ifNoneMatch:current.tag})).json()).toEqual({unchanged:true})
        if(!cancel){
          expect(current.permissionMode).toBe('request')
          expect(await (await remote({kind:'permission',mode:'full'})).json()).toEqual({mode:'full'})
          expect((await (await local()).json()).permissionMode).toBe('full')
          expect((await (await remote({kind:'view',ifNoneMatch:current.tag})).json()).permissionMode).toBe('full')
          expect((await remote({kind:'permission',mode:'request'})).status).toBe(200)
        }
        const disabled=await local('/api/desktop/private/native-runtimes/remote',{connection_id:connectionId,enabled:false})
        expect(disabled.status).toBe(200)
        expect((await remote({kind:'view'})).status).toBe(403)
      }
      await node.close(); await data.close()
      expect(data.hasActiveWork).toBe(false)
      const reopened = new DesktopPrivateData({ stateRoot: join(root, 'private'), filesRoot: join(root, 'files'), user: identity, readHub: path => Promise.resolve(router.request(path)) })
      try {
        expect(reopened.store.nativeTasks.get(task.id)).toMatchObject({ state: outcome, reported: 1, review: Number(review) })
        expect(reopened.store.nativeTasks.blocks('another-agent', workspaceRef)).toBe(review)
        if(phone)expect(reopened.store.remoteNativeAccess(connectionId)).toBe(false)
        const saved = await reopened.handle(new Request('https://local.test' + localBase))
        expect((await saved!.json()).items[0]).toEqual(finished)
      } finally { await reopened.close() }
    } finally {
      await node.close(); await data.close(); await host?.close(); approvals.revoke(); db.close(); closeDatabase(); vi.unstubAllEnvs()
      for (const child of processes) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      const path = relative(realpathSync(tmpdir()), root)
      if (!path.startsWith('synbeat-native-transport-') || isAbsolute(path) || path.includes('..')) throw new Error('Unexpected fixture path')
      fixtures.delete(root); rmSync(root, { recursive: true, force: true })
    }
  })
})
