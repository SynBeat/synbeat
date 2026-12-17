import { apply as registerFollowup } from './dsh-followup-tool.js'
import { AGENT_MEMORY_DESCRIPTION,MCP_TOOL_DESCRIPTION,MCP_TOOL_PARAMETERS } from '@synbeat/types'
import { nativeToolRequest,nativeMcpRequest } from './native-tool-client.js'

export const name = 'synbeat-native-memory'
export const inject = ['tools']
export const memoryParameters = {
  type: 'object', additionalProperties: false, required: ['action', 'scope'],
  properties: {
    action: { type: 'string', enum: ['recall', 'remember', 'forget'] },
    query: { type: 'string' }, content: { type: 'string', maxLength: 2000 },
    old_text: { type: 'string' }, expected_version: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }] },
    evidence: { type: 'string', maxLength: 2000 }, scope: { type: 'string', enum: ['agent', 'space'] },
  },
}
export function apply(ctx: { tools: { register(tool: unknown): void } }) {
  if (!process.env.SYNBEAT_FOLLOWUP_SOCKET) registerFollowup(ctx)
  if (!process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE) throw new Error('Memory requires a local execution grant.')
  if(process.env.SYNBEAT_NATIVE_MCP==='1')ctx.tools.register({name:'mcp',description:MCP_TOOL_DESCRIPTION,parameters:MCP_TOOL_PARAMETERS,
    output:{schema:{type:'string'},render:(_args:unknown,value:string)=>[{type:'text',text:value}]},
    execute:(args:Record<string,unknown>,exec:{callId:string;signal:AbortSignal;agent?:{id:string}})=>nativeMcpRequest(args,[exec.agent?.id??'',exec.callId],exec.signal)})
  ctx.tools.register({
    name: 'memory', description: AGENT_MEMORY_DESCRIPTION, parameters: memoryParameters,
    output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
    async execute(args: Record<string, unknown>, exec: { signal: AbortSignal }) {
      return JSON.stringify(await nativeToolRequest({ operation: 'memory', input: args }, exec.signal))
    },
  })
}
