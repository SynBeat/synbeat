import { randomUUID } from 'node:crypto'
import { getDatabase, getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { organizationIdForUser } from '../middleware/auth.js'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { prepareAgentCreation } from './agentCreationService.js'
import { ensureAgentProject } from './agentProjectService.js'
import { HubConversationService } from './hubConversationService.js'
import { officialModelView } from './officialModelService.js'
import { WorkspaceGovernanceService } from './workspaceGovernanceService.js'
import { officialTemplateAvatar } from '../assets/officialAvatars.js'

import {OFFICIAL_TEMPLATES} from './officialTemplateDefinitions.js'
export {OFFICIAL_TEMPLATES} from './officialTemplateDefinitions.js'
type Install = { version: string; agent_ids_json: string; room_id: string | null }
function previous(user: AuthUserRow, templateId: string) {
  return getRawDatabase().prepare('SELECT * FROM official_template_installs WHERE organization_id=? AND user_id=? AND template_id=?').get(organizationIdForUser(user), user.id, templateId) as Install | undefined
}
function target(user: AuthUserRow, row: Install) {
  const db = getRawDatabase(), org = organizationIdForUser(user), ids = JSON.parse(row.agent_ids_json) as string[]
  const alive = row.room_id
    ? Boolean(db.prepare("SELECT 1 FROM team_rooms WHERE id=? AND organization_id=? AND created_by_user_id=? AND status='active'").get(row.room_id, org, user.id))
    : Boolean(db.prepare('SELECT 1 FROM agents WHERE id=? AND organization_id=? AND created_by=?').get(ids[0], org, user.username))
  return { agent_ids: ids, agent_id: row.room_id ? null : ids[0], room_id: row.room_id, version: row.version, available: alive }
}
export function listOfficialTemplates(user: AuthUserRow) {
  return { model: officialModelView(user), items: OFFICIAL_TEMPLATES.map(t => {
    const installed = previous(user, t.id)
    return { id: t.id, kind: t.kind, name: t.name, description: t.description, example: t.example, version: '1.0.0', author: 'SynBeat 官方', category: '官方精选', roles: t.roles.map(r => r.name),
      avatar_data_url: t.kind === 'agent' ? officialTemplateAvatar(t.id) : null,
      avatar_members: t.roles.map((r, i) => ({ kind: 'agent' as const, id: `${t.id}:${i}`, name: r.name, avatar_data_url: officialTemplateAvatar(t.id, i) })),
      members: t.roles.map((r, i) => ({ name: r.name, description: r.description, role: t.kind === 'agent_team' && i === 0 ? 'steward' : 'member', avatar_data_url: officialTemplateAvatar(t.id, i) })),
      ...(installed ? { installation: target(user, installed) } : {}) }
  }) }
}
/** Explicit action for an installed assistant created before model setup. */
export function applyOfficialModel(user: AuthUserRow, agentId: string) {
  const db = getRawDatabase(), org = organizationIdForUser(user), model = officialModelView(user)
  if (!model.configured) throw new HttpError(409, model.reason || '内测模型尚未配置。')
  const agent = db.prepare('SELECT * FROM agents WHERE id=? AND organization_id=? AND created_by=?').get(agentId, org, user.username) as any
  if (!agent) throw new HttpError(404, '智能体不存在。')
  if (agent.llm_provider || agent.llm_model) throw new HttpError(409, '智能体已有模型配置，请在详情中明确修改。')
  if (db.prepare("SELECT 1 FROM runs r JOIN sessions s ON s.id=r.session_id WHERE s.agent_id=? AND r.state IN ('running','cancel_requested','cancel_failed')").get(agentId)) throw new HttpError(409, '请先结束当前任务。')
  db.prepare('UPDATE agents SET llm_provider=?,llm_model=?,updated_at=? WHERE id=? AND organization_id=?').run(model.provider_id, model.model, new Date().toISOString(), agentId, org)
  return { provider_id: model.provider_id, model: model.model }
}
/** A transaction covers all members, room and installation; duplicate clicks reuse it. */
export function installOfficialTemplate(user: AuthUserRow, templateId: string, automatic = false) {
  const template = OFFICIAL_TEMPLATES.find(t => t.id === templateId)
  if (!template) throw new HttpError(404, '官方模板不存在。')
  const db = getRawDatabase(), org = organizationIdForUser(user)
  return db.transaction(() => {
    const old = previous(user, templateId)
    if (old) {
      const installed = target(user, old)
      if (installed.available || automatic) return { ...installed, created: false }
      // Explicit reinstall is permitted after deletion; background provisioning never resurrects it.
      db.prepare('DELETE FROM official_template_installs WHERE organization_id=? AND user_id=? AND template_id=?').run(org, user.id, templateId)
    }
    const adapter = new HubDatabaseAdapter(getDatabase(), org), model = officialModelView(user)
    const agents = template.roles.map((role, roleIndex) => {
      const names = new Set(adapter.listAgents().map(a => a.name))
      let name = role.name
      if (names.has(name)) name = `${role.name} · ${user.username}`.slice(0, 72)
      for (let i = 2; names.has(name); i++) name = `${role.name} · ${user.id}-${i}`
      return adapter.createAgent(prepareAgentCreation(adapter, user, { name, harness_kind: 'pi', avatar_data_url: officialTemplateAvatar(template.id, roleIndex), harness_config: {
        systemPrompt: role.instructions, officialTemplate: { id: template.id, version: '1.0.0' },
      }, llm_provider: model.configured ? model.provider_id : '', llm_model: model.configured ? model.model : '' }))
    })
    for (const agent of agents) ensureAgentProject(org, user, agent)
    let roomId: string | null = null
    if (template.kind === 'agent_team') {
      roomId = randomUUID()
      const workspace = new WorkspaceGovernanceService(getDatabase()).createWorkspace({ organizationId: org, organizationRole: 'member', user }, { slug: `room-${roomId}`, name: template.name })
      const now = new Date().toISOString()
      db.prepare("INSERT INTO team_rooms(id,organization_id,workspace_id,space_mode,name,description,conversation_kind,steward_agent_id,agent_relay_enabled,created_by_user_id,created_by,created_at,updated_at) VALUES (?,?,?,'dedicated',?,?,'agent_team',?,1,?,?,?,?)").run(roomId, org, workspace.id, template.name, template.description, agents[0].id, user.id, user.username, now, now)
      for (const agent of agents) db.prepare("INSERT INTO team_room_members(id,organization_id,room_id,subject_type,subject_id,role,status,added_by_user_id,added_by,joined_at,updated_at) VALUES (?,?,?,'agent',?,'member','active',?,?,?,?)").run(randomUUID(), org, roomId, agent.id, user.id, user.username, now, now)
    }
    const row = { version: '1.0.0', agent_ids_json: JSON.stringify(agents.map(a => a.id)), room_id: roomId }
    db.prepare('INSERT INTO official_template_installs VALUES (?,?,?,?,?,?,?)').run(org, user.id, templateId, row.version, row.agent_ids_json, roomId, new Date().toISOString())
    // Prepare an empty chat so the first Send can execute immediately. No model call.
    if (template.kind === 'agent') new HubConversationService().create(user, agents[0].id, { request_id: 'official-install-v1' })
    return { ...target(user, row), created: true }
  }).immediate()
}
