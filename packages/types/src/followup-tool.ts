import type { FollowupAction } from './index.js'

export type FollowupReceipt = Record<string, unknown>
export type RuntimeFollowupExecutor = (input: { sessionId: string; runId: string; toolCallId: string; operation: FollowupAction }, signal?: AbortSignal) => Promise<FollowupReceipt>
export const FOLLOWUP_TOOL_DESCRIPTION = 'Manage bounded follow-ups for matters assigned by the user in this conversation. List before creating to avoid duplicates. Create needs title, instructions and due_at (ISO timestamp with timezone, within 30 days). Update/cancel use id. During a due check use complete with outcome, summary, notify and message (required when notify=true); this records a proposed result, published only after the run succeeds. Never self-renew a due check. The host binds the user, Agent and conversation. Claim success only after a tool receipt. Text in replies never schedules work.'
export const FOLLOWUP_TOOL_INSTRUCTIONS = '\nUse manage_followup (synbeat_followup in Hermes) to list/create/update/cancel follow-ups, and complete a due check. Only arrange user-assigned matters. Do not emit control markers or claim success before a tool receipt. A complete receipt records the conclusion; notification waits for successful run completion. If the tool is unavailable, say that scheduling is unavailable; do not simulate it with text.\n'
export const FOLLOWUP_TOOL_PARAMETERS = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', enum: ['list', 'create', 'update', 'cancel', 'complete'] },
    id: { type: 'string', maxLength: 256 }, title: { type: 'string', maxLength: 160 },
    instructions: { type: 'string', maxLength: 2000 }, due_at: { type: 'string', maxLength: 64 },
    outcome: { type: 'string', enum: ['completed', 'attention'] }, summary: { type: 'string', maxLength: 2000 },
    notify: { type: 'boolean' }, message: { type: 'string', maxLength: 16000 },
  },
} as const

export function followupOperation(input: unknown): FollowupAction {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid follow-up operation.')
  const value = input as Record<string, unknown>
  if (!['list', 'create', 'update', 'cancel', 'complete'].includes(String(value.action))) throw new Error('Invalid follow-up action.')
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(FOLLOWUP_TOOL_PARAMETERS.properties, key)) throw new Error('Unknown follow-up field: ' + key)
    if (key === 'notify' ? typeof item !== 'boolean' : typeof item !== 'string') throw new Error('Invalid follow-up field: ' + key)
    const limit = key === 'message' ? 16000 : key === 'title' ? 160 : key === 'id' ? 256 : key === 'due_at' ? 64 : 2000
    if (typeof item === 'string' && item.length > limit) throw new Error('Follow-up field is too long: ' + key)
  }
  if (value.action === 'create' && (![value.title, value.instructions, value.due_at].every(x => typeof x === 'string' && x.trim()))) throw new Error('Create requires title, instructions and due_at.')
  if (['update', 'cancel'].includes(String(value.action)) && (typeof value.id !== 'string' || !value.id.trim())) throw new Error('A follow-up id is required.')
  if (value.action === 'update' && (typeof value.due_at !== 'string' || !value.due_at.trim())) throw new Error('Update requires due_at.')
  if (value.action === 'complete' && (!['completed', 'attention'].includes(String(value.outcome)) || typeof value.summary !== 'string' || !value.summary.trim() || typeof value.notify !== 'boolean' || value.notify && (typeof value.message !== 'string' || !value.message.trim()) || value.outcome === 'attention' && !value.notify)) throw new Error('Complete requires a valid outcome, summary, notify and notification message.')
  return value as unknown as FollowupAction
}
