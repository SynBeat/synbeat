import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { ensurePrivateDirectory } from '@synbeat/local-workspace'
import { windowsExecutionConsent } from './windowsExecutionConsent.js'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
async function fixture() { const root = await mkdtemp(join(tmpdir(), 'synbeat-consent-')); roots.push(root); ensurePrivateDirectory(root); return root }
it('requires a separate owner decision and persists a refusal without enabling execution', async () => {
  const root = await fixture(), choose = vi.fn(async () => false)
  const consent = await windowsExecutionConsent(root, choose)
  expect(choose).toHaveBeenCalledWith(false)
  expect(() => consent.assertEnabled()).toThrow('尚未开启')
  const reload = await windowsExecutionConsent(root, choose)
  expect(choose).toHaveBeenCalledOnce(); expect(reload.enabled).toBe(false)
})
it('persists explicit consent per profile and allows revocation', async () => {
  const root = await fixture(), choose = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  const consent = await windowsExecutionConsent(root, choose)
  expect(() => consent.assertEnabled()).not.toThrow()
  expect(await consent.change()).toBe(true)
  expect(() => consent.assertEnabled()).toThrow()
  expect(JSON.parse(await readFile(join(root, 'windows-execution-consent.json'), 'utf8')).enabled).toBe(false)
  const other = await windowsExecutionConsent(await fixture(), async () => false)
  expect(other.enabled).toBe(false)
})
it('does not treat an old policy or a dismissed dialog as authorization', async () => {
  const root = await fixture()
  await writeFile(join(root, 'windows-execution-consent.json'), JSON.stringify({ policy: 'workspace-only', enabled: true }), { mode: 0o600 })
  const consent = await windowsExecutionConsent(root, async () => undefined)
  expect(() => consent.assertEnabled()).toThrow()
})
