import {expect,it} from 'vitest'
import {privateUnreadCounts,isConversationVisible,visibleRoomReadSequence} from './conversationVisibility'
const chat={foreground:true,messagesPage:true,mobile:true,listOpen:false,detailsOpen:false,workbenchOpen:false}
it('keeps replies unread while the phone shows the list, details, or workbench',()=>{
  for(const panel of ['listOpen','detailsOpen','workbenchOpen'])expect(isConversationVisible({...chat,[panel]:true})).toBe(false)
  expect(isConversationVisible(chat)).toBe(true)
})
it('never reads a retained chat in the background or on another app page',()=>{
  expect(isConversationVisible({...chat,foreground:false})).toBe(false)
  expect(isConversationVisible({...chat,messagesPage:false})).toBe(false)
})
it('allows a visible desktop conversation beside the list and panels after resizing',()=>{
  expect(isConversationVisible({...chat,mobile:false,listOpen:true,detailsOpen:true,workbenchOpen:true})).toBe(true)
})

it.each(['group','agent_team'])('confirms only the displayed %s history after returning from the list',kind=>{
  const snapshot={visible:true,loading:false,roomId:kind,loadedRoomId:kind,subjectId:`room:${kind}`,loadedSubjectId:`room:${kind}`,messages:[{sequence:7},{sequence:8}]}
  for(const state of [{...chat,foreground:false},{...chat,listOpen:true},{...chat,detailsOpen:true},{...chat,workbenchOpen:true}]){
    expect(visibleRoomReadSequence({...snapshot,visible:isConversationVisible(state)})).toBe(0)
  }
  expect(visibleRoomReadSequence(snapshot)).toBe(8)
  // A later arrival advances the receipt only after it joins the rendered history.
  expect(visibleRoomReadSequence({...snapshot,messages:[...snapshot.messages,{sequence:9}]})).toBe(9)
  expect(visibleRoomReadSequence(snapshot)).toBe(8)
  expect(visibleRoomReadSequence({...snapshot,loading:true})).toBe(0)
  expect(visibleRoomReadSequence({...snapshot,roomId:'other'})).toBe(0)
  expect(visibleRoomReadSequence({...snapshot,loadedSubjectId:'room:other'})).toBe(0)
})

it('keeps stale unread polls for the visible session out of badges while counting other sessions',()=>{
  const rows={hub:[{agent_id:'a',session_id:'open',unread_count:1},{agent_id:'a',session_id:'other',unread_count:2}],
    local:[{agent_id:'a',session_id:'open',unread_count:3}]}
  const visible={agentId:'a',sessionId:'open',storage:'hub' as const}
  expect(privateUnreadCounts({hub:rows.hub.slice(0,1),local:[]},visible)['agent:a']??0).toBe(0)
  expect(privateUnreadCounts(rows,visible)['agent:a']).toBe(5)
  expect(privateUnreadCounts(rows)['agent:a']).toBe(6)
})
