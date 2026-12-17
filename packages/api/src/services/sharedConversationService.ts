import { createHash } from 'node:crypto'
import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { privateConversationKind, sharedConversationUpload } from '@synbeat/types'

/** Projects authenticated device history into the same sessions/runs/messages used by Web. */
export class SharedConversationService {
  upload(user: AuthUserRow, organizationId: string, agent: { id: string; createdBy?: string; harnessKind: string }, workspaceId: string, input: unknown, claimedTaskId?: string) {
    if (agent.createdBy !== user.username || (user as any).__jwtPayload?.token_use === 'worker') throw new HttpError(404, 'Agent not found')
    let value
    try { value = sharedConversationUpload(input) } catch (e) { throw new HttpError(422, (e as Error).message) }
    const db = getRawDatabase(), { session, run } = value
    return db.transaction(() => {
      const state = db.prepare('SELECT * FROM shared_conversation_sessions WHERE session_id=?').get(session.id) as any
      const current = db.prepare('SELECT * FROM sessions WHERE id=?').get(session.id) as any
      const hubDevice = privateConversationKind(current?.runtime_session_json) === 'hub-device'
      if (state && (state.organization_id !== organizationId || state.user_id !== user.id || state.agent_id !== agent.id)) throw new HttpError(404, 'Session not found')
      if (state?.deleted_at) throw new HttpError(410, '会话已删除，不会重新上传。')
      if (!hubDevice || !run || run.id !== claimedTaskId) throw new HttpError(409, '只接受 Hub 已派发任务的回执。')
      if (current && (current.organization_id !== organizationId || current.user_id !== user.id || current.agent_id !== agent.id || current.scope !== 'private' || current.room_id || current.work_item_id || current.task_id)) throw new HttpError(404, 'Session not found')
      if (current && !state) throw new HttpError(409, '该会话由云端执行器管理，不能覆盖。')
      if (!current) throw new HttpError(404, 'Session not found')
      if (run) {
        const digest = createHash('sha256').update(JSON.stringify(run)).digest('hex')
        const receipt = db.prepare('SELECT * FROM shared_conversation_turns WHERE run_id=?').get(run.id) as any
        const old = db.prepare('SELECT id FROM runs WHERE id=?').get(run.id)
        if (receipt) {
          if (receipt.session_id !== session.id || receipt.digest !== digest) throw new HttpError(409, '已同步的回合不能被覆盖。')
        } else {
          if (old) throw new HttpError(409, '回合标识冲突。')
          db.prepare('INSERT INTO runs(id,organization_id,session_id,workspace_id,state,started_at,ended_at,failure_code,failure_message) VALUES (?,?,?,?,?,?,?,?,?)')
            .run(run.id, organizationId, session.id, workspaceId, run.state, run.started_at, run.ended_at, 'device-history', run.failure_message || null)
          const add = db.prepare('INSERT INTO messages(organization_id,run_id,role,content,tool_name,tool_call_id,is_error,created_at) VALUES (?,?,?,?,?,?,?,?)')
          for (const m of run.messages) add.run(organizationId, run.id, m.role, m.content, m.tool_name || null, m.tool_call_id || null, Number(Boolean(m.is_error)), m.created_at)
          const ordinal=Number((db.prepare('SELECT COALESCE(MAX(ordinal),0)+1 AS n FROM shared_conversation_turns WHERE session_id=?').get(session.id) as {n:number}).n)
          db.prepare('INSERT INTO shared_conversation_turns VALUES (?,?,?,?)').run(run.id, session.id, digest,ordinal)
          db.prepare('UPDATE shared_conversation_sessions SET device_id=? WHERE session_id=?').run(value.device_id, session.id)
          db.prepare('UPDATE sessions SET runtime_session_json=? WHERE id=?').run(JSON.stringify({type:agent.harnessKind,id:session.id,metadata:{execution_location:'hub-device',device_id:value.device_id}}),session.id)
        }
      }
      return { version: 1, session_id: session.id, run_id: run?.id || null, history_order:run?(db.prepare('SELECT ordinal FROM shared_conversation_turns WHERE run_id=?').get(run.id) as {ordinal:number}).ordinal:null, synced: true }
    })()
  }
}
