/** A directory belongs to a Workspace resource, authorized through a chat entry. */
export interface WorkspaceDirectoryContext { kind: 'room' | 'agent'; id: string }
export interface WorkspaceDirectoryRequest { context: WorkspaceDirectoryContext; workspaceId: string }
export interface LocalWorkspaceDirectory {
  context: WorkspaceDirectoryContext
  workspaceId: string
  runtimeHostId: string
  mountId: string
  mode: 'managed' | 'existing'
  access: 'read' | 'write'
  /** Omitted by older hosts; does not imply execution readiness. */
  directoryStatus?: 'available' | 'missing' | 'changed' | 'unavailable'
  executionReady: false
}
/** Compatibility projection for the original group-only interface. */
export interface RoomLocalWorkspace extends Omit<LocalWorkspaceDirectory, 'context'> { roomId: string }
/** Injected only by a trusted desktop preload/host, never discovered over public HTTP. */
export interface DesktopWorkspaceBridge {
  version: 1
  platform: 'darwin' | 'win32'
  executionReady: false
  bindRoomDirectory(request: { roomId: string; workspaceId: string; mode: 'managed' | 'existing'; access?: 'read' | 'write' }): Promise<RoomLocalWorkspace | null>
  getRoomDirectory(roomId: string): Promise<RoomLocalWorkspace | null>
  revokeRoomDirectory(roomId: string): Promise<void>
  bindDirectory?(request: WorkspaceDirectoryRequest & { mode: 'managed' | 'existing'; access?: 'read' | 'write' }): Promise<LocalWorkspaceDirectory | null>
  getDirectory?(request: WorkspaceDirectoryRequest): Promise<LocalWorkspaceDirectory | null>
  revokeDirectory?(request: WorkspaceDirectoryRequest): Promise<void>
}
