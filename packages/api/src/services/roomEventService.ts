import { newId, nowIso, teamRoomMessages, teamRooms, type DrizzleDB } from '@synbeat/core'
import { and, eq, max } from 'drizzle-orm'

/** Called inside the same transaction as the change it describes. */
export function appendRoomEvent(db: Pick<DrizzleDB, 'select' | 'insert' | 'update'>, organizationId: string, roomId: string, actor: string, body: string, metadata: Record<string, unknown>) {
  const at = nowIso()
  const sequence = (db.select({ value: max(teamRoomMessages.sequence) }).from(teamRoomMessages).where(and(eq(teamRoomMessages.organizationId, organizationId), eq(teamRoomMessages.roomId, roomId))).get()?.value || 0) + 1
  const id = newId()
  db.insert(teamRoomMessages).values({ id, organizationId, roomId, sequence, senderType: 'system', senderId: actor, body, threadKey: 'general', metadataJson: JSON.stringify(metadata), createdAt: at }).run()
  db.update(teamRooms).set({ updatedAt: at }).where(and(eq(teamRooms.organizationId, organizationId), eq(teamRooms.id, roomId))).run()
  return id
}
