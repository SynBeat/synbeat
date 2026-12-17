import { localText } from './language'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type RoomCloudTask } from './api'
import { isAppVisible } from './mobileNative'
import { isActiveRoomCloudTask } from './roomExecutionAuthority'

import {privateUnreadCounts,type UnreadRow,type PrivateUnreads,type VisibleSession} from './conversationVisibility'

export type AgentActivity = { id:string; subjectId:string; agentId:string; sessionId?:string; name:string; state:'working'|'approval'; approvals:Array<{id:string;summary:string}> }
type Source = { visibleSession?:VisibleSession; foregroundRoom?: {id:string; tasks:RoomCloudTask[]}; hubPrivate?:boolean; agents:Array<{id:string;name:string}>;rooms:Array<{id:string;name:string;workspaceId?:string;taskBackend:'cloud'|'legacy'|'unavailable'}>;live:()=>Array<{agentId:string;sessionId:string}> }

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
  useEffect(()=>{
    let disposed=false,polling=false,dirty=false,timer:ReturnType<typeof setTimeout>
    let nextRoomPollAt=0
    let previousRooms=''
    let accessRevision=0
    let forceRoomRead=false
    let localUnreads:UnreadRow[]=[],hubUnreads:UnreadRow[]=[]
    const poll=async()=>{
      if(disposed)return
      if(polling){dirty=true;return}
      if(!isAppVisible()){timer=setTimeout(()=>void poll(),2500);return}
      polling=true;dirty=false
      const forceRead=forceRoomRead
      forceRoomRead=false
      const revision=accessRevision
      const current=latest.current
      // Progressive roster updates must not start overlapping room sweeps.
      const roomKey=current.rooms.map(room=>`${room.id}:${room.taskBackend}`).sort().join(',')
      if(roomKey!==previousRooms){previousRooms=roomKey;nextRoomPollAt=0}
      const next:AgentActivity[]=[]
      try{
        if(window.synbeatDesktop){
          const status=await api.privateActivity()
          for(const run of status.items){const agent=current.agents.find(item=>item.id===run.agent_id);if(agent)next.push({id:run.run_id,subjectId:`agent:${agent.id}`,agentId:agent.id,sessionId:run.session_id,name:agent.name,state:run.approvals.length?'approval':'working',approvals:run.approvals})}
          if(status.unreads)localUnreads=status.unreads
        }else{
          await Promise.all(current.live().map(async run=>{
            const agent=current.agents.find(item=>item.id===run.agentId);if(!agent)return
            const approvals=await api.approvals(agent.id,run.sessionId).catch(()=>({items:[]}))
            next.push({id:`private:${agent.id}`,subjectId:`agent:${agent.id}`,agentId:agent.id,sessionId:run.sessionId,name:agent.name,state:approvals.items.length?'approval':'working',approvals:approvals.items})
          }))
        }
      }catch{next.push(...activityRef.current.filter(item=>item.subjectId.startsWith('agent:')))}
      if (current.hubPrivate && current.agents.length) {
        try {
          const {items,unreads} = await api.hubPrivateActivity()
          if(unreads)hubUnreads=unreads
          for (const run of items) {
            const agent = current.agents.find(item => item.id === run.agent_id)
            if (!agent) continue
            const local = next.find(item => item.agentId === agent.id && item.sessionId === run.session_id)
            if (local) {
              if (run.approvals.length && !local.approvals.length) { local.approvals = run.approvals; local.state = 'approval' }
            } else next.push({id:run.id,subjectId:`agent:${agent.id}`,agentId:agent.id,sessionId:run.session_id,name:agent.name,state:run.approvals.length?'approval':'working',approvals:run.approvals})
          }
        } catch { /* Local activity remains available while Hub is unreachable. */ }
      }
      if(!disposed)setRows({local:localUnreads,hub:hubUnreads})
      // Idle rooms do not need a full job/approval sweep every 2.5 seconds.
      // Private activity stays responsive; active rooms keep the fast cadence.
      const pollRooms=forceRead || Date.now()>=nextRoomPollAt
      if(!pollRooms)next.push(...activityRef.current.filter(item=>item.subjectId.startsWith('room:')))
      // Limit simultaneous room queries instead of a request burst in large organizations.
      for(let offset=0;pollRooms&&offset<current.rooms.length;offset+=4){
        if(disposed)return
        await Promise.all(current.rooms.slice(offset,offset+4).map(async room=>{
          try{
            if(room.taskBackend==='unavailable')return
            if(room.taskBackend==='cloud'){
              // The open conversation already polls this room, including with its workbench closed.
              const foreground=latest.current.foregroundRoom
              const items=!forceRead && foreground?.id===room.id ? foreground.tasks : (await api.roomCloudTasks(room.id)).items
              for(const task of items.filter(isActiveRoomCloudTask)){
                const approvals=task.can_control?task.snapshot.approvals:[]
                next.push({id:`room:${room.id}:${task.id}`,subjectId:`room:${room.id}`,agentId:task.agent_id,name:task.agent_name,state:approvals.length?'approval':'working',approvals})
              }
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
      if(dirty)nextRoomPollAt=0
      else if(pollRooms)nextRoomPollAt=Date.now()+(next.some(item=>item.subjectId.startsWith('room:'))?2500:15000)
      if(!disposed){
        const allowed=new Set([...latest.current.agents.map(agent=>`agent:${agent.id}`),...latest.current.rooms.map(room=>`room:${room.id}`)])
        if(revision===accessRevision)activityRef.current=next.filter(item=>allowed.has(item.subjectId)).map(item => {
          const approvals = item.approvals.filter(approval => !resolved.current.has(approval.id))
          return { ...item, approvals, state: approvals.length ? 'approval' : 'working' }
        });setActivity(activityRef.current);timer=setTimeout(()=>void poll(),dirty?0:2500)
      }
      polling=false
    }
    const invalidate=(event:Event)=>{
      const data=(event as CustomEvent<{type?:string;approval_id?:string;status?:string;workspace_id?:string}>).detail
      if(!['execution.changed','approval.changed','agent.history.changed','hub.reconnected','workspace.access.changed','team.room.members.changed','workspace.changed','team.room.changed'].includes(data?.type||''))return
      if(data.type==='workspace.access.changed'){
        accessRevision++
        const affected=new Set(latest.current.rooms.filter(room=>room.workspaceId===data.workspace_id).map(room=>'room:'+room.id))
        activityRef.current=activityRef.current.filter(item=>!affected.has(item.subjectId));setActivity(activityRef.current)
      }
      if(data.type==='approval.changed'&&data.approval_id&&data.status!=='pending')resolveApproval(data.approval_id)
      forceRoomRead=true;nextRoomPollAt=0;clearTimeout(timer);void poll()
    }
    const resume=()=>{clearTimeout(timer);void poll()}
    document.addEventListener('visibilitychange',resume)
    window.addEventListener('synbeat:resume',resume)
    window.addEventListener('synbeat:private-read',resume)
    window.addEventListener('synbeat:hub-event',invalidate)
    void poll()
    return()=>{disposed=true;clearTimeout(timer);window.removeEventListener('synbeat:hub-event',invalidate);document.removeEventListener('visibilitychange',resume);window.removeEventListener('synbeat:resume',resume);window.removeEventListener('synbeat:private-read',resume)}
  },[])
  return {activity,unreads,resolveApproval}
}
