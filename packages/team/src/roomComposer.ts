import type {RoomMentionPick} from '@synbeat/types'

export type PickedMember=RoomMentionPick & {name:string}

export function mentionAt(text:string,caret:number) {
  const match=/@([^\s@]*)$/u.exec(text.slice(0,caret))
  if(!match||text[match.index-1]==='@'||/[.,;:!?，。；：！？、]/u.test(match[1])) return
  return {start:match.index,end:caret,query:match[1].toLowerCase()}
}

export function replaceMention(text:string,start:number,end:number,name:string) {
  const prefix=text.slice(0,start)
  const token=(/\w$/.test(prefix)&&/^\w/.test(name)?' ':'')+'@'+name
  const tail=text.slice(end)
  const value=prefix+token+(/^[ \t]/.test(tail)?'':' ')+tail
  return {value,start:prefix.length+token.length-name.length-1,caret:prefix.length+token.length+1}
}

/** Preserve a selected ID only while its original text range survives the edit. */
export function rebasePicks(old:string,next:string,picks:PickedMember[]) {
  let left=0,right=0
  while(left<Math.min(old.length,next.length)&&old[left]===next[left]) left++
  while(right<Math.min(old.length,next.length)-left&&old[old.length-right-1]===next[next.length-right-1]) right++
  return picks.flatMap(p=>p.start+p.name.length+1<=left?[p]:p.start>=old.length-right?[{...p,start:p.start+next.length-old.length}]:[])
}

export function removePickedMention(text:string,caret:number,picks:PickedMember[]) {
  const pick=picks.find(p=>{
    const end=p.start+1+p.name.length
    return (caret===end||caret===end+1&&text[end]===' ')&&text.slice(p.start,end)==='@'+p.name
  })
  if(pick) return {value:text.slice(0,pick.start)+text.slice(caret),caret:pick.start}
}
