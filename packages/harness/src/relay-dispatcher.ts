import type { RelayDispatcher } from '@synbeat/types'

let installed: RelayDispatcher | null = null

/**
 * Platform-installed relay dispatcher, or null when this process has no relay
 * authority. Unlike getApprovalService there is deliberately NO in-memory
 * default: relay must be explicitly installed — the Hub's local-mode driver
 * gets it via constructor options, and the sandbox executor installs it only
 * under a relay-bearing RunGrant. Hub-side gateways built from the builtin
 * registry therefore never expose send_to_agent by accident.
 */
export function getRelayDispatcher(): RelayDispatcher | null {
  return installed
}

export function setRelayDispatcher(dispatcher: RelayDispatcher | null): void {
  installed = dispatcher
}
