import type { Readable, Writable } from 'node:stream'
import type { LocalWorkspaceAuthority, LocalWorkspaceOwner } from '@synbeat/local-workspace'

export interface NativeSandboxProcess {
  resourceRoot?: string
  stdin: Writable
  stdout: Readable
  stderr: Readable
  wait: Promise<{ exitCode: number; signal: string | null; reason?: 'cancelled' | 'timeout' }>
  stop(): Promise<void>
  runCommand?(command: string, cwd: string, timeoutMs: number, signal: AbortSignal): Promise<string>
}
export interface NativeSandboxOptions {
  authority: LocalWorkspaceAuthority
  stateRoot: string
  runtimeReadRoots: string[]
  protectedRoots: string[]
  runGrantPublicKey?: string
  hostExecutable?: string
  /** Device-owner opt-in, verified by trusted desktop code; directory grants alone do not authorize native execution. */
  authorizeWindowsExecution?(): void
}
export interface NativeSandboxRequest {
  bindingId: string
  owner: LocalWorkspaceOwner
  executable: string
  args: string[]
  workingDirectory?: string
  access: 'read' | 'write'
  timeoutMs: number
  internalListener?: boolean
  nativeEngines?: { opencodeBin?: string; hermesPython?: string }
  runRoot?: string
  leasePath?: string
  readOnlyRoots?: string[]
  modelChannel?: { socket: string; preload: string; capability?: string }
  skills?: Array<{ id: string; version: string; sha256: string; path: string }>
}
export interface NativeSandbox {
  launch(request: NativeSandboxRequest, signal?: AbortSignal): Promise<NativeSandboxProcess>
}

export async function createNativeSandbox(options: NativeSandboxOptions): Promise<NativeSandbox> {
  if (process.platform === 'darwin') {
    const { MacSandbox } = await import('./macSandbox.js')
    return new MacSandbox(options)
  }
  if (process.platform === 'win32') {
    const { WindowsExecution } = await import('./windowsExecution.js')
    return new WindowsExecution(options)
  }
  throw new Error('Native execution is supported only on macOS and Windows; no unrestricted fallback.')
}
