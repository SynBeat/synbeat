import type {
  FeatureDeclaration,
  HarnessCapabilities,
  ProviderCatalogItem,
  RuntimeDriver,
  RuntimeDriverDescriptor,
} from '@synbeat/types'

export interface RuntimeDriverRegistration {
  descriptor: RuntimeDriverDescriptor
  features: Record<string, FeatureDeclaration>
  capabilities?: HarnessCapabilities
  createDriver: () => Promise<RuntimeDriver>
}

export { BUILTIN_RUNTIME_CATALOG as PROVIDER_CATALOG } from '@synbeat/types'
import { BUILTIN_RUNTIME_CATALOG as PROVIDER_CATALOG } from '@synbeat/types'
import { DSH_ACP_FEATURES } from './drivers/dsh-features.js'
import { HERMES_FEATURES, HERMES_VERSION } from './drivers/hermes-features.js'
import { OPENCODE_FEATURES, OPENCODE_VERSION } from './drivers/opencode-features.js'

/** Declarative, framework-neutral registry consumed by the runtime gateway. */
export class RuntimeDriverRegistry {
  private readonly registrations = new Map<string, RuntimeDriverRegistration>()

  register(registration: RuntimeDriverRegistration): this {
    const kind = registration.descriptor.kind
    if (!kind || registration.descriptor.id !== kind) throw new Error('Runtime driver descriptor id and kind must match')
    if (this.registrations.has(kind)) throw new Error(`Runtime driver is already registered: ${kind}`)
    this.registrations.set(kind, registration)
    return this
  }

  get(kind: string): RuntimeDriverRegistration | undefined { return this.registrations.get(kind) }
  list(): RuntimeDriverRegistration[] { return [...this.registrations.values()] }

  /** 获取提供者目录 */
  getCatalog(): ProviderCatalogItem[] { return PROVIDER_CATALOG }

  /** 获取提供者能力 */
  getCapabilities(kind: string): HarnessCapabilities | undefined {
    const registration = this.registrations.get(kind)
    return registration?.capabilities
  }
}

const piFeatures = (reasoning: FeatureDeclaration): Record<string, FeatureDeclaration> => ({
  textStreaming: { status: 'supported' },
  reasoningStreaming: reasoning,
  cancellation: { status: 'supported', mode: 'cooperative', reason: 'Pi exposes native AgentSession.abort().' },
  followUp: { status: 'supported', mode: 'native_queue', reason: 'Pi exposes AgentSession.followUp().' },
  steer: { status: 'supported', mode: 'native_queue', reason: 'Pi exposes AgentSession.steer().' },
  abort: { status: 'supported', mode: 'cooperative' },
  close: { status: 'supported', mode: 'quiescent' },
  approval: { status: 'supported', mode: 'interactive_per_operation', reason: 'An inline Pi extension routes mutating tool calls through SynBeat ApprovalService.' },
  toolPermissions: { status: 'supported', mode: 'allowlist_plus_approval', reason: 'Permission modes constrain the native tool set and gate mutating operations.' },
  contextCompaction: { status: 'supported', mode: 'native_event_checkpoint', reason: 'Pi owns summarization while SynBeat persists its opaque restore checkpoint.' },
})

export function createBuiltinRuntimeRegistry(): RuntimeDriverRegistry {
  const piCatalog = PROVIDER_CATALOG.find(item => item.id === 'pi')
  const dshCatalog = PROVIDER_CATALOG.find(item => item.id === 'dsh')

  return new RuntimeDriverRegistry()
    .register({
      descriptor: { id: 'pi', kind: 'pi', displayName: 'PI Agent', version: '0.84.3' },
      features: piFeatures({ status: 'supported' }),
      capabilities: piCatalog?.capabilities,
      createDriver: async () => { const { PiIsolatedDriver } = await import('./drivers/pi-isolated.js'); return new PiIsolatedDriver() },
    })
    .register({
      descriptor: { id: 'dsh', kind: 'dsh', displayName: 'DeepSeek Harness', version: '0.2.0-rc.2/acp-v1' },
      features: DSH_ACP_FEATURES,
      capabilities: dshCatalog?.capabilities,
      createDriver: async () => { const { DshAcpDriver } = await import('./drivers/dsh-acp.js'); return new DshAcpDriver() },
    })
    .register({
      descriptor: { id: 'hermes', kind: 'hermes', displayName: 'Hermes', version: `${HERMES_VERSION}/acp-v1` },
      features: HERMES_FEATURES,
      capabilities: PROVIDER_CATALOG.find(item => item.id === 'hermes')?.capabilities,
      createDriver: async () => { const { HermesAcpDriver } = await import('./drivers/hermes-acp.js'); return new HermesAcpDriver() },
    })
    .register({
      descriptor: { id: 'opencode', kind: 'opencode', displayName: 'OpenCode', version: `${OPENCODE_VERSION}/acp-v1` },
      features: OPENCODE_FEATURES,
      capabilities: PROVIDER_CATALOG.find(item => item.id === 'opencode')?.capabilities,
      createDriver: async () => { const { OpenCodeAcpDriver } = await import('./drivers/opencode-acp.js'); return new OpenCodeAcpDriver() },
    })
}
