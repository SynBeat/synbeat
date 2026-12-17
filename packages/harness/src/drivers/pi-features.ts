/** Metadata must stay importable without loading the Pi SDK in the parent process. */
import type { FeatureDeclaration, RuntimeDriverDescriptor } from '@synbeat/types'

export const PI_RUNTIME_DESCRIPTOR: RuntimeDriverDescriptor = {
  id: 'pi', kind: 'pi', displayName: 'PI Agent', version: '0.84.3',
}

export const PI_RUNTIME_FEATURES: Record<string, FeatureDeclaration> = {
  textStreaming: { status: 'supported' },
  reasoningStreaming: { status: 'supported' },
  cancellation: { status: 'supported', mode: 'cooperative', reason: 'Pi exposes native AgentSession.abort().' },
  followUp: { status: 'supported', mode: 'native_queue', reason: 'Pi exposes AgentSession.followUp().' },
  steer: { status: 'supported', mode: 'native_queue', reason: 'Pi exposes AgentSession.steer().' },
  abort: { status: 'supported', mode: 'cooperative' },
  close: { status: 'supported', mode: 'quiescent' },
  approval: { status: 'supported', mode: 'interactive_per_operation', reason: 'An inline Pi extension routes mutating tool calls through SynBeat ApprovalService.' },
  toolPermissions: { status: 'supported', mode: 'allowlist_plus_approval', reason: 'Permission modes constrain the native tool set and gate mutating operations.' },
  contextCompaction: { status: 'supported', mode: 'native_event_checkpoint', reason: 'Pi owns summarization while SynBeat persists its opaque restore checkpoint.' },
}
