import type { FeatureDeclaration } from '@synbeat/types'
export const DSH_ACP_FEATURES: Record<string, FeatureDeclaration> = {
  textStreaming: { status: 'supported', mode: 'semantic_chunk' },
  reasoningStreaming: { status: 'supported', mode: 'semantic_chunk' },
  cancellation: { status: 'supported', mode: 'cooperative' },
  followUp: { status: 'supported', mode: 'queued_acp_turn' },
  steer: { status: 'degraded', mode: 'cooperative_cancel_continue' },
  abort: { status: 'supported', mode: 'cooperative' },
  close: { status: 'supported', mode: 'quiescent' },
  approval: { status: 'supported', mode: 'interactive_once' },
  toolPermissions: { status: 'degraded', mode: 'sandbox_plus_escalation', reason: 'ACP v1 exposes a sandbox floor and escalation decisions, not an exact per-tool allowlist.' },
  sessionResume: { status: 'supported', mode: 'native' },
  maxTokens: { status: 'unsupported', reason: 'DSH ACP v1 does not expose a per-session max-token option.' },
  contextCompaction: { status: 'degraded', mode: 'native_acp_unobservable', reason: 'DSH compacts natively, but ACP v1 does not expose automatic compaction lifecycle events.' },
  mcpProjection: { status: 'supported', mode: 'catalog_acp_session', reason: 'Approved credential-free HTTP/SSE Catalog MCP versions are projected into ACP session setup.' },
  subagents: { status: 'supported', mode: 'private_joined_native_children' },
  backgroundJobs: { status: 'degraded', mode: 'event_observed', reason: 'Background jobs are scheduled inside DSH; SynBeat observes status updates only.' },
  }
