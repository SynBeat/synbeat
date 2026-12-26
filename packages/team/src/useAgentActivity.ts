import { localText } from './language'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type RoomCloudTask } from './api'
import { isAppVisible } from './mobileNative'
import { sameContent } from './pollGuards'
import { cloudRoomActivity } from './roomActivity'
import { activityReads, fallbackInterval, hubEvent } from './hubEventPoll'

import {privateUnreadCounts,type PrivateUnreads,type UnreadRow,type VisibleSession} from './conversationVisibility'

export type AgentActivity = { id:string; subjectId:string; agentId:string; sessionId?:string; name:string; state:'working'|'approval'; approvals:Array<{id:string;summary:string}> }
type Source = { visibleSession?:VisibleSession; foregroundRoom?: {id:string; tasks:RoomCloudTask[]}; hubPrivate?:boolean; agents:Array<{id:string;name:string}>;rooms:Array<{id:string;name:string;workspaceId?:string;taskBackend:'cloud'|'legacy'|'unavailable'}>;live:()=>Array<{agentId:string;sessionId:string}>;roomActivity?:boolean;pushedEvents?:boolean }

/** One global poll keeps background work and approvals discoverable outside its chat. */
export function useAgentActivity(source:Source) {
  const [activity,setActivity]=useState<AgentActivity[]>([])
  const [rows,setRows]=useState<PrivateUnreads>({hub:[],local:[]})
  const {visibleSession}=source
  const unreads=useMemo(()=>privateUnreadCounts(rows,visibleSession),[rows,visibleSession?.agentId,visibleSession?.sessionId,visibleSession?.storage])
  const latest=useRef(source);latest.current=source
  const activityRef=useRef<AgentActivity[]>([])
  const resolved = useRef(new Set<string>())
  const resolveApproval = useCallback((id: string) => {
    resolved.current.add(id)
    activityRef.current = activityRef.current.map(item => {
      const approvals = item.approvals.filter(approval => !resolved.current.has(approval.id))
      return { ...item, approvals, state: approvals.length ? 'approval' : 'working' }
    })
    setActivity(activityRef.current)
  }, [])
  const rereadHub=useRef<(()=>void)|undefined>(undefined)
  // The Hub leaves the conversation on screen out of its Agent's badge, and is told which one that
  // is with each read. Another conversation coming on screen is read for at once.
  const onscreen=visibleSession?.storage==='hub'?`${visibleSession.agentId}:${visibleSession.sessionId}`:''
  const onscreenBefore=useRef(onscreen)
  useEffect(()=>{
    if(onscreen&&onscreen!==onscreenBefore.current)rereadHub.current?.()
    onscreenBefore.current=onscreen
  },[onscreen])
  useEffect(()=>{
    let disposed=false,polling=false,dirty=false,timer:ReturnType<typeof setTimeout>
    // Each read keeps its own next time, and the round waits for the earliest of them.
    let nextRoomPollAt=0,nextLocalPollAt=0,nextHubPollAt=0
    let previousRooms=''
    let accessRevision=0
    let forceRoomRead=false,forceLocal=false,forceHub=false
    // The revision of the task list last shown for a room; the Hub sends the list again only after it changed.
    const roomRevisions=new Map<string,string>()
    let roomRevision:string|undefined
    // A Hub without the unread count of the conversation on screen is asked per session, as before.
    let bySession=false
    // What each source answered last. A source that is not read in a round, or that cannot be
    // read, keeps what it answered, as the list keeps what it found for a room.
    let localItems:AgentActivity[]=[],hubItems:AgentActivity[]=[]
    let localUnreads:UnreadRow[]=[],hubUnreads:UnreadRow[]=[],hubShown:UnreadRow|null=null
    // The Agents the Hub was last asked about. Until the roster has them its answer names Agents
    // the list cannot show, so it is asked again as soon as another one appears.
    let hubAsked=''
    const poll=async()=>{
      if(disposed)return
      if(polling){dirty=true;return}
      if(!isAppVisible()){timer=setTimeout(()=>void poll(),2500);return}
      polling=true;dirty=false
      const current=latest.current
      const asked=(current.hubPrivate?'hub':'')+current.agents.map(agent=>agent.id).sort().join(',')
      const readLocal=forceLocal||Date.now()>=nextLocalPollAt,readHub=forceHub||asked!==hubAsked||Date.now()>=nextHubPollAt,forceRead=forceRoomRead
      hubAsked=asked
      forceLocal=false;forceHub=false;forceRoomRead=false
      const revision=accessRevision
      // Progressive roster updates must not start overlapping room sweeps.
      // A foreground room uses its own poll. On leaving it, the aggregate revision may refer
      // to a different snapshot from the one we displayed for that room.
      const roomKey=(current.foregroundRoom?.id??'')+'|'+current.rooms.map(room=>`${room.id}:${room.taskBackend}`).sort().join(',')
      if(roomKey!==previousRooms){
        previousRooms=roomKey;nextRoomPollAt=0
        roomRevision=undefined;roomRevisions.clear()
      }
      const local:AgentActivity[]=[],hub:AgentActivity[]=[]
      // A Hub that could not be asked is asked again soon, not after the long interval.
      let hubAgain=false
      if(readLocal){
        try{
          if(window.synbeatDesktop){
            const status=await api.privateActivity()
            for(const run of status.items){const agent=current.agents.find(item=>item.id===run.agent_id);if(agent)local.push({id:run.run_id,subjectId:`agent:${agent.id}`,agentId:agent.id,sessionId:run.session_id,name:agent.name,state:run.approvals.length?'approval':'working',approvals:run.approvals})}
            if(status.unreads)localUnreads=status.unreads
          }else{
            await Promise.all(current.live().map(async run=>{
              const agent=current.agents.find(item=>item.id===run.agentId);if(!agent)return
              const approvals=await api.approvals(agent.id,run.sessionId).catch(()=>({items:[]}))
              local.push({id:`private:${agent.id}`,subjectId:`agent:${agent.id}`,agentId:agent.id,sessionId:run.sessionId,name:agent.name,state:approvals.items.length?'approval':'working',approvals:approvals.items})
            }))
          }
          localItems=local
        }catch{ /* This device keeps what it answered while it cannot be asked. */ }
      }
      if(readHub){
        if(current.hubPrivate&&current.agents.length){
          // Asked for the conversation on screen as it is now, not as it was when the round began.
          const onscreen=latest.current.visibleSession?.storage==='hub'?latest.current.visibleSession:undefined
          try{
            const answer=await api.hubPrivateActivity(onscreen,bySession)
            if(!bySession&&answer.visible===undefined)bySession=true
            if(answer.unreads)hubUnreads=answer.unreads
            hubShown=answer.visible??null
            for(const run of answer.items){
              const agent=current.agents.find(item=>item.id===run.agent_id)
              if(agent)hub.push({id:run.id,subjectId:`agent:${agent.id}`,agentId:agent.id,sessionId:run.session_id,name:agent.name,state:run.approvals.length?'approval':'working',approvals:run.approvals})
            }
            hubItems=hub
          }catch{hubAgain=true /* What the Hub runs stays as last read while it cannot be asked. */}
        }else{hubItems=[];hubShown=null}
      }
      if(readLocal||readHub){
        if(!disposed)setRows(previous=>sameContent(previous,{local:localUnreads,hub:hubUnreads,shown:hubShown})?previous:{local:localUnreads,hub:hubUnreads,shown:hubShown})
      }
      // A task the Hub runs in a conversation this device also reports keeps that entry and adds what waits in it.
      const next:AgentActivity[]=localItems.map(item=>({...item}))
      for(const item of hubItems){
        const own=next.find(entry=>entry.agentId===item.agentId&&entry.sessionId===item.sessionId)
        if(own){if(item.approvals.length&&!own.approvals.length){own.approvals=item.approvals;own.state='approval'}}
        else next.push(item)
      }
      // Idle rooms do not need a full job/approval sweep every 2.5 seconds.
      // Private activity stays responsive; active rooms keep the fast cadence.
      const pollRooms=forceRead || Date.now()>=nextRoomPollAt
      if(!pollRooms)next.push(...activityRef.current.filter(item=>item.subjectId.startsWith('room:')))
      // A Hub that serves it answers for every room at once, in place of a request per room. The
      // answer keeps its revision: an unchanged one carries nothing, and what was found before holds.
      let everywhere:{items:RoomCloudTask[];unchanged?:boolean;revision?:string}|undefined
      if(pollRooms&&current.roomActivity&&current.rooms.some(room=>room.taskBackend==='cloud')){
        try{everywhere=await api.roomActivity(forceRead?undefined:roomRevision)}catch{ /* Each room is read on its own below. */ }
        roomRevision=everywhere?.revision
        if(everywhere)roomRevisions.clear()
      }
      // Limit simultaneous room queries instead of a request burst in large organizations.
      for(let offset=0;pollRooms&&offset<current.rooms.length;offset+=4){
        if(disposed)return
        await Promise.all(current.rooms.slice(offset,offset+4).map(async room=>{
          try{
            if(room.taskBackend==='unavailable')return
            if(room.taskBackend==='cloud'){
              // The open conversation already polls this room, including with its workbench closed.
              // It is read from that, whichever way the Hub answered for every other room.
              const shown=!forceRead && latest.current.foregroundRoom?.id===room.id
              let answer:{items:RoomCloudTask[];unchanged?:boolean;revision?:string}|undefined
              if(everywhere)answer={items:everywhere.unchanged?[]:everywhere.items.filter(task=>task.room_id===room.id),unchanged:Boolean(everywhere.unchanged)}
              else if(!shown)answer=await api.roomCloudTasks(room.id,undefined,roomRevisions.get(room.id))
              if(!everywhere&&answer?.revision)roomRevisions.set(room.id,answer.revision)
              next.push(...cloudRoomActivity(room.id,activityRef.current,shown?latest.current.foregroundRoom?.tasks:undefined,answer))
              return
            }
            const [jobs,approvals]=await Promise.all([api.roomActiveJobs(room.id),api.roomApprovals(room.id)])
            const active=jobs.items.filter(job=>['running','queued','retry_wait','cancel_requested'].includes(job.status))
            const agentIds=new Set([...active.map(job=>job.agent_id),...approvals.items.map(item=>item.agent_id)])
            for(const agentId of agentIds){
              const pending=approvals.items.filter(item=>item.agent_id===agentId)
              next.push({id:`room:${room.id}:${agentId}`,subjectId:`room:${room.id}`,agentId,name:pending[0]?.agent_name||active.find(job=>job.agent_id===agentId)?.agent_name||localText("Agent", "智能体"),state:pending.length?'approval':'working',approvals:pending})
            }
          }catch{next.push(...activityRef.current.filter(item=>item.subjectId===`room:${room.id}`))}
        }))
      }
      // A read that another request interrupted is not pushed out: the flags set since say it is due.
      if(readLocal&&!forceLocal)nextLocalPollAt=Date.now()+2500
      // The Hub is asked again at once when it says something changed. Behind that, what runs is
      // read again after 5 seconds and an idle account after 30; without pushed events every 2.5.
      if(readHub&&!forceHub)nextHubPollAt=Date.now()+(hubAgain?2500:fallbackInterval(Boolean(current.pushedEvents),next.some(item=>item.subjectId.startsWith('agent:'))?5000:30_000,2500))
      if(pollRooms&&!forceRoomRead)nextRoomPollAt=Date.now()+(next.some(item=>item.subjectId.startsWith('room:'))?2500:15000)
      if(!disposed){
        const allowed=new Set([...latest.current.agents.map(agent=>`agent:${agent.id}`),...latest.current.rooms.map(room=>`room:${room.id}`)])
        if(revision===accessRevision)activityRef.current=next.filter(item=>allowed.has(item.subjectId)).map(item => {
          const approvals = item.approvals.filter(approval => !resolved.current.has(approval.id))
          return { ...item, approvals, state: approvals.length ? 'approval' : 'working' }
        });setActivity(previous=>sameContent(previous,activityRef.current)?previous:activityRef.current);timer=setTimeout(()=>void poll(),dirty?0:Math.max(0,Math.min(nextLocalPollAt,nextHubPollAt,nextRoomPollAt)-Date.now()))
      }
      polling=false
    }
    rereadHub.current=()=>{forceHub=true;nextHubPollAt=0;clearTimeout(timer);void poll()}
    const invalidate=(event:Event)=>{
      const data=hubEvent(event) as {type?:string;approval_id?:string;status?:string;workspace_id?:string;room_id?:string}|undefined
      const reads=activityReads(data)
      if(!reads||!data)return
      if(data.type==='workspace.access.changed'){
        accessRevision++
        const affected=new Set(latest.current.rooms.filter(room=>room.workspaceId===data.workspace_id).map(room=>'room:'+room.id))
        activityRef.current=activityRef.current.filter(item=>!affected.has(item.subjectId));setActivity(activityRef.current)
      }
      if(data.type==='approval.changed'&&data.approval_id&&data.status!=='pending')resolveApproval(data.approval_id)
      // Only what the event can change is read again. A private job or session no longer makes
      // every member of a room with running work read their own conversations, and a change to a
      // room no longer makes them read what is unread in private ones.
      if(reads.private){forceLocal=true;forceHub=true;nextLocalPollAt=0;nextHubPollAt=0}
      if(reads.rooms){forceRoomRead=true;nextRoomPollAt=0}
      clearTimeout(timer);void poll()
    }
    const resume=()=>{forceLocal=true;forceHub=true;nextLocalPollAt=0;nextHubPollAt=0;clearTimeout(timer);void poll()}
    document.addEventListener('visibilitychange',resume)
    window.addEventListener('synbeat:resume',resume)
    window.addEventListener('synbeat:private-read',resume)
    window.addEventListener('synbeat:hub-event',invalidate)
    void poll()
    return()=>{disposed=true;rereadHub.current=undefined;clearTimeout(timer);window.removeEventListener('synbeat:hub-event',invalidate);document.removeEventListener('visibilitychange',resume);window.removeEventListener('synbeat:resume',resume);window.removeEventListener('synbeat:private-read',resume)}
  },[])
  return {activity,unreads,resolveApproval}
}
