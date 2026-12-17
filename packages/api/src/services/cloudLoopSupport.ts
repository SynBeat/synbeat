import { privateConversationKind } from '@synbeat/types'
import { hubOpenCodeExecutable } from '@synbeat/harness'

type Session = { harness_kind: string; runtime_session_json?: string | null }
export type CloudLoopHarness = 'pi' | 'dsh' | 'opencode'

export function cloudLoopHarness(session: Session): CloudLoopHarness | undefined {
  const kind = privateConversationKind(session.runtime_session_json)
  if (kind === 'hub-device') return session.harness_kind === 'dsh' ? 'dsh' : undefined
  if (kind === 'hub-loop') {
    const pinned = JSON.parse(session.runtime_session_json!).type
    if (pinned !== session.harness_kind) return undefined
    if (pinned === 'dsh') return 'dsh'
    if (pinned === 'opencode') return hubOpenCodeExecutable() ? 'opencode' : undefined
  }
  return session.harness_kind === 'pi' ? 'pi' : undefined
}

export function supportsCloudLoop(session: Session): boolean {
  return cloudLoopHarness(session) !== undefined
}
