import { agents, getDatabase, teamRooms, type AuthUserRow } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { organizationIdForUser } from '../middleware/auth.js'

/** Resolve managed space labels from the live identity without moving files. */
export function workspaceDisplayName(user: AuthUserRow, workspace: { id: string; slug: string; name: string }): string {
  const organizationId = organizationIdForUser(user), db = getDatabase()
  if (workspace.slug.startsWith('agent-')) {
    const agent = db.select({ name: agents.name }).from(agents).where(and(
      eq(agents.organizationId, organizationId), eq(agents.id, workspace.slug.slice(6)),
    )).get()
    return agent?.name || workspace.name
  }
  if (workspace.slug.startsWith('room-')) {
    const room = db.select({ name: teamRooms.name }).from(teamRooms).where(and(
      eq(teamRooms.organizationId, organizationId), eq(teamRooms.workspaceId, workspace.id),
    )).get()
    return room?.name || workspace.name
  }
  return workspace.name
}
