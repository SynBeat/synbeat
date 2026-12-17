import { getRawDatabase } from '@synbeat/core'
import { conversationTitle } from '@synbeat/types'

/** Called only after a message has been accepted, within its existing transaction. */
export function ensureSessionTitle(organizationId: string, sessionId: string, message: string) {
  const row = getRawDatabase().prepare('SELECT title,scope FROM sessions WHERE organization_id=? AND id=?').get(organizationId, sessionId) as { title: string | null; scope: string } | undefined
  if (!row || row.title?.trim() || row.scope !== 'private') return
  const title = sessionDisplayTitle({ ...row, id: sessionId, organizationId }) || conversationTitle(message)
  if (title) getRawDatabase().prepare("UPDATE sessions SET title=? WHERE organization_id=? AND id=? AND scope='private' AND trim(COALESCE(title,''))=''").run(title, organizationId, sessionId)
}

/** Older untitled conversations get the same label without rewriting a user's title. */
export function sessionDisplayTitle(session: { id: string; organizationId: string; title?: string | null; scope?: string }) {
  if (session.title?.trim() || session.scope === 'group') return session.title || null
  const first = getRawDatabase().prepare(`SELECT substr(message,1,4096) AS message FROM (
    SELECT m.content AS message,m.created_at,0 AS source,m.id AS ordinal FROM messages m JOIN runs r ON r.id=m.run_id AND r.organization_id=m.organization_id WHERE r.organization_id=? AND r.session_id=? AND m.role='user'
    UNION ALL SELECT message,created_at,1,rowid FROM private_execution_tasks WHERE organization_id=? AND session_id=?
    UNION ALL SELECT message,created_at,2,rowid FROM native_runtime_tasks WHERE organization_id=? AND session_id=?
  ) ORDER BY created_at,source,ordinal LIMIT 1`).get(session.organizationId, session.id, session.organizationId, session.id, session.organizationId, session.id) as { message: string } | undefined
  return first ? conversationTitle(first.message) : null
}
