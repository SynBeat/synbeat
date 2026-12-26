import { localText } from './language'
/** SQL messages are persisted at completion; their creation time is not the
 * execution start. Explicit steering boundaries are handled by the caller. */
export function historyTurnStartedAt(row:{run_started_at?:string|null;created_at:string}):number {
  const started=Date.parse(row.run_started_at??'')
  return Number.isFinite(started)?started:Date.parse(row.created_at)
}

/** Rows already shown are remembered per subject, room workspace and session. */
export function conversationCacheKey(subjectId: string, workspaceId: string | undefined, sessionId: string | '') {
  return JSON.stringify([subjectId, workspaceId, sessionId])
}
/** A private session has no room workspace; its key matches what loadDetail builds. */
export const agentSessionCacheKey = (subjectId: string, sessionId: string) => conversationCacheKey(subjectId, undefined, sessionId)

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

/** Rows of one private session as the client shows them.
 *  `older` is the cursor to turns older than `items`; null once the whole history is shown.
 *  `lead` is the text of the session's first user message. */
export interface ConversationHistory<M> { items: M[]; revision?: string; older?: string | null; lead?: string }

/** Pages of complete turns run backwards. After a long disconnect, join the newest page to
 * the last displayed turn before advancing the revision. A normal refresh reads one page. */
export async function catchUpTurns<M extends {run_id:string}>(
  first: ConversationMessagePage<M>, displayed: ReadonlySet<string>, read: (cursor:string) => Promise<ConversationMessagePage<M>>,
): Promise<ConversationMessagePage<M>> {
  const pages = [first.items], seen = new Set<string>()
  let page = first
  while (page.next_cursor && !page.items.some(row => displayed.has(row.run_id))) {
    const cursor = page.next_cursor
    if (seen.has(cursor) || seen.size >= 1000) throw new Error(localText("Chat history pagination failed. Reload the chat.", "会话历史分页异常，请重新加载。"))
    seen.add(cursor)
    page = await read(cursor)
    if (page.unchanged) throw new Error(localText("Empty chat history page. Reload the chat.", "会话历史分页未返回内容，请重新加载。"))
    pages.push(page.items)
  }
  // A turn committed during catch-up belongs to the next refresh.
  return pages.length === 1 ? first : { ...first, items: pages.reverse().flat(), next_cursor: page.next_cursor }
}

/** SQL history is append-only and cursor-paged; legacy/local reads return one page. */
export async function collectConversationMessages<M>(first: ConversationMessagePage<M>, read: (after: string) => Promise<ConversationMessagePage<M>>): Promise<ConversationMessagePage<M>> {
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
