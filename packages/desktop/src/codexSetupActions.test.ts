import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CodexSetupActions } from './codexSetupActions.js'

const setups: CodexSetupActions[] = [], children: ChildProcessWithoutNullStreams[] = []
afterEach(async () => {
  await Promise.all(setups.splice(0).map(setup => setup.close()))
  for (const child of children.splice(0)) expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
})
function fixture(mode: string, platform: NodeJS.Platform = 'win32', timeoutMs = 5000) {
  const launch = vi.fn(() => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/codex-setup-actions.cjs', import.meta.url)), mode], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    children.push(child); return child
  })
  const setup = new CodexSetupActions({ platform, discover: async () => ({ kind: 'found', executable: process.execPath }), launch, timeoutMs: 2000 }, timeoutMs)
  setups.push(setup)
  return { setup, launch }
}

describe('explicit Codex onboarding actions', () => {
  it('does not launch anything until requested and exposes only the official login link', async () => {
    const { setup, launch } = fixture('login-success')
    expect(setup.snapshot()).toBeNull(); expect(launch).not.toHaveBeenCalled()
    const action = await setup.start('login')
    expect(action).toMatchObject({ kind: 'login', status: 'running', authUrl: 'https://auth.openai.com/oauth/authorize?state=fixture' })
    await vi.waitFor(() => expect(setup.active).toBe(false))
    expect(setup.snapshot()).toEqual({ id: action.id, kind: 'login', status: 'succeeded' })
    expect(JSON.stringify(setup.snapshot())).not.toContain('PRIVATE_TOKEN')
  })
  it('matches the login id, rejects overlapping setup and cancels only the selected attempt', async () => {
    const { setup } = fixture('login-wait')
    const action = await setup.start('login')
    expect(setup.snapshot()?.status).toBe('running')
    await expect(setup.start('windows_sandbox')).rejects.toThrow('running')
    await expect(setup.cancel('stale-id')).rejects.toThrow('pending')
    expect(setup.snapshot()?.status).toBe('running')
    await setup.cancel(action.id)
    expect(setup.snapshot()).toEqual({ id: action.id, kind: 'login', status: 'cancelled' })
  })
  it.each([['login-early', 'succeeded'], ['login-failure', 'failed'], ['bad-url', 'failed'], ['saved', 'succeeded']])('handles %s without replacing or exposing credentials', async (mode, status) => {
    const { setup } = fixture(mode)
    await setup.start('login')
    await vi.waitFor(() => expect(setup.active).toBe(false))
    expect(setup.snapshot()).toMatchObject({ status })
    expect(setup.snapshot()?.authUrl).toBeUndefined()
    expect(JSON.stringify(setup.snapshot())).not.toMatch(/PRIVATE_TOKEN|evil.test/)
    expect(children.at(-1)!.exitCode).toBe(0)
  })
  it.each([['sandbox-ready', 'succeeded'], ['sandbox-success', 'succeeded'], ['sandbox-failure', 'failed'], ['sandbox-invalid', 'failed'], ['sandbox-crash', 'unknown']])('checks readiness before elevated setup: %s', async (mode, status) => {
    const { setup } = fixture(mode)
    await setup.start('windows_sandbox')
    await vi.waitFor(() => expect(setup.active).toBe(false))
    expect(setup.snapshot()).toMatchObject({ kind: 'windows_sandbox', status })
    expect(JSON.stringify(setup.snapshot())).not.toContain('PRIVATE_TOKEN')
  })
  it('does not report a timed out setup as cancelled or ready', async () => {
    const { setup } = fixture('sandbox-hang', 'win32', 500)
    const action = await setup.start('windows_sandbox')
    await expect(setup.cancel(action.id)).rejects.toThrow('pending')
    await vi.waitFor(() => expect(setup.active).toBe(false))
    expect(setup.snapshot()?.status).toBe('unknown')
  })
  it('refuses Windows setup on other platforms before launching a process', async () => {
    const { setup, launch } = fixture('sandbox-success', 'darwin')
    await expect(setup.start('windows_sandbox')).rejects.toThrow('unavailable')
    expect(launch).not.toHaveBeenCalled()
  })
  it('closes the owned login callback and clears its URL on profile logout', async () => {
    const { setup } = fixture('login-wait')
    await setup.start('login')
    await setup.close()
    expect(setup.snapshot()).toBeNull()
    await expect(setup.start('login')).rejects.toThrow('closed')
  })
})
