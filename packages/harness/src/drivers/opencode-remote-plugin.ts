import { followupArgs } from './opencode-followup-schema.js'
import { remoteCommandPolicy, MCP_TOOL_DESCRIPTION, FOLLOWUP_TOOL_DESCRIPTION } from '@synbeat/types'
import type { Plugin } from '@opencode-ai/plugin'
import { tool, type ToolContext } from '@opencode-ai/plugin/tool'
import { AGENT_MEMORY_DESCRIPTION } from '@synbeat/types'
import { writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { requestRemoteAcpTool } from './remote-acp-tool-client.js'
import { opencodeRoomTools } from './opencode-room-tools.js'
import { opencodeRemoteToolNames, opencodeRoomToolNames } from './opencode-remote-tool-names.js'

const schema = tool.schema
const commandPolicy = remoteCommandPolicy(process.env.SYNBEAT_DEVICE_WORKSPACE === '1')

async function invoke(name: string, args: Record<string, unknown>, context: ToolContext) {
  // OpenCode 1.19.5 includes callID when it spreads its internal Tool context into the plugin.
  const callId = (context as ToolContext & { callID?: string }).callID
  if (!callId) throw new Error('OpenCode did not supply a tool call ID.')
  const scopedId = createHash('sha256').update(JSON.stringify([context.sessionID, context.messageID, callId])).digest('hex')
  const result = await requestRemoteAcpTool(name, args, scopedId, context.abort)
  // Keep the result inline so OpenCode cannot refer to an output file in the Hub's scratch space.
  const inline = result.split('\n', 1000).join('\n').slice(0, 10_000)
  const tailStart = name === 'bash' ? Math.max(0, result.length - 1024) : result.length
  if (tailStart <= inline.length) return { title: name, output: result }
  return { title: name, output: inline + '\n[Output truncated. Use a smaller line range or command output.]\n' + result.slice(tailStart) }
}

export const SynBeatRemote: Plugin = async () => {
  if (!process.env.SYNBEAT_ACP_TOOL_SOCKET || !process.env.SYNBEAT_ACP_TOOL_TOKEN) throw new Error('OpenCode has no Hub tool channel.')
  writeFileSync(join(process.env.HOME!, 'remote-plugin-loaded.txt'), 'ready', { mode: 0o600 })
  return {
    'experimental.chat.system.transform': async (_input, output) => {
      // OpenCode's native environment block describes the Hub process.
      for (let i = 0; i < output.system.length; i++) {
        output.system[i] = output.system[i].replace(/<env>\n\s*Working directory:[\s\S]*?<\/env>/g,
          '<env>Use workspace-relative paths in the authorized execution environment.</env>')
      }
    },
    'tool.execute.before': async ({ tool: name }) => {
      if (name === 'task' && process.env.SYNBEAT_OPENCODE_SUBAGENTS === '1') return
      if (![...opencodeRemoteToolNames, ...(process.env.SYNBEAT_SCHEDULE_TOOL==='1'?['manage_schedule']:[]), ...(process.env.SYNBEAT_ROOM_TOOLS === '1' ? opencodeRoomToolNames : [])].some(allowed => allowed === name)) throw new Error('This tool is unavailable in the Hub execution profile.')
    },
    tool: {
      synbeat_mcp:tool({description:MCP_TOOL_DESCRIPTION,args:{action:schema.enum(['servers','tools','call']),serverId:schema.string().max(200).optional(),tool:schema.string().max(200).optional(),argumentsJson:schema.string().max(65536).optional(),cursor:schema.string().max(4096).optional()},execute:(args,context)=>invoke('mcp',args,context)}),
      ...(process.env.SYNBEAT_ROOM_TOOLS === '1' ? opencodeRoomTools(async (name,args,context) => (await invoke(name,args,context)).output) : {}),
      ...(process.env.SYNBEAT_SCHEDULE_TOOL==='1'?{manage_schedule:opencodeRoomTools(async(name,args,context)=>(await invoke(name,args,context)).output).manage_schedule}:{}),
      manage_followup: tool({description:FOLLOWUP_TOOL_DESCRIPTION,args:followupArgs,execute:(args,context)=>invoke('manage_followup',args,context)}),
      synbeat_read: tool({
        description: 'Read a file in the authorized execution environment. Use a workspace-relative path and request line ranges for long files.',
        args: { path: schema.string(), offset: schema.number().int().min(1).optional(), limit: schema.number().int().min(1).max(2000).optional() },
        execute: (args, context) => invoke('read', args, context),
      }),
      synbeat_write: tool({
        description: 'Write a file in the authorized execution environment.',
        args: { path: schema.string(), content: schema.string() },
        execute: (args, context) => invoke('write', args, context),
      }),
      synbeat_edit: tool({
        description: 'Replace one unique match in a file in the authorized execution environment.',
        args: { path: schema.string(), old_text: schema.string(), new_text: schema.string() },
        execute: (args, context) => invoke('edit', args, context),
      }),
      synbeat_bash: tool({
        description: commandPolicy.hint + ' Run a foreground command in the authorized workspace using its shell syntax. If an outcome is uncertain, ask the owner to inspect it before retrying.',
        args: { command: schema.string(), timeout: schema.number().int().min(1).max(commandPolicy.maximum).optional(), execution_scope: (process.env.SYNBEAT_DEVICE_WORKSPACE === '1' ? schema.enum(['workspace','computer']) : schema.literal('workspace')).optional(), justification: schema.string().optional() },
        execute: (args, context) => invoke('bash', args, context),
      }),
      memory: tool({
        description: AGENT_MEMORY_DESCRIPTION,
        args: {
          action: schema.enum(['recall','remember','forget']),
          query: schema.string().optional(), content: schema.string().max(2000).optional(), old_text: schema.string().optional(),
          expected_version: schema.union([schema.number().int().min(0),schema.string()]).optional(),
          evidence: schema.string().max(2000).optional(), scope: schema.enum(['agent', 'space']),
        },
        execute: (args, context) => invoke('memory', args, context),
      }),
    },
  }
}
