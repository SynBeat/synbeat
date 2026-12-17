import { createHash } from 'node:crypto'
import { agents, getDatabase, getRawDatabase, HttpError, llmProviders, memberships, type AuthUserRow } from '@synbeat/core'
import { and, eq, isNull } from 'drizzle-orm'
import { officialModelSettings } from './officialModelService.js'

/** Publish the owner's selected identity into an organization. The room runtime
 * receives its own memory, skills, working directory and execution grants. */
export function roomAgentIdentity(organizationId: string, agentId: string, owner: AuthUserRow) {
  const db = getDatabase()
  const source = db.select().from(agents).where(eq(agents.id, agentId)).get()
  if (!source || source.createdBy !== owner.username) throw new HttpError(404, '只能邀请自己的智能体。')
  if (source.organizationId === organizationId) return source
  const member = db.select({id:memberships.id}).from(memberships).where(and(eq(memberships.organizationId, source.organizationId),
    eq(memberships.userId, owner.id), eq(memberships.status, 'active'))).get()
  if (!member || organizationId.startsWith('personal-')) throw new HttpError(403, '智能体所属空间不可用。')
  const id = 'org-agent-' + createHash('sha256').update(JSON.stringify([organizationId, agentId])).digest('hex')
  // A personal credential or a different company's model never follows the agent.
  const shared = (provider: string) => db.select().from(llmProviders).where(and(
    eq(llmProviders.id, provider), eq(llmProviders.organizationId, organizationId),
    eq(llmProviders.enabled, true), isNull(llmProviders.userId),
  )).get()
  const selected = source.llmProvider && shared(source.llmProvider)
  const defaultModel = officialModelSettings(organizationId)
  const fallback = !selected && defaultModel && shared(defaultModel.provider_id)
  const identity = {
    name: source.name, avatarDataUrl: source.avatarDataUrl, harnessKind: source.harnessKind,
    llmProvider: selected ? selected.id : fallback ? fallback.id : null,
    llmModel: selected ? source.llmModel : fallback ? defaultModel!.model : null,
  }
  const existing = db.select().from(agents).where(eq(agents.id,id)).get()
  if (existing) {
    const mapping = getRawDatabase().prepare('SELECT 1 FROM organization_agent_sources WHERE agent_id=? AND source_agent_id=? AND owner_user_id=?').get(id, agentId, owner.id)
    if (!mapping) throw new HttpError(409, '组织智能体标识已被占用。')
    return db.update(agents).set(identity).where(eq(agents.id,id)).returning().get()
  }
  getRawDatabase().prepare('INSERT INTO organization_agent_sources (agent_id,source_agent_id,owner_user_id) VALUES (?,?,?)').run(id, agentId, owner.id)
  return db.insert(agents).values({ ...identity, id, organizationId, createdBy:owner.username }).returning().get()
}
