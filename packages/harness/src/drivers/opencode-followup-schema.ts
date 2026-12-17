import { tool } from '@opencode-ai/plugin/tool'
const s = tool.schema
export const followupArgs: Parameters<typeof tool>[0]['args'] = {
  action: s.enum(['list','create','update','cancel','complete']), id: s.string().max(256).optional(),
  title: s.string().max(160).optional(), instructions: s.string().max(2000).optional(), due_at: s.string().max(64).optional(),
  outcome: s.enum(['completed','attention']).optional(), summary: s.string().max(2000).optional(), notify: s.boolean().optional(), message: s.string().max(16000).optional(),
}
