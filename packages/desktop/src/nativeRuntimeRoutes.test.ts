import { afterEach, describe, expect, it, vi } from 'vitest'
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExecutionNodeRegistration, NativeRuntimeProbe, NativeRuntimeRunGrant, NativeRuntimeTask } from '@synbeat/types'
import { hubSessionFixture, beginHubRunFixture } from './hubSessionFixture.js'
import { privateAgentProfile } from './privateAgents.js'
import { PrivateFiles } from './privateFiles.js'
import { DesktopPrivateData } from './privateData.js'
import { CodexSetupActions } from './codexSetupActions.js'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const roots: string[] = [], services: DesktopPrivateData[] = []
const base = '/api/desktop/private/native-runtimes/codex'
const observation: NativeRuntimeProbe = { harnessKind: 'codex', checkedAt: '2026-11-20T00:00:00.000Z', installation: 'found', version: '0.130.0', protocol: 'available', authentication: 'required', windowsSandbox: 'update_required', execution: 'unsupported' }
function fixture(probe = vi.fn(async (_signal: AbortSignal): Promise<NativeRuntimeProbe> => observation), nativeSetupActions?: CodexSetupActions) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'synbeat-runtime-routes-'))); roots.push(root)
  const readHub = vi.fn(async () => Response.json({ items: [] }))
  const writeHub = vi.fn(async (_path: string, _input: unknown) => Response.json({ id: 'connection', execution: 'unsupported' }))
  const openNativeLogin = vi.fn(async (_url: string) => undefined)
  const service = new DesktopPrivateData({ stateRoot: join(root, 'state'), filesRoot: join(root, 'files'), readHub, writeHub, openNativeLogin, nativeSetupActions, deviceId: 'desktop-11111111-1111-1111-1111-111111111111', nativeRuntimeProbe: probe,
    user: { user_id: 'alice', username: 'alice', organization_id: 'org', role: 'user', membership_role: 'member', email: '' } })
  services.push(service)
  const call = async (path = base, method = 'GET', body?: unknown) => (await service.handle(new Request('synbeat://team' + path, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  })))!
  return { root, service, call, probe, readHub, writeHub, openNativeLogin }
}
afterEach(async () => {
  for (const service of services.splice(0)) await service.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('native permission routes',()=>{
  it('persists a mode while executing without accepting another session or invalid modes',async()=>{
    const f=fixture(),store=f.service.store
    store.saveProfile({...privateAgentProfile({name:'Agent'},'alice'),id:'agent'})
    const session=hubSessionFixture(store,'agent'),path=`/api/desktop/private/agents/agent/sessions/${session.id}/native-permission`
    beginHubRunFixture(store,'agent',session.id,'working')
    expect(await (await f.call(path)).json()).toEqual({mode:'request'})
    expect(await (await f.call(path,'PUT',{mode:'full'})).json()).toEqual({mode:'full'})
    expect(await (await f.call(path)).json()).toEqual({mode:'full'})
    expect((await f.call(path,'PUT',{mode:'bypass'})).status).toBe(422)
    expect((await f.call(path.replace('/agents/agent/','/agents/other/'),'PUT',{mode:'full'})).status).toBe(404)
  })
})

describe('native task review route', () => {
  it('requires explicit checks and Hub confirmation before releasing a local receipt', async () => {
    const f=fixture(),path='/api/desktop/private/agents/agent/sessions/session/native-tasks/run/review'
    const task:NativeRuntimeTask={id:'run',agentId:'agent',sessionId:'session',connectionId:'connection',nodeId:'node',workspaceRef:'workspace',state:'running',createdAt:new Date().toISOString(),endedAt:null,requiresReview:false}
    const grant:NativeRuntimeRunGrant={version:1,kind:'native-runtime',organizationId:'org',ownerUserId:1,nodeId:'node',nodeEpoch:'epoch',connectionId:'connection',bindingRevision:1,
      agentId:'agent',systemSessionId:'session',runId:'run',workspaceRef:'workspace',permissionMode:'read-only',harness:'codex',credentialGeneration:1,runtimeVersion:'0.163.0',binaryDigest:'a'.repeat(64),
      permissionProfileId:'synbeat_project',permissionProfileDigest:'b'.repeat(64),nativeModelId:'model',instructionsDigest:'c'.repeat(64),requestDigest:'d'.repeat(64),issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+45000).toISOString()}
    const receipts=f.service.store.nativeTasks;receipts.claim(grant,task)
    const body={version:1,process_stopped:true,files_checked:true}
    expect((await f.call(path,'POST',body)).status).toBe(409);expect(f.writeHub).not.toHaveBeenCalled()
    receipts.finish('run','unknown')
    expect((await f.call(path,'POST',{...body,files_checked:false})).status).toBe(422)
    f.writeHub.mockImplementation(async()=>Response.json({detail:'lease still valid'},{status:409}))
    expect((await f.call(path,'POST',body)).status).toBe(409);expect(receipts.blocks('agent')).toBe(true)
    f.writeHub.mockImplementation(async()=>Response.json({...task,id:'wrong-task',state:'cancelled',requiresReview:false,reviewedAt:new Date().toISOString()}))
    expect((await f.call(path,'POST',body)).status).toBe(409);expect(receipts.blocks('agent')).toBe(true)
    f.writeHub.mockImplementation(async()=>Response.json({...task,state:'cancelled',requiresReview:false,reviewedAt:new Date().toISOString()}))
    expect((await f.call(path,'POST',body)).status).toBe(200);expect(receipts.blocks('agent')).toBe(false)
    expect((await f.call(path,'POST',body)).status).toBe(200)
    expect(receipts.get('run')?.state).toBe('unknown')
  })
})
describe('desktop native runtime setup routes', () => {
  it('revalidates native consent, current binding and the actual directory identity before preparing', async () => {
    const f = fixture(), store = f.service.store
    store.saveProfile({ id: 'agent', name: 'Agent', harnessKind: 'pi', harnessConfigJson: JSON.stringify({ systemPrompt: 'Local instructions' }), llmProvider: '', llmModel: '', capabilitiesJson: '[]', avatarDataUrl: null, createdBy: 'alice', createdAt: 'now', updatedAt: 'now', revision: 1 })
    store.markSharedAgent('agent'); store.importHubConversation('agent', { id: 'session', title: null, created_at: 'now', workspace_id: 'workspace', execution_kind: 'hub-loop' })
    const selection = { agentId: 'agent', sessionId: 'session', connectionId: 'connection', bindingRevision: 1, workspaceGrantId: 'grant' }
    const registration: ExecutionNodeRegistration = { version: 2, nodeId: 'node', epoch: 'epoch', publicKey: 'fixture', token: 'fixture', leaseMs: 60000 }
    const prepare = () => f.service.nativeContext(selection, registration, new AbortController().signal)
    await expect(prepare()).rejects.toThrow('原生权限')
    store.nativeConsent('connection', 'codex-native-v1', true)
    f.readHub.mockImplementation(async () => Response.json({ agentId: 'agent', revision: 1, access: { connectionId: 'connection' }, connection: { host: { nodeId: 'node' }, revokedAt: null } }))
    await expect(prepare()).rejects.toThrow('目录授权')
    const workspace = new PrivateFiles(join(f.root, 'files')).executionRoot('workspace'), stat = lstatSync(workspace)
    const identity = createHash('sha256').update(JSON.stringify([realpathSync(workspace), stat.dev, stat.ino])).digest('hex')
    store.saveWorkspaceGrant('agent', 'grant', 'node', 'workspace', identity, true, false)
    await expect(prepare()).resolves.toEqual({ workspace: realpathSync(workspace), workspaceRef: 'workspace', readOnly: true, instructions: 'Local instructions' })
    selection.bindingRevision = 2; await expect(prepare()).rejects.toThrow('执行来源已变化'); selection.bindingRevision = 1
    store.saveWorkspaceGrant('agent', 'changed-grant', 'node', 'workspace', 'changed-directory', true, false)
    selection.workspaceGrantId = 'changed-grant'
    await expect(prepare()).rejects.toThrow('工作目录已变化')
  })
  it('records explicit consent only for a current connection on this node', async () => {
    const f = fixture()
    f.service.enableNativeTasks(async () => ({ start: () => { throw new Error('No execution expected.') }, outcome: () => undefined, recoverStopped: async () => undefined, close: async () => undefined }))
    await f.service.nativeTasks!.connected({ version: 2, nodeId: 'node', epoch: 'epoch', token: 'token', publicKey: 'fixture-key', leaseMs: 60000,
      nativeIdentity: { organizationId: 'org', ownerUserId: 1, publicUserId: 'alice' } }, async () => ({}))
    const authorize = (input: unknown) => f.call(base + '/authorize', 'POST', input)
    expect((await authorize({ connection_id: 'connection' })).status).toBe(422)
    expect((await authorize({ connection_id: 'connection', policy: 'codex-native-v1' })).status).toBe(409)
    f.readHub.mockImplementation(async () => Response.json({ items: [{ id: 'connection', host: { nodeId: 'other' }, revokedAt: null }] }))
    expect((await authorize({ connection_id: 'connection', policy: 'codex-native-v1' })).status).toBe(409)
    f.readHub.mockImplementation(async () => Response.json({ items: [{ id: 'connection', host: { nodeId: 'node' }, revokedAt: 'revoked' }] }))
    expect((await authorize({ connection_id: 'connection', policy: 'codex-native-v1' })).status).toBe(409)
    expect(f.service.store.nativeConsent('connection', 'codex-native-v1')).toBe(false)
    f.readHub.mockImplementation(async () => Response.json({ items: [{ id: 'connection', host: { nodeId: 'node' }, revokedAt: null }] }))
    expect((await authorize({ connection_id: 'connection', policy: 'codex-native-v1' })).status).toBe(200)
    expect(f.service.store.nativeConsent('connection', 'codex-native-v1')).toBe(true)
    expect(f.service.store.nativeConsent('connection', 'different-policy')).toBe(false)
  })
  it('only probes on explicit POST and keeps the observation local to the account session', async () => {
    const f = fixture(), other = fixture()
    expect(await (await f.call()).json()).toEqual({ probe: null, action: null })
    expect(f.probe).not.toHaveBeenCalled()
    expect(await (await f.call(base + '/probe', 'POST', {})).json()).toEqual({ probe: observation })
    expect(await (await f.call()).json()).toEqual({ probe: observation, action: null })
    expect(await (await other.call()).json()).toEqual({ probe: null, action: null })
    expect(f.readHub).not.toHaveBeenCalled()
    expect(other.readHub).not.toHaveBeenCalled()
  })
  it('rejects renderer-supplied binaries, tokens, commands and unsupported operations', async () => {
    const f = fixture()
    for (const input of [{ path: '/tmp/codex' }, { command: 'codex' }, { token: 'secret' }, { status: 'ready' }]) {
      expect((await f.call(base + '/probe', 'POST', input)).status).toBe(422)
    }
    expect((await f.call(base + '/probe')).status).toBe(405)
    expect((await f.call(base, 'DELETE')).status).toBe(405)
    expect(f.probe).not.toHaveBeenCalled()
  })
  it('registers only host metadata after a fresh local protocol check', async () => {
    const f = fixture()
    await f.call(base + '/probe', 'POST', {})
    expect(f.writeHub).not.toHaveBeenCalled()
    const response = await f.call(base + '/register', 'POST', {})
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ probe: observation, connection: { id: 'connection', execution: 'unsupported' } })
    expect(f.probe).toHaveBeenCalledTimes(2)
    expect(f.writeHub).toHaveBeenCalledExactlyOnceWith('/api/hub/runtime/native-connections', {
      method: 'POST', body: { device_id: 'desktop-11111111-1111-1111-1111-111111111111', harness_kind: 'codex' },
    })
  })
  it('does not register a missing runtime or accept renderer-provided registration metadata', async () => {
    const f = fixture(vi.fn(async () => ({ ...observation, installation: 'not_found', protocol: 'not_checked' })))
    expect((await f.call(base + '/register', 'POST', { device_id: 'another-device' })).status).toBe(422)
    expect(f.probe).not.toHaveBeenCalled()
    expect((await f.call(base + '/register', 'POST', {})).status).toBe(409)
    expect(f.writeHub).not.toHaveBeenCalled()
  })
  it('aborts an outstanding check on logout and never returns its result to the closed profile', async () => {
    let finish!: (value: NativeRuntimeProbe) => void, observed!: AbortSignal
    let start!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    const probe = vi.fn((signal: AbortSignal) => {
      observed = signal; start()
      return new Promise<NativeRuntimeProbe>(resolve => { finish = resolve })
    })
    const f = fixture(probe)
    const pending = f.call(base + '/register', 'POST', {})
    await started
    await f.service.close()
    expect(observed.aborted).toBe(true)
    finish(observation)
    expect((await pending).status).toBe(401)
    expect(f.writeHub).not.toHaveBeenCalled()
  })
  it('does not launch a check when its request body arrives after logout', async () => {
    const f = fixture()
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const pending = f.service.handle(new Request('synbeat://team' + base + '/probe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: new ReadableStream<Uint8Array>({ start(controller) { stream = controller } }), duplex: 'half',
    } as RequestInit))
    await f.service.close()
    stream.enqueue(new TextEncoder().encode('{}')); stream.close()
    expect((await pending)!.status).toBe(401)
    expect(f.probe).not.toHaveBeenCalled()
  })
  it('keeps login local and opens only the current host-owned URL, never a renderer URL', async () => {
    const launch = vi.fn(() => spawn(process.execPath, [fileURLToPath(new URL('./fixtures/codex-setup-actions.cjs', import.meta.url)), 'login-wait'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }))
    const actions = new CodexSetupActions({ platform: 'win32', discover: async () => ({ kind: 'found', executable: process.execPath }), launch }, 15_000)
    const f = fixture(undefined, actions)
    expect((await f.call(base + '/login', 'POST', { type: 'apiKey', token: 'secret' })).status).toBe(422)
    expect((await f.call(base + '/windows-sandbox', 'POST', { mode: 'unelevated' })).status).toBe(422)
    expect(launch).not.toHaveBeenCalled()
    const started = await (await f.call(base + '/login', 'POST', {})).json()
    expect(started.action.status).toBe('running')
    expect(f.openNativeLogin).toHaveBeenCalledExactlyOnceWith('https://auth.openai.com/oauth/authorize?state=fixture')
    f.openNativeLogin.mockClear()
    expect((await f.call(base + '/register', 'POST', {})).status).toBe(409)
    expect((await f.call(base + '/probe', 'POST', {})).status).toBe(409)
    expect((await f.call(base + '/open-login', 'POST', { action_id: started.action.id, url: 'https://evil.test' })).status).toBe(422)
    expect((await f.call(base + '/open-login', 'POST', { action_id: 'stale' })).status).toBe(409)
    expect(f.openNativeLogin).not.toHaveBeenCalled()
    expect((await f.call(base + '/open-login', 'POST', { action_id: started.action.id })).status).toBe(200)
    expect(f.openNativeLogin).toHaveBeenCalledExactlyOnceWith('https://auth.openai.com/oauth/authorize?state=fixture')
    expect((await f.call(base + '/cancel-setup', 'POST', { action_id: started.action.id })).status).toBe(200)
    expect((await (await f.call()).json()).action).toEqual({ id: started.action.id, kind: 'login', status: 'cancelled' })
    expect((await f.call(base + '/open-login', 'POST', { action_id: started.action.id })).status).toBe(409)
    expect(f.readHub).not.toHaveBeenCalled(); expect(f.writeHub).not.toHaveBeenCalled()
  })
})
