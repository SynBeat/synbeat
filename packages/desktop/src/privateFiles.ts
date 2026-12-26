import { DEVICE_FILE_LIMIT, validDeviceFilePath, type DeviceFileResult, type FileBrowseOperation } from '@synbeat/types'
import { zipSync } from 'fflate'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { LocalDataError, privateDirectory } from './privateStore.js'

// A verified project root can only be used for browsing, never as a writable workspace ID.
class ProjectRoot {
  constructor(readonly directory: string) {}
}

export interface LocalFile { path: string; name: string; is_dir: boolean; size: number; mtime: number }
/** Renderer requests use resource IDs + relative paths. Metadata and Agent Home are outside this root. */
export class PrivateFiles {
  private readonly areas = new Map<string, { device: number; inode: number; canonical: string }>()
  private readonly rootIdentity: { device: number; inode: number; canonical: string }
  constructor(private readonly root: string, private readonly resourceRoot?: (id: string) => string | undefined) {
    privateDirectory(root)
    this.rootIdentity = this.identity(root)
  }
  private identity(path: string) {
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new LocalDataError(409, '工作文件夹已变化，请重新打开应用。')
    return { device: stat.dev, inode: stat.ino, canonical: realpathSync(path) }
  }
  private checkIdentity(path: string, expected: { device: number; inode: number; canonical: string }) {
    const actual = this.identity(path)
    if (actual.device !== expected.device || actual.inode !== expected.inode || actual.canonical !== expected.canonical) throw new LocalDataError(409, '工作文件夹已被替换，请重新打开应用。')
  }
  private area(resource: string) {
    const selected = this.resourceRoot?.(resource)
    if (selected) return selected
    this.checkIdentity(this.root, this.rootIdentity)
    const area = join(this.root, createHash('sha256').update(resource).digest('hex'))
    const known = this.areas.get(area)
    if (known) this.checkIdentity(area, known)
    else {
      // A running native sandbox has an explicit workspace ACL. Reapplying a
      // private DACL here would revoke it during source validation and file reads.
      privateDirectory(area)
      this.areas.set(area, this.identity(area))
    }
    return area
  }
  /** Main-process execution capability; never return this path through a renderer endpoint. */
  executionRoot(resource: string) { return this.area(resource) }
  private path(resource: string | ProjectRoot, path: string, rootAllowed = true) {
    if ((!rootAllowed && !path) || path.length > 2048 || isAbsolute(path) || path.includes('\\') || path.includes('\0') || path.split('/').some(part => part === '.' || part === '..' || (!part && path !== ''))) throw new LocalDataError(403, '文件路径无效。')
    const root = resource instanceof ProjectRoot ? resource.directory : this.area(resource)
    let target = root
    for (const part of path ? path.split('/') : []) {
      target = join(target, part)
      try {
        const stat = lstatSync(target)
        if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) throw new LocalDataError(403, '不允许访问链接或特殊文件。')
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    return target
  }
  list(resource: string | ProjectRoot, path = ''): LocalFile[] {
    const directory = this.path(resource, path)
    const result: LocalFile[] = []
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const child = path ? `${path}/${entry.name}` : entry.name
      try {
        const stat = lstatSync(this.path(resource, child))
        result.push({ path: child, name: entry.name, is_dir: stat.isDirectory(), size: stat.isDirectory() ? 0 : stat.size, mtime: Math.floor(stat.mtimeMs / 1000) })
      } catch (error) { if (!(error instanceof LocalDataError)) throw error }
      if (result.length > 5000) throw new LocalDataError(413, '目录条目过多。')
    }
    return result.sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name))
  }
  /** The caller has verified the selected project and its directory identity. */
  browseProject(directory: string, operation: FileBrowseOperation, path: string, remote: boolean) {
    // Remote replies carry base64 in an 11 MiB JSON envelope.
    return this.browse(new ProjectRoot(directory), operation, path, remote ? 8 * 1024 * 1024 : DEVICE_FILE_LIMIT)
  }
  browse(resource: string | ProjectRoot, operation: FileBrowseOperation, path: string, limit = DEVICE_FILE_LIMIT): DeviceFileResult {
    if (operation === 'directory') return { kind: 'directory', entries: this.list(resource, path).filter(entry => validDeviceFilePath(entry.path)) }
    if (operation === 'read') {
      const bytes = this.read(resource, path)
      let content: string
      try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
      catch { throw new LocalDataError(422, '请下载此文件后打开。') }
      if (content.includes('\0')) throw new LocalDataError(422, '请下载此文件后打开。')
      return { kind: 'read', content, size: bytes.length }
    }
    const file = this.download(resource, path, limit)
    if (file.bytes.length > limit) throw new LocalDataError(413, '文件过大。')
    return { kind: 'download', filename: file.filename, base64: Buffer.from(file.bytes).toString('base64') }
  }
  tree(resource: string) {
    const files: LocalFile[] = [], stack = ['']
    let visited = 0
    while (stack.length) {
      const path = stack.pop()!
      if (++visited > 5000 || path.split('/').length > 64) throw new LocalDataError(413, '目录层级或条目过多。')
      for (const file of this.list(resource, path)) {
        if (file.is_dir) stack.push(file.path)
        else files.push(file)
        if (files.length > 5000) throw new LocalDataError(413, '文件条目过多。')
      }
    }
    return files
  }
  mkdir(resource: string, path: string) { mkdirSync(this.path(resource, path, false), { recursive: true, mode: 0o700 }) }
  read(resource: string | ProjectRoot, path: string, maximum = 256 * 1024) {
    const fd = openSync(this.path(resource, path, false), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1) throw new LocalDataError(403, '不允许读取链接或特殊文件。')
      if (stat.size > maximum) throw new LocalDataError(413, '文件过大，无法在此打开。')
      const bytes=readFileSync(fd),after=fstatSync(fd)
      const current = lstatSync(this.path(resource, path, false))
      if (current.dev !== after.dev || current.ino !== after.ino || after.nlink !== 1) throw new LocalDataError(409, '文件路径已变化，请刷新后重试。')
      if(stat.mtimeMs!==after.mtimeMs||stat.ctimeMs!==after.ctimeMs||bytes.length!==after.size)throw new LocalDataError(409,'文件正在变化，请稍后重试。')
      return bytes
    } finally { closeSync(fd) }
  }
  write(resource: string, path: string, bytes: Uint8Array) {
    if (bytes.byteLength > 20 * 1024 * 1024) throw new LocalDataError(413, '文件不能超过 20 MB。')
    const target = this.path(resource, path, false)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    this.path(resource, path, false)
    const temp = join(dirname(target), `.${randomUUID()}.tmp`)
    const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
    try {
      writeFileSync(fd, bytes); fsyncSync(fd)
      renameSync(temp, target)
      if (process.platform !== 'win32') {
        const directory = openSync(dirname(target), constants.O_RDONLY)
        try { fsyncSync(directory) } finally { closeSync(directory) }
      }
    } finally { closeSync(fd); rmSync(temp, { force: true }) }
  }
  /** Upload to an existing directory without replacing an existing entry. */
  uploadNew(resource: string, path: string, bytes: Uint8Array) {
    if (bytes.byteLength > 20 * 1024 * 1024) throw new LocalDataError(413, '文件不能超过 20 MB。')
    const target = this.path(resource, path, false)
    let fd: number
    try { fd = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new LocalDataError(409, '同名文件或文件夹已存在。'); throw error }
    const created = fstatSync(fd)
    try {
      writeFileSync(fd, bytes); fsyncSync(fd)
      const actual = lstatSync(this.path(resource, path, false))
      if (actual.dev !== created.dev || actual.ino !== created.ino || actual.nlink !== 1) throw new LocalDataError(409, '文件路径已变化，请刷新核对。')
    } catch (error) {
      // Remove only this request's partial file, never a replacement from elsewhere.
      try { const actual = lstatSync(this.path(resource, path, false)); if (actual.dev === created.dev && actual.ino === created.ino) rmSync(target) } catch {}
      throw error
    } finally { closeSync(fd) }
  }
  download(resource: string | ProjectRoot, path: string, maximum = 20 * 1024 * 1024) {
    const target = this.path(resource, path, false), filename = basename(target)
    if (!lstatSync(target).isDirectory()) return { bytes: this.read(resource, path, maximum), filename }
    const files: Record<string, Uint8Array> = Object.create(null)
    let count = 0, size = 0
    const visit = (directory: string, prefix: string, depth: number) => {
      if (depth > 64) throw new LocalDataError(413, '文件夹层级过深，请分批下载。')
      files[prefix + '/'] = new Uint8Array()
      for (const entry of this.list(resource, directory)) {
        if (++count > 2000) throw new LocalDataError(413, '文件夹条目过多，请分批下载。')
        const key = prefix + '/' + entry.name
        if (entry.is_dir) visit(entry.path, key, depth + 1)
        else {
          const bytes = this.read(resource, entry.path, maximum - size)
          size += bytes.length; files[key] = bytes
        }
      }
    }
    visit(path, filename, 0)
    return { bytes: zipSync(files, { level: 1 }), filename: filename + '.zip' }
  }
  create(resource: string, path: string, content: string) {
    const bytes = Buffer.from(content, 'utf8')
    if (bytes.length > 256 * 1024) throw new LocalDataError(413, '文件内容不能超过 256 KB。')
    if (path.split('/').some(part => !part || part.startsWith('.'))) throw new LocalDataError(422, '文件名称无效。')
    const target = this.path(resource, path, false)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    try { writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 }) }
    catch(error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new LocalDataError(409, '同名文件或文件夹已存在。'); throw error }
  }
  updateText(resource: string, path: string, content: string, expected: string) {
    if (Buffer.byteLength(content) > 256 * 1024 || Buffer.byteLength(expected) > 256 * 1024) throw new LocalDataError(413, '文件内容不能超过 256 KB。')
    if (!this.read(resource, path).equals(Buffer.from(expected))) throw new LocalDataError(409, '文件已被修改，请刷新后重新编辑。')
    this.write(resource, path, Buffer.from(content))
  }
  move(resource: string, from: string, to: string) {
    const source = this.path(resource, from, false), target = this.path(resource, to, false)
    if (target === source || target.startsWith(`${source}/`)) throw new LocalDataError(422, '目标路径无效。')
    if (existsSync(target)) throw new LocalDataError(409, '目标文件已存在。')
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    renameSync(source, target)
  }
  remove(resource: string, path: string) { rmSync(this.path(resource, path, false), { recursive: true }) }
}

export function localDownloadHeaders(path: string) {
  const filename = basename(path)
  const mime: Record<string, string> = { '.zip': 'application/zip', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp' }
  return { 'Content-Type': mime[extname(path).toLowerCase()] || 'application/octet-stream', 'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(filename)}`, 'Cache-Control': 'no-store' }
}
