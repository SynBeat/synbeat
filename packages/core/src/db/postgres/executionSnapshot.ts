import type {PrivateTaskEvent,PrivateTaskSnapshot} from '@synbeat/types'
import type {CompletedTurnInput} from './conversations.js'

/** A bounded reconnect snapshot. Full terminal history is published separately.
 * Approval state is always read from the live SQL approval ledger, never here. */
export function executionSnapshot(messages:CompletedTurnInput['messages'],phase:string,final=false,finalText?:string,
  extra?:{modelRequests?:{attempts:number;ok:number;retrying?:boolean;lastStatus?:number;lastError?:string};failureMessage?:string}):PrivateTaskSnapshot {
  const events:(PrivateTaskEvent & {position:number})[]=[],tools=new Map<string,Extract<PrivateTaskEvent,{kind:'tool'}>>()
  let output='',lastAnswer=''
  for(const [i,message] of messages.entries()) {
    if(message.role==='assistant'||message.role==='reasoning') {
      if(message.role==='assistant') {
        output=(output+message.content).slice(-65536)
        if(message.content.trim())lastAnswer=message.content.slice(-65536)
      }
      events.push({position:i,kind:message.role==='assistant'?'text':'thinking',text:message.content.slice(-32768)})
    } else if(message.role==='toolCall') {
      const id=message.toolCallId??'tool-'+i,event:Extract<PrivateTaskEvent,{kind:'tool'}> & {position:number}={position:i,kind:'tool',id:id.slice(0,200),name:(message.toolName??'tool').slice(0,200),input:message.content.slice(0,8192),state:'running'}
      tools.set(id,event);events.push(event)
    } else if(message.role==='toolResult') {
      const tool=tools.get(message.toolCallId??'')
      if(tool) {tool.state=message.isError?'failed':'completed';tool.result=message.content.slice(-16384)}
    }
    if(events.length>200) events.shift()
  }
  // A finished run never leaves a tool marked as still running.
  if(final) for(const tool of tools.values()) if(tool.state==='running') tool.state='failed'
  if(phase==='running') {
    const last=messages.at(-1)
    phase=last?.role==='reasoning'?'thinking':last?.role==='assistant'?'responding':last?.role==='toolCall'?'working':'waiting-model'
  }
  const activity=extra?.modelRequests
  const snapshot:PrivateTaskSnapshot={phase,output:output.slice(-32768),approvals:[],events,...(final?{final_text:finalText??lastAnswer}:{}),
    ...(activity&&activity.attempts>0?{model_requests:{attempts:activity.attempts,ok:activity.ok,
      ...(!final&&activity.retrying?{retrying:true}:{}),
      ...(activity.lastStatus?{last_status:activity.lastStatus}:{}),...(activity.lastError?{last_error:activity.lastError.slice(0,300)}:{})}}:{}),
    ...(extra?.failureMessage?{failure_message:extra.failureMessage}:{})}
  // JSON escaping can expand a character substantially. Bound encoded bytes,
  // not just JS string length, leaving room for PostgreSQL jsonb whitespace.
  while(events.length&&Buffer.byteLength(JSON.stringify(snapshot))>440000) events.shift()
  while(Buffer.byteLength(JSON.stringify(snapshot))>440000) {
    snapshot.output=snapshot.output.slice(-Math.floor(snapshot.output.length/2))
    if(snapshot.final_text) snapshot.final_text=snapshot.final_text.slice(-Math.floor(snapshot.final_text.length/2))
  }
  return snapshot
}
