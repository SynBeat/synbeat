import { localText } from './language'
import type { TaskMessage } from './api'

type ContextSource = {
  roomMessage(roomId: string, messageId: string, signal?: AbortSignal): Promise<TaskMessage>
  roomMessages(roomId: string, signal?: AbortSignal, page?: {limit?:number;before?:number;after?:number}): Promise<{items:TaskMessage[];has_more?:boolean}>
}

/** A bounded, separate history window; never merge disconnected pages into live chat. */
export async function loadRoomMessageContext(source: ContextSource, roomId: string, messageId: string, signal: AbortSignal) {
  const target = await source.roomMessage(roomId, messageId, signal)
  signal.throwIfAborted()
  if (target.id !== messageId || !Number.isSafeInteger(target.sequence) || target.sequence! < 1) {
    throw new Error(localText("Cannot locate this message in history.", "这条消息暂不支持历史定位。"))
  }
  const pages = await Promise.allSettled([
    source.roomMessages(roomId, signal, {limit:20,before:target.sequence}),
    source.roomMessages(roomId, signal, {limit:20,after:target.sequence}),
  ])
  signal.throwIfAborted()
  // Fail closed if access changed between reads; never display a partial window.
  const rejected = pages.find(page => page.status === 'rejected')
  if (rejected?.status === 'rejected') throw rejected.reason
  const [before, after] = pages.map(page => (page as PromiseFulfilledResult<{items:TaskMessage[];has_more?:boolean}>).value)
  const rows = new Map([...before.items, target, ...after.items].map(row => [row.id, row]))
  return {items:[...rows.values()].sort((a,b)=>a.sequence!-b.sequence!),hasOlder:Boolean(before.has_more),hasNewer:Boolean(after.has_more)}
}
