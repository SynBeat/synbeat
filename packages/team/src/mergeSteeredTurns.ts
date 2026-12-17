import type {AgentBlock} from './agentTurnPresentation'
export type TurnMessage={id:string;runId?:string;mine?:boolean;text?:string;author:string;time?:string;avatar?:string;accent?:string;avatarDataUrl?:string|null;avatarId?:string;blocks?:AgentBlock[];startedAt?:number;durationMs?:number;running?:boolean;finalText?:string;delivery?:string}
/** Presentation only: keep delivery and tool ownership in the original runtime rows. */
export function mergeSteeredTurns<T extends TurnMessage>(messages:T[]):T[]{
  const result:T[]=[]
  for(const message of messages){
    const previous=result.at(-1)
    if(previous?.blocks&&previous.runId&&previous.runId===message.runId){
      if(message.mine&&message.delivery!=='undelivered'){
        result[result.length-1]={...previous,blocks:[...previous.blocks,{kind:'steering',id:message.id,text:message.text||'',author:message.author,delivery:message.delivery==='steer_sending'?'sending':message.delivery==='steer_pending'?'pending':undefined,time:message.time,avatar:message.avatar,accent:message.accent,avatarDataUrl:message.avatarDataUrl,avatarId:message.avatarId}],finalText:undefined}
        continue
      }
      if(message.blocks){
        const startedAt=previous.startedAt??message.startedAt
        const durationMs=message.running?undefined:startedAt!==undefined&&message.startedAt!==undefined&&message.durationMs!==undefined?Math.max(0,message.startedAt-startedAt)+message.durationMs:(previous.durationMs??0)+(message.durationMs??0)
        result[result.length-1]={...message,id:previous.id,startedAt,durationMs,blocks:[...previous.blocks,...message.blocks]}
        continue
      }
    }
    result.push(message.blocks?{...message,blocks:[...message.blocks]}:message)
  }
  return result
}
