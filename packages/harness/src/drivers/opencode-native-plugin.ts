import { tool } from '@opencode-ai/plugin/tool'
import type { Plugin } from '@opencode-ai/plugin'
import { AGENT_MEMORY_DESCRIPTION,MCP_TOOL_DESCRIPTION } from '@synbeat/types'
import { installNativeModelFetch } from './native-model-fetch.js'
import { nativeToolRequest,nativeMcpRequest } from './native-tool-client.js'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Trusted plugin: shares SynBeat memory instead of creating a second engine-owned store. */
export const SynBeatNative: Plugin = async () => {
  installNativeModelFetch()
  writeFileSync(join(process.env.HOME!,'native-plugin-loaded.txt'),'ready')
  return { tool: {
    ...(process.env.SYNBEAT_NATIVE_MCP==='1'?{synbeat_mcp:tool({description:MCP_TOOL_DESCRIPTION,
      args:{action:tool.schema.enum(['servers','tools','call']),serverId:tool.schema.string().max(200).optional(),tool:tool.schema.string().max(200).optional(),argumentsJson:tool.schema.string().max(65536).optional(),cursor:tool.schema.string().max(4096).optional()},
      execute:(args,context)=>nativeMcpRequest(args,[context.sessionID,context.messageID,(context as typeof context&{callID?:string}).callID??''],context.abort)})}:{}),
    memory: tool({
    description: AGENT_MEMORY_DESCRIPTION,
    args: {
      action: tool.schema.enum(['recall','remember','forget']),
      query: tool.schema.string().optional(), content: tool.schema.string().max(2000).optional(),
      old_text: tool.schema.string().optional(),
      expected_version: tool.schema.union([tool.schema.number().int().min(0),tool.schema.string()]).optional(),
      evidence: tool.schema.string().max(2000).optional(), scope: tool.schema.enum(['agent', 'space']),
    },
    async execute(args,context) { return JSON.stringify(await nativeToolRequest({operation:'memory',input:args},context.abort)) },
  }) } }
}
