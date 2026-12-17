import type { RemoteToolCall, RemoteToolScope } from './remoteTools.js'
import type { PrivateLoopPermissionMode } from './privateExecutionControl.js'

/** Cloud Run authority is pinned before any tool dispatch; it contains no device paths or credentials. */
export interface RemoteToolRun {
  version: 1
  scope: RemoteToolScope
  deadlineAt: number
  readOnly: boolean
  permissionMode?: Exclude<PrivateLoopPermissionMode, 'request'>
  /** Explicit device-owner opt-in to refresh root AGENTS.md before each turn. */
  projectMemory?: boolean
}
export interface RemoteToolDelivery {
  run: RemoteToolRun
  leaseUntil: number
  stopped: boolean
  /** Only a fully completed Run may release its drained environment to idle. */
  completed?: true
  call?: RemoteToolCall
  cancel?: boolean
}
export interface RemoteToolPoll {
  version: 1
  active: string[]
  busyAgents: string[]
  /** Device-side authority was retired; Hub must stop these Runs too. */
  stopped?: string[]
}
export interface RemoteToolBindingView {
  available: boolean
  binding: null | { enabled: boolean; nodeId: string; consentId: string; workspaceRef: string; workspaceName: string; readOnly: boolean; online: boolean; deviceName: string; projectMemory?: boolean }
}
