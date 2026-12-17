/** Versioned history exchange. No credentials, host paths, files or execution grants. */
export interface SharedConversationMessage {
  role: string
  content: string
  tool_name?: string | null
  tool_call_id?: string | null
  is_error?: boolean | number
  created_at: string
}
export interface SharedConversationRun {
  /** Assigned by the Hub on download; ignored on upload. */
  history_order?: number
  id: string
  state: 'completed' | 'failed' | 'cancelled'
  started_at: string
  ended_at: string
  failure_message: string
  messages: SharedConversationMessage[]
}
export interface SharedConversationUpload {
  version: 1
  device_id: string
  session: { id: string; title: string | null; created_at: string }
  run?: SharedConversationRun
}
export function sharedConversationUpload(value: unknown): SharedConversationUpload {
  const v = value as SharedConversationUpload
  const id = (s: unknown) => typeof s === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(s)
  const date = (s: unknown) => typeof s === 'string' && s.length <= 40 && Number.isFinite(Date.parse(s))
  if (!v || v.version !== 1 || !id(v.device_id) || !v.session || !id(v.session.id) || !date(v.session.created_at)
    || !(v.session.title === null || typeof v.session.title === 'string' && v.session.title.length <= 200)) throw new Error('会话同步格式无效。')
  const r = v.run
  const roles = new Set(['user', 'assistant', 'reasoning', 'toolCall', 'toolResult', 'finalAnswer', 'segmentBoundary', 'userQueued', 'runtime.compaction'])
  if (r && (!id(r.id) || !['completed', 'failed', 'cancelled'].includes(r.state) || !date(r.started_at) || !date(r.ended_at)
    || typeof r.failure_message !== 'string' || r.failure_message.length > 64000 || !Array.isArray(r.messages) || r.messages.length > 10000
    || r.messages.some(m => !m || !roles.has(m.role) || typeof m.content !== 'string' || m.content.length > 2 * 1024 * 1024 || !date(m.created_at)
      || !(m.tool_name == null || typeof m.tool_name === 'string' && m.tool_name.length <= 256)
      || !(m.tool_call_id == null || typeof m.tool_call_id === 'string' && m.tool_call_id.length <= 512)
      || !(m.is_error === undefined || [true, false, 0, 1].includes(m.is_error))))) throw new Error('会话回合同步格式无效。')
  // Project only the protocol fields, never persist arbitrary client metadata.
  return { version: 1, device_id: v.device_id, session: { id: v.session.id, title: v.session.title, created_at: v.session.created_at }, ...(r ? { run: {
    id: r.id, state: r.state, started_at: r.started_at, ended_at: r.ended_at, failure_message: r.failure_message,
    messages: r.messages.map(m => ({ role: m.role, content: m.content, created_at: m.created_at, tool_name: m.tool_name || null, tool_call_id: m.tool_call_id || null, is_error: Boolean(m.is_error) })),
  } } : {}) }
}
