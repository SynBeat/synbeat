import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { verifySignedRunGrant } from '@synbeat/security'
import type { ExecutorAgentConfig, SignedRunGrant } from '@synbeat/types'
import type { LocalWorkspaceOwner } from '@synbeat/local-workspace/workspaceAuthority'
import { MacSandbox } from '@synbeat/local-runtime'
import { LocalDirectoryRuntime } from '@synbeat/local-workspace/directoryRuntime'

const exec = promisify(execFile)
/** Native chooser belongs to the desktop host. No server-supplied path or AppleScript is accepted. */
export async function chooseMacWorkspaceDirectory(): Promise<string | null> {
  if (process.platform !== 'darwin') throw new Error('Native folder selection requires macOS.')
  try {
    const result = await exec('/usr/bin/osascript', ['-e', 'POSIX path of (choose folder with prompt "请选择允许智能体使用的工作文件夹")'], { maxBuffer: 64 * 1024, timeout: 300_000 })
    return result.stdout.trimEnd()
  } catch (error) {
    if (/\(-128\)/.test(String((error as { stderr?: string }).stderr))) return null
    throw new Error('Unable to select a local workspace directory.')
  }
}
/** Private desktop-host facade, not a network API. The signed-in local identity is fixed per instance.
 * Offline execution prototype. Private saved directory consent is revalidated after sign-in.
 */
export class MacLocalRuntime extends LocalDirectoryRuntime {
  private readonly sandbox: MacSandbox
  private readonly usedRuns = new Set<string>()
  constructor(private readonly options: {
    identity: Omit<LocalWorkspaceOwner, 'workspaceId'>
    managedRoot: string
    stateRoot: string
    runtimeReadRoots: string[]
    protectedRoots: string[]
    executable: string
    executorEntrypoint: string
    runGrantPublicKey: string
    /** Tests/native UI integration only. Never install this callback from remote input. */
    pickDirectory?: () => Promise<string | null>
  }) {
    super({ identity: options.identity, managedRoot: options.managedRoot, stateRoot: options.stateRoot,
      protectedRoots: [...options.runtimeReadRoots, ...options.protectedRoots], pickDirectory: options.pickDirectory ?? chooseMacWorkspaceDirectory })
    if (process.env.NODE_ENV === 'production') throw new Error('Native Mac prototype is not qualified for production.')
    if (!options.runGrantPublicKey.trim()) throw new Error('Local runtime requires the Hub verification key.')
    this.sandbox = new MacSandbox({ authority: this.authority, stateRoot: options.stateRoot, runtimeReadRoots: options.runtimeReadRoots, protectedRoots: options.protectedRoots, runGrantPublicKey: options.runGrantPublicKey })
  }
  async launchExecutor(request: { bindingId: string; workspaceId: string; grant: SignedRunGrant; agent: ExecutorAgentConfig }) {
    const grant = request.grant.payload
    if (!verifySignedRunGrant(request.grant, { NODE_ENV: 'production', SYNBEAT_RUN_GRANT_PUBLIC_KEY: this.options.runGrantPublicKey })) throw new Error('Local runtime rejected an invalid or expired RunGrant.')
    if (grant.organizationId !== this.options.identity.organizationId || grant.workspaceId !== request.workspaceId || grant.workspace.mountPath !== '/workspace') throw new Error('RunGrant does not match the selected local workspace.')
    if (grant.network.mode !== 'offline' || grant.network.allowedDomains.length) throw new Error('Native prototype supports offline execution only; network access needs separate qualification.')
    if (!['read', 'write'].includes(grant.workspace.access) || (grant.permissionMode === 'read-only' && grant.workspace.access !== 'read')) throw new Error('RunGrant workspace permission is inconsistent.')
    if (grant.teamWorkspace || grant.skills.length || grant.mcps?.length) throw new Error('Native team/Skill/MCP projections need explicit local authorization.')
    const timeoutMs = Math.min(Date.parse(grant.expiresAt) - Date.now(), grant.limits.timeoutSeconds * 1000)
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('RunGrant has no valid execution time remaining.')
    const identity = `${grant.organizationId}:${grant.runId}`
    if (this.usedRuns.has(identity)) throw new Error('Local RunGrant was already consumed; request a fresh Run.')
    // Reserve before asynchronous launch so delivery retries cannot start another process.
    this.usedRuns.add(identity)
    const process = await this.sandbox.launch({ bindingId: request.bindingId, owner: this.owner(request.workspaceId), executable: this.options.executable, args: [this.options.executorEntrypoint], access: grant.workspace.access, timeoutMs })
    try {
      await new Promise<void>((resolve, reject) => process.stdin.write(JSON.stringify({ type: 'initialize', grant: request.grant, agent: request.agent }) + '\n', error => error ? reject(error) : resolve()))
    } catch (error) { await process.stop(); throw error }
    return process
  }
}
