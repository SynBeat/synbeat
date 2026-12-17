import { Type } from 'typebox'
import { SCHEDULE_TOOL_DESCRIPTION, SCHEDULE_TOOL_PARAMETERS, scheduleOperation, type ScheduleAction, FOLLOWUP_TOOL_DESCRIPTION, FOLLOWUP_TOOL_PARAMETERS, followupOperation, type FollowupReceipt, type FollowupAction } from '@synbeat/types'
import type { PiInlineExtension } from './pi-bridge.js'

export function piFollowupTool(execute: (callId: string, input: FollowupAction, signal?: AbortSignal) => Promise<FollowupReceipt>): Extract<PiInlineExtension, (...args: any[]) => any> {
  return pi => pi.registerTool({
    name: 'manage_followup', label: '跟进事项', description: FOLLOWUP_TOOL_DESCRIPTION,
    parameters: Type.Unsafe<FollowupAction>(FOLLOWUP_TOOL_PARAMETERS),
    async execute(id, args, signal) {
      return { content: [{ type: 'text' as const, text: JSON.stringify(await execute(id, followupOperation(args), signal)) }], details: {} }
    },
  })
}

export function piScheduleTool(execute:(callId:string,input:ScheduleAction,signal?:AbortSignal)=>Promise<Record<string,unknown>>):Extract<PiInlineExtension,(...args:any[])=>any> {
  return pi=>pi.registerTool({name:'manage_schedule',label:'定时任务',description:SCHEDULE_TOOL_DESCRIPTION,parameters:Type.Unsafe<ScheduleAction>(SCHEDULE_TOOL_PARAMETERS),
    async execute(id,args,signal) {return {content:[{type:'text' as const,text:JSON.stringify(await execute(id,scheduleOperation(args),signal))}],details:{}}}
  })
}
