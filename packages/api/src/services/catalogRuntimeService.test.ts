import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { catalogItems, catalogVersions, closeDatabase, getDatabase, initDatabase } from '@synbeat/core'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { getBlobBackend, setBlobBackendForTests } from '../storage/blobStore.js'
import { CatalogRuntimeError, materializeCatalogMcpSet, materializeCatalogMcpVersion, materializeCatalogSkillSet, materializeCatalogSkillVersion } from './catalogRuntimeService.js'

let root: string

async function seedSkill(id: string, version: string, files: Record<string, string>, expectedSha256?: string): Promise<void> {
  const archive = Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([path, content]) => [path, new TextEncoder().encode(content)]))))
  const stored = await getBlobBackend().put('catalog', `${id}-${version}.zip`, archive)
  const now = new Date().toISOString()
  getDatabase().insert(catalogItems).values({
    id, organizationId: 'org-a', scope: 'organization', kind: 'skill', name: id,
    version, reviewStatus: 'approved', blobRef: stored.ref, publishedBy: 'owner', createdAt: now, updatedAt: now,
  }).run()
  getDatabase().insert(catalogVersions).values({
    id: `${id}-${version}`, organizationId: 'org-a', itemId: id, kind: 'skill', version,
    blobRef: stored.ref, sha256: expectedSha256 ?? stored.sha256, size: stored.size,
    metadataJson: '{}', publishedBy: 'owner', createdAt: now,
  }).run()
}

function seedMcp(id: string, version: string, url: string, reviewStatus: 'approved' | 'pending' = 'approved'): void {
  const now = new Date().toISOString()
  const metadataJson = JSON.stringify({ id, name: `${id} service`, version, url })
  getDatabase().insert(catalogItems).values({
    id, organizationId: 'org-a', scope: 'organization', kind: 'mcp', name: id,
    version, reviewStatus, publishedBy: 'owner', metadataJson, createdAt: now, updatedAt: now,
  }).run()
  getDatabase().insert(catalogVersions).values({
    id: `${id}-${version}`, organizationId: 'org-a', itemId: id, kind: 'mcp', version,
    metadataJson, publishedBy: 'owner', reviewStatus, createdAt: now,
  }).run()
}

describe('Catalog Runtime Skill materialization', () => {
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'synbeat-runtime-catalog-'))
    process.env.SYNBEAT_STORAGE_DIR = join(root, 'blobs')
    process.env.SYNBEAT_RUNTIME_CACHE_DIR = join(root, 'runtime')
    setBlobBackendForTests(null)
    await initDatabase(':memory:')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeDatabase()
    setBlobBackendForTests(null)
    delete process.env.SYNBEAT_STORAGE_DIR
    delete process.env.SYNBEAT_RUNTIME_CACHE_DIR
    rmSync(root, { recursive: true, force: true })
  })

  it('verifies, unpacks and composes the exact immutable binding snapshot', async () => {
    await seedSkill('frontend-design', '1.0.0', {
      'SKILL.md': '---\nname: frontend-design\ndescription: Build polished interfaces\n---\nUse deliberate visual hierarchy.',
      'references/layout.md': '# Layout',
    })

    const installed = await materializeCatalogSkillVersion({ organizationId: 'org-a', itemId: 'frontend-design', version: '1.0.0' })
    expect(installed).not.toBeNull()
    expect(readFileSync(join(installed!.path, 'SKILL.md'), 'utf8')).toContain('visual hierarchy')

    const set = await materializeCatalogSkillSet({
      organizationId: 'org-a',
      bindings: [{ item_id: 'frontend-design', version: '1.0.0', kind: 'skill' }],
    })
    expect(set?.skills).toMatchObject([{ id: 'frontend-design', version: '1.0.0' }])
    expect(readFileSync(join(set!.skills[0].path, 'references/layout.md'), 'utf8')).toBe('# Layout')
  })

  it('reuses an installed version without blob reads while rechecking visibility', async () => {
    await seedSkill('cached', '1.0.0', { 'SKILL.md': '---\nname: cached\ndescription: cache test\n---\nbody' })
    const input = { organizationId: 'org-a', itemId: 'cached', version: '1.0.0' }
    const installed = await materializeCatalogSkillVersion(input)
    const reads = vi.spyOn(getBlobBackend(), 'get')
    expect(await materializeCatalogSkillVersion(input)).toEqual(installed)
    expect(reads).not.toHaveBeenCalled()
    await expect(materializeCatalogSkillVersion({ ...input, organizationId: 'org-b' })).rejects.toThrow(CatalogRuntimeError)
    rmSync(join(installed!.path, 'SKILL.md'))
    await materializeCatalogSkillVersion(input)
    expect(reads).toHaveBeenCalledTimes(1)
  })

  it('fails closed when immutable archive integrity does not match', async () => {
    await seedSkill('tampered', '1.0.0', {
      'SKILL.md': '---\nname: tampered\ndescription: bad\n---\nbody',
    }, '0'.repeat(64))

    await expect(materializeCatalogSkillVersion({ organizationId: 'org-a', itemId: 'tampered', version: '1.0.0' }))
      .rejects.toThrow(CatalogRuntimeError)
  })

  it('rejects archive traversal instead of writing outside the managed cache', async () => {
    await seedSkill('unsafe', '1.0.0', {
      'SKILL.md': '---\nname: unsafe\ndescription: bad\n---\nbody',
      '../escape.txt': 'escape',
    })

    await expect(materializeCatalogSkillVersion({ organizationId: 'org-a', itemId: 'unsafe', version: '1.0.0' }))
      .rejects.toThrow(/非法路径/)
  })
  it('materializes exact approved MCP versions into credential-free immutable projections', () => {
    seedMcp('search', '1.2.0', 'https://mcp.example.test/service')
    const mcp = materializeCatalogMcpVersion({ organizationId: 'org-a', itemId: 'search', version: '1.2.0' })
    expect(mcp).toMatchObject({
      id: 'search', version: '1.2.0', name: 'search service', transport: 'http',
      url: 'https://mcp.example.test/service', sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(materializeCatalogMcpSet({
      organizationId: 'org-a', bindings: [{ item_id: 'search', version: '1.2.0', kind: 'mcp' }],
    })).toEqual([mcp])
  })

  it('fails closed for unapproved or credential-bearing MCP versions', () => {
    seedMcp('pending', '1.0.0', 'https://mcp.example.test/service', 'pending')
    expect(() => materializeCatalogMcpVersion({ organizationId: 'org-a', itemId: 'pending', version: '1.0.0' }))
      .toThrow(/not an approved immutable version/)
    seedMcp('unsafe-mcp', '1.0.0', 'https://user:pass@mcp.example.test/service')
    expect(() => materializeCatalogMcpVersion({ organizationId: 'org-a', itemId: 'unsafe-mcp', version: '1.0.0' }))
      .toThrow(/must not contain credentials/)
  })
})
