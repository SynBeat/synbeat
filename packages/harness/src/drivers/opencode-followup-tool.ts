import { tool, type ToolContext } from '@opencode-ai/plugin/tool'
import { FOLLOWUP_TOOL_DESCRIPTION } from '@synbeat/types'
import { followupArgs } from './opencode-followup-schema.js'
import { requestFollowup } from './followup-tool-client.js'
export const followupTool = (): ReturnType<typeof tool> => tool({description:FOLLOWUP_TOOL_DESCRIPTION,args:followupArgs,execute:async(args,context:ToolContext)=>{
  const callId=(context as ToolContext & {callID?:string}).callID
  if(!callId)throw new Error('OpenCode did not supply a tool call id.')
  return JSON.stringify(await requestFollowup(callId,args,context.abort))
}})
