import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signRunGrant } from '@synbeat/security'
import type { RunGrantV1 } from '@synbeat/types'
import { MacLocalRuntime } from './macLocalRuntime.js'
let root: string
const key = generateKeyPairSync('ed25519')
const publicKey = key.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const privateKey = key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'synbeat-mac-host-'))); for (const name of ['runtime', 'chosen']) await mkdir(join(root, name)) })
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) })
function runtime(pickDirectory: () => Promise<string | null> = vi.fn(async () => join(root, 'chosen'))) {
  return new MacLocalRuntime({ identity: { deviceId: 'mac', organizationId: 'org', userId: 'alice' }, managedRoot: join(root, 'managed'), stateRoot: join(root, 'state'), runtimeReadRoots: [join(root, 'runtime')], protectedRoots: [], executable: '/usr/bin/node', executorEntrypoint: join(root, 'runtime', 'bin.js'), runGrantPublicKey: publicKey, pickDirectory })
}
function grant(patch: Partial<RunGrantV1> = {}) {
  const payload: RunGrantV1 = { version: 1, organizationId: 'org', workspaceId: 'room', agentId: 'agent', systemSessionId: 'session', runId: 'run', attempt: 1, harness: 'pi', permissionMode: 'workspace-write', workspace: { mountPath: '/workspace', access: 'write' }, skills: [], secrets: [], network: { mode: 'offline', allowedDomains: [] }, limits: { cpu: 1, memoryMb: 128, diskMb: 32, pids: 64, timeoutSeconds: 60 }, policyDecisionId: 'fixture', issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(), ...patch }
  return signRunGrant(payload, { NODE_ENV: 'production', SYNBEAT_RUN_GRANT_PRIVATE_KEY: privateKey })
}
const agent = { name: 'fixture', llmProvider: 'test', llmModel: 'test', harnessConfig: {} }
describe('private Mac desktop host facade', () => {
  it('refuses production use before native qualification', () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(() => runtime()).toThrow('not qualified')
  })
  it('uses the native chooser only for existing directories', async () => {
    const picker = vi.fn(async () => join(root, 'chosen')), host = runtime(picker)
    expect((await host.selectWorkspace('room', 'managed'))?.mode).toBe('managed')
    expect(picker).not.toHaveBeenCalled()
    expect((await host.selectWorkspace('room', 'existing'))?.path).toBe(join(root, 'chosen'))
    expect(picker).toHaveBeenCalledOnce()
  })
  it('treats cancelling selection as no consent', async () => {
    const host = runtime(vi.fn(async () => null))
    expect(await host.selectWorkspace('room', 'existing')).toBeNull()
  })
  it.each(['signature', 'organization', 'workspace', 'network', 'projection'])('rejects invalid %s before spawning', async kind => {
    const host = runtime(), binding = await host.selectWorkspace('room', 'managed')
    let signed = grant()
    if (kind === 'signature') signed.signature = 'invalid'
    if (kind === 'organization') signed = grant({ organizationId: 'other' })
    if (kind === 'workspace') signed = grant({ workspaceId: 'other' })
    if (kind === 'network') signed = grant({ network: { mode: 'model-only', allowedDomains: ['example.com'] } })
    if (kind === 'projection') signed = grant({ teamWorkspace: { mountPath: '/team', access: 'read' } })
    await expect(host.launchExecutor({ bindingId: binding!.id, workspaceId: 'room', grant: signed, agent })).rejects.toThrow()
  })
})
