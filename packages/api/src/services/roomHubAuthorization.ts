import { getDatabase, getRawDatabase, HttpError, teamRoomAgentJobs, users, type AuthUserRow } from '@synbeat/core'
import { eq } from 'drizzle-orm'
import { requireRoomPermission, requireWorkspacePermission } from '../middleware/auth.js'
import { roomHasWorkspace } from './conversationWorkspaceBindings.js'
import { RoomWorkService } from './roomWorkService.js'
import { WorkAssistantService } from './workAssistantService.js'

export interface RoomHubAuthorization {
  organizationId: string
  workspaceId: string
  roomId: string
  agentId: string
  sessionId: string
  runId: string
  jobId: string
}

/** The room job, requester and Agent must still belong to this Run at use time. */
export function assertRoomHubAuthorization(scope: RoomHubAuthorization): AuthUserRow {
  const job = getRawDatabase().prepare(`
    SELECT j.requested_by_user_id AS requester,j.task_id AS taskId,j.work_delegation_id AS delegationId
    FROM team_room_agent_jobs j
    JOIN room_execution_admissions slots ON slots.job_id=j.id AND slots.run_id=?
      AND slots.node_id IS NULL AND slots.slot_held=1 AND slots.lease_until>?
    JOIN team_rooms t ON t.id=j.room_id AND t.organization_id=j.organization_id AND t.status='active'
    JOIN sessions s ON s.id=? AND s.id=j.session_id AND s.organization_id=j.organization_id AND s.room_id=j.room_id
      AND s.workspace_id=j.workspace_id AND s.agent_id=j.agent_id AND s.scope='group' AND s.closed_at IS NULL
    JOIN team_room_members a ON a.room_id=j.room_id AND a.organization_id=j.organization_id
      AND a.subject_id=j.agent_id AND a.subject_type='agent' AND a.status='active'
    JOIN memberships m ON m.organization_id=j.organization_id AND m.user_id=j.requested_by_user_id AND m.status='active'
    WHERE j.id=? AND j.organization_id=? AND j.room_id=? AND j.agent_id=? AND j.workspace_id=? AND j.status='running'
  `).get(scope.runId,new Date().toISOString(),scope.sessionId,scope.jobId,scope.organizationId,scope.roomId,scope.agentId,scope.workspaceId) as { requester: number; taskId: string | null; delegationId: string | null } | undefined
  const requester = job && getDatabase().select().from(users).where(eq(users.id,job.requester)).get()
  if (!requester || requester.status !== 'active') throw new HttpError(403,'群执行权限或成员关系已失效。')
  const user = { ...requester, __jwtPayload: { org_id: scope.organizationId } } as AuthUserRow
  const { room } = requireRoomPermission(user,scope.roomId)
  if (!roomHasWorkspace(room,scope.workspaceId)) throw new HttpError(409,'群工作空间已改变。')
  requireWorkspacePermission(user,scope.workspaceId,'read')
  if (job.taskId) {
    const record = getDatabase().select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id,scope.jobId)).get()
    if (!record) throw new HttpError(409,'群工作已结束。')
    new RoomWorkService().assertJob(record)
  }
  if (job.delegationId) new WorkAssistantService().teamJob(scope.organizationId,scope.roomId,job.delegationId,user.id)
  return user
}
