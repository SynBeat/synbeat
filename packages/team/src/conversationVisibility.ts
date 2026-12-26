/** A retained conversation under the phone list or a full-screen panel is not being read. */
export function isConversationVisible(view:{foreground:boolean;messagesPage:boolean;mobile:boolean;listOpen:boolean;detailsOpen:boolean;workbenchOpen:boolean}):boolean {
  return view.foreground && view.messagesPage && (!view.mobile || !(view.listOpen || view.detailsOpen || view.workbenchOpen))
}

/** Read only the committed room snapshot; list metadata may describe newer messages. */
export function visibleRoomReadSequence(view:{visible:boolean;loading:boolean;roomId?:string;loadedRoomId:string|null;subjectId?:string;loadedSubjectId?:string;messages:ReadonlyArray<{sequence?:number}>}):number {
  if(!view.visible||view.loading||!view.roomId||view.roomId!==view.loadedRoomId||view.subjectId!==view.loadedSubjectId)return 0
  return view.messages.reduce((latest,message)=>Math.max(latest,message.sequence??0),0)
}

/** A row without `session_id` is the unread count of a whole Agent. */
export type UnreadRow = { agent_id:string; session_id?:string; unread_count:number }
/** `shown` is how much is unread in the conversation on screen. A Hub that answers one count per
 *  Agent sends that one apart, since the list leaves the conversation on screen out of its Agent's badge. */
export type PrivateUnreads = { hub:UnreadRow[]; local:UnreadRow[]; shown?:UnreadRow|null }
export type VisibleSession = { agentId:string; sessionId:string; storage:'local'|'hub' }

export function privateUnreadCounts(rows:PrivateUnreads, visible?:VisibleSession) {
  const counts:Record<string,number>={}
  for(const storage of ['local','hub'] as const){
    for(const row of rows[storage]){
      if(visible?.storage===storage && row.agent_id===visible.agentId && row.session_id===visible.sessionId)continue
      const key='agent:'+row.agent_id
      counts[key]=(counts[key]??0)+row.unread_count
    }
  }
  const shown=rows.shown
  if(visible?.storage==='hub' && shown && shown.agent_id===visible.agentId && shown.session_id===visible.sessionId){
    const key='agent:'+visible.agentId
    counts[key]=Math.max(0,(counts[key]??0)-shown.unread_count)
  }
  return counts
}
