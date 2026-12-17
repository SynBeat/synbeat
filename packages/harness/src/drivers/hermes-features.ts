import type { FeatureDeclaration } from '@synbeat/types'
export const HERMES_VERSION = '0.19.0'
export const HERMES_FEATURES: Record<string, FeatureDeclaration> = {
  textStreaming: { status: 'supported', mode: 'semantic_chunk' },
  reasoningStreaming: { status: 'supported', mode: 'semantic_chunk' },
  cancellation: { status: 'supported', mode: 'cooperative' },
  abort: { status: 'supported', mode: 'cooperative' },
  followUp: { status: 'supported', mode: 'queued_acp_turn' },
  steer: { status: 'degraded', mode: 'cooperative_cancel_continue', reason: 'Cancels the current prompt before continuing in the same session.' },
  close: { status: 'supported', mode: 'quiescent' },
  approval: { status: 'supported', mode: 'native_edit_and_plugin_terminal_once' },
  toolPermissions: { status: 'degraded', mode: 'native_hook_plus_outer_sandbox', reason: 'Certified file tools and terminal only; unknown tools fail closed. Filesystem and network isolation require the outer sandbox.' },
  sessionResume: { status: 'supported', mode: 'native_load_or_history_rebuild' },
  mcpProjection: { status: 'unsupported', reason: 'Catalog MCP projection is not yet certified for Hermes.' },
  skillsProjection: { status: 'unsupported', reason: 'Catalog skill projection is not yet certified for Hermes.' },
  contextCompaction: { status: 'unsupported', reason: 'Automatic compaction remains harness-owned; no manual mapping.' },
  maxTokens: { status: 'unsupported', reason: 'No certified ACP per-turn token limit.' },
  reasoningEffort: { status: 'unsupported', reason: 'No certified cross-provider effort mapping.' },
  subagents: { status: 'supported', mode: 'private_joined_native_children' },
}
