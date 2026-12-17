import { existsSync, lstatSync } from 'node:fs'
import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { organizationIdForUser, requireRoomPermission, requireWorkspacePermission } from '../middleware/auth.js'
import { roomAgentPath, roomSharedDir } from '../workspacePaths.js'

export type GroupFileSpace = { id: string; name: string; storage: 'hub'; agent_id?: string; read_only: boolean; busy?: boolean }
export function groupFileScope(user: AuthUserRow, id: string, write = false) {
  const match = /^group-(shared|agent):([^:]+)(?::(.+))?$/.exec(id)
  if (!match) return undefined
  const [, kind, workspaceId, agentId] = match
  if ((kind === 'agent') !== Boolean(agentId)) throw new HttpError(404, '文件区不存在。')
  requireWorkspacePermission(user, workspaceId, write ? 'write' : 'read')
  const db = getRawDatabase(), org = organizationIdForUser(user)
  const rooms = db.prepare('SELECT r.id FROM team_rooms r LEFT JOIN room_workspace_resources x ON x.room_id=r.id AND x.organization_id=r.organization_id WHERE r.organization_id=? AND (r.workspace_id=? OR x.workspace_id=?)').all(org, workspaceId, workspaceId) as Array<{id:string}>
  const room = rooms.find(candidate => { try { requireRoomPermission(user, candidate.id); return !agentId || Boolean(db.prepare("SELECT 1 FROM team_room_members WHERE organization_id=? AND room_id=? AND subject_type='agent' AND subject_id=? AND status='active'").get(org,candidate.id,agentId)) } catch { return false } })
  if (!room) throw new HttpError(403, '无权访问这个群文件区。')
  if (kind === 'shared') return { workspaceId, root: roomSharedDir(workspaceId) }
  const agent = db.prepare("SELECT a.id FROM agents a JOIN team_room_members m ON m.subject_id=a.id AND m.organization_id=a.organization_id JOIN team_rooms r ON r.id=m.room_id LEFT JOIN room_workspace_resources x ON x.room_id=r.id AND x.organization_id=r.organization_id WHERE a.organization_id=? AND a.id=? AND a.created_by=? AND m.subject_type='agent' AND m.status='active' AND r.id=? AND (r.workspace_id=? OR x.workspace_id=?) LIMIT 1").get(org, agentId, user.username, room.id, workspaceId, workspaceId)
  if (!agent) throw new HttpError(403, '只能访问自己在本群的智能体工作区。')
  const busy = Boolean(db.prepare("SELECT 1 FROM team_room_agent_jobs j JOIN team_rooms r ON r.id=j.room_id WHERE j.organization_id=? AND j.agent_id=? AND COALESCE(j.workspace_id,r.workspace_id)=? AND j.status IN ('running','cancel_requested') LIMIT 1").get(org, agentId, workspaceId))
  if (write && busy) throw new HttpError(409, '智能体正在使用这个工作区，请等待执行结束后编辑。')
  const root = roomAgentPath(workspaceId, agentId!)
  if (!existsSync(root)) throw new HttpError(404, '云端工作区尚未创建。')
  if (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) throw new HttpError(409, '工作区目录已变化。')
  return { workspaceId, root, agentId, busy }
}
export function roomFileSpaces(user: AuthUserRow, roomId: string, workspaceId?: string): GroupFileSpace[] {
  const { room, organizationId } = requireRoomPermission(user, roomId)
  const id = workspaceId || room.workspaceId, db = getRawDatabase()
  if (id !== room.workspaceId && !db.prepare('SELECT 1 FROM room_workspace_resources WHERE organization_id=? AND room_id=? AND workspace_id=?').get(organizationId, roomId, id)) throw new HttpError(403, '文件空间不属于本群。')
  const shared = `group-shared:${id}`
  groupFileScope(user, shared)
  let readOnly = false
  try { requireWorkspacePermission(user, id, 'write') } catch { readOnly = true }
  const items: GroupFileSpace[] = [{ id: shared, name: '群文件', storage: 'hub', read_only: readOnly }]
  const agents = db.prepare("SELECT a.id,a.name FROM agents a JOIN team_room_members m ON m.subject_id=a.id AND m.organization_id=a.organization_id WHERE m.organization_id=? AND m.room_id=? AND m.subject_type='agent' AND m.status='active' AND a.created_by=?").all(organizationId, roomId, user.username) as Array<{ id: string; name: string }>
  for (const agent of agents) {
    if (!existsSync(roomAgentPath(id, agent.id))) continue
    const key = `group-agent:${id}:${agent.id}`, scope = groupFileScope(user, key)!
    items.push({ id: key, name: `${agent.name} · 云端`, storage: 'hub', agent_id: agent.id, read_only: readOnly || Boolean(scope.busy), busy: scope.busy })
  }
  return items
}

/** Sharing is an owner-initiated upload, independent of any execution receipt. */
export function authorizeGroupFileShare(user: AuthUserRow, roomId: string, workspaceId: string, agentId: string) {
  const { room, organizationId } = requireRoomPermission(user, roomId)
  const db = getRawDatabase()
  if (workspaceId !== room.workspaceId && !db.prepare('SELECT 1 FROM room_workspace_resources WHERE organization_id=? AND room_id=? AND workspace_id=?').get(organizationId, roomId, workspaceId)) throw new HttpError(403, '文件空间不属于本群。')
  requireWorkspacePermission(user, workspaceId, 'write')
  const agent = db.prepare("SELECT a.id FROM agents a JOIN team_room_members m ON m.subject_id=a.id AND m.organization_id=a.organization_id WHERE a.organization_id=? AND a.id=? AND a.created_by=? AND m.room_id=? AND m.subject_type='agent' AND m.status='active'").get(organizationId, agentId, user.username, roomId)
  if (!agent) throw new HttpError(403, '只能共享自己在本群的智能体工作文件。')
  const busy = db.prepare("SELECT 1 FROM team_room_agent_jobs j JOIN team_rooms r ON r.id=j.room_id WHERE j.organization_id=? AND j.agent_id=? AND COALESCE(j.workspace_id,r.workspace_id)=? AND j.status IN ('running','cancel_requested') LIMIT 1").get(organizationId, agentId, workspaceId)
  if (busy) throw new HttpError(409, '智能体正在使用这个工作区，请等待执行结束后共享。')
  return { organizationId, roomId, workspaceId, agentId }
}
