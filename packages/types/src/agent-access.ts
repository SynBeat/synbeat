/** Execution configuration for the existing Team Agent identity, not a new contact. */
export interface ManagedModelAccess {
  mode: 'managed_model'
  /** A configured Provider ID, not a provider kind such as "openai". */
  providerId: string
  modelId: string
}

export interface NativeRuntimeAccess {
  mode: 'native_runtime'
  /** An enrolled connection ID, never a credential or filesystem path. */
  connectionId: string
  nativeModelId?: string
}

export type AgentAccess = ManagedModelAccess | NativeRuntimeAccess

/** Public connection metadata. A ready snapshot is not authorization to execute. */
export interface RuntimeConnectionDescriptor {
  id: string
  organizationId: string
  ownerUserId: number
  harnessKind: string
  runtimeHost: { kind: 'device' | 'self_hosted'; id: string }
  authMode: 'native_login' | 'api_key' | 'provider_oauth'
  status: 'needs_setup' | 'needs_auth' | 'ready' | 'offline' | 'limited' | 'error'
}

export type AgentAccessResolution =
  | { ok: true; access: ManagedModelAccess; source: 'explicit' | 'legacy' }
  | { ok: false; reason: 'configuration_required'; missing: Array<'providerId' | 'modelId'> }
  | { ok: false; reason: 'invalid_access' }
  | { ok: false; reason: 'native_runtime_unsupported'; access: NativeRuntimeAccess }

const nonemptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const hasOnlyKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).every(key => keys.includes(key))

/**
 * Resolve stored access intent without looking up Providers, credentials or hosts.
 * Only absent access uses legacy fields; explicit invalid/native intent never
 * falls back to a different billing source. Consumers must still authorize the
 * resolved Provider and model in the current organization/user scope.
 *
 * Native execution stays unsupported until enrollment, durable binding and
 * fresh host-scoped authorization are implemented. This resolver is not yet
 * connected to execution entry points and does not enable native runtimes.
 */
export function resolveAgentAccess(input: {
  access?: unknown
  llmProvider?: unknown
  llmModel?: unknown
}): AgentAccessResolution {
  if (input.access === undefined) {
    const { llmProvider, llmModel } = input
    if ((llmProvider != null && typeof llmProvider !== 'string')
      || (llmModel != null && typeof llmModel !== 'string')) {
      return { ok: false, reason: 'invalid_access' }
    }
    const missing: Array<'providerId' | 'modelId'> = []
    if (!nonemptyString(llmProvider)) missing.push('providerId')
    if (!nonemptyString(llmModel)) missing.push('modelId')
    if (missing.length) return { ok: false, reason: 'configuration_required', missing }
    return {
      ok: true,
      access: { mode: 'managed_model', providerId: llmProvider as string, modelId: llmModel as string },
      source: 'legacy',
    }
  }

  const access = input.access
  if (!isRecord(access)) return { ok: false, reason: 'invalid_access' }
  if (access.mode === 'managed_model'
    && hasOnlyKeys(access, ['mode', 'providerId', 'modelId'])
    && nonemptyString(access.providerId) && nonemptyString(access.modelId)) {
    return {
      ok: true,
      access: { mode: 'managed_model', providerId: access.providerId, modelId: access.modelId },
      source: 'explicit',
    }
  }
  if (access.mode === 'native_runtime'
    && hasOnlyKeys(access, ['mode', 'connectionId', 'nativeModelId'])
    && nonemptyString(access.connectionId)
    && (access.nativeModelId === undefined || nonemptyString(access.nativeModelId))) {
    return {
      ok: false,
      reason: 'native_runtime_unsupported',
      access: {
        mode: 'native_runtime', connectionId: access.connectionId,
        ...(access.nativeModelId === undefined ? {} : { nativeModelId: access.nativeModelId }),
      },
    }
  }
  return { ok: false, reason: 'invalid_access' }
}
