import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { DesktopPrivateData } from './privateData.js'
import { PrivateFiles } from './privateFiles.js'

const roots: string[] = [], services: DesktopPrivateData[] = []
const user = { user_id: 'alice', username: 'alice', organization_id: 'org', role: 'user', membership_role: 'member', email: '' }
const base = '/api/desktop/private/agents'
function archive(files: Record<string, string | Uint8Array> = { 'SKILL.md': '---\nname: report\n---\nWrite reports.', 'references/guide.md': 'example reference' }) {
  return zipSync(Object.fromEntries(Object.entries(files).map(([path, value]) => [path, typeof value === 'string' ? new TextEncoder().encode(value) : value])))
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'synbeat-private-skills-'))); roots.push(root)
  const state = { bytes: archive(), version: '1.0.0', review: 'approved', lifecycle: 'active', digest: '', gate: undefined as Promise<void> | undefined, fail: false }
  const calls: string[] = []
  const config = { stateRoot: join(root, 'profile'), filesRoot: join(root, 'files'), user,
    readHub: async (path: string) => {
      calls.push(path)
      if (path.endsWith('/skills/report')) return Response.json({ id: 'report', name: '报告技能', version: state.version, kind: 'skill', review_status: state.review, lifecycle_status: state.lifecycle })
      if (path.endsWith('/items/report/versions')) return Response.json({ items: [{ version: state.version, sha256: state.digest || createHash('sha256').update(state.bytes).digest('hex'), review_status: state.review }] })
      if (path.includes('/report/download?version=')) {
        await state.gate
        if (state.fail) return new Response(null, { status: 502 })
        return new Response(new Uint8Array(state.bytes))
      }
      return Response.json({ items: [] }, { status: path === '/api/agents' ? 200 : 404 })
    },
  }
  const service = new DesktopPrivateData(config); services.push(service)
  const call = async (path: string, method = 'GET', input?: unknown) => {
    const response = await service.handle(new Request(`synbeat://team${path}`, { method, ...(input === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }) }))
    if (!response) throw new Error('Unexpected proxy fallback')
    return response
  }
  const create = async (name = '助手') => (await (await call(base, 'POST', { name })).json()).id as string
  const install = async (id: string) => call(`${base}/${id}/portable-skills`, 'POST', { catalog_item_id: 'report' })
  return { root, state, config, calls, service, call, create, install }
}
afterEach(() => { for (const service of services.splice(0)) service.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('private skill installation', () => {
  it('pins reviewed bytes by checksum, stores the actual files and restores the installation after reopen', async () => {
    const f = fixture(), id = await f.create(), installed = await (await f.install(id)).json()
    expect(installed).toMatchObject({ agentId: id, itemId: 'report', version: '1.0.0', enabled: true })
    expect(JSON.stringify(installed)).not.toContain(f.root)
    const cache = new PrivateFiles(join(f.root, 'profile', 'skills'))
    expect(cache.read(installed.sha256, 'content/SKILL.md').toString()).toContain('Write reports.')
    expect(cache.read(installed.sha256, 'content/references/guide.md').toString()).toBe('example reference')
    expect(f.calls).toContain('/api/hub/catalog/skills/report/download?version=1.0.0')
    f.service.close()
    const reopened = new DesktopPrivateData(f.config); services.push(reopened)
    const response = await reopened.handle(new Request(`synbeat://team${base}/${id}/portable-skills`))
    expect(await response!.json()).toMatchObject({ items: [{ id: installed.id, sha256: installed.sha256, version: '1.0.0' }] })
  })
  it('does not upgrade an installed version on listing, or modify another Agent when detached', async () => {
    const f = fixture(), a = await f.create('A'), b = await f.create('B')
    const first = await (await f.install(a)).json(); await f.install(b)
    const before = f.calls.length; f.state.version = '2.0.0'
    expect(await (await f.call(`${base}/${a}/portable-skills`)).json()).toMatchObject({ items: [{ version: '1.0.0' }] })
    expect(f.calls).toHaveLength(before)
    expect((await f.call(`${base}/${b}/portable-skills/${first.id}`, 'DELETE')).status).toBe(404)
    expect((await f.call(`${base}/${a}/portable-skills/${first.id}`, 'DELETE')).status).toBe(200)
    expect(await (await f.call(`${base}/${a}/portable-skills`)).json()).toEqual({ items: [] })
    expect(await (await f.call(`${base}/${b}/portable-skills`)).json()).toMatchObject({ items: [{ version: '1.0.0' }] })
  })
  it.each(['pending', 'retired', 'checksum', 'download'])('does not bind a failed or unreviewed package: %s', async failure => {
    const f = fixture(), id = await f.create()
    if (failure === 'pending') f.state.review = 'pending'
    if (failure === 'retired') f.state.lifecycle = 'retired'
    if (failure === 'checksum') f.state.digest = '0'.repeat(64)
    if (failure === 'download') f.state.fail = true
    expect((await f.install(id)).ok).toBe(false)
    expect(await (await f.call(`${base}/${id}/portable-skills`)).json()).toEqual({ items: [] })
  })
  it.each([
    { 'SKILL.md': 'valid', '../outside': 'bad' },
    { 'SKILL.md': 'valid', 'C:/outside': 'bad' },
    { 'SKILL.md': 'valid', 'sub\\outside': 'bad' },
    { 'SKILL.md': 'valid', 'file.txt:stream': 'bad' },
    { 'SKILL.md': 'valid', 'NUL.txt': 'bad' },
    { 'SKILL.md': 'valid', 'directory./file': 'bad' },
    { 'SKILL.md': 'valid', 'skill.md': 'case collision' },
    { 'readme.md': 'no skill entry' },
  ] as Array<Record<string, string>>)('rejects unsafe or incomplete archives without recording an install', async files => {
    const f = fixture(), id = await f.create(); f.state.bytes = archive(files)
    expect((await f.install(id)).status).toBe(422)
    expect(await (await f.call(`${base}/${id}/portable-skills`)).json()).toEqual({ items: [] })
  })
  it('rejects oversized decompression before extracting the file', async () => {
    const f = fixture(), id = await f.create()
    f.state.bytes = archive({ 'SKILL.md': new Uint8Array(9 * 1024 * 1024) })
    expect((await f.install(id)).status).toBe(413)
    expect(await (await f.call(`${base}/${id}/portable-skills`)).json()).toEqual({ items: [] })
  })
  it('does not commit a download that finishes after logout', async () => {
    const f = fixture(), id = await f.create(); let finish!: () => void
    f.state.gate = new Promise<void>(resolve => { finish = resolve })
    const pending = f.install(id)
    while (!f.calls.some(path => path.includes('/download?'))) await new Promise(resolve => setTimeout(resolve, 1))
    f.service.close(); finish()
    expect((await pending).status).toBe(401)
    const reopened = new DesktopPrivateData(f.config); services.push(reopened)
    expect(await (await reopened.handle(new Request(`synbeat://team${base}/${id}/portable-skills`)))!.json()).toEqual({ items: [] })
  })
})
