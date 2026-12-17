import { basename, join } from 'node:path'
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { ensureMembership, getRawDatabase, type AuthDatabase, type AuthMembershipRow, type AuthUserRow } from '@synbeat/core'
import { fileOwnerDirectory, getWorkspaceRoot } from '../workspacePaths.js'
import { wsHub } from '../ws/hub.js'

/** Older accounts kept private and shared work in the SynBeat tenant. Keep
 * the original IDs of owned assets when the owner leaves that tenant. */
export function removeOrganizationMembership(adapter: AuthDatabase, member: AuthMembershipRow, user: AuthUserRow) {
  const db = getRawDatabase(), org = member.organizationId
  db.transaction(() => {
    adapter.updateMembershipStatus(member.id, 'removed')
    db.prepare('UPDATE desktop_execution_nodes SET revoked=1 WHERE organization_id=? AND user_id=?').run(org,user.id)
    if (org !== (process.env.HUB_ORGANIZATION_ID || 'org-default') || adapter.getMembershipByOrg('personal-' + user.publicId, user.id)) return
    const home = ensureMembership(adapter, user).organizationId
    db.prepare('INSERT INTO legacy_personal_origins (user_id,organization_id) VALUES (?,?)').run(user.id,org)
    const owned = db.prepare('SELECT id FROM agents WHERE organization_id=? AND created_by=? AND id NOT IN (SELECT agent_id FROM organization_agent_sources)').all(org,user.username) as {id:string}[]
    const teams = db.prepare("SELECT id,workspace_id FROM team_rooms WHERE organization_id=? AND created_by_user_id=? AND conversation_kind='agent_team'").all(org,user.id) as {id:string;workspace_id:string}[]
    const spaces = new Set(teams.map(t => t.workspace_id))
    const move = (table:string, column:string, id:string|number) => db.prepare(`UPDATE ${table} SET organization_id=? WHERE organization_id=? AND ${column}=?`).run(home,org,id)
    for (const agent of owned) {
      const space = db.prepare('SELECT id FROM workspaces WHERE organization_id=? AND slug=? AND created_by=?').get(org,('agent-'+agent.id).slice(0,80),user.username) as {id:string}|undefined
      if (space) spaces.add(space.id)
      for (const table of ['agent_memories','agent_memory_versions','agent_homes','agent_portable_skill_bindings','agent_followup_settings']) move(table,'agent_id',agent.id)
      move('agents','id',agent.id)
    }
    for (const team of teams) {
      for (const table of ['team_room_members','team_room_messages','team_room_read_cursors','team_room_memory_proposals','team_room_handoffs','team_room_agent_jobs']) move(table,'room_id',team.id)
      const extra = db.prepare('SELECT workspace_id FROM room_workspace_resources WHERE organization_id=? AND room_id=?').all(org,team.id) as {workspace_id:string}[]
      for (const row of extra) spaces.add(row.workspace_id)
      move('room_workspace_resources','room_id',team.id)
      move('team_rooms','id',team.id)
    }
    const personal = db.prepare("SELECT id FROM workspaces WHERE organization_id=? AND kind='personal' AND created_by=?").all(org,user.username) as {id:string}[]
    for (const row of personal) spaces.add(row.id)
    const sessions = db.prepare("SELECT id FROM sessions WHERE organization_id=? AND user_id=? AND ((scope='private' AND room_id IS NULL AND work_item_id IS NULL AND task_id IS NULL) OR room_id IN (SELECT id FROM team_rooms WHERE organization_id=? AND conversation_kind='agent_team'))").all(org,user.id,home) as {id:string}[]
    for (const session of sessions) {
      db.prepare('UPDATE messages SET organization_id=? WHERE organization_id=? AND run_id IN (SELECT id FROM runs WHERE session_id=? AND organization_id=?)').run(home,org,session.id,org)
      for (const table of ['runs','hub_conversation_requests','shared_conversation_sessions','private_followups']) move(table,'session_id',session.id)
      move('sessions','id',session.id)
    }
    for (const space of spaces) {
      for (const table of ['workspace_members','workspace_policies','agent_catalog_bindings','conversation_workspace_selections']) move(table,'workspace_id',space)
      const row = db.prepare('SELECT storage_config_json AS config FROM workspaces WHERE id=?').get(space) as {config:string}
      const config = JSON.parse(row.config || '{}')
      if (typeof config.projectDirectory === 'string') {
        config.projectDirectory = fileOwnerDirectory(home,user.publicId) + '/' + basename(config.projectDirectory)
        db.prepare('UPDATE workspaces SET storage_config_json=? WHERE id=?').run(JSON.stringify(config),space)
      }
      move('workspaces','id',space)
    }
    const privateSchedules = db.prepare(`SELECT id FROM schedules WHERE organization_id=? AND user_id=?
      AND (room_id IS NULL OR room_id IN (SELECT id FROM team_rooms WHERE organization_id=?))`).all(org, user.id, home) as {id:string}[]
    for (const schedule of privateSchedules) {
      move('schedule_runs','schedule_id',schedule.id)
      move('schedules','id',schedule.id)
    }
    const privateRoutines = db.prepare(`SELECT id FROM agent_routines WHERE organization_id=? AND owner_user_id=?
      AND agent_id IN (SELECT id FROM agents WHERE organization_id=?)
      AND (room_id IS NULL OR room_id IN (SELECT id FROM team_rooms WHERE organization_id=?))
      AND (workspace_id IS NULL OR workspace_id IN (SELECT id FROM workspaces WHERE organization_id=?))`).all(org, user.id, home, home, home) as {id:string}[]
    for (const routine of privateRoutines) {
      move('agent_routine_runs','routine_id',routine.id)
      move('agent_routines','id',routine.id)
    }
    move('official_template_installs','user_id',user.id)
    move('llm_providers','user_id',user.id)
    const retained = db.prepare("SELECT storage_config_json AS config FROM workspaces WHERE organization_id=?").all(org) as {config:string}[]
    const excluded = new Set(retained.map(row => JSON.parse(row.config || '{}').projectDirectory).filter(Boolean).map(path => basename(path)))
    const root = getWorkspaceRoot(), from = join(root,user.publicId), to = join(root,fileOwnerDirectory(home,user.publicId))
    if (existsSync(from) && !lstatSync(from).isSymbolicLink() && !existsSync(to)) {
      const stage = mkdtempSync(join(root,'.personal-'))
      try {
        for (const path of readdirSync(from)) {
          if (excluded.has(path) || path.startsWith('私聊-') && ![...spaces].some(id => path.endsWith('-'+id.slice(0,8)))) continue
          cpSync(join(from,path),join(stage,path),{recursive:true,filter:source => { const st=lstatSync(source); return st.isFile() || st.isDirectory() }})
        }
        renameSync(stage,to)
      } finally { if (existsSync(stage)) rmSync(stage,{recursive:true,force:true}) }
    }
  }).immediate()
  wsHub.disconnectOrganizationMember(org, user.publicId, user.username)
  void wsHub.broadcastGlobal(org, { type: 'team.organization.changed' })
}
