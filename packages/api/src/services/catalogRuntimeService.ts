import { catalogItems, catalogVersions, getDatabase } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { hubDataSubdir } from '../config.js'
import { getBlobBackend } from '../storage/blobStore.js'
import type { RuntimeMcpServer } from '@synbeat/types'

const MAX_FILE_BYTES = 50 * 1024 * 1024
const MAX_TOTAL_BYTES = 200 * 1024 * 1024
const MAX_PART_COUNT = 500

export interface MaterializedCatalogSkill {
  id: string
  version: string
  path: string
  sha256: string
}

export interface MaterializedCatalogSkillSet {
  root: string
  skills: MaterializedCatalogSkill[]
}

export type MaterializedCatalogSkillVersion = MaterializedCatalogSkill
export type MaterializedCatalogMcp = RuntimeMcpServer

export class CatalogRuntimeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CatalogRuntimeError'
  }
}

function runtimeCatalogRoot(): string {
  const configured = String(process.env.SYNBEAT_RUNTIME_CACHE_DIR || process.env.HUB_RUNTIME_CACHE_DIR || '').trim()
  const root = configured
    ? resolve(process.cwd(), configured)
    : hubDataSubdir('runtime-catalog') ?? fileURLToPath(new URL('../../../../data/runtime-catalog', import.meta.url))
  mkdirSync(root, { recursive: true })
  return root
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function catalogMcpUrl(raw: unknown, identity: string): URL {
  let url: URL
  try { url = new URL(String(raw || '').trim()) }
  catch { throw new CatalogRuntimeError(`MCP ${identity} has an invalid service URL.`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CatalogRuntimeError(`MCP ${identity} must use http(s).`)
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new CatalogRuntimeError(`MCP ${identity} URL must not contain credentials, a query string, or a fragment.`)
  }
  return url
}

/** Resolve one approved immutable MCP version into a credential-free runtime endpoint. */
export function materializeCatalogMcpVersion(input: {
  organizationId: string
  itemId: string
  version?: string
}): MaterializedCatalogMcp | null {
  const db = getDatabase()
  const item = db.select().from(catalogItems).where(eq(catalogItems.id, input.itemId)).get()
  if (!item || (item.scope !== 'public' && item.organizationId !== input.organizationId)) {
    throw new CatalogRuntimeError(`MCP ${input.itemId} does not exist or is not visible.`)
  }
  if (item.kind !== 'mcp') return null
  const version = String(input.version || item.version || '').trim()
  const versionRow = db.select().from(catalogVersions).where(and(
    eq(catalogVersions.itemId, item.id),
    eq(catalogVersions.version, version),
  )).get()
  if (!versionRow || versionRow.kind !== 'mcp' || versionRow.reviewStatus !== 'approved') {
    throw new CatalogRuntimeError(`MCP ${item.id}@${version} is not an approved immutable version.`)
  }
  let metadata: Record<string, unknown>
  try { metadata = JSON.parse(versionRow.metadataJson || '{}') as Record<string, unknown> }
  catch { throw new CatalogRuntimeError(`MCP ${item.id}@${version} metadata is invalid.`) }
  const url = catalogMcpUrl(metadata.url, `${item.id}@${version}`)
  return {
    id: item.id,
    version,
    name: String(metadata.name || item.name || item.id),
    transport: metadata.transport === 'sse' ? 'sse' : 'http',
    url: url.toString(),
    sha256: versionRow.sha256 || sha256(versionRow.metadataJson || '{}'),
  }
}

export function materializeCatalogMcpSet(input: {
  organizationId: string
  bindings: Array<{ item_id: string; version: string; kind?: 'skill' | 'mcp' }>
}): MaterializedCatalogMcp[] {
  return input.bindings
    .filter((binding) => binding.kind === 'mcp')
    .map((binding) => materializeCatalogMcpVersion({
      organizationId: input.organizationId,
      itemId: binding.item_id,
      version: binding.version,
    }))
    .filter((item): item is MaterializedCatalogMcp => Boolean(item))
    .sort((a, b) => `${a.id}@${a.version}`.localeCompare(`${b.id}@${b.version}`))
}

function safeArchivePath(raw: string): string {
  const normalized = String(raw || '').replace(/\\/g, '/').replace(/\/$/, '')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
    throw new CatalogRuntimeError(`Skill 归档包含非法路径：${raw}`)
  }
  const parts = normalized.split('/').filter((part) => part && part !== '.')
  if (parts.length === 0 || parts.some((part) => part === '..')) {
    throw new CatalogRuntimeError(`Skill 归档包含非法路径：${raw}`)
  }
  return parts.join('/')
}

function normalizedEntries(data: Buffer): Map<string, Buffer> {
  let archive: Record<string, Uint8Array>
  try {
    archive = unzipSync(new Uint8Array(data))
  } catch {
    throw new CatalogRuntimeError('Skill 归档无法解压，请重新发布该版本。')
  }
  const entries = new Map<string, Buffer>()
  let totalBytes = 0
  for (const [rawPath, content] of Object.entries(archive)) {
    if (rawPath.endsWith('/')) continue
    if (entries.size >= MAX_PART_COUNT) throw new CatalogRuntimeError(`Skill 归档文件数超过 ${MAX_PART_COUNT}。`)
    const path = safeArchivePath(rawPath)
    if (content.length > MAX_FILE_BYTES) throw new CatalogRuntimeError(`Skill 文件 ${path} 超过 50MB。`)
    totalBytes += content.length
    if (totalBytes > MAX_TOTAL_BYTES) throw new CatalogRuntimeError('Skill 解压后超过 200MB。')
    entries.set(path, Buffer.from(content))
  }

  // Accept older archives that wrapped the package in one top-level folder.
  if (!entries.has('SKILL.md') && entries.size > 0) {
    const roots = new Set([...entries.keys()].map((path) => path.split('/')[0]))
    if (roots.size === 1) {
      const root = [...roots][0]
      const stripped = new Map<string, Buffer>()
      for (const [path, content] of entries) {
        if (!path.startsWith(`${root}/`)) continue
        stripped.set(path.slice(root.length + 1), content)
      }
      if (stripped.has('SKILL.md')) return stripped
    }
  }
  if (!entries.has('SKILL.md')) throw new CatalogRuntimeError('Skill 归档根目录缺少 SKILL.md。')
  return entries
}

function validVersionCache(path: string, expectedSha256: string): boolean {
  if (!existsSync(join(path, 'SKILL.md')) || !existsSync(join(path, '.synbeat-install.json'))) return false
  try {
    const marker = JSON.parse(readFileSync(join(path, '.synbeat-install.json'), 'utf8')) as { sha256?: string }
    return marker.sha256 === expectedSha256
  } catch {
    return false
  }
}

export function isCatalogSkillVersionMaterialized(input: { organizationId: string; itemId: string; version: string }): boolean {
  const db = getDatabase()
  const item = db.select().from(catalogItems).where(eq(catalogItems.id, input.itemId)).get()
  if (!item || (item.scope !== 'public' && item.organizationId !== input.organizationId)) return false
  if (item.kind !== 'skill') return true
  const versionRow = db.select().from(catalogVersions).where(and(
    eq(catalogVersions.itemId, input.itemId),
    eq(catalogVersions.version, input.version),
  )).get()
  if (!versionRow?.sha256) return false
  return validVersionCache(join(runtimeCatalogRoot(), 'versions', versionRow.sha256), versionRow.sha256)
}

function installEntriesAtomically(target: string, entries: Map<string, Buffer>, marker: Record<string, unknown>): void {
  const parent = dirname(target)
  mkdirSync(parent, { recursive: true })
  if (validVersionCache(target, String(marker.sha256 || ''))) return
  if (existsSync(target)) rmSync(target, { recursive: true, force: true })
  const temporary = mkdtempSync(join(parent, '.installing-'))
  try {
    for (const [relativePath, content] of entries) {
      const output = join(temporary, relativePath)
      mkdirSync(dirname(output), { recursive: true })
      writeFileSync(output, content)
    }
    writeFileSync(join(temporary, '.synbeat-install.json'), JSON.stringify(marker, null, 2))
    try {
      renameSync(temporary, target)
    } catch (error) {
      if (!validVersionCache(target, String(marker.sha256 || ''))) throw error
    }
  } finally {
    if (existsSync(temporary)) rmSync(temporary, { recursive: true, force: true })
  }
}

/** Verify and install immutable archive bytes obtained locally or from a Hub. */
export function materializeCatalogSkillArchive(input: {
  id: string
  version: string
  data: Buffer
  expectedSha256?: string
}): MaterializedCatalogSkillVersion {
  const actualSha256 = sha256(input.data)
  if (input.expectedSha256 && actualSha256 !== input.expectedSha256) {
    throw new CatalogRuntimeError(`Skill ${input.id}@${input.version} 完整性校验失败。`)
  }
  const entries = normalizedEntries(input.data)
  const target = join(runtimeCatalogRoot(), 'versions', actualSha256)
  installEntriesAtomically(target, entries, { id: input.id, version: input.version, sha256: actualSha256 })
  return { id: input.id, version: input.version, path: target, sha256: actualSha256 }
}

/** Download, verify and unpack one immutable Skill version into Hub-owned storage. */
export async function materializeCatalogSkillVersion(input: {
  organizationId: string
  itemId: string
  version?: string
}): Promise<MaterializedCatalogSkillVersion | null> {
  const db = getDatabase()
  const item = db.select().from(catalogItems).where(eq(catalogItems.id, input.itemId)).get()
  if (!item || (item.scope !== 'public' && item.organizationId !== input.organizationId)) {
    throw new CatalogRuntimeError(`Skill ${input.itemId} 不存在或不可见。`)
  }
  if (item.kind !== 'skill') return null
  const version = String(input.version || item.version || '').trim()
  const versionRow = db.select().from(catalogVersions).where(and(
    eq(catalogVersions.itemId, item.id),
    eq(catalogVersions.version, version),
  )).get()
  if (!versionRow?.blobRef) throw new CatalogRuntimeError(`Skill ${item.id}@${version} 缺少可安装归档，请重新发布该版本。`)
  // Authorization and version lookup remain per request; immutable installed
  // bytes can be reused without downloading and unpacking the archive per turn.
  const digest = versionRow.sha256
  if (digest && /^[a-f0-9]{64}$/.test(digest)) {
    const target = join(runtimeCatalogRoot(), 'versions', digest)
    if (validVersionCache(target, digest)) return { id: item.id, version, path: target, sha256: digest }
  }
  const data = await getBlobBackend().get(versionRow.blobRef)
  if (!data) throw new CatalogRuntimeError(`Skill ${item.id}@${version} 的归档不可读取。`)
  return materializeCatalogSkillArchive({ id: item.id, version, data, expectedSha256: versionRow.sha256 || undefined })
}

/** Compose already verified packages into one exact Runtime Skill root. */
export function composeCatalogSkillSet(inputVersions: MaterializedCatalogSkillVersion[]): MaterializedCatalogSkillSet | null {
  const versions = [...inputVersions]
  if (versions.length === 0) return null
  versions.sort((a, b) => `${a.id}@${a.version}`.localeCompare(`${b.id}@${b.version}`))
  const setHash = sha256(versions.map((item) => `${item.id}@${item.version}:${item.sha256}`).join('\n'))
  const setRoot = join(runtimeCatalogRoot(), 'sets', setHash)
  const markerPath = join(setRoot, '.synbeat-skill-set.json')
  if (!existsSync(markerPath)) {
    const parent = dirname(setRoot)
    mkdirSync(parent, { recursive: true })
    const temporary = mkdtempSync(join(parent, '.composing-'))
    try {
      versions.forEach((item, index) => {
        const directory = `${String(index + 1).padStart(2, '0')}-${item.sha256.slice(0, 12)}`
        cpSync(item.path, join(temporary, directory), { recursive: true, errorOnExist: true })
      })
      writeFileSync(join(temporary, '.synbeat-skill-set.json'), JSON.stringify({
        sha256: setHash,
        skills: versions.map(({ id, version, sha256: digest }) => ({ id, version, sha256: digest })),
      }, null, 2))
      try {
        renameSync(temporary, setRoot)
      } catch (error) {
        if (!existsSync(markerPath)) throw error
      }
    } finally {
      if (existsSync(temporary)) rmSync(temporary, { recursive: true, force: true })
    }
  }
  return {
    root: setRoot,
    skills: versions.map((item, index) => ({
      id: item.id,
      version: item.version,
      path: join(setRoot, `${String(index + 1).padStart(2, '0')}-${item.sha256.slice(0, 12)}`),
      sha256: item.sha256,
    })),
  }
}

/** Build an immutable, exact Skill root for one Agent binding snapshot. */
export async function materializeCatalogSkillSet(input: {
  organizationId: string
  bindings: Array<{ item_id: string; version: string; kind?: 'skill' | 'mcp' }>
}): Promise<MaterializedCatalogSkillSet | null> {
  const versions: MaterializedCatalogSkillVersion[] = []
  for (const binding of input.bindings) {
    if (binding.kind === 'mcp') continue
    const materialized = await materializeCatalogSkillVersion({
      organizationId: input.organizationId,
      itemId: binding.item_id,
      version: binding.version,
    })
    if (materialized) versions.push(materialized)
  }
  return composeCatalogSkillSet(versions)
}
