import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { privateConversationKind } from '@synbeat/types'
import { organizationIdForUser, requireSessionPermission } from '../middleware/auth.js'

/** Shared authorization for private execution and its conversation-bound tools. */
export function privateExecutionSession(user:AuthUserRow,agentId:string,sessionId:string) {
  if((user as any).__jwtPayload?.token_use==='worker'||user.token_use==='worker')throw new HttpError(403,'私人任务需要用户身份。')
  const db=getRawDatabase()
  const row=db.prepare('SELECT s.*,a.created_by,a.harness_kind FROM sessions s JOIN agents a ON a.id=s.agent_id AND a.organization_id=s.organization_id WHERE s.id=? AND s.agent_id=? AND s.organization_id=? AND s.user_id=? AND a.created_by=?').get(sessionId,agentId,organizationIdForUser(user),user.id,user.username) as (Record<string,any> & {harness_kind:string;runtime_session_json:string|null})|undefined
  if(!row||row.scope!=='private'||row.room_id||row.work_item_id||row.task_id)throw new HttpError(404,'私人会话不存在。')
  if(!privateConversationKind(row.runtime_session_json)||row.closed_at||db.prepare('SELECT 1 FROM shared_conversation_sessions WHERE session_id=? AND deleted_at IS NOT NULL').get(sessionId))throw new HttpError(409,'此会话不使用统一执行环境或已结束。')
  requireSessionPermission(user,{id:row.id,userId:row.user_id,workspaceId:row.workspace_id,runtimeSessionJson:row.runtime_session_json})
  return row
}
