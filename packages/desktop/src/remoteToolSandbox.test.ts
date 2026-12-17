import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import type { RemoteToolRun } from '@synbeat/types'
import { createRemoteToolSandbox, type RemoteToolSandboxFactory } from './remoteToolSandbox.js'

const launches = vi.hoisted(() => [] as Array<{ pid?: number; stop: ReturnType<typeof vi.fn> }>)
vi.mock('@synbeat/local-runtime', () => ({ createNativeSandbox: async () => ({
  launch: async (input: { executable: string; args: string[]; owner: { workspaceId: string } }, signal?: AbortSignal) => {
    const child = spawn(input.executable, input.args, { cwd: workspaces.get(input.owner.workspaceId), windowsHide: true, stdio: ['pipe','pipe','pipe'] })
    const wait = new Promise<{ exitCode: number; signal: string | null }>((resolve, reject) => {
      child.once('error', reject); child.once('close', (code, signal) => resolve({ exitCode: code ?? 1, signal }))
    })
    const stop = vi.fn(async () => { child.kill(); await wait })
    const abort = () => { void stop() }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    void wait.finally(() => signal?.removeEventListener('abort', abort)).catch(() => undefined)
    launches.push({ pid: child.pid, stop })
    return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, wait, stop }
  },
}) }))
const workspaces = new Map<string, string>(), roots: string[] = [], factories: RemoteToolSandboxFactory[] = []
afterEach(async () => {
  for (const factory of factories.splice(0)) await factory.close!()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
  launches.splice(0); workspaces.clear()
})
async function fixture(idleMs = 600_000) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ax-tool-pool-'))); roots.push(root)
  const workspace = join(root, 'workspace'); await mkdir(workspace); workspaces.set('workspace', workspace)
  const factory = createRemoteToolSandbox({authorizeWindowsExecution:()=>{}, executable: process.execPath, entrypoint: fileURLToPath(new URL('../../runtime-executor/dist/tool-worker.js', import.meta.url)),
    runtimeRoots: [], stateRoot: join(root, 'state'), protectedRoots: [], idleMs })
  factories.push(factory)
  const request = (id: string, patch: Partial<RemoteToolRun> = {}) => ({
    workspace, signal: new AbortController().signal,
    run: { version: 1 as const, scope: { organizationId: 'org', userId: 'owner', agentId: 'agent', sessionId: 'session',
      nodeId: 'node', nodeEpoch: 'epoch', workspaceRef: 'workspace', consentId: 'consent', runId: id },
      readOnly: false, deadlineAt: Date.now() + 60_000, ...patch },
  })
  return { factory, request }
}
describe('resident device tools with real file worker', () => {
  it('retains the process across Runs, revokes old handles and detaches the old signal', async () => {
    const f = await fixture(), controller = new AbortController()
    const first = await f.factory({ ...f.request('first'), signal: controller.signal })
    await first.execute({ operation: 'write', path: 'saved.txt', content: 'saved' }, controller.signal)
    await first.release(); controller.abort()
    expect(launches[0].stop).not.toHaveBeenCalled()
    await expect(first.execute({ operation: 'read', path: 'saved.txt' }, new AbortController().signal)).rejects.toThrow('ended')
    const second = await f.factory(f.request('second'))
    expect(await second.execute({ operation: 'read', path: 'saved.txt' }, new AbortController().signal)).toMatchObject({ output: 'saved' })
    expect(launches).toHaveLength(1)
    await first.close()
    expect(launches[0].stop).not.toHaveBeenCalled()
    await second.release()
    await f.factory.close!()
    expect(launches[0].stop).toHaveBeenCalled()
  })
  it('does not idle-timeout busy work and expires only after release', async () => {
    const f = await fixture(70), run = await f.factory(f.request('busy'))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(launches[0].stop).not.toHaveBeenCalled()
    await run.release()
    await expect.poll(() => launches[0].stop.mock.calls.length).toBeGreaterThan(0)
  })
  it('stops the reused worker when its current Run is cancelled', async () => {
    const f = await fixture(), first = await f.factory(f.request('first'))
    await first.release()
    const controller = new AbortController()
    const current = await f.factory({ ...f.request('second'), signal: controller.signal })
    controller.abort()
    await expect.poll(() => launches[0].stop.mock.calls.length).toBeGreaterThan(0)
    await expect(current.execute({ operation: 'read', path: 'missing' }, new AbortController().signal)).rejects.toThrow('ended')
    await current.close()
    expect(launches).toHaveLength(1)
  })
  it('claims an existing environment before model work and keeps it busy without tool calls', async () => {
    const f = await fixture(100)
    expect(await f.factory.reuse!(f.request('empty'))).toBeUndefined()
    expect(launches).toHaveLength(0)
    const first = await f.factory(f.request('first')); await first.release()
    const next = await f.factory.reuse!(f.request('model-only'))
    expect(next).toBeDefined()
    await new Promise(resolve => setTimeout(resolve, 160))
    expect(launches[0].stop).not.toHaveBeenCalled()
    await next!.release()
  })
  it('keeps a per-Run deadline while the process is resident', async () => {
    const f = await fixture()
    const first = await f.factory(f.request('first')); await first.release()
    const second = await f.factory(f.request('second', { deadlineAt: Date.now() + 100 }))
    await expect.poll(() => launches[0].stop.mock.calls.length).toBeGreaterThan(0)
    await expect(second.execute({ operation: 'read', path: 'missing' }, new AbortController().signal)).rejects.toThrow('ended')
  })
  it('replaces the environment when the read-only boundary changes', async () => {
    const f = await fixture(), first = await f.factory(f.request('first')); await first.release()
    const second = await f.factory(f.request('second', { readOnly: true }))
    expect(launches).toHaveLength(2); expect(launches[0].stop).toHaveBeenCalled()
    await expect(second.execute({ operation: 'write', path: 'forbidden', content: 'x' }, new AbortController().signal)).rejects.toThrow()
    await second.close()
  })
  it('retires idle resources when consent is withdrawn', async () => {
    const f = await fixture(), validate = vi.fn(async () => {})
    const run = await f.factory({ ...f.request('first'), validate }); await run.release()
    validate.mockRejectedValue(new Error('revoked'))
    await expect.poll(() => launches[0].stop.mock.calls.length, { timeout: 5000 }).toBeGreaterThan(0)
  })
})
