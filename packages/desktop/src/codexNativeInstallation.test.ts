import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { CodexNativeInstallation } from './codexNativeInstallation.js'

vi.mock('./codexDiscovery.js', () => ({
  currentCodex: async () => ({ kind: 'found', executable: process.execPath }),
}))
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn(),
}))
vi.mock('./codexProbe.js', () => ({
  CodexSetupClient: class {
    initialized() {}
    async close() {}
    async request(method: string) {
      if (method === 'account/read') return { account: { type: 'fixture' } }
      if (method === 'config/read') return { config: { model: 'fixture' } }
      return {}
    }
  },
}))

it('checks files during a running turn without starting another app-server, and probes again on the next preparation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'synbeat-probe-'))
  const installation = new CodexNativeInstallation()
  installation.env.CODEX_HOME = root
  const signal = new AbortController().signal
  const clock = vi.spyOn(Date, 'now')
  try {
    writeFileSync(join(root, 'auth.json'), '{}')
    const baseline = await installation.inspect(signal)
    clock.mockReturnValue(Date.now() + 20_000)
    expect(await installation.inspect(signal, true)).toBe(baseline)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(await installation.inspect(signal)).toBe(baseline)
    expect(spawn).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(Date.now()+30_000)
    await installation.inspect(signal)
    expect(spawn).toHaveBeenCalledTimes(2)
    writeFileSync(join(root, 'auth.json'), '{"changed":true}')
    await expect(installation.inspect(signal, true)).rejects.toThrow('changed')
  } finally {
    clock.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)
