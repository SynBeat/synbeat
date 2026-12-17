import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from './dsh-native-bash.js'

describe('native DSH command approval boundary', () => {
  let root: string
  let execute: (args: Record<string, unknown>, exec: { agent?: unknown; callId?: string; signal: AbortSignal }) => Promise<unknown>
  const request = vi.fn(async () => 'rejected')
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-command-policy-'))
    vi.stubEnv('SYNBEAT_EXECUTOR_LOCAL_WORKSPACE', root)
    request.mockClear()
    apply({ tools: { register: tool => { execute = (tool as { execute: typeof execute }).execute } }, approval: { request } })
  })
  afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) })
  const active = () => ({ agent: { id: 'current-agent' }, callId: 'exact-command', signal: new AbortController().signal })
  const command = { command: 'echo no > should-not-exist', description: 'Write fixture output' }

  it('rejects before spawn when the exact active tool call is not approved', async () => {
    const exec = active()
    await expect(execute(command, exec)).rejects.toThrow('approval rejected; command did not run')
    expect(request).toHaveBeenCalledWith({ agent: exec.agent, callId: exec.callId, toolName: 'bash', reason: command.description, signal: exec.signal })
  })
  it('rejects outside directories including a symlink before requesting approval', async () => {
    await symlink(tmpdir(), join(root, 'outside'))
    for (const workdir of ['..', 'outside']) await expect(execute({ ...command, workdir }, active())).rejects.toThrow('inside the granted workspace')
    expect(request).not.toHaveBeenCalled()
  })
  it('bounds command time and refuses background execution before approval', async () => {
    for (const timeoutMs of [0, -1, 300001, Infinity, 1.2]) await expect(execute({ ...command, timeoutMs }, active())).rejects.toThrow('timeout')
    await expect(execute({ ...command, run_in_background: true }, active())).rejects.toThrow('foreground')
    expect(request).not.toHaveBeenCalled()
  })
  it('requires a native grant and an active agent to request approval', async () => {
    await expect(execute(command, { signal: new AbortController().signal })).rejects.toThrow('active agent')
    vi.stubEnv('SYNBEAT_EXECUTOR_LOCAL_WORKSPACE', '')
    expect(() => apply({ tools: { register() {} }, approval: { request } })).toThrow('local execution grant')
    expect(request).not.toHaveBeenCalled()
  })
})
