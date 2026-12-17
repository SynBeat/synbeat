import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertPrivateStorage, ensurePrivateDirectory } from './privateStorage.js'
import { matchesDirectoryContext, type DirectoryAssociation, type LocalWorkspaceBinding, type LocalWorkspaceOwner } from './workspaceAuthority.js'

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const identityKeys = ['deviceId', 'organizationId', 'userId', 'workspaceId'] as const

/** Local descriptors only. No secrets, Hub credentials, or data in the user's project folder.
 * One atomic file per binding avoids whole-catalog lost updates. A single trusted
 * desktop host owns the store; multi-process writers are deliberately unsupported.
 */
export class WorkspaceBindingStore {
  constructor(private readonly root: string) {
    if (!isAbsolute(root)) throw new Error('Directory binding storage must be absolute.')
  }
  private ensureRoot(): void {
    ensurePrivateDirectory(this.root)
    this.privateEntry(this.root, true)
  }
  private privateEntry(path: string, directory = false): void {
    assertPrivateStorage(path)
    const info = lstatSync(path)
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)
      ) {
      throw new Error('Directory binding storage is not private.')
    }
  }
  private path(id: string): string {
    if (!uuid.test(id)) throw new Error('Invalid directory binding identity.')
    return join(this.root, `${id}.json`)
  }
  private flushDirectory(): void {
    if(process.platform==='win32')return // Windows cannot fsync directories through Node.
    const fd = openSync(this.root, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
  save(binding: LocalWorkspaceBinding): void {
    this.ensureRoot()
    const target = this.path(binding.id)
    if (existsSync(target)) throw new Error('Directory consent already exists.')
    const temporary = join(this.root, `${randomUUID()}.tmp`)
    let fd: number | undefined
    try {
      fd = openSync(temporary, 'wx', 0o600)
      writeFileSync(fd, JSON.stringify({ version: binding.context ? 2 : 1, binding }), 'utf8')
      fsyncSync(fd)
      closeSync(fd); fd = undefined
      renameSync(temporary, target)
      this.flushDirectory()
    } finally {
      if (fd !== undefined) closeSync(fd)
      if (existsSync(temporary)) unlinkSync(temporary)
    }
  }
  remove(id: string): void {
    this.ensureRoot()
    const path = this.path(id)
    if (existsSync(path)) { this.privateEntry(path); unlinkSync(path); this.flushDirectory() }
  }
  find(owner: LocalWorkspaceOwner, association: DirectoryAssociation): LocalWorkspaceBinding | null {
    if (!existsSync(this.root)) return null
    this.privateEntry(this.root, true)
    const matches: LocalWorkspaceBinding[] = []
    const names = readdirSync(this.root).filter(name => name.endsWith('.json'))
    if (names.length > 10_000) throw new Error('Directory binding catalog is too large.')
    for (const name of names) {
      const id = name.slice(0, -5)
      const path = this.path(id)
      this.privateEntry(path)
      if (lstatSync(path).size > 16_384) throw new Error('Invalid saved directory consent.')
      const saved = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown; binding?: LocalWorkspaceBinding }
      const value = saved.binding
      if ((saved.version !== 1 && saved.version !== 2) || !value || value.id !== id || !isAbsolute(value.path)
        || !['managed', 'existing'].includes(value.mode) || !['read', 'write'].includes(value.access)
        || !Number.isSafeInteger(value.device) || !Number.isSafeInteger(value.inode)
        || identityKeys.some(key => typeof value[key] !== 'string' || !value[key])
        || (value.roomId !== undefined && (typeof value.roomId !== 'string' || !value.roomId))
        || (saved.version === 1 && value.context !== undefined)
        || (saved.version === 2 && (!value.context || value.context.kind !== 'agent' || typeof value.context.id !== 'string' || !value.context.id || value.context.id.length > 128 || value.roomId !== undefined))) {
        throw new Error('Invalid saved directory consent.')
      }
      if (matchesDirectoryContext(value, association) && identityKeys.every(key => value[key] === owner[key])) matches.push(value)
    }
    if (matches.length > 1) throw new Error('Multiple saved directory bindings require reconciliation.')
    return matches[0] ? { ...matches[0] } : null
  }
}
