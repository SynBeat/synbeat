import type { WorkspaceDirectoryContext } from '@synbeat/types'
import { access, lstat, mkdir, realpath, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { WorkspaceBindingStore } from './workspaceBindingStore.js'

export type DirectoryStatus = 'available' | 'missing' | 'changed' | 'unavailable'

export interface LocalWorkspaceOwner {
  deviceId: string
  organizationId: string
  userId: string
  workspaceId: string
}
export interface LocalWorkspaceBinding extends LocalWorkspaceOwner {
  id: string
  path: string
  mode: 'managed' | 'existing'
  access: 'read' | 'write'
  device: number
  inode: number
  /** Logical room association; never a directory supplied by the Hub. */
  roomId?: string
  context?: WorkspaceDirectoryContext
}
export type DirectoryAssociation = string | WorkspaceDirectoryContext
export function matchesDirectoryContext(binding: LocalWorkspaceBinding, association: DirectoryAssociation): boolean {
  const context = typeof association === 'string' ? { kind: 'room', id: association } : association
  return context.kind === 'room' ? binding.roomId === context.id && !binding.context : binding.context?.kind === 'agent' && binding.context.id === context.id && !binding.roomId
}
const ownerKeys = ['deviceId', 'organizationId', 'userId', 'workspaceId'] as const
const sameOwner = (binding: LocalWorkspaceBinding, owner: LocalWorkspaceOwner) => ownerKeys.every(key => typeof owner[key] === 'string' && owner[key].length > 0 && binding[key] === owner[key])
const contains = (parent: string, child: string) => { const part = relative(parent, child); return !part || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)) }
/** Local user-consent boundary. Only the trusted desktop host may call bind/revoke.
 * Not a Hub endpoint: membership in a room does not authorize a host path.
 * Optional private storage retains consent descriptors; restoring still checks owner and directory identity.
 */
export class LocalWorkspaceAuthority {
  private readonly revocations = new Map<string, Set<() => void>>()
  private readonly bindings = new Map<string, LocalWorkspaceBinding>()
  private readonly revoked = new Set<string>()
  constructor(private readonly options: { managedRoot: string; protectedRoots: string[]; store?: WorkspaceBindingStore }) {}
  async bind(owner: LocalWorkspaceOwner, selection: { mode: 'managed' } | { mode: 'existing'; path: string }, access: 'read' | 'write' = 'write', association?: DirectoryAssociation): Promise<LocalWorkspaceBinding> {
    for (const key of ownerKeys) if (typeof owner[key] !== 'string' || !owner[key].trim()) throw new Error('Local workspace requires device, organization, user and workspace identities.')
    if (!['read', 'write'].includes(access)) throw new Error('Invalid local workspace access.')
    if (association !== undefined) {
      const context = typeof association === 'string' ? { kind: 'room', id: association } : association
      if (!context || !['room', 'agent'].includes(context.kind) || typeof context.id !== 'string' || !context.id || context.id.length > 128) throw new Error('Invalid directory context.')
    }
    let path: string
    if (selection.mode === 'managed') {
      if (!isAbsolute(this.options.managedRoot)) throw new Error('Managed root must be absolute.')
      await mkdir(this.options.managedRoot, { recursive: true, mode: 0o700 })
      const root = await realpath(this.options.managedRoot)
      path = join(root, randomUUID())
      await mkdir(path, { mode: 0o700 })
    } else if (selection.mode === 'existing' && isAbsolute(selection.path)) {
      if ((await lstat(selection.path)).isSymbolicLink()) throw new Error('Choose the real workspace directory, not a symlink.')
      path = await realpath(selection.path)
    } else throw new Error('Choose an absolute existing directory or automatic creation.')
    const info = await stat(path)
    if (!info.isDirectory()) throw new Error('Local workspace must be a directory.')
    for (const protectedRoot of this.options.protectedRoots) {
      const root = await realpath(protectedRoot)
      if (contains(path, root) || contains(root, path)) throw new Error('Workspace overlaps protected local runtime data.')
    }
    const binding: LocalWorkspaceBinding = { ...owner, id: randomUUID(), path, mode: selection.mode, access, device: info.dev, inode: info.ino, ...(association ? typeof association === 'string' ? { roomId: association } : association.kind === 'room' ? { roomId: association.id } : { context: { ...association } } : {}) }
    // Standalone probes stay ephemeral; explicit chat consent is persistent.
    if (association) this.options.store?.save(binding)
    this.bindings.set(binding.id, binding)
    return { ...binding }
  }
  async resolve(id: string, owner: LocalWorkspaceOwner, requestedAccess: 'read' | 'write'): Promise<LocalWorkspaceBinding> {
    if (!['read', 'write'].includes(requestedAccess)) throw new Error('Invalid requested access.')
    const binding = this.bindings.get(id)
    if (!binding || !sameOwner(binding, owner)) throw new Error('This device/user has not authorized the workspace binding.')
    if (requestedAccess === 'write' && binding.access !== 'write') throw new Error('Local workspace is read-only.')
    if (await this.status(id, owner) !== 'available' || this.bindings.get(id) !== binding) throw new Error('Local workspace identity changed or is unavailable; select it again.')
    return { ...binding }
  }
  restore(owner: LocalWorkspaceOwner, association: DirectoryAssociation): LocalWorkspaceBinding | null {
    const binding = this.options.store?.find(owner, association)
      ?? [...this.bindings.values()].find(value => matchesDirectoryContext(value, association) && sameOwner(value, owner))
    if (!binding) return null
    if (this.revoked.has(binding.id)) throw new Error('Saved directory revocation requires cleanup before restore.')
    this.bindings.set(binding.id, { ...binding })
    return { ...binding }
  }
  async status(id: string, owner: LocalWorkspaceOwner): Promise<DirectoryStatus> {
    const binding = this.bindings.get(id)
    if (!binding || !sameOwner(binding, owner)) throw new Error('Workspace binding owner mismatch.')
    let status: DirectoryStatus
    try {
      const info = await lstat(binding.path)
      status = !info.isDirectory() || info.isSymbolicLink() || await realpath(binding.path) !== binding.path || info.dev !== binding.device || info.ino !== binding.inode ? 'changed' : 'available'
      if (status === 'available') {
        await access(binding.path, constants.R_OK | constants.X_OK | (binding.access === 'write' ? constants.W_OK : 0))
        for (const protectedRoot of this.options.protectedRoots) {
          const root = await realpath(protectedRoot)
          if (contains(binding.path, root) || contains(root, binding.path)) { status = 'changed'; break }
        }
      }
    } catch (error) { status = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable' }
    if (status !== 'available') this.notifyRevoked(id)
    return status
  }
  /** Stop active use without deleting the saved association (window close/sign-out). */
  suspend(id: string, owner: LocalWorkspaceOwner): void {
    const binding = this.bindings.get(id)
    if (!binding || !sameOwner(binding, owner)) throw new Error('Workspace binding owner mismatch.')
    this.bindings.delete(id)
    this.notifyRevoked(id)
  }
  onRevoked(id: string, owner: LocalWorkspaceOwner, callback: () => void): () => void {
    const binding = this.bindings.get(id)
    if (!binding || !sameOwner(binding, owner)) throw new Error('Workspace binding owner mismatch.')
    const callbacks = this.revocations.get(id) ?? new Set<() => void>()
    callbacks.add(callback); this.revocations.set(id, callbacks)
    return () => { callbacks.delete(callback); if (!callbacks.size) this.revocations.delete(id) }
  }
  revoke(id: string, owner: LocalWorkspaceOwner): void {
    const binding = this.bindings.get(id)
    if (!binding || !sameOwner(binding, owner)) throw new Error('Workspace binding owner mismatch.')
    // Even if storage cleanup fails, live execution must stop immediately.
    this.revoked.add(id)
    try { if (binding.roomId || binding.context) this.options.store?.remove(id) }
    finally { this.bindings.delete(id); this.notifyRevoked(id) }
  }
  private notifyRevoked(id: string): void {
    const callbacks = this.revocations.get(id)
    this.revocations.delete(id)
    const errors: unknown[] = []
    for (const callback of callbacks ?? []) { try { callback() } catch (error) { errors.push(error) } }
    if (errors.length) throw new AggregateError(errors, 'Local workspace execution cleanup requires attention.')
  }
}
