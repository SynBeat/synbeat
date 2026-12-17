import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexRuntimeDriver, StdioCodexClient } from '@synbeat/harness/native-codex'
import type { AgentConfig, ApprovalRequest, ExecutorEvent, RunGrantV1, RuntimeStreamEvent } from '@synbeat/types'
import { ExecutorApprovalBridge } from './runtime.js'

const workspace = resolve('codex-bridge-fixture')
const agent: AgentConfig = { id: 'agent', name: 'Agent', harnessKind: 'codex', harnessConfig: { kind: 'codex' }, llmProvider: 'unused', llmModel: 'unused', capabilities: [], createdBy: 'owner', createdAt: 'now' }
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

async function fixture(query = 'Fixture approval') {
  const emitted: ExecutorEvent[] = []
  const approvals = new ExecutorApprovalBridge(event => emitted.push(event))
  // Fixture for the bridge's already-verified grant boundary, not a grant verifier.
  const grant: RunGrantV1 = {
    version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent', systemSessionId: 'system', runId: 'run', attempt: 1,
    harness: 'codex', permissionMode: 'workspace-write', approvalPolicy: { version: 1, mode: 'request', scope: 'assigned-environment' },
    workspace: { access: 'write', mountPath: '/workspace' }, skills: [], network: { mode: 'offline', allowedDomains: [] }, secrets: [],
    limits: { cpu: 1, memoryMb: 512, diskMb: 1024, pids: 16, timeoutSeconds: 30 }, policyDecisionId: 'policy',
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString(),
  }
  approvals.authorize(grant)
  let authorized = true
  const driver = new CodexRuntimeDriver({
    connectionId: 'connection', ownerId: 'owner', hostId: 'host', permissionMode: 'workspace-write', approvals,
    authorize: async (scope, action, signal, approval) => {
      signal.throwIfAborted()
      if (!authorized || scope.workspace !== workspace || scope.systemSessionId !== grant.systemSessionId) throw new Error('Revoked host authority.')
      if (action === 'approval' && (approval?.params.command !== 'fixture-operation' || approval.params.cwd !== workspace)) throw new Error('Outside fixture grant.')
    },
    open: async (_scope, handlers) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/codex-native.cjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      child.stderr.resume(); child.on('error', () => undefined)
      const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
      return new StdioCodexClient({ stdin: child.stdin, stdout: child.stdout, exited, stop: async () => {
        child.stdin.end()
        const timer = setTimeout(() => child.kill(), 500)
        try { await exited } finally { clearTimeout(timer) }
      } }, handlers)
    },
  })
  const ref = await driver.createSession({ agentConfig: agent, workspace, systemSessionId: 'system' })
  cleanup.push(async () => { await driver.closeSession(ref); approvals.revoke() })
  const handle = driver.submit(ref, { query })
  const events = (async () => { const result: RuntimeStreamEvent[] = []; for await (const event of handle.events) result.push(event); return result })()
  await vi.waitFor(() => expect(emitted.some(event => event.type === 'approval_request')).toBe(true), { timeout: 3000 })
  const request = (emitted.find(event => event.type === 'approval_request') as { request: ApprovalRequest }).request
  return { approvals, emitted, handle, events, request, revoke: () => { authorized = false; approvals.revoke() } }
}

describe('Codex native stdio with the existing executor approval bridge', () => {
  it('requires the exact action digest and maps a one-time approval to native tool results', async () => {
    const f = await fixture()
    expect(f.request.toolName).toBe('codex.command')
    expect(f.request.toolInput).toMatchObject({ command: 'fixture-operation', cwd: workspace, threadId: 'fixture-thread', turnId: 'fixture-turn', itemId: 'command' })
    expect(f.approvals.decide(f.request.id, 'wrong-digest', 'approved')).toBe(false)
    expect(f.approvals.decide(f.request.id, f.request.actionDigest!, 'approved')).toBe(true)
    expect(await f.handle.result).toMatchObject({ outputText: 'accepted once' })
    expect(await f.events).toContainEqual(expect.objectContaining({ type: 'tool_result', toolName: 'codex.command', isError: false }))
    expect(await f.approvals.getPendingRequests('system')).toEqual([])
    expect(f.approvals.decide(f.request.id, f.request.actionDigest!, 'approved')).toBe(false)
  })
  it('clears an approval on cancellation and rejects a late UI decision', async () => {
    const f = await fixture('Fixture cancellation')
    await f.handle.cancel()
    expect((await f.events).filter(event => event.type === 'run.cancelled')).toHaveLength(1)
    expect(await f.approvals.getPendingRequests('system')).toEqual([])
    expect(f.approvals.decide(f.request.id, f.request.actionDigest!, 'approved')).toBe(false)
  })
  it('rechecks host authority after a human decision', async () => {
    const f = await fixture()
    expect(f.approvals.decide(f.request.id, f.request.actionDigest!, 'approved')).toBe(true)
    f.revoke()
    expect(await f.handle.result).toMatchObject({ outputText: 'declined' })
    expect(await f.events).toContainEqual(expect.objectContaining({ type: 'tool_result', isError: true }))
  })
})
