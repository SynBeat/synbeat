export type StreamFrameEntry = { sessionId: string; messageId: string; eventType: string; data: Record<string, unknown> }

/** Apply one frame of stream events in stream order.
 * The run's latest message already contains every event in the frame, so a
 * segment appended from it must not receive those events a second time.
 * Entries outside the visible chat are dropped; an unchanged list keeps its identity. */
export function applyStreamFrame<T extends { id: string }>(
  messages: T[], entries: StreamFrameEntry[], latest: T,
  visible: (entry: StreamFrameEntry) => boolean,
  apply: (message: T, eventType: string, data: Record<string, unknown>) => T,
): T[] {
  let next = messages
  const appended = new Set<string>()
  for (const entry of entries) {
    if (!visible(entry) || appended.has(entry.messageId)) continue
    if (!next.some(message => message.id === entry.messageId)) { appended.add(entry.messageId); next = [...next, latest]; continue }
    next = next.map(message => message.id === entry.messageId ? apply(message, entry.eventType, entry.data) : message)
  }
  return next
}
