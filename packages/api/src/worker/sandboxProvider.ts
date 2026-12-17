import type { ExecutorCommand, ExecutorEvent, SignedRunGrant } from '@synbeat/types'
import type { RemoteToolCall, RemoteToolResult } from '@synbeat/types'
import { verifySignedRunGrant } from '../security/runGrant.js'

/** Exact entrypoint baked into and attested for every approved runtime image. */
export const SANDBOX_EXECUTOR_ENTRYPOINT = ['node', '/app/packages/runtime-executor/dist/bin.js'] as const
export const SANDBOX_TOOL_WORKER = '/app/packages/runtime-executor/dist/cloud-tool-worker.js'

export class SandboxProviderTimeout extends Error {
  constructor() {super('Sandbox provider operation timed out.');this.name='SandboxProviderTimeout'}
}

/** Trusted provider proof: launch rejected before issuing any backend create.
 * Never use for a create timeout, a missing lookup result, or failed cleanup. */
export class SandboxPreflightFailed extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Sandbox preflight failed.', {cause})
    this.name = 'SandboxPreflightFailed'
  }
}

export interface SandboxLaunchSpec {
  grant: SignedRunGrant
  /** OCI image reference pinned by digest; mutable tags are rejected. */
  image: string
  /** Host-side path selected by the trusted Sandbox Manager. */
  workspaceSource: string
  /** Optional canonical Team Workspace authorized as a read-only /team mount. */
  teamWorkspaceSource?: string
  workInputSource?: {sha256:string;source:string}
  /** Host-side verified Skill packages, keyed by their grant digest. */
  skillSources: Array<{ id: string; version: string; sha256: string; source: string }>
}

export interface SandboxExit {
  exitCode: number
  signal?: string
  failureCode?: string
}

export interface SandboxHandle {
  backendRef: string
  wait(): Promise<SandboxExit>
  connect(): Promise<SandboxProtocolChannel>
  connectTools?(): Promise<SandboxToolChannel>
}
export interface SandboxToolChannel {
  authorize(grant: SignedRunGrant): Promise<void>
  renew?(grant: SignedRunGrant): Promise<void>
  deauthorize(): Promise<void>
  execute(call: RemoteToolCall, signal?: AbortSignal): Promise<RemoteToolResult>
  close(): Promise<void>
}

export interface SandboxToolRun {
  execute(call: RemoteToolCall, signal?: AbortSignal, dispatched?: () => void): Promise<RemoteToolResult>
  renew?(grant: SignedRunGrant): Promise<void>
  /** Drain and revoke this Run before retaining the environment. */
  release(): Promise<void>
  close(): Promise<void>
}

export interface SandboxProtocolChannel {
  readonly events: AsyncIterable<ExecutorEvent>
  send(command: ExecutorCommand): Promise<void>
  close(): Promise<void>
}

export interface SandboxProviderDescriptor {
  kind: string
  isolation: 'unavailable' | 'mock' | 'container' | 'userspace-kernel' | 'microvm'
  perRunNetwork: boolean
  postLaunchAttestation: boolean
  workspaceQuota: 'none' | 'external' | 'native'
}

/**
 * Backend-neutral boundary. A future Firecracker/Cloud Hypervisor provider can
 * implement this contract without leaking VM identifiers into the manager.
 */
export interface SandboxProvider {
  readonly kind: string
  describe(): SandboxProviderDescriptor
  /** Use instanceId as the backend idempotency key. Providers can publish each
   * resource before moving on, so recovery retains its identity if launch fails. */
  launch(instanceId: string, spec: SandboxLaunchSpec, onResource?: (backendRef:string,creationComplete:boolean)=>Promise<void>): Promise<SandboxHandle>
  /** Make newly uploaded room files accessible before the next tool run. */
  prepareTeamWorkspace?(spec: SandboxLaunchSpec): Promise<void>
  lookup(instanceId: string): Promise<string | null>
  /** Recovery may see only a partially created network. creationComplete means
   * destroying this reference also prevents any later start/create for this
   * same launch. A plain lookup or an absent reference is not such proof. */
  recoveryLookup?(instanceId:string,previousRef?:string|null):Promise<{backendRef:string|null;creationComplete:boolean}>
  /** Address-by-reference operations allow cleanup after manager restart. */
  cancel(backendRef: string): Promise<void>
  destroy(backendRef: string): Promise<void>
}

export function validateSandboxLaunchSpec(
  spec: SandboxLaunchSpec,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): void {
  if (!verifySignedRunGrant(spec.grant, env, now)) throw new Error('Run grant is invalid, tampered, or expired.')
  if (!/@sha256:[a-f0-9]{64}$/i.test(spec.image)) throw new Error('Sandbox image must be pinned by sha256 digest.')
  if (!spec.workspaceSource.trim()) throw new Error('Sandbox workspace source is required.')
  if(spec.grant.payload.workInputs?spec.workInputSource?.sha256!==spec.grant.payload.workInputs.sha256||!spec.workInputSource.source.trim():Boolean(spec.workInputSource))
    throw new Error('Sandbox work input projection does not match the RunGrant.')
  if (Boolean(spec.teamWorkspaceSource?.trim()) !== Boolean(spec.grant.payload.teamWorkspace)) {
    throw new Error('Sandbox Team Workspace projection does not match the RunGrant.')
  }
  if (spec.grant.payload.teamWorkspace && (
    !['read', 'write'].includes(spec.grant.payload.teamWorkspace.access)
    || spec.grant.payload.teamWorkspace.mountPath !== '/team'
  )) {
    throw new Error('Sandbox Team Workspace must be read-only at /team.')
  }

  const granted = new Map(spec.grant.payload.skills.map((skill) => [`${skill.id}\0${skill.version}`, skill.sha256]))
  if (granted.size !== spec.skillSources.length) throw new Error('Sandbox Skill projection does not match the RunGrant.')
  const sourcesByDigest=new Map<string,string>()
  for (const skill of spec.skillSources) {
    if (!skill.source.trim() || granted.get(`${skill.id}\0${skill.version}`) !== skill.sha256) {
      throw new Error(`Sandbox Skill projection is not authorized: ${skill.id}@${skill.version}`)
    }
    if(sourcesByDigest.has(skill.sha256)&&sourcesByDigest.get(skill.sha256)!==skill.source)throw new Error('One skill digest cannot select different host directories.')
    sourcesByDigest.set(skill.sha256,skill.source)
  }
}

/** Default provider deliberately fails closed; it never falls back to host execution. */
export class UnavailableSandboxProvider implements SandboxProvider {
  readonly kind = 'unavailable'
  describe(): SandboxProviderDescriptor {
    return { kind: this.kind, isolation: 'unavailable', perRunNetwork: false, postLaunchAttestation: false, workspaceQuota: 'none' }
  }

  async launch(_instanceId: string, _spec: SandboxLaunchSpec): Promise<SandboxHandle> {
    throw new Error('No sandbox provider is configured.')
  }

  async lookup(_instanceId: string): Promise<string | null> {
    return null
  }

  async cancel(_backendRef: string): Promise<void> {
    throw new Error('No sandbox provider is configured.')
  }

  async destroy(_backendRef: string): Promise<void> {
    throw new Error('No sandbox provider is configured.')
  }
}
