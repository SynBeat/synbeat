import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExecutionNodeRegistration, NativeRuntimeRunGrant, NativeRuntimeSelection, RuntimeStreamEvent } from '@synbeat/types'
import { nativeRuntimeRequestDigest, signNativeRuntimeRunGrant } from '@synbeat/security'
import { ExecutorApprovalBridge } from '../../runtime-executor/src/runtime.js'
import type { NativeHostDiagnostic } from '../../runtime-executor/src/native-codex.js'

// Each gate fails one step of the launch. Everything else is the real code path.
const gates = vi.hoisted(() => ({ storage: false, process: false }))
vi.mock('./privateStore.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./privateStore.js')>()
  return { ...actual, privateDirectory: (path: string) => {
    if (gates.storage) throw Object.assign(new Error('access denied'), { code: 'EACCES' })
    return actual.privateDirectory(path)
  } }
})
vi.mock('./codexNativeProcess.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./codexNativeProcess.js')>()
  return { ...actual, launchCodexNativeProcess: async (...args: Parameters<typeof actual.launchCodexNativeProcess>) => {
    if (gates.process) throw Object.assign(new Error('broker did not answer'), { code: 'ETIMEDOUT' })
    return actual.launchCodexNativeProcess(...args)
  } }
})
import { createNativeCodexHostFactory } from './nativeCodexFactory.js'

const pair = generateKeyPairSync('ed25519')
const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const cleanup: Array<() => void> = []
afterEach(() => { gates.storage = gates.process = false; for (const remove of cleanup.splice(0).reverse()) remove() })

async function fixture(change?: 'stale' | 'configuration' | 'binary') {
  const root = mkdtempSync(join(tmpdir(), 'synbeat-native-factory-')), workspace = join(root, 'workspace')
  mkdirSync(workspace); mkdirSync(join(root, 'state')); mkdirSync(join(root, 'execution'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const registration: ExecutionNodeRegistration = { version: 2, nodeId: 'node', epoch: 'epoch', token: 'token',
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), leaseMs: 45_000,
    nativeIdentity: { organizationId: 'org', ownerUserId: 7, publicUserId: 'public-user' } }
  let prepared = false
  let unattended:import('./nativeCodexFactory.js').NativeCodexLocalContext['unattended']
  const installation = () => ({ launchEnvironment: 'f'.repeat(64), cwd: root, env: { CODEX_HOME: root },
    inspect: async (_signal: AbortSignal, running = false) => ({
      credentialGeneration: 1, runtimeVersion: '0.174.0', nativeModelId: 'fixture', needsWindowsSetup: false, unattendedSandbox:'workspace', executable: process.execPath,
      binaryDigest: (prepared && !running && change === 'binary' ? 'b' : 'a').repeat(64),
      configurationDigest: (prepared && !running && change === 'configuration' ? 'd' : 'c').repeat(64),
      ...(prepared && change === 'stale' ? { stale: true } : {}),
    }) })
  const diagnostics: string[] = [], reports: NativeHostDiagnostic[] = []
  const localContext = () => ({ harness: 'codex' as const, workspace, workspaceRef: 'workspace', readOnly: false, instructions: 'test instructions', unattended })
  const openHost = createNativeCodexHostFactory({ stateRoot: join(root, 'state'), leaseRoot: join(root, 'execution'),
    installations: { codex: installation(), 'claude-code': installation() } as never,
    onDiagnostic: code => { diagnostics.push(code) }, onHostDiagnostic: event => { reports.push(event) },
    localContext, context: async () => localContext() })
  const signal = new AbortController().signal
  const host = await openHost(registration, signal)
  cleanup.push(() => void host.close().catch(() => undefined))
  const selection: NativeRuntimeSelection = { agentId: 'agent', sessionId: 'session', connectionId: 'connection', bindingRevision: 1, workspaceGrantId: 'folder' }
  const configuration = await host.prepare!(selection, signal, 'codex')
  prepared = true
  const now = Date.now()
  const grant: NativeRuntimeRunGrant = { version: 1, kind: 'native-runtime', organizationId: 'org', ownerUserId: 7, nodeId: 'node', nodeEpoch: 'epoch',
    connectionId: 'connection', bindingRevision: 1, agentId: 'agent', systemSessionId: 'session', runId: 'run', workspaceRef: 'workspace',
    permissionMode: 'workspace-write', harness: 'codex', issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 45_000).toISOString(),
    requestDigest: nativeRuntimeRequestDigest('hello'), ...configuration }
  const runFolders = () => readdirSync(tmpdir()).filter(name => name.startsWith('ax-run-'))
  return { root, grant, host, diagnostics, reports, runFolders, leases: () => readdirSync(join(root, 'execution')),
    prepareWith:(consent:typeof unattended)=>{unattended=consent;return host.prepare!(selection,signal,'codex')},
    start: () => { const events: RuntimeStreamEvent[] = []; return { events, run: host.start({ grant: signNativeRuntimeRunGrant(grant, { SYNBEAT_RUN_GRANT_PRIVATE_KEY: privateKey }), query: 'hello', approvals: new ExecutorApprovalBridge(() => undefined), emit: event => events.push(event) }) } } }
}

describe('native Codex launch', () => {
  it('binds the local confirmation into the signed policy and refuses changed account, config or sandbox', async()=>{
    const f=await fixture()
    try{
      const consent={sandbox:'workspace' as const,credentialGeneration:1,configurationDigest:'c'.repeat(64)}
      const allowed=await f.prepareWith(consent)
      expect(allowed.permissionProfileId).toBe(f.grant.permissionProfileId)
      expect(allowed.permissionProfileDigest).not.toBe(f.grant.permissionProfileDigest)
      await expect(f.prepareWith({...consent,credentialGeneration:2})).rejects.toThrow('重新确认')
      await expect(f.prepareWith({...consent,configurationDigest:'d'.repeat(64)})).rejects.toThrow('重新确认')
      await expect(f.prepareWith({...consent,sandbox:'full'})).rejects.toThrow('重新确认')
      expect((await f.prepareWith(undefined)).permissionProfileDigest).toBe(f.grant.permissionProfileDigest)
      // Even a correctly signed earlier unattended grant cannot be used after revocation.
      f.grant.permissionProfileDigest=allowed.permissionProfileDigest
      gates.process=true
      await f.start().run.result
      expect(f.host.outcome('run')).toBe('failed')
      expect(f.diagnostics).not.toContain('native-start/codex/process/ETIMEDOUT')
      expect(f.leases()).toEqual([])
    }finally{await f.host.close()}
  })
  it.each(['stale', 'configuration', 'binary'] as const)('rejects a %s change after preparation and before process launch', async change => {
    const f = await fixture(change)
    gates.process = true
    await f.start().run.result
    expect(f.host.outcome('run')).toBe('failed')
    expect(f.diagnostics).not.toContain('native-start/codex/process/ETIMEDOUT')
    if (change !== 'stale') expect(f.diagnostics).toContain('native-start/codex/inspection/unknown')
    expect(f.leases()).toEqual([])
    await f.host.close()
  })
  it('reports the step that failed, keeps the original failure, and leaves no run folder or lease behind', async () => {
    for (const [gate, stage, code] of [['storage', 'storage', 'EACCES'], ['process', 'process', 'ETIMEDOUT']] as const) {
      gates.storage = gates.process = false
      const f = await fixture(), before = new Set(f.runFolders())
      gates[gate] = true
      const task = f.start()
      expect((await task.run.result as { error?: string }).error).toBe('native-tool/codex/start')
      // A launch that never reached the CLI is an ordinary failure. Nothing waits for review.
      expect(f.host.outcome('run')).toBe('failed')
      await f.host.close()
      expect(f.diagnostics).toContain(`native-start/codex/${stage}/${code}`)
      expect(f.reports.filter(event => event.type === 'launch')).toEqual([expect.objectContaining({ stage, outcome: 'failed', code, runId: 'run', harness: 'codex' })])
      expect(f.runFolders().filter(name => !before.has(name))).toEqual([])
      expect(f.leases()).toEqual([])
    }
  })
})
