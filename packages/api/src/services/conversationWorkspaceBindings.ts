import { and, eq } from 'drizzle-orm'
import { conversationWorkspaceSelections, getDatabase, roomWorkspaceResources, type TeamRoom } from '@synbeat/core'
export function roomWorkspaceId(room: Pick<TeamRoom, 'id' | 'organizationId' | 'workspaceId'>): string {
  return getDatabase().select().from(conversationWorkspaceSelections).where(and(eq(conversationWorkspaceSelections.organizationId, room.organizationId), eq(conversationWorkspaceSelections.id, `room:${room.id}`))).get()?.workspaceId || room.workspaceId
}
export function roomHasWorkspace(room: Pick<TeamRoom, 'id' | 'organizationId' | 'workspaceId'>, workspaceId: string): boolean {
  return room.workspaceId === workspaceId || Boolean(getDatabase().select().from(roomWorkspaceResources).where(and(eq(roomWorkspaceResources.organizationId, room.organizationId), eq(roomWorkspaceResources.roomId, room.id), eq(roomWorkspaceResources.workspaceId, workspaceId))).get())
}
