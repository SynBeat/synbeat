import type { AgentConfig } from '@synbeat/types'

/** Resolve the user-authored Agent instructions without weakening runtime policy. */
export function agentSystemPrompt(agentConfig: AgentConfig, fallback: string): string {
  const configured = agentConfig.harnessConfig.systemPrompt
  return typeof configured === 'string' && configured.trim() ? configured.trim() : fallback
}
