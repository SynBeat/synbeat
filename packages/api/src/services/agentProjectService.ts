import { getDatabase, workspaces, type AuthUserRow } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { WorkspaceGovernanceService } from './workspaceGovernanceService.js'

/** One project belongs to each Agent, regardless of how many chats it has. */
export function ensureAgentProject(organizationId: string, user: AuthUserRow, agent: { id: string; name: string }): string {
  const slug = `agent-${agent.id}`.slice(0, 80)
  const db = getDatabase()
  const existing = db.select().from(workspaces).where(and(eq(workspaces.organizationId, organizationId), eq(workspaces.slug, slug))).get()
  if (existing) return existing.id
  const project = new WorkspaceGovernanceService(db).createWorkspace({ organizationId, organizationRole: 'member', user }, { slug, name: agent.name })
  return String(project.id)
}
