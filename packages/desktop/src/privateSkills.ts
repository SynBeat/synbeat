import { createHash, randomUUID } from 'node:crypto'
import { unzipSync } from 'fflate'
import { LocalDataError, PrivateStore, type PrivateSkill } from './privateStore.js'
import { PrivateFiles } from './privateFiles.js'

const MAX_ARCHIVE = 20 * 1024 * 1024, MAX_EXPANDED = 50 * 1024 * 1024, MAX_FILE = 8 * 1024 * 1024
async function limitedBytes(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw new LocalDataError(422, '技能安装包为空。')
  const chunks: Uint8Array[] = []; let length = 0
  try {
    while (true) {
      const next = await reader.read(); if (next.done) break
      length += next.value.length
      if (length > MAX_ARCHIVE) throw new LocalDataError(413, '技能安装包过大。')
      chunks.push(next.value)
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
  const bytes = new Uint8Array(length); let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  return bytes
}
function archivePath(path: string) {
  const result = path.replace(/\/$/, '')
  if (!result || result.length > 1024 || result!==result.normalize('NFC') || /[\\\x00-\x1f\x7f:<>"|?*]/.test(result)
    || result.split('/').some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part)>255 || /[. ]$/.test(part)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new LocalDataError(422, '技能安装包包含无效路径。')
  return result
}
export function skillEntries(bytes: Uint8Array) {
  let count = 0, total = 0
  const seen = new Set<string>()
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes, { filter(file) {
      const path = archivePath(file.name)
      const key = path.normalize('NFC').toLowerCase()
      if (seen.has(key)) throw new LocalDataError(422, '技能安装包包含重复路径。')
      seen.add(key)
      if (++count > 500 || !Number.isSafeInteger(file.originalSize) || file.originalSize < 0 || file.originalSize > MAX_FILE || (total += file.originalSize) > MAX_EXPANDED) throw new LocalDataError(413, '技能安装包解压后过大。')
      return !file.name.endsWith('/')
    } })
  } catch (error) { if (error instanceof LocalDataError) throw error; throw new LocalDataError(422, '技能安装包无效。') }
  let entries = Object.entries(files)
  // Match the Catalog's accepted older single-wrapper packages.
  if (!entries.some(([path]) => path === 'SKILL.md')) {
    const roots = new Set(entries.map(([path]) => path.split('/')[0]))
    if (roots.size === 1 && entries.some(([path]) => path === `${[...roots][0]}/SKILL.md`)) entries = entries.map(([path, content]) => [path.slice(path.indexOf('/') + 1), content])
  }
  if (!entries.some(([path]) => path === 'SKILL.md')) throw new LocalDataError(422, '技能安装包缺少 SKILL.md。')
  for (const [path, data] of entries) { archivePath(path); if (data.byteLength > MAX_FILE) throw new LocalDataError(413, '技能文件过大。') }
  return entries
}
export function privateSkillView(skill: PrivateSkill, organizationId: string, owner: string) {
  return { id: skill.id, organizationId, agentId: skill.agentId, itemId: skill.itemId, version: skill.version, sha256: skill.sha256, enabled: true, boundBy: owner, boundAt: skill.boundAt, revokedAt: null, updatedAt: skill.boundAt,
    catalog_item: { id: skill.itemId, name: skill.name, description: skill.description, kind: 'skill', version: skill.version, lifecycle_status: 'active' } }
}
export class PrivateSkills {
  private readonly cache: PrivateFiles
  private readonly pending = new Map<string, Promise<unknown>>()
  constructor(private readonly store: PrivateStore, root: string, private readonly readHub: (path: string) => Promise<Response>) { this.cache = new PrivateFiles(root) }
  snapshot(agentId: string) {
    return this.store.skills(agentId).map(skill => {
      const bytes = this.cache.read(skill.sha256,'package.zip',MAX_ARCHIVE)
      if(createHash('sha256').update(bytes).digest('hex')!==skill.sha256)throw new LocalDataError(409,'已安装技能校验失败，请重新安装。')
      return {skill,entries:skillEntries(bytes)}
    })
  }
  async serial<T>(agentId: string, action: () => Promise<T> | T): Promise<T> {
    const previous = this.pending.get(agentId)
    const operation = (previous || Promise.resolve()).catch(() => undefined).then(() => { this.store.assertOpen(); return action() })
    this.pending.set(agentId, operation)
    try { return await operation } finally { if (this.pending.get(agentId) === operation) this.pending.delete(agentId) }
  }
  async install(agentId: string, itemId: string) {
    if (!itemId || itemId.length > 256) throw new LocalDataError(422, '请选择技能。')
    this.store.profile(agentId)
    const encoded = encodeURIComponent(itemId)
    const [cardResponse, versionsResponse] = await Promise.all([this.readHub(`/api/hub/catalog/skills/${encoded}`), this.readHub(`/api/hub/catalog/items/${encoded}/versions`)])
    this.store.assertOpen()
    if (!cardResponse.ok || !versionsResponse.ok) throw new LocalDataError(404, '技能不可用。')
    const card = await cardResponse.json() as { id: string; name: string; description?: string; version: string; kind: string; review_status: string; lifecycle_status: string }
    const versions = await versionsResponse.json() as { items: Array<{ version: string; sha256: string; review_status: string }> }
    this.store.assertOpen()
    if (card.id !== itemId || card.kind !== 'skill' || card.review_status !== 'approved' || card.lifecycle_status !== 'active' || typeof card.name !== 'string' || card.name.length > 512 || typeof card.version !== 'string' || card.version.length > 256) throw new LocalDataError(409, '只能安装已审核且可用的技能。')
    const version = versions.items.find(version => version.version === card.version && version.review_status === 'approved')
    if (!version || !/^[a-f0-9]{64}$/.test(version.sha256)) throw new LocalDataError(409, '此技能版本不可安装。')
    const response = await this.readHub(`/api/hub/catalog/skills/${encoded}/download?version=${encodeURIComponent(version.version)}`)
    if (!response.ok) throw new LocalDataError(response.status, '技能下载失败。')
    const bytes = await limitedBytes(response)
    this.store.assertOpen()
    if (createHash('sha256').update(bytes).digest('hex') !== version.sha256) throw new LocalDataError(422, '技能安装包校验失败，请重试。')
    const entries = skillEntries(bytes)
    this.store.profile(agentId)
    this.cache.write(version.sha256, 'package.zip', bytes)
    for (const [path, content] of entries) this.cache.write(version.sha256, `content/${path}`, content)
    return this.store.attachSkill({ id: randomUUID(), agentId, itemId, version: version.version, sha256: version.sha256, name: card.name, description: typeof card.description === 'string' ? card.description.slice(0, 8000) : '', boundAt: new Date().toISOString() })
  }
}
