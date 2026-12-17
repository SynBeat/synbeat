import { randomUUID } from 'node:crypto'
import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { privateConversationKind } from '@synbeat/types'
import { hubOpenCodeExecutable } from '@synbeat/harness'
import { organizationIdForUser, requireSessionPermission } from '../middleware/auth.js'
import { ensureAgentProject } from './agentProjectService.js'
import { CloudSandboxService } from './cloudSandboxService.js'

export function hubConversationPreference(sessionId:string,kind:'hub-loop'|'hub-device') {
  return kind==='hub-device'&&getRawDatabase().prepare('SELECT 1 FROM private_execution_bindings WHERE session_id=? AND enabled=1').get(sessionId)
    ? 'device_loop' as const : 'cloud_loop' as const
}

/** Hub creates the identity; execution consent is a separate, later operation. */
export class HubConversationService {
  create(user: AuthUserRow, agentId: string, input: unknown) {
    const value = input as Record<string, unknown>
    if (!value || Array.isArray(value) || typeof value.request_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(value.request_id)
      || Object.keys(value).some(key => key !== 'request_id')) throw new HttpError(422, '请提供有效的新会话请求标识。')
    if (user.token_use === 'worker' || (user as any).__jwtPayload?.token_use === 'worker') throw new HttpError(403, '新建私人会话需要用户身份。')
    const db = getRawDatabase(), org = organizationIdForUser(user)
    return db.transaction(() => {
      const agent = db.prepare('SELECT id,name,harness_kind FROM agents WHERE id=? AND organization_id=? AND created_by=?').get(agentId, org, user.username) as any
      if (!agent || !db.prepare("SELECT 1 FROM memberships WHERE organization_id=? AND user_id=? AND status='active'").get(org, user.id)) throw new HttpError(404, '智能体不可用。')
      const previous = db.prepare('SELECT session_id FROM hub_conversation_requests WHERE organization_id=? AND user_id=? AND agent_id=? AND request_id=?').get(org, user.id, agentId, value.request_id) as any
      const id = previous?.session_id || 'hub-' + randomUUID()
      if (!previous) {
        if (agent.harness_kind === 'opencode' && !hubOpenCodeExecutable()) throw new HttpError(503, '请在 Hub 主机安装并配置 OpenCode。')
        if (!['pi', 'dsh', 'opencode'].includes(agent.harness_kind)) throw new HttpError(422, '统一私人会话目前支持 Pi、DSH 和 OpenCode。')
        const workspace = ensureAgentProject(org, user, agent), now = new Date().toISOString()
        const deviceLoop = agent.harness_kind === 'dsh'
        const runtime = JSON.stringify({ type: agent.harness_kind, id, metadata: { execution_location: deviceLoop ? 'hub-device' : 'hub-loop', state: 'uninitialized' } })
        db.prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,workspace_id,scope,runtime_session_json,created_at) VALUES (?,?,?,?,?,'private',?,?)").run(id, org, agentId, user.id, workspace, runtime, now)
        // No FK: keep this idempotency tombstone after the conversation is deleted.
        db.prepare('INSERT INTO hub_conversation_requests VALUES (?,?,?,?,?)').run(org, user.id, agentId, value.request_id, id)
        if (deviceLoop) db.prepare('INSERT INTO shared_conversation_sessions VALUES (?,?,?,?,?,NULL)').run(id, org, user.id, agentId, '')
        // New Hub loops start in the agent's own cloud workspace. Device grants
        // and project-memory access still require an explicit selection.
        if (!deviceLoop) {
          const sandbox = new CloudSandboxService()
          if (sandbox.available()) sandbox.bind(user, agentId, id, { enabled: true, workspace_id: workspace, read_only: false, project_memory: false })
        }
      }
      const row = db.prepare('SELECT * FROM sessions WHERE id=? AND organization_id=? AND agent_id=? AND user_id=?').get(id, org, agentId, user.id) as any
      if (!row) throw new HttpError(410, '会话已删除，请重新新建会话。')
      requireSessionPermission(user, { id, userId: user.id, workspaceId: row.workspace_id, runtimeSessionJson: row.runtime_session_json })
      const kind = privateConversationKind(row.runtime_session_json)
      if (kind !== 'hub-loop' && kind !== 'hub-device') throw new HttpError(409, '会话类型已变化。')
      return { created: !previous, session: { id, system_session_id: id, agent_id: agentId, title: row.title, workspace_id: row.workspace_id,
        scope: 'private' as const, room_id: null, work_item_id: null, task_id: null, closed_at: row.closed_at, created_at: row.created_at,
        execution_kind: kind, execution_preference: hubConversationPreference(id,kind), shared: true, storage: 'hub' as const } }
    }).immediate()
  }
}
