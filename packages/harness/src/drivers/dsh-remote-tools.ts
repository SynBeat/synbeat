import { remoteToolSchemas } from './remote-tool-schemas.js'
import { SCHEDULE_TOOL_DESCRIPTION, SCHEDULE_TOOL_PARAMETERS } from '@synbeat/types'
import { installDshChildWrites } from './dsh-child-writes.js'
import { AGENT_MEMORY_DESCRIPTION, FOLLOWUP_TOOL_DESCRIPTION, FOLLOWUP_TOOL_PARAMETERS, ROOM_RELAY_DESCRIPTION, ROOM_RELAY_PARAMETERS, ROOM_MANAGEMENT_DESCRIPTION, ROOM_MANAGEMENT_PARAMETERS } from '@synbeat/types'
import { createHash } from 'node:crypto'
import { requestRemoteAcpTool } from './remote-acp-tool-client.js'
import { memoryParameters } from './dsh-native-memory.js'

export const name = 'synbeat-remote-tools'
export const inject = ['tools']

type Execution = { callId: string; name: string; signal: AbortSignal; agent?: { id: string } }
type Arguments = Record<string, unknown>
const string = { type: 'string' }
const output = { schema: string, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] }
type ToolName = keyof ReturnType<typeof remoteToolSchemas> | 'memory' | 'manage_followup' | 'send_to_agent' | 'manage_team' | 'manage_schedule'

export function apply(ctx: Parameters<typeof installDshChildWrites>[0] & { tools: { register(tool: unknown): void; guard(check: (execution: Execution) => string | undefined): void } }) {
  installDshChildWrites(ctx, true)
  const tools = remoteToolSchemas(process.env.SYNBEAT_DEVICE_WORKSPACE === '1')
  const roomTools = process.env.SYNBEAT_ROOM_TOOLS === '1'
  const allowed = new Set([...Object.keys(tools), 'memory', 'manage_followup', ...(process.env.SYNBEAT_SCHEDULE_TOOL==='1'?['manage_schedule']:[]), ...(roomTools ? ['send_to_agent', 'manage_team', 'manage_schedule'] : []), ...(process.env.SYNBEAT_SUBAGENTS_ENABLED === '1' ? ['subagent'] : [])])
  ctx.tools.guard(execution => allowed.has(execution.name) ? undefined : 'This tool is unavailable in the Hub execution profile.')

  const invoke = (tool: ToolName, args: Arguments, { callId, signal, agent }: Execution) => {
    if (!agent?.id) throw new Error('DSH did not supply the tool execution session.')
    // Model call IDs are only unique within their native session, not across siblings.
    const scopedId = createHash('sha256').update(JSON.stringify([agent.id, callId])).digest('hex')
    return requestRemoteAcpTool(tool, args, scopedId, signal)
  }

  for (const [tool, definition] of Object.entries(tools)) {
    const { description, required, properties } = definition
    ctx.tools.register({
      name: tool, description, parameters: { type: 'object', additionalProperties: false, required, properties }, output,
      execute: (args: Arguments, execution: Execution) => invoke(tool as ToolName, args, execution),
    })
  }
  ctx.tools.register({ name:'manage_followup', description:FOLLOWUP_TOOL_DESCRIPTION, parameters:FOLLOWUP_TOOL_PARAMETERS, output, execute:(args:Arguments,execution:Execution)=>invoke('manage_followup',args,execution) })
  if (roomTools || process.env.SYNBEAT_SCHEDULE_TOOL==='1') ctx.tools.register({ name:'manage_schedule', description:SCHEDULE_TOOL_DESCRIPTION, parameters:SCHEDULE_TOOL_PARAMETERS, output, execute:(args:Arguments,execution:Execution)=>invoke('manage_schedule',args,execution) })
  if (roomTools) {
    ctx.tools.register({ name:'send_to_agent', description:ROOM_RELAY_DESCRIPTION, parameters:ROOM_RELAY_PARAMETERS, output, execute:(args:Arguments,execution:Execution)=>invoke('send_to_agent',args,execution) })
    ctx.tools.register({ name:'manage_team', description:ROOM_MANAGEMENT_DESCRIPTION, parameters:ROOM_MANAGEMENT_PARAMETERS, output, execute:(args:Arguments,execution:Execution)=>invoke('manage_team',args,execution) })
  }
  ctx.tools.register({
    name: 'memory', description: AGENT_MEMORY_DESCRIPTION, parameters: memoryParameters, output,
    execute: (args: Arguments, execution: Execution) => invoke('memory', args, execution),
  })
}
