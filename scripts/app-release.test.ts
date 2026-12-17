import { expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
// @ts-expect-error Release scripts are plain Node modules.
import { androidManifest, androidVersion, httpsUrl } from './app-release.mjs'

it('pins desktop Hermes dependencies without build-machine paths', async () => {
  const file = new URL('./desktop-hermes-requirements.txt', import.meta.url)
  const pins = (await readFile(file, 'utf8')).split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
  expect(pins.length).toBeGreaterThan(0)
  for (const pin of pins) expect(pin).toMatch(/^[\w.-]+==[\w.+!-]+$/)
})

it('rejects invalid versions and update URLs before building or publishing', () => {
  expect(androidVersion({ version: '0.1.6', synbeat: { androidVersionCode: 7 } })).toEqual({ version: '0.1.6', versionCode: 7 })
  for (const code of [0, -1, 1.5, 2100000001, undefined]) expect(() => androidVersion({ version: '0.1.6', synbeat: { androidVersionCode: code } })).toThrow()
  for (const url of ['http://example.com/file', 'https://a:b@example.com/file', 'https://example.com/file#hash', 'file:///tmp/app.apk']) expect(() => httpsUrl(url)).toThrow()
})
it('generates the exact package hash, bytes and version used by the Android verifier', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'synbeat-release-test-'))
  try {
    const apk = join(dir, 'app.apk'), bytes = Buffer.from('test package bytes')
    await writeFile(apk, bytes)
    const manifest = await androidManifest({ apk, appId: 'app.synbeat.team.preview', version: '0.1.6', versionCode: 7, channel: 'preview', url: 'https://example.com/app.apk', releaseNotes: '修复通知\n支持更新' })
    expect(manifest).toMatchObject({ schemaVersion: 1, platform: 'android', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), versionCode: 7, releaseNotes: '修复通知\n支持更新' })
    await expect(androidManifest({ ...manifest, apk, channel: 'unexpected' })).rejects.toThrow()
  } finally { await rm(dir, { recursive: true, force: true }) }
})
