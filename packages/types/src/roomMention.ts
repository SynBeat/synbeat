export type RoomMention = {start:number;end:number;name:string;known:boolean}
export type RoomMentionPick = {start:number;kind:'user'|'agent';id:string}
export type RoomMentionEntity=RoomMention & ({kind:'unknown'}|RoomMentionPick)

const boundary = /[\s,.;:!?，。！？、；：)\]}）】」』]/u
/** Match complete roster names (including spaces), keeping punctuation outside
 * the span. Do not turn mailbox domains or nested @s into dispatches. */
export function roomMentions(text:string, names:readonly string[],selected:ReadonlySet<number>=new Set()):RoomMention[] {
  const roster=[...new Set(names.filter(Boolean))].sort((a,b)=>b.length-a.length)
  const result:RoomMention[]=[]
  for(let start=text.indexOf('@');start>=0;start=text.indexOf('@',start+1)) {
    const before=text[start-1]??''
    if(before==='@'||text[start+1]==='@') continue
    const rest=text.slice(start+1)
    if(!rest||boundary.test(rest[0])) continue
    if(/\w/.test(before)&&((!selected.has(start)&&/^[\w-]/.test(rest))||/^[^\s@,，。]+\.[\p{L}\d]/u.test(rest))) continue
    const found=roster.find(name=>rest.startsWith(name)&&(!rest[name.length]||boundary.test(rest[name.length])))
    const name=found??rest.match(/^[^\s@,.;:!?，。！？、；：)\]}）】」』]+/u)?.[0]
    if(!name||rest[name.length]==='@') continue
    const end=start+1+name.length
    result.push({start,end,name,known:found!==undefined})
    start=end-1
  }
  return result
}

export function hasMention(text:string,name:string) {
  return roomMentions(text,[name]).some(item=>item.known)
}

export function resolveRoomMentions(text:string,roster:(Omit<RoomMentionPick,'start'>&{name:string})[],picks:RoomMentionPick[]) {
  const selected=new Map(picks.map(p=>[p.start,p]))
  if(selected.size!==picks.length) return {error:'invalid'} as const
  const entities:RoomMentionEntity[]=[]
  for(const span of roomMentions(text,roster.map(t=>t.name),new Set(selected.keys()))) {
    const pick=selected.get(span.start)
    const matches=roster.filter(t=>t.name===span.name)
    if(!pick&&matches.length>1) return {error:'ambiguous'} as const
    const target=pick?matches.find(t=>t.kind===pick.kind&&t.id===pick.id):matches[0]
    if(pick&&!target) return {error:'invalid'} as const
    entities.push(target?{...span,id:target.id,kind:target.kind}:{...span,kind:'unknown'})
    selected.delete(span.start)
  }
  if(selected.size) return {error:'invalid'} as const
  return {entities} as const
}
