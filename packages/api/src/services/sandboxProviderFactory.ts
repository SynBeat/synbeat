import { runGrantPublicKeyPem } from '@synbeat/security'
import { readRuntimeSecurityConfig } from '../config.js'
import { DockerGvisorSandboxProvider } from '../worker/dockerGvisorSandboxProvider.js'
import { SandboxExecutionManager } from './sandboxExecutionManager.js'
import { SandboxOrchestratorService } from './sandboxOrchestratorService.js'

const toolManagers = new Set<SandboxOrchestratorService>()
export function registerToolSandboxManager(manager: SandboxOrchestratorService) { toolManagers.add(manager) }
export async function closeToolSandboxManagers() {
  const managers = [...toolManagers]; toolManagers.clear()
  await Promise.all(managers.map(manager => manager.closeTools()))
}
let executionManager: SandboxExecutionManager | undefined

/** Publication can reclaim idle shared writers without creating a manager. */
export async function releaseIdleSandboxWriters(organizationId: string, workspaceId: string, exceptSession?: string): Promise<void> {
  await Promise.all([...toolManagers].map(manager => manager.releaseIdleToolWriters(organizationId, workspaceId, exceptSession)))
  await executionManager?.releaseIdleWorkspaceWriters(organizationId, workspaceId)
}

/** One owner per Hub process: sessions can reuse their attested environment. */
export function getSandboxExecutionManager(): SandboxExecutionManager {
  return executionManager ??= new SandboxExecutionManager(new SandboxOrchestratorService(createConfiguredSandboxProvider()), {
    reuse: process.env.SYNBEAT_SANDBOX_REUSE !== 'false',
    idleMs: positiveInteger(process.env.SYNBEAT_SANDBOX_IDLE_SECONDS, 600) * 1000,
    maxEnvironments: positiveInteger(process.env.SYNBEAT_SANDBOX_MAX_ENVIRONMENTS, 32),
  })
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

/** Build the configured production sandbox provider for both runs and boot recovery. */
export function createConfiguredSandboxProvider() {
  const runtimeSecurity = readRuntimeSecurityConfig()
  return new DockerGvisorSandboxProvider({
    runtime: runtimeSecurity.gvisorRuntime,
    modelNetwork: runtimeSecurity.sandboxModelNetwork,
    gatewayContainer: runtimeSecurity.sandboxGatewayContainer,
    gatewayAlias: new URL(runtimeSecurity.modelGatewayUrl).hostname,
    gatewayCaCert: runtimeSecurity.modelGatewayCaCert,
    workspaceQuotaCommand: runtimeSecurity.sandboxWorkspaceQuotaCommand,
    runGrantPublicKey: runGrantPublicKeyPem(),
  })
}
