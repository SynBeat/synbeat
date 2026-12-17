import { localText } from './language'
import type { RoomJoinConsent } from '@synbeat/types'
import { api,type Room,type RoomMember } from './api'

export function teamEditAuthority(room:Room,members:RoomMember[]) {
  if(room.version===undefined)return {}
  return {version:room.version,members:members.filter(m=>m.subject_type==='agent').map(m=>{
    if(m.version===undefined||!m.grant_id)throw new Error(localText("Member permissions changed. Reopen team settings.", "成员授权已变化，请重新打开团队设置。"))
    return {agent_id:m.subject_id,version:m.version,grant_id:m.grant_id}
  })}
}

export async function loadAgentTeamConfiguration(roomId:string,signal?:AbortSignal) {
  const [room,members]=await Promise.all([api.room(roomId,signal),api.roomMembers(roomId,signal)])
  return {room,members:members.items,authority:teamEditAuthority(room,members.items),
    agentIds:members.items.filter(member=>member.subject_type==='agent').map(member=>member.subject_id)}
}

/** Apply a member change through the existing team configuration/authorization path. */
export async function changeAgentTeamMember(roomId: string, agentId: string, operation: 'add' | 'remove', authorizeExecution?: RoomJoinConsent) {
  // Re-read both configuration and membership so a stale drawer cannot
  // silently revert a recent rename, steward change, or member addition.
  const {room:latest,agentIds:ids,authority} = await loadAgentTeamConfiguration(roomId)
  if (operation === 'remove' && agentId === latest.steward_agent_id) throw new Error(localText("Choose a new coordinator in team settings before removing this one.", "请先在团队设置中更换管家，再移出原管家。"))
  const next = operation === 'add' ? [...new Set([...ids, agentId])] : ids.filter(id => id !== agentId)
  if (next.length < 2 || next.length > 8) throw new Error(localText("An agent team needs 2–8 members.", "智能体团队需要保留 2–8 个成员。"))
  return api.updateAgentTeam(roomId, { name: latest.name, description: latest.description, steward_agent_id: latest.steward_agent_id || '', agent_ids: next,
    ...authority, ...(operation==='add' && latest.execution_capabilities?.cloud_tasks && authorizeExecution!==undefined
      ? {authorize_agent_execution:authorizeExecution} : {}) })
}
