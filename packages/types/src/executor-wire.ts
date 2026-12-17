import type { ExecutorEvent } from './index.js'

/** IPC consumers accumulate deltas; repeating the full prefix makes long turns quadratic. */
export function compactExecutorEvent(event: ExecutorEvent): ExecutorEvent {
  if (event.type !== 'agent_event' || !['text_delta', 'reasoning_delta'].includes(event.event.type)) return event
  const { partial: _partial, ...delta } = event.event as Extract<typeof event.event, { type: 'text_delta' | 'reasoning_delta' }>
  return { ...event, event: delta }
}
