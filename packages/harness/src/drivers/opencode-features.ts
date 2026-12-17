import type { FeatureDeclaration } from '@synbeat/types'
export const OPENCODE_VERSION = '1.19.5'
export const OPENCODE_FEATURES: Record<string, FeatureDeclaration> = {
  textStreaming: { status: 'supported', mode: 'semantic_chunk' },
  reasoningStreaming: { status: 'supported', mode: 'semantic_chunk' },
  cancellation: { status: 'supported', mode: 'cooperative' },
  abort: { status: 'supported', mode: 'cooperative' },
  followUp: { status: 'supported', mode: 'queued_acp_turn' },
  steer: { status: 'degraded', mode: 'cooperative_cancel_continue', reason: 'Cancels the current prompt before continuing in the same session.' },
  close: { status: 'supported', mode: 'quiescent' },
  approval: { status: 'supported', mode: 'interactive_once' },
  toolPermissions: { status: 'degraded', mode: 'native_permission_plus_sandbox', reason: 'Native ask/deny permissions supplement the outer sandbox; they are not filesystem isolation.' },
  sessionResume: { status: 'supported', mode: 'native_load_or_history_rebuild' },
  mcpProjection: { status: 'supported', mode: 'catalog_acp_session' },
  skillsProjection: { status: 'unsupported', reason: 'Catalog skill projection is not yet certified for OpenCode.' },
  contextCompaction: { status: 'unsupported', reason: 'Manual compaction is not mapped; automatic compaction remains harness-owned.' },
  maxTokens: { status: 'unsupported', reason: 'No certified ACP per-turn token limit.' },
  reasoningEffort: { status: 'unsupported', reason: 'No certified cross-provider effort mapping.' },
  subagents: { status: 'supported', mode: 'private_joined_native_children' },
}
