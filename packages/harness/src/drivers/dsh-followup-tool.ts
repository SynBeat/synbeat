import { SCHEDULE_TOOL_DESCRIPTION, SCHEDULE_TOOL_PARAMETERS } from '@synbeat/types'
import { FOLLOWUP_TOOL_DESCRIPTION, FOLLOWUP_TOOL_PARAMETERS, ROOM_RELAY_DESCRIPTION, ROOM_RELAY_PARAMETERS, ROOM_MANAGEMENT_DESCRIPTION, ROOM_MANAGEMENT_PARAMETERS } from '@synbeat/types'
import { requestFollowup, requestRoomTool } from './followup-tool-client.js'
export const name = 'synbeat-followup'
export const inject = ['tools']
export function apply(ctx: { tools: { register(tool: unknown): void } }) {
  if (process.env.SYNBEAT_FOLLOWUP_SOCKET) for (const [name, description, parameters] of [
    ['send_to_agent', ROOM_RELAY_DESCRIPTION, ROOM_RELAY_PARAMETERS], ['manage_team', ROOM_MANAGEMENT_DESCRIPTION, ROOM_MANAGEMENT_PARAMETERS], ['manage_schedule', SCHEDULE_TOOL_DESCRIPTION, SCHEDULE_TOOL_PARAMETERS],
  ] as const) ctx.tools.register({ name, description, parameters,
    output:{schema:{type:'string'},render:(_args:unknown,value:string)=>[{type:'text',text:value}]},
    execute:async(args:unknown,exec:{callId:string;signal:AbortSignal})=>JSON.stringify(await requestRoomTool(name,exec.callId,args,exec.signal)),
  })
  if (!process.env.SYNBEAT_FOLLOWUP_SOCKET && process.env.SYNBEAT_EXECUTOR_MODEL_SOCKET) ctx.tools.register({name:'manage_schedule',description:SCHEDULE_TOOL_DESCRIPTION,parameters:SCHEDULE_TOOL_PARAMETERS,output:{schema:{type:'string'},render:(_args:unknown,value:string)=>[{type:'text',text:value}]},execute:async(args:unknown,exec:{callId:string;signal:AbortSignal})=>JSON.stringify(await requestRoomTool('manage_schedule',exec.callId,args,exec.signal))})
  ctx.tools.register({name:'manage_followup',description:FOLLOWUP_TOOL_DESCRIPTION,parameters:FOLLOWUP_TOOL_PARAMETERS,
    output:{schema:{type:'string'},render:(_args:unknown,value:string)=>[{type:'text',text:value}]},
    execute:async(args:unknown,exec:{callId:string;signal:AbortSignal})=>JSON.stringify(await requestFollowup(exec.callId,args,exec.signal)),
  })
}
