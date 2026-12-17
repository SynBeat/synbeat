import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { teamContent } from './content.js'
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'synbeat-desktop-content-')); await mkdir(join(root, 'team')); await writeFile(join(root, 'team', 'index.html'), '<h1>Team</h1>'); await writeFile(join(root, 'private.html'), 'private') })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })
describe('packaged Team content', () => {
  it('serves local UI with a restrictive content policy', async () => {
    const result = await teamContent(new Request('synbeat://team/index.html'), join(root, 'team'))
    expect(result.status).toBe(200)
    expect(await result.text()).toContain('Team')
    expect(result.headers.get('Content-Security-Policy')).toContain("connect-src 'self'")
  })
  it('does not serve arbitrary hosts, methods, symlinks or private files', async () => {
    await symlink(join(root, 'private.html'), join(root, 'team', 'escape.html'))
    for (const url of ['synbeat://other/index.html', 'synbeat://team/escape.html', 'synbeat://team/%2e%2e/private.html', 'synbeat://team/%2f..%2fprivate.html']) {
      expect((await teamContent(new Request(url), join(root, 'team'))).status).not.toBe(200)
    }
    expect((await teamContent(new Request('synbeat://team/index.html', { method: 'POST' }), join(root, 'team'))).status).toBe(403)
  })
})
