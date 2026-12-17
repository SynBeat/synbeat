import { closeDatabase, getDatabase, initDatabase, runGrants, runs, sandboxInstances, workspaceRunLeases } from '@synbeat/core'
import { encodeRunGrantCapability, runGrantPublicKeyPem } from '@synbeat/security'
import type { RemoteToolCall, RemoteToolOperation, RunGrantV1 } from '@synbeat/types'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { issueRunGrant } from '../security/runGrant.js'
import { CloudToolPipe } from '../worker/cloudToolPipe.js'
import { MockSandboxProvider } from '../worker/mockSandboxProvider.js'
import type { SandboxLaunchSpec, SandboxToolRun } from '../worker/sandboxProvider.js'
import { SandboxOrchestratorService } from './sandboxOrchestratorService.js'

// Real protocol/worker/files; mock OS isolation only. No production profile or model.
class FixtureProvider extends MockSandboxProvider {
  private children = new Map<string, { child: ChildProcessWithoutNullStreams; exit: Promise<unknown> }>()
  failDestroy = false
  override async launch(id: string, spec: SandboxLaunchSpec) {
    const handle = await super.launch(id, spec)
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../../runtime-executor/dist/cloud-tool-worker.js', import.meta.url))], {
      cwd: spec.workspaceSource, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), NODE_ENV: 'production',
        SYNBEAT_TOOL_GRANT: encodeRunGrantCapability(spec.grant), SYNBEAT_RUN_GRANT_PUBLIC_KEY: runGrantPublicKeyPem({}) },
    })
    const exit = once(child, 'close')
    this.children.set(handle.backendRef, { child, exit })
    void exit.then(([code]) => { if (this.get(handle.backendRef)?.state === 'running') this.complete(handle.backendRef, { exitCode: Number(code) || 1 }) })
    let attached = false
    return { ...handle, connectTools: async () => {
      if (attached) throw new Error('Cannot reattach tools.')
      attached = true
      return new CloudToolPipe(child, spec.grant.payload.toolExecution!.scope, Date.parse(spec.grant.payload.expiresAt))
    } }
  }
  private async stop(ref: string) { const item = this.children.get(ref); if (item) { item.child.kill(); await item.exit } }
  override async cancel(ref: string) { await this.stop(ref); await super.cancel(ref) }
  override async destroy(ref: string) { await this.stop(ref); if (this.failDestroy) throw new Error('fixture removal failed'); await super.destroy(ref) }
}

let root: string, provider: FixtureProvider, manager: SandboxOrchestratorService, sequence: number
const channels: SandboxToolRun[] = []
beforeEach(async () => {
  closeDatabase(); initDatabase(':memory:'); root = await mkdtemp(join(tmpdir(), 'synbeat-cloud-manager-'))
  provider = new FixtureProvider(); manager = new SandboxOrchestratorService(provider, getDatabase(), { env: {} }); sequence = 0
})
afterEach(async () => {
  provider.failDestroy = false
  for (const channel of channels.splice(0)) await channel.close().catch(() => undefined)
  await manager.reapOrphans(); closeDatabase(); await rm(root, { recursive: true, force: true })
})
async function open(id = 'run', readOnly = false) {
  const now = Date.now()
  const payload: RunGrantV1 = { version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'session',
    runId: id, attempt: 1, harness: 'tools-only', permissionMode: readOnly ? 'read-only' : 'workspace-write',
    workspace: { access: readOnly ? 'read' : 'write', mountPath: '/workspace' },
    toolExecution: { scope: { organizationId: 'org', userId: 'owner', agentId: 'agent', sessionId: 'session', runId: id,
      nodeId: 'cloud-sandbox', nodeEpoch: `epoch-${id}`, consentId: 'explicit-consent', workspaceRef: 'workspace' } },
    skills: [], secrets: [], network: { mode: 'offline', allowedDomains: [] },
    limits: { cpu: 1, memoryMb: 256, diskMb: 64, pids: 32, timeoutSeconds: 60 }, policyDecisionId: 'test-policy',
    issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60000).toISOString() }
  getDatabase().insert(runs).values({ id, organizationId: 'org', sessionId: 'session', workspaceId: 'workspace', attempt: 1, state: 'running' }).run()
  const spec: SandboxLaunchSpec = { grant: issueRunGrant(payload, {}), image: `test@sha256:${'a'.repeat(64)}`, workspaceSource: root, skillSources: [] }
  const instance = await manager.launch(spec), channel = await manager.connectTools(instance.id); channels.push(channel)
  const call = (operation: RemoteToolOperation): RemoteToolCall => ({ version: 1, id: `call-${++sequence}`, scope: payload.toolExecution!.scope, deadlineAt: Date.parse(payload.expiresAt), operation })
  return { instance, channel, call, spec }
}
function lease(runId: string) { return getDatabase().select().from(workspaceRunLeases).where(eq(workspaceRunLeases.runId, runId)).get()! }
function state(id: string) { return getDatabase().select().from(sandboxInstances).where(eq(sandboxInstances.id, id)).get()! }

describe('Hub manager to tools-only sandbox', () => {
  it('keeps the workspace across fresh workers and releases the lease only after destruction', async () => {
    const first = await open('first')
    expect(lease('first').releasedAt).toBeNull()
    expect(await first.channel.execute(first.call({ operation: 'write', path: 'persist.txt', content: 'persistent project' }))).toMatchObject({ status: 'completed' })
    await first.channel.close()
    expect(state(first.instance.id)).toMatchObject({ state: 'destroyed', destroyedAt: expect.any(String) })
    expect(lease('first').releasedAt).toEqual(expect.any(String))
    const second = await open('second')
    expect(await second.channel.execute(second.call({ operation: 'read', path: 'persist.txt' }))).toMatchObject({ output: 'persistent project' })
    await second.channel.close()
  })
  it('cannot reconnect or relaunch a served Run after manager restart', async () => {
    const run = await open()
    const restarted = new SandboxOrchestratorService(provider, getDatabase(), { env: {} })
    await expect(restarted.connectTools(run.instance.id)).rejects.toThrow('no tools-only transport')
    await expect(restarted.launch(run.spec)).rejects.toThrow('already exists')
    await expect(manager.reuse(run.instance.id, run.spec)).rejects.toThrow('already exists')
    getDatabase().insert(runs).values({ id: 'full-loop', organizationId: 'org', sessionId: 'session', workspaceId: 'workspace', attempt: 1, state: 'running' }).run()
    const { toolExecution: _, ...full } = run.spec.grant.payload
    const fullSpec = { ...run.spec, grant: issueRunGrant({ ...full, runId: 'full-loop', harness: 'pi' }, {}) }
    await expect(manager.reuse(run.instance.id, fullSpec)).rejects.toThrow('boundary changed')
    await run.channel.close()
    await expect(restarted.launch(run.spec)).rejects.toThrow('already exists')
  })
  it.each(['grant', 'run'])('stops IO after %s authorization is withdrawn', async target => {
    const run = await open()
    if (target === 'grant') getDatabase().update(runGrants).set({ status: 'revoked' }).where(eq(runGrants.runId, 'run')).run()
    else getDatabase().update(runs).set({ state: 'cancelled' }).where(eq(runs.id, 'run')).run()
    await expect(run.channel.execute(run.call({ operation: 'write', path: 'forbidden', content: 'must not write' }))).rejects.toThrow('authorization ended')
    await expect(readFile(join(root, 'forbidden'))).rejects.toThrow()
    expect(state(run.instance.id).destroyedAt).toEqual(expect.any(String))
    expect(lease('run').releasedAt).toEqual(expect.any(String))
  })
  it('does not release the workspace or claim a safe close if backend destruction fails', async () => {
    const run = await open(); provider.failDestroy = true
    await expect(run.channel.close()).rejects.toThrow('cleanup is unconfirmed')
    expect(state(run.instance.id).state).toBe('orphaned')
    expect(lease('run').releasedAt).toBeNull()
    provider.failDestroy = false
    expect(await manager.reapOrphans()).toBe(1)
    expect(lease('run').releasedAt).toEqual(expect.any(String))
  })
  it('cancels transport on a withdrawn Run even while the tool channel is idle', async () => {
    const run = await open()
    getDatabase().update(runs).set({ state: 'cancelled' }).where(eq(runs.id, 'run')).run()
    await expect.poll(() => state(run.instance.id).destroyedAt, { timeout: 10000 }).toEqual(expect.any(String))
    expect(lease('run').releasedAt).toEqual(expect.any(String))
  })
})
