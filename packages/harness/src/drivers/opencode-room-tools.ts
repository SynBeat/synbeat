import { SCHEDULE_TOOL_DESCRIPTION, SCHEDULE_TOOL_PARAMETERS } from '@synbeat/types'
import { tool, type ToolContext } from '@opencode-ai/plugin/tool'
import { ROOM_MANAGEMENT_DESCRIPTION, ROOM_RELAY_DESCRIPTION } from '@synbeat/types'
import { requestRoomTool } from './followup-tool-client.js'

export function opencodeRoomTools(invoke = async (name: string, args: Record<string, unknown>, context: ToolContext) => {
  const id = (context as ToolContext & { callID?: string }).callID
  if (!id) throw new Error('OpenCode did not supply a tool call id.')
  return JSON.stringify(await requestRoomTool(name, id, args, context.abort))
}): Record<'send_to_agent' | 'manage_team' | 'manage_schedule', ReturnType<typeof tool>> {
  const schema = tool.schema
  return {
    send_to_agent: tool({ description: ROOM_RELAY_DESCRIPTION, args: {to:schema.string().min(1).max(100),intent:schema.enum(['request','result','fyi']),content:schema.string().min(1).max(2000)}, execute:(args,context)=>invoke('send_to_agent',args,context) }),
    manage_schedule: tool({description:SCHEDULE_TOOL_DESCRIPTION,args:{action:schema.enum(['list','create','update','pause','resume','cancel','complete']),id:schema.string().optional(),name:schema.string().optional(),instructions:schema.string().optional(),cron:schema.string().optional(),timezone:schema.string().optional(),ends_at:schema.string().nullable().optional(),notification:schema.enum(['always','changes']).optional(),reason:schema.string().optional(),notify:schema.boolean().optional(),summary:schema.string().optional(),message:schema.string().optional()},execute:(args,context)=>invoke('manage_schedule',args,context)}),
    manage_team: tool({ description: ROOM_MANAGEMENT_DESCRIPTION, args:{action:schema.enum(['list','create','invite','remove','update_team','update_member']),name:schema.string().optional(),instructions:schema.string().optional(),description:schema.string().optional()}, execute:(args,context)=>invoke('manage_team',args,context) }),
  }
}
