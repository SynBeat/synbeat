import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { LocalWorkspaceAuthority, type DirectoryAssociation, type LocalWorkspaceOwner } from './workspaceAuthority.js'
import { WorkspaceBindingStore } from './workspaceBindingStore.js'

/** Directory consent works independently of model credentials and execution qualification. */
export class LocalDirectoryRuntime {
  protected readonly authority: LocalWorkspaceAuthority
  constructor(private readonly directories: {
    identity: Omit<LocalWorkspaceOwner, 'workspaceId'>
    managedRoot: string
    stateRoot: string
    protectedRoots: string[]
    pickDirectory: () => Promise<string | null>
  }) {
    this.authority = new LocalWorkspaceAuthority({ managedRoot: directories.managedRoot,
      protectedRoots: [directories.stateRoot, ...directories.protectedRoots],
      store: new WorkspaceBindingStore(join(directories.stateRoot, 'directory-bindings')) })
  }
  protected owner(workspaceId: string): LocalWorkspaceOwner { return { ...this.directories.identity, workspaceId } }
  async selectWorkspace(workspaceId: string, mode: 'managed' | 'existing', access: 'read' | 'write' = 'write', association?: DirectoryAssociation) {
    await mkdir(this.directories.stateRoot, { recursive: true, mode: 0o700 })
    if (association && this.authority.restore(this.owner(workspaceId), association)) throw new Error('Revoke the saved directory binding before selecting another directory.')
    if (mode === 'managed') return this.authority.bind(this.owner(workspaceId), { mode }, access, association)
    if (mode !== 'existing') throw new Error('Unknown workspace selection mode.')
    const path = await this.directories.pickDirectory()
    return path === null ? null : this.authority.bind(this.owner(workspaceId), { mode, path }, access, association)
  }
  restoreWorkspace(context: DirectoryAssociation, workspaceId: string) { return this.authority.restore(this.owner(workspaceId), context) }
  restoreRoomWorkspace(roomId: string, workspaceId: string) { return this.authority.restore(this.owner(workspaceId), roomId) }
  workspaceStatus(workspaceId: string, bindingId: string) { return this.authority.status(bindingId, this.owner(workspaceId)) }
  suspendWorkspace(workspaceId: string, bindingId: string): void { this.authority.suspend(bindingId, this.owner(workspaceId)) }
  revokeWorkspace(workspaceId: string, bindingId: string): void { this.authority.revoke(bindingId, this.owner(workspaceId)) }
}
