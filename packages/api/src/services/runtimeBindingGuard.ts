import { getRawDatabase, HttpError } from '@synbeat/core'
import { NATIVE_RUNTIME_UNSUPPORTED } from '@synbeat/types'

export function nativeRuntimeConnectionId(organizationId: string, agentId: string): string | null {
  const row = getRawDatabase().prepare('SELECT connection_id FROM agent_runtime_bindings WHERE organization_id=? AND agent_id=?')
    .get(organizationId, agentId) as { connection_id: string | null } | undefined
  return row?.connection_id ?? null
}

/** Always reads current intent, including revoked or missing connections. No Provider fallback. */
export function assertAgentUsesManagedRuntime(organizationId: string, agentId: string) {
  if (nativeRuntimeConnectionId(organizationId, agentId) !== null) throw new HttpError(409, NATIVE_RUNTIME_UNSUPPORTED)
}
