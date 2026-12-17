/**
 * @synbeat/harness — Runtime driver layer barrel
 */

export { PiAdapter } from './adapters/pi.js'
export { RemoteToolClient, RemoteToolError } from './remote-tool-client.js'
export type { RemoteToolTransport, RemoteToolExecutor, RemoteToolInvocation } from './remote-tool-client.js'
export { PiIsolatedDriver, createCloudPiWorkerReserve } from './drivers/pi-isolated.js'
export type { PiWorkerReserve } from './drivers/pi-worker-reserve.js'
export type { PiIsolatedDriverOptions } from './drivers/pi-isolated.js'
export { RuntimeGateway, createRuntimeGateway } from './gateway.js'
export { DshAcpDriver, createDshAcpClient, dshAcpWorkerKey, dshSandboxMode, scrubParentEnvironment } from './drivers/dsh-acp.js'
export { createDshRemoteDriver } from './drivers/dsh-remote.js'
export type { DshAcpClient, DshAcpClientFactory, DshAcpClientFactoryOptions } from './drivers/dsh-acp.js'
export { dshDeepSeekMessagesBaseUrl, dshCatalogSkillRoot, installedDshBin, normalizeDshProvider } from './drivers/dsh-util.js'
export { RuntimeDriverRegistry, createBuiltinRuntimeRegistry, PROVIDER_CATALOG } from './registry.js'
export type { RuntimeDriverRegistration } from './registry.js'
export { collectRuntimeEvents, featureMatrixShape, terminalRuntimeEvents, unsupportedFeatureClaims } from './conformance/runtime-driver-conformance.js'
export { resolveDshRuntimeConfig } from './runtime-config.js'
export type { DshRuntimeConfig } from './runtime-config.js'

// Event Mappers
export { BaseEventMapper, PiEventMapper } from './event-mappers/index.js'

// Approval Service
export { approvalActionDigest, InMemoryApprovalService, getApprovalService, setApprovalService } from './approval-service.js'

// Relay Dispatcher
export { getRelayDispatcher, setRelayDispatcher } from './relay-dispatcher.js'

// Session Store
export { SessionStore, getSessionStore, setSessionStore } from './session-store.js'

export { OpenCodeAcpDriver, OPENCODE_VERSION, opencodeWorkerKey, opencodeLaunchOptions, opencodePermissions } from './drivers/opencode-acp.js'
export { createOpenCodeRemoteDriver, hubOpenCodeExecutable } from './drivers/opencode-remote.js'
export { createAcpClient } from './drivers/acp-client.js'
export type { AcpClient, AcpClientFactory, AcpClientFactoryOptions } from './drivers/acp-client.js'

export { HermesAcpDriver, HERMES_VERSION, hermesWorkerKey, hermesLaunchOptions, hermesConfiguration } from './drivers/hermes-acp.js'
export { createHermesRemoteDriver, hubHermesPython } from './drivers/hermes-remote.js'

export { HermesInstallationError } from './drivers/hermes-installation.js'
