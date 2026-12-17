import { localText } from './language'
/** SQL messages are persisted at completion; their creation time is not the
 * execution start. Explicit steering boundaries are handled by the caller. */
export function historyTurnStartedAt(row:{run_started_at?:string|null;created_at:string}):number {
  const started=Date.parse(row.run_started_at??'')
  return Number.isFinite(started)?started:Date.parse(row.created_at)
}

/** Start likely history while resolving the authoritative session selection. */
export async function loadSelectedConversation<S extends { id: string }, M>(
  candidateId: string | undefined,
  listSessions: () => Promise<S[]>,
  selectSession: (sessions: S[]) => S | null,
  readMessages: (id: string) => Promise<M>,
) {
  // Capture rejection immediately: the selected session may differ or listing may fail.
  const prefetched = candidateId
    ? readMessages(candidateId).then(value => ({ value }), error => ({ error }))
    : null
  const sessions = await listSessions()
  const current = selectSession(sessions)
  const cached = current?.id === candidateId && prefetched ? await prefetched : null
  if (cached && 'error' in cached) throw cached.error
  const messages = current ? cached && 'value' in cached ? cached.value : await readMessages(current.id) : null
  return { sessions, current, messages }
}

/** Keep pushes that arrived after the history request began, without duplicate echoes. */
export function mergeConversationRows<T extends { id?: string; ts?: string | null; sequence?:number }>(history: T[], incoming: T[]): T[] {
  return [...new Map([...history, ...incoming].map(row => [row.id, row])).values()]
    .sort((a, b) => a.sequence!==undefined&&b.sequence!==undefined?a.sequence-b.sequence:(a.ts || '').localeCompare(b.ts || ''))
}

export interface ConversationMessagePage<M> {
  items: M[]
  revision?: string
  unchanged?: boolean
  next_cursor?: string | null
}

/** SQL history is append-only and cursor-paged; legacy/local reads return one page. */
export async function collectConversationMessages<M>(first: ConversationMessagePage<M>, read: (after: string) => Promise<ConversationMessagePage<M>>) {
  const items = [...first.items], seen = new Set<string>()
  let page = first
  while (page.next_cursor) {
    const cursor = page.next_cursor
    if (typeof cursor !== 'string' || seen.has(cursor) || seen.size >= 1000) throw new Error(localText("Chat history pagination failed. Reload the chat.", "会话历史分页异常，请重新加载。"))
    seen.add(cursor)
    page = await read(cursor)
    if (page.unchanged) throw new Error(localText("Empty chat history page. Reload the chat.", "会话历史分页未返回内容，请重新加载。"))
    items.push(...page.items)
  }
  return {...page, items}
}
