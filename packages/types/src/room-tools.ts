import type { RelayDispatchInput, RelayDispatchResult, TeamManagementAction } from './index.js'
import { scheduleOperation } from './schedule-tool.js'

export const ROOM_RELAY_DESCRIPTION = 'Send a task, result or FYI to another named Agent in this room. request and result queue an independent task immediately when the handoff succeeds; fyi only posts a message. Include all required inputs now: the recipient may start before your turn finishes. Stopping your turn does not retract a successful handoff. Include context and acceptance criteria. Do not send to yourself. Avoid repeated handoffs; the host enforces chain limits.'
export const ROOM_RELAY_PARAMETERS = { type: 'object', additionalProperties: false, required: ['to', 'intent', 'content'], properties: {
  to: { type: 'string', minLength: 1, maxLength: 100 }, intent: { type: 'string', enum: ['request', 'result', 'fyi'] }, content: { type: 'string', minLength: 1, maxLength: 2000 },
} } as const
export const ROOM_MANAGEMENT_DESCRIPTION = 'Manage only the current AI team when its owner requests it. List before creating. create adds a persistent Agent; invite/remove changes membership; update_team/update_member changes the agreed role. No credential, permission or other team changes. Report only confirmed results.'
export const ROOM_MANAGEMENT_PARAMETERS = { type: 'object', additionalProperties: false, required: ['action'], properties: {
  action: { type: 'string', enum: ['list', 'create', 'invite', 'remove', 'update_team', 'update_member'] }, name: { type: 'string' }, instructions: { type: 'string' }, description: { type: 'string' },
} } as const
export type RuntimeRoomExecutor = (input: RelayDispatchInput) => Promise<RelayDispatchResult>

/** Parse arguments only; room, sender, requester and run identity always come from the host. */
export function roomToolOperation(tool: string, value: unknown, toolCallId: string): RelayDispatchInput {
  if (tool === 'manage_schedule') return {toolCallId,toAgentRef:'',intent:'fyi',content:'',scheduleAction:scheduleOperation(value)}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid room tool arguments.')
  const args = value as Record<string, unknown>
  if (tool === 'send_to_agent') {
    if (Object.keys(args).some(key => !['to', 'intent', 'content'].includes(key)) || typeof args.to !== 'string' || !args.to.trim() || args.to.length > 100
      || !['request', 'result', 'fyi'].includes(String(args.intent)) || typeof args.content !== 'string' || !args.content.trim() || args.content.length > 2000) throw new Error('Provide to, intent (request/result/fyi) and content (1–2000 characters).')
    return { toolCallId, toAgentRef: args.to.trim(), intent: args.intent as RelayDispatchInput['intent'], content: args.content.trim() }
  }
  if (tool !== 'manage_team' || Object.keys(args).some(key => !['action', 'name', 'instructions', 'description'].includes(key))
    || !ROOM_MANAGEMENT_PARAMETERS.properties.action.enum.some(action => action === args.action)
    || ['name', 'instructions', 'description'].some(key => args[key] !== undefined && (typeof args[key] !== 'string' || (args[key] as string).length > 8000))) throw new Error('Invalid team management arguments.')
  return { toolCallId, toAgentRef: '', intent: 'fyi', content: '', teamAction: args as unknown as TeamManagementAction }
}
