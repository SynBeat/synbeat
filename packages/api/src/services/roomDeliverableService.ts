import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { getBlobBackend, type StoredBlob } from '../storage/blobStore.js'

export interface RoomDeliverable { name: string; blob: StoredBlob }
const ignored = new Set(['node_modules', '__pycache__', 'venv'])

/** Room projects are persistent. Deliver only files created/changed by this turn. */
export async function roomFileSnapshot(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  const realRoot = await realpath(root)
  let entries = 0
  const visit = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (++entries > 10_000) throw new Error('工作区文件过多，无法可靠收集交付。')
      if (entry.name.startsWith('.') || ignored.has(entry.name) || entry.isSymbolicLink()) continue
      const path = join(dir, entry.name)
      const actual = await realpath(path)
      const rel = relative(realRoot, actual)
      if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error('成果路径超出智能体工作区。')
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) {
        const stat = await lstat(path)
        if (stat.isSymbolicLink()) continue
        const digest = stat.size > 20 * 1024 * 1024 ? `large:${stat.size}:${stat.mtimeMs}` : createHash('sha256').update(await readFile(path)).digest('hex')
        files.set(relative(root, path).replace(/\\/g, '/'), digest)
      }
    }
  }
  await visit(root)
  return files
}

export async function collectRoomDeliverables(root: string, before: Map<string, string>): Promise<RoomDeliverable[]> {
  const after = await roomFileSnapshot(root)
  const result: RoomDeliverable[] = []
  let totalBytes = 0
  for (const [name, digest] of [...after].sort(([a], [b]) => a.localeCompare(b))) {
    if (before.get(name) === digest) continue
    if (digest.startsWith('large:')) throw new Error('成果文件超过 20 MB，请缩小或拆分后再交付。')
    const bytes = await readFile(join(root, name))
    if ((totalBytes += bytes.length) > 100 * 1024 * 1024) throw new Error('本次成果总量超过 100 MB，请整理后再交付。')
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('成果文件仍在变化，请完成写入后再交付。')
    result.push({ name, blob: await getBlobBackend().put('deliverable', name, bytes) })
  }
  return result
}

/** Validate device-owned bytes before registering immutable work artifacts. */
export async function storeNodeWorkFiles(files: Array<{path:string;size:number;sha256:string;data:string}>): Promise<RoomDeliverable[]> {
  if (!Array.isArray(files) || files.length > 20) throw new Error('工作成果文件列表无效。')
  let total = 0
  const seen = new Set<string>()
  const checked = files.map(file => {
    if (!file || typeof file.path !== 'string' || file.path.length > 1024 || file.path.includes('\\') || /[\u0000-\u001f\u007f]/.test(file.path) || file.path.split('/').some(part => !part || part.startsWith('.')) || seen.has(file.path) || typeof file.data !== 'string' || file.data.length > 1400000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)) throw new Error('工作成果路径或数据无效。')
    seen.add(file.path)
    const bytes = Buffer.from(file.data, 'base64')
    if (bytes.length !== file.size || (total += bytes.length) > 1024 * 1024 || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error('工作成果校验失败。')
    return {name:file.path,bytes}
  })
  return Promise.all(checked.map(async file => ({name:file.name,blob:await getBlobBackend().put('deliverable',file.name,file.bytes)})))
}
