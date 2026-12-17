export interface ScheduleAction {
  action: 'list' | 'create' | 'update' | 'pause' | 'resume' | 'cancel' | 'complete'
  id?: string
  name?: string
  instructions?: string
  cron?: string
  timezone?: string
  ends_at?: string | null
  notification?: 'always' | 'changes'
  reason?: string
  notify?: boolean
  summary?: string
  message?: string
}

export const SCHEDULE_TOOL_DESCRIPTION = 'Manage recurring tasks for yourself in the current conversation, on behalf of its user. Use manage_followup for a one-time check. List before creating to avoid duplicates. Create requires name, instructions, cron (5 fields, at most once per 15 minutes), timezone (IANA), reason and ends_at (ISO with offset; null only for explicitly ongoing work). Use notification=always for requested reports, changes for monitoring that should stay quiet without actionable changes. Plans appear in the existing schedule workbench. Pause/cancel stops future and queued runs, not work already started. Scheduled checks and their delegated agents cannot create, extend or resume schedules. For a changes-only scheduled check, call complete with summary, notify and message when notify=true; the result is published only after successful completion. Host binds identity and conversation; never claim a plan exists before a successful receipt.'
export const SCHEDULE_TOOL_PARAMETERS = { type:'object', additionalProperties:false, required:['action'], properties:{
  action:{type:'string',enum:['list','create','update','pause','resume','cancel','complete']},
  id:{type:'string',maxLength:256}, name:{type:'string',maxLength:160}, instructions:{type:'string',maxLength:8000},
  cron:{type:'string',maxLength:120}, timezone:{type:'string',maxLength:100}, ends_at:{type:['string','null'],maxLength:64},
  notification:{type:'string',enum:['always','changes']}, reason:{type:'string',maxLength:2000},
  notify:{type:'boolean'}, summary:{type:'string',maxLength:2000}, message:{type:'string',maxLength:16000},
} } as const

export function scheduleOperation(input: unknown): ScheduleAction {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid schedule arguments.')
  const value = input as Record<string,unknown>
  if (!SCHEDULE_TOOL_PARAMETERS.properties.action.enum.some(action=>action===value.action)) throw new Error('Invalid schedule action.')
  for (const [key,item] of Object.entries(value)) {
    if (!Object.hasOwn(SCHEDULE_TOOL_PARAMETERS.properties,key)) throw new Error('Unknown schedule field: '+key)
    if (key==='ends_at' && item===null) continue
    if (key==='notify' ? typeof item!=='boolean' : typeof item!=='string') throw new Error('Invalid schedule field: '+key)
    const schema = SCHEDULE_TOOL_PARAMETERS.properties[key as keyof typeof SCHEDULE_TOOL_PARAMETERS.properties]
    if (typeof item==='string' && 'maxLength' in schema && item.length>schema.maxLength) throw new Error('Schedule field too long: '+key)
  }
  if (value.notification!==undefined && !['always','changes'].includes(String(value.notification))) throw new Error('Invalid notification policy.')
  if (value.action==='create' && (!['name','instructions','cron','timezone','reason'].every(key=>typeof value[key]==='string' && (value[key] as string).trim()) || !Object.hasOwn(value,'ends_at'))) throw new Error('Create requires name, instructions, cron, timezone, reason and ends_at.')
  if (['update','pause','resume','cancel'].includes(String(value.action)) && !String(value.id||'').trim()) throw new Error('Schedule id required.')
  if (value.action==='complete' && (typeof value.notify!=='boolean' || !String(value.summary||'').trim() || value.notify && !String(value.message||'').trim())) throw new Error('Complete requires summary, notify, and message when notifying.')
  return value as unknown as ScheduleAction
}

export type RuntimeScheduleExecutor = (input: {sessionId:string;runId:string;toolCallId:string;operation:ScheduleAction}, signal?:AbortSignal) => Promise<Record<string,unknown>>
