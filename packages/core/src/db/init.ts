/**
 * @synbeat/core — Database Initialization
 *
 * Uses better-sqlite3 (native SQLite) + drizzle-orm/better-sqlite3 driver.
 * Creates all tables on first run; exports a ready-to-use drizzle instance.
 * The native driver writes through synchronously (WAL journal), so there is
 * no export/save timer and no crash window like the previous sql.js setup.
 */

import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { executionNodeSQL } from "./executionNodes.js";
import { privateExecutionControlSQL } from './privateExecutionControl.js';
import { remoteToolSQL } from './remoteTools.js';
import { sharedConversationSQL } from './sharedConversations.js';
import { officialTemplateSQL } from './officialTemplates.js';
import { nativeRuntimeConnectionSQL, nativeRuntimeGuardSQL } from './nativeRuntimeConnections.js';
import { nativeRuntimeTaskSQL, nativeRuntimeTaskInvalidationSQL, nativeRuntimeTaskGuardSQL } from './nativeRuntimeTasks.js';
import { followupSQL } from './followups.js';
import { initAgentSchedules } from './agentSchedules.js';
import * as schema from "./schema.js";

// Re-export drizzle instance type
export type DrizzleDB = ReturnType<typeof drizzle<typeof schema>>;

let _db: DrizzleDB | null = null;
let _rawDb: Database.Database | null = null;

/**
 * Initialise (or reuse) the SQLite database.
 *
 * @param path  File path for persistence (e.g. "./data/synbeat.db").
 *              Pass `:memory:` or omit for an in-memory database.
 * @returns     Drizzle instance bound to the schema.
 */
export function initDatabase(path?: string): DrizzleDB {
  if (_db) return _db;

  _rawDb = new Database(path ?? ":memory:");
  if (path && path !== ":memory:") {
    try {
      _rawDb.pragma("journal_mode = WAL");
      _rawDb.pragma("synchronous = NORMAL");
    } catch { /* keep the default journal when the filesystem cannot do WAL */ }
  }

  // Create all tables defined in the schema.
  const statements = buildCreateTableSQL();
  const isIndexStatement = (statement: string): boolean => /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(statement);
  for (const stmt of statements.filter((statement) => !isIndexStatement(statement))) {
    _rawDb.exec(stmt);
  }

  const raw = _rawDb;
  const connectionDDL = raw.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='native_runtime_connections'").get() as {sql:string}
  if (!connectionDDL.sql.includes("'claude-code'")) raw.transaction(() => {
    raw.exec(nativeRuntimeConnectionSQL[0].replace('native_runtime_connections', 'native_connections_upgrade'))
    raw.exec('INSERT INTO native_connections_upgrade SELECT id,organization_id,owner_user_id,node_id,harness_kind,created_at,revoked_at FROM native_runtime_connections')
    raw.exec('DROP TABLE native_runtime_connections')
    raw.exec('ALTER TABLE native_connections_upgrade RENAME TO native_runtime_connections')
    raw.exec(nativeRuntimeConnectionSQL[1])
  })();
  for (const statement of nativeRuntimeGuardSQL) raw.exec(statement);
  for (const statement of [...nativeRuntimeTaskInvalidationSQL, ...nativeRuntimeTaskGuardSQL]) raw.exec(statement);
  raw.transaction(() => {
    // Run once, before any post-upgrade registration. Missing old memberships
    // belong to the existing test organization. Preserve removed memberships.
    raw.exec('CREATE TABLE IF NOT EXISTS account_migrations (id TEXT PRIMARY KEY)');
    if (!raw.prepare("SELECT 1 FROM account_migrations WHERE id = 'personal-registration'").get()) {
      const orgId = process.env.HUB_ORGANIZATION_ID || 'org-default';
      const now = new Date().toISOString();
      if (raw.prepare('SELECT 1 FROM users LIMIT 1').get()) {
        raw.prepare('INSERT OR IGNORE INTO organizations (id,slug,name,created_at) VALUES (?,?,?,?)')
          .run(orgId, process.env.HUB_ORGANIZATION_SLUG || 'default', process.env.HUB_ORGANIZATION_NAME || 'SynBeat', now);
        raw.prepare(`INSERT INTO memberships (id,organization_id,user_id,role,status,created_at)
          SELECT lower(hex(randomblob(16))), ?, u.id, CASE WHEN u.role='admin' THEN 'admin' ELSE 'member' END, 'active', ?
          FROM users u WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=u.id)`).run(orgId, now);
      }
      raw.prepare("INSERT INTO account_migrations VALUES ('personal-registration')").run();
    }
    const columns = raw.prepare<[], { name: string }>('PRAGMA table_info(schedules)').all();
    if (!columns.some(column => column.name === 'session_id')) {
      raw.exec('ALTER TABLE schedules ADD COLUMN session_id TEXT');
    }
    const notificationColumns = raw.prepare<[], { name: string }>('PRAGMA table_info(notifications)').all();
    initAgentSchedules(raw);
    if (!notificationColumns.some(column => column.name === 'dismissed_at')) {
      raw.exec('ALTER TABLE notifications ADD COLUMN dismissed_at TEXT');
    }
  }).immediate();

  for (const stmt of statements.filter(isIndexStatement)) {
    _rawDb.exec(stmt);
  }

  _db = drizzle(_rawDb, { schema });
  return _db;
}

/**
 * Get the current database instance. Throws if `initDatabase` hasn't been called.
 */
export function getDatabase(): DrizzleDB {
  if (!_db) throw new Error("Database not initialised. Call initDatabase() first.");
  return _db;
}

/**
 * Get the raw better-sqlite3 Database handle.
 */
export function getRawDatabase(): Database.Database {
  if (!_rawDb) throw new Error("Database not initialised. Call initDatabase() first.");
  return _rawDb;
}

/**
 * Gracefully close the database.
 */
export function closeDatabase(): void {
  if (_rawDb) {
    _rawDb.close();
    _rawDb = null;
    _db = null;
  }
}

// ---------------------------------------------------------------------------
// DDL builder — produces CREATE TABLE IF NOT EXISTS for each table.
// ---------------------------------------------------------------------------

function buildCreateTableSQL(): string[] {
  return [
    ...executionNodeSQL,
    ...sharedConversationSQL,
    ...privateExecutionControlSQL,
    ...remoteToolSQL,
    ...officialTemplateSQL,
    ...nativeRuntimeConnectionSQL,
    ...nativeRuntimeTaskSQL,
    ...followupSQL,
    // users
    `CREATE TABLE IF NOT EXISTS "users" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT,
      "public_id" TEXT NOT NULL UNIQUE,
      "username" TEXT NOT NULL UNIQUE,
      "email" TEXT UNIQUE,
      "role" TEXT NOT NULL DEFAULT 'user',
      "status" TEXT NOT NULL DEFAULT 'active',
      "password_hash" TEXT NOT NULL,
      "avatar_data_url" TEXT,
      "created_at" TEXT NOT NULL
    );`,

    `CREATE TABLE IF NOT EXISTS work_assistant_delegations (
      id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, work_item_id TEXT NOT NULL,
      task_id TEXT NOT NULL, room_id TEXT NOT NULL, owner_user_id INTEGER NOT NULL,
      target_team_id TEXT, initial_message_id TEXT,
      agent_id TEXT NOT NULL, execution_kind TEXT NOT NULL, session_id TEXT,
      input_json TEXT NOT NULL, input_digest TEXT NOT NULL, delivery_digest TEXT,
      submitted_at TEXT, created_at TEXT NOT NULL,
      UNIQUE(organization_id,task_id,owner_user_id,agent_id,execution_kind,input_digest)
    );`,
    `CREATE INDEX IF NOT EXISTS work_assistant_session ON work_assistant_delegations(organization_id,session_id);`,
    `CREATE INDEX IF NOT EXISTS work_assistant_owner_work ON work_assistant_delegations(organization_id,owner_user_id,work_item_id);`,
    `CREATE INDEX IF NOT EXISTS work_assistant_target_team ON work_assistant_delegations(organization_id,target_team_id);`,
    // organizations
    `CREATE TABLE IF NOT EXISTS "organizations" (
      "id" TEXT PRIMARY KEY,
      "slug" TEXT NOT NULL UNIQUE,
      "name" TEXT NOT NULL,
      "created_at" TEXT NOT NULL
    );`,

    // organizationPolicies
    `CREATE TABLE IF NOT EXISTS "organization_policies" (
      "organization_id" TEXT PRIMARY KEY,
      "allowed_capabilities_json" TEXT NOT NULL DEFAULT '[]',
      "allowed_harnesses_json" TEXT NOT NULL DEFAULT '[]',
      "max_concurrent_runs" INTEGER NOT NULL DEFAULT 0,
      "max_run_seconds" INTEGER NOT NULL DEFAULT 86400,
      "max_run_starts_per_minute" INTEGER NOT NULL DEFAULT 0,
      "updated_by" TEXT NOT NULL DEFAULT '',
      "updated_at" TEXT NOT NULL
    );`,

    // workspaces
    `CREATE TABLE IF NOT EXISTS "workspaces" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "slug" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "kind" TEXT NOT NULL DEFAULT 'project',
      "visibility" TEXT NOT NULL DEFAULT 'members',
      "storage_kind" TEXT NOT NULL DEFAULT 'hub_local',
      "storage_config_json" TEXT NOT NULL DEFAULT '{}',
      "status" TEXT NOT NULL DEFAULT 'active',
      "created_by" TEXT NOT NULL,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "workspaces_org_slug" UNIQUE ("organization_id", "slug")
    );`,

    // workspaceInvitations
    `CREATE TABLE IF NOT EXISTS "workspace_invitations" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "workspace_id" TEXT NOT NULL,
      "invitee_user_id" INTEGER NOT NULL,
      "role" TEXT NOT NULL DEFAULT 'member',
      "status" TEXT NOT NULL DEFAULT 'pending',
      "invited_by" TEXT NOT NULL,
      "expires_at" TEXT,
      "responded_at" TEXT,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "workspace_invitations_org_workspace_user" UNIQUE ("organization_id", "workspace_id", "invitee_user_id")
    );`,

    // workspacePolicies
    `CREATE TABLE IF NOT EXISTS "workspace_policies" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "workspace_id" TEXT NOT NULL,
      "allowed_capabilities_json" TEXT NOT NULL DEFAULT '[]',
      "allowed_harnesses_json" TEXT NOT NULL DEFAULT '[]',
      "max_concurrent_runs" INTEGER NOT NULL DEFAULT 0,
      "max_run_seconds" INTEGER NOT NULL DEFAULT 86400,
      "max_run_starts_per_minute" INTEGER NOT NULL DEFAULT 0,
      "updated_by" TEXT NOT NULL DEFAULT '',
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "workspace_policies_org_workspace" UNIQUE ("organization_id", "workspace_id")
    );`,

    // workspaceMembers
    `CREATE TABLE IF NOT EXISTS "workspace_members" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "workspace_id" TEXT NOT NULL,
      "user_id" INTEGER NOT NULL,
      "role" TEXT NOT NULL DEFAULT 'member',
      "status" TEXT NOT NULL DEFAULT 'active',
      "created_by" TEXT NOT NULL,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "workspace_members_org_workspace_user" UNIQUE ("organization_id", "workspace_id", "user_id")
    );`,

    `CREATE TABLE IF NOT EXISTS room_workflow_runs (
      run_id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, room_id TEXT NOT NULL,
      requester_user_id INTEGER NOT NULL, request_id TEXT NOT NULL UNIQUE,
      source_message_id TEXT, created_at TEXT NOT NULL
    );`,

    `CREATE TABLE IF NOT EXISTS room_invitations (
      id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, room_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE, join_organization INTEGER NOT NULL DEFAULT 0,
      invited_by INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', accepted_by INTEGER,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    );`,
    `CREATE INDEX IF NOT EXISTS idx_room_invitations_room ON room_invitations (organization_id, room_id, status);`,
    `CREATE TABLE IF NOT EXISTS organization_invitations (
      id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      username TEXT, role TEXT NOT NULL, invited_by INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', accepted_by INTEGER,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    );`,
    `CREATE INDEX IF NOT EXISTS idx_org_invitations_recipient ON organization_invitations (username, status);`,
    `CREATE TABLE IF NOT EXISTS legacy_personal_origins (
      user_id INTEGER PRIMARY KEY, organization_id TEXT NOT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS organization_agent_sources (
      agent_id TEXT PRIMARY KEY, source_agent_id TEXT NOT NULL, owner_user_id INTEGER NOT NULL
    );`,
    // memberships
    `CREATE TABLE IF NOT EXISTS "memberships" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "user_id" INTEGER NOT NULL,
      "role" TEXT NOT NULL DEFAULT 'member',
      "status" TEXT NOT NULL DEFAULT 'active',
      "created_at" TEXT NOT NULL,
      CONSTRAINT "memberships_org_user" UNIQUE ("organization_id", "user_id")
    );`,

    // workstations
    `CREATE TABLE IF NOT EXISTS "workstations" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT,
      "public_id" TEXT NOT NULL UNIQUE,
      "workstation_id" TEXT NOT NULL UNIQUE,
      "owner_user" TEXT NOT NULL,
      "owner_membership_id" TEXT,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "name" TEXT DEFAULT '',
      "hostname" TEXT DEFAULT '',
      "platform" TEXT DEFAULT '',
      "device_type" TEXT NOT NULL DEFAULT 'desktop',
      "app_version" TEXT DEFAULT '',
      "capabilities_json" TEXT NOT NULL DEFAULT '[]',
      "remote_dispatch_enabled" INTEGER NOT NULL DEFAULT 1,
      "token_version" INTEGER NOT NULL DEFAULT 1,
      "approved" INTEGER NOT NULL DEFAULT 1,
      "online" INTEGER NOT NULL DEFAULT 0,
      "last_heartbeat" TEXT,
      "created_at" TEXT NOT NULL
    );`,

    // agentEndpoints
    `CREATE TABLE IF NOT EXISTS "agent_endpoints" (
      "id" TEXT PRIMARY KEY,
      "workstation_id" TEXT NOT NULL,
      "owner_membership_id" TEXT NOT NULL,
      "organization_id" TEXT NOT NULL,
      "local_agent_id" TEXT NOT NULL,
      "name" TEXT DEFAULT '',
      "kind" TEXT NOT NULL DEFAULT 'local',
      "capabilities_json" TEXT NOT NULL DEFAULT '[]',
      "enabled" INTEGER NOT NULL DEFAULT 1,
      "last_seen" TEXT,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "agent_endpoints_ws_agent" UNIQUE ("workstation_id", "local_agent_id")
    );`,

    // workspaceMounts — Hub stores an opaque binding, never a device path
    `CREATE TABLE IF NOT EXISTS "workspace_mounts" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "workspace_id" TEXT NOT NULL,
      "workstation_id" TEXT NOT NULL,
      "owner_membership_id" TEXT NOT NULL,
      "mount_key" TEXT NOT NULL,
      "label" TEXT NOT NULL DEFAULT 'Workspace',
      "kind" TEXT NOT NULL DEFAULT 'local',
      "access_mode" TEXT NOT NULL DEFAULT 'write',
      "capabilities_json" TEXT NOT NULL DEFAULT '[]',
      "root_fingerprint" TEXT,
      "status" TEXT NOT NULL DEFAULT 'active',
      "last_seen" TEXT,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "workspace_mounts_org_host_key" UNIQUE ("organization_id", "workstation_id", "mount_key")
    );`,

    // pipelineDefs
    `CREATE TABLE IF NOT EXISTS "pipeline_defs" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "name" TEXT NOT NULL,
      "version" INTEGER NOT NULL DEFAULT 1,
      "stations_graph_json" TEXT NOT NULL,
      "created_by" TEXT NOT NULL,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL
    );`,

    // pipelineRuns
    `CREATE TABLE IF NOT EXISTS "pipeline_runs" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "workspace_id" TEXT,
      "def_id" TEXT NOT NULL,
      "def_version" INTEGER NOT NULL,
      "name" TEXT NOT NULL,
      "creator" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'open',
      "snapshot_json" TEXT NOT NULL,
      "run_version" INTEGER NOT NULL DEFAULT 1,
      "runtime_sequence" INTEGER NOT NULL DEFAULT 0,
      "variables_json" TEXT NOT NULL DEFAULT '{}',
      "archived_at" TEXT,
      "deleted_at" TEXT,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL
    );`,

    // workItems: stable user-facing identity above pipeline/task execution
    `CREATE TABLE IF NOT EXISTS "work_items" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "workspace_id" TEXT NOT NULL,
      "process_run_id" TEXT NOT NULL,
      "source" TEXT NOT NULL DEFAULT 'process',
      "title" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "state" TEXT NOT NULL DEFAULT 'open',
      "creator_user_id" INTEGER,
      "creator" TEXT NOT NULL,
      "archived_at" TEXT,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "work_items_process_run" UNIQUE ("process_run_id")
    );`,

    // Team rooms are durable conversations. Work Items can be linked later.
    `CREATE TABLE IF NOT EXISTS "team_rooms" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "workspace_id" TEXT NOT NULL,
      "space_mode" TEXT NOT NULL DEFAULT 'legacy_shared',
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "announcement" TEXT,
      "announced_by_user_id" INTEGER,
      "announced_at" TEXT,
      "agent_relay_enabled" INTEGER NOT NULL DEFAULT 0,
      "permission_mode" TEXT NOT NULL DEFAULT 'default',
      "status" TEXT NOT NULL DEFAULT 'active',
      "created_by_user_id" INTEGER,
      "created_by" TEXT NOT NULL,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL, "conversation_kind" TEXT NOT NULL DEFAULT 'collaboration', "steward_agent_id" TEXT,
      CONSTRAINT "team_rooms_org_id" UNIQUE ("organization_id", "id")
    );`,

    `CREATE TABLE IF NOT EXISTS "team_room_members" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "room_id" TEXT NOT NULL,
      "subject_type" TEXT NOT NULL,
      "subject_id" TEXT NOT NULL,
      "role" TEXT NOT NULL DEFAULT 'member',
      "status" TEXT NOT NULL DEFAULT 'active',
      "added_by_user_id" INTEGER,
      "added_by" TEXT NOT NULL DEFAULT '',
      "skill_grants_json" TEXT NOT NULL DEFAULT '[]',
       "memory_grants_json" TEXT NOT NULL DEFAULT '[]',
      "joined_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "team_room_members_org_room_subject" UNIQUE ("organization_id", "room_id", "subject_type", "subject_id")
    );`,

    `CREATE TABLE IF NOT EXISTS "team_room_messages" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "room_id" TEXT NOT NULL,
      "sequence" INTEGER NOT NULL,
      "sender_type" TEXT NOT NULL,
      "sender_id" TEXT NOT NULL DEFAULT '',
      "body" TEXT NOT NULL,
      "thread_key" TEXT NOT NULL DEFAULT 'general',
      "reply_to_message_id" TEXT,
      "pinned_at" TEXT,
      "pinned_by_user_id" INTEGER,
      "metadata_json" TEXT NOT NULL DEFAULT '{}',
      "created_at" TEXT NOT NULL,
      CONSTRAINT "team_room_messages_org_room_sequence" UNIQUE ("organization_id", "room_id", "sequence")
    );`,

    `CREATE TABLE IF NOT EXISTS "team_room_work_items" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "room_id" TEXT NOT NULL,
      "work_item_id" TEXT NOT NULL,
      "linked_by_user_id" INTEGER,
      "linked_by" TEXT NOT NULL DEFAULT '',
      "linked_at" TEXT NOT NULL,
      CONSTRAINT "team_room_work_items_org_room_item" UNIQUE ("organization_id", "room_id", "work_item_id")
    );`,

    `CREATE TABLE IF NOT EXISTS "team_room_read_cursors" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "room_id" TEXT NOT NULL,
      "user_id" INTEGER NOT NULL,
      "last_read_sequence" INTEGER NOT NULL DEFAULT 0,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "team_room_read_cursors_org_room_user" UNIQUE ("organization_id", "room_id", "user_id")
    );`,

    `CREATE TABLE IF NOT EXISTS "team_direct_messages" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "sender_user_id" INTEGER NOT NULL,
      "recipient_user_id" INTEGER NOT NULL,
      "body" TEXT NOT NULL,
      "metadata_json" TEXT NOT NULL DEFAULT '{}',
      "created_at" TEXT NOT NULL
    );`,

    `CREATE TABLE IF NOT EXISTS "team_contacts" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "owner_user_id" INTEGER NOT NULL,
      "contact_user_id" INTEGER NOT NULL,
      "created_at" TEXT NOT NULL,
      CONSTRAINT "team_contacts_org_owner_contact" UNIQUE ("organization_id", "owner_user_id", "contact_user_id")
    );`,

    `CREATE TABLE IF NOT EXISTS "team_room_agent_jobs" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "room_id" TEXT NOT NULL,
      "message_id" TEXT NOT NULL,
      "agent_id" TEXT NOT NULL,
      "requested_by_user_id" INTEGER NOT NULL,
      "chain_id" TEXT,
      "hop" INTEGER,
      "status" TEXT NOT NULL DEFAULT 'queued',
      "error" TEXT,
      "progress_json" TEXT NOT NULL DEFAULT '{}',
      "session_id" TEXT,
      "run_id" TEXT,
      "attempt" INTEGER NOT NULL DEFAULT 0,
      "max_attempts" INTEGER NOT NULL DEFAULT 3,
      "next_attempt_at" TEXT,
      "lease_owner" TEXT,
      "lease_expires_at" TEXT,
      "last_heartbeat_at" TEXT,
      "created_at" TEXT NOT NULL,
      "started_at" TEXT,
      "completed_at" TEXT, workspace_id TEXT, task_id TEXT, work_delegation_id TEXT,
      CONSTRAINT "team_room_agent_jobs_message_agent" UNIQUE ("organization_id", "message_id", "agent_id")
    );`,

    `CREATE TABLE IF NOT EXISTS "team_room_memory_proposals" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "room_id" TEXT NOT NULL,
      "workspace_id" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'draft',
      "generation_mode" TEXT NOT NULL DEFAULT 'extractive',
      "source_from_sequence" INTEGER NOT NULL DEFAULT 0,
      "source_to_sequence" INTEGER NOT NULL DEFAULT 0,
      "source_message_ids_json" TEXT NOT NULL DEFAULT '[]',
      "source_proposal_id" TEXT,
      "generator_label" TEXT,
      "base_content" TEXT NOT NULL,
      "base_sha256" TEXT NOT NULL,
      "proposed_content" TEXT NOT NULL,
      "created_by_user_id" INTEGER NOT NULL,
      "created_by" TEXT NOT NULL,
      "reviewed_by_user_id" INTEGER,
      "reviewed_by" TEXT,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      "reviewed_at" TEXT,
      "applied_at" TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS "team_room_handoffs" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "room_id" TEXT NOT NULL,
      "message_id" TEXT NOT NULL,
      "agent_id" TEXT NOT NULL,
      "assignee_user_id" INTEGER NOT NULL,
      "requested_by_user_id" INTEGER NOT NULL,
      "request" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'pending',
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "team_room_handoffs_message" UNIQUE ("organization_id", "message_id")
    );`,

    // tasks
    `CREATE TABLE IF NOT EXISTS "tasks" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "run_id" TEXT NOT NULL,
      "station_id" TEXT NOT NULL,
      "round" INTEGER NOT NULL DEFAULT 1,
      "status" TEXT NOT NULL DEFAULT 'pending',
      "to_user" TEXT NOT NULL,
      "assigned_to_membership_id" TEXT,
      "to_agent" TEXT DEFAULT '',
      "target_workstation_id" TEXT DEFAULT '',
      "target_agent_endpoint_id" TEXT DEFAULT '',
      "required_capabilities_json" TEXT NOT NULL DEFAULT '[]',
      "claimed_by" TEXT DEFAULT '',
      "claimed_by_membership_id" TEXT,
      "accepted_by" TEXT DEFAULT '',
      "payload_ref" TEXT DEFAULT '',
      "deliverable_ref" TEXT DEFAULT '',
      "route" TEXT DEFAULT '',
      "message" TEXT DEFAULT '',
      "messages" TEXT DEFAULT '[]',
      "form_values_json" TEXT NOT NULL DEFAULT '{}',
      "hint" TEXT DEFAULT '',
      "wait_until" TEXT,
      "attempt" INTEGER NOT NULL DEFAULT 1,
      "retry_at" TEXT,
      "timeout_at" TEXT,
      "failure_code" TEXT,
      "failure_message" TEXT,
      "lease_expires_at" TEXT,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "tasks_run_station_round" UNIQUE ("run_id", "station_id", "round")
    );`,

    // task collaboration messages
    `CREATE TABLE IF NOT EXISTS "task_messages" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "task_id" TEXT NOT NULL,
      "sender_type" TEXT NOT NULL DEFAULT 'human',
      "sender_id" TEXT NOT NULL DEFAULT '',
      "body" TEXT NOT NULL,
      "thread_key" TEXT NOT NULL DEFAULT 'general',
      "reply_to_message_id" TEXT,
      "metadata_json" TEXT NOT NULL DEFAULT '{}',
      "created_at" TEXT NOT NULL,
      CONSTRAINT "task_messages_task_id" UNIQUE ("task_id", "id")
    );`,

    // work item collaboration messages
    `CREATE TABLE IF NOT EXISTS "work_item_messages" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "run_id" TEXT NOT NULL,
      "sender_type" TEXT NOT NULL DEFAULT 'human',
      "sender_id" TEXT NOT NULL DEFAULT '',
      "body" TEXT NOT NULL,
      "metadata_json" TEXT NOT NULL DEFAULT '{}',
      "created_at" TEXT NOT NULL
    , "thread_key" TEXT NOT NULL DEFAULT 'general', "reply_to_message_id" TEXT);`,

    // Agents that are persistent members of a Team room.
    `CREATE TABLE IF NOT EXISTS "work_item_agent_members" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "work_item_id" TEXT NOT NULL,
      "run_id" TEXT NOT NULL,
      "workspace_id" TEXT NOT NULL,
      "agent_id" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'active',
      "added_by_user_id" INTEGER,
      "added_by" TEXT NOT NULL DEFAULT '',
      "joined_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "work_item_agent_members_org_item_agent" UNIQUE ("organization_id", "work_item_id", "agent_id")
    );`,

    // work item per-user read cursors
    `CREATE TABLE IF NOT EXISTS "work_item_read_cursors" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "run_id" TEXT NOT NULL,
      "user_id" INTEGER NOT NULL,
      "last_read_message_id" TEXT,
      "last_read_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "work_item_read_cursors_org_run_user" UNIQUE ("organization_id", "run_id", "user_id")
    );`,

    // work item Agent Run delivery change sets (Task Space outputs snapshot)
    `CREATE TABLE IF NOT EXISTS "change_sets" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "workspace_id" TEXT NOT NULL,
      "work_item_id" TEXT NOT NULL,
      "agent_id" TEXT NOT NULL,
      "session_id" TEXT,
      "run_id" TEXT,
      "status" TEXT NOT NULL DEFAULT 'pending_review',
      "summary" TEXT NOT NULL DEFAULT '',
      "manifest_json" TEXT NOT NULL DEFAULT '[]',
      "source_change_set_id" TEXT,
      "collected_by" TEXT NOT NULL DEFAULT '',
      "reviewed_by_user_id" INTEGER,
      "reviewed_by" TEXT,
      "reviewed_at" TEXT,
      "review_reason" TEXT NOT NULL DEFAULT '',
      "merged_by_user_id" INTEGER,
      "merged_by" TEXT,
      "merged_at" TEXT,
      "merge_result_json" TEXT NOT NULL DEFAULT '[]',
      "rolled_back_by_user_id" INTEGER,
      "rolled_back_by" TEXT,
      "rolled_back_at" TEXT,
      "rollback_reason" TEXT NOT NULL DEFAULT '',
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL
    );`,

    // Agent Run Catalog capability snapshots
    `CREATE TABLE IF NOT EXISTS "agent_catalog_usages" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "run_id" TEXT NOT NULL,
      "session_id" TEXT NOT NULL,
      "agent_id" TEXT NOT NULL,
      "workspace_id" TEXT,
      "item_id" TEXT NOT NULL,
      "version" TEXT NOT NULL,
      "usage_type" TEXT NOT NULL DEFAULT 'binding_snapshot',
      "created_at" TEXT NOT NULL,
      CONSTRAINT "agent_catalog_usages_org_run_item" UNIQUE ("organization_id", "run_id", "item_id")
    );`,

    // task approvals
    `CREATE TABLE IF NOT EXISTS "task_approvals" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "task_id" TEXT NOT NULL,
      "approver" TEXT NOT NULL,
      "decision" TEXT NOT NULL,
      "comment" TEXT DEFAULT '',
      "created_at" TEXT NOT NULL,
      CONSTRAINT "task_approvals_task_approver" UNIQUE ("task_id", "approver")
    );`,

    // blobs
    `CREATE TABLE IF NOT EXISTS "blobs" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "ref" TEXT NOT NULL UNIQUE,
      "path" TEXT NOT NULL UNIQUE,
      "size" INTEGER NOT NULL,
      "sha256" TEXT NOT NULL,
      "kind" TEXT NOT NULL,
      "created_at" TEXT NOT NULL
    );`,

    // artifacts / evidence
    `CREATE TABLE IF NOT EXISTS "artifacts" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "blob_ref" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "kind" TEXT NOT NULL,
      "source_type" TEXT NOT NULL,
      "source_id" TEXT NOT NULL,
      "run_id" TEXT,
      "task_id" TEXT,
      "agent_run_id" TEXT,
      "created_by" TEXT DEFAULT '',
      "metadata_json" TEXT NOT NULL DEFAULT '{}',
      "created_at" TEXT NOT NULL
    );`,

    // events
    `CREATE TABLE IF NOT EXISTS "events" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "ts" TEXT NOT NULL,
      "actor_user" TEXT DEFAULT '',
      "actor_workstation" TEXT DEFAULT '',
      "action" TEXT NOT NULL,
      "object_type" TEXT NOT NULL,
      "object_id" TEXT NOT NULL,
      "payload_json" TEXT DEFAULT ''
    );`,

    // runtimeAlerts
    `CREATE TABLE IF NOT EXISTS "runtime_alerts" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "code" TEXT NOT NULL,
      "severity" TEXT NOT NULL,
      "message" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'open',
      "fingerprint" TEXT NOT NULL,
      "first_seen_at" TEXT NOT NULL,
      "last_seen_at" TEXT NOT NULL,
      "acknowledged_by" TEXT,
      "acknowledged_at" TEXT,
      CONSTRAINT "runtime_alerts_org_fingerprint" UNIQUE ("organization_id", "fingerprint")
    );`,

    // notifications
    `CREATE TABLE IF NOT EXISTS "notifications" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "user_id" INTEGER NOT NULL,
      "kind" TEXT NOT NULL,
      "title" TEXT NOT NULL,
      "body" TEXT NOT NULL,
      "source_type" TEXT NOT NULL,
      "source_id" TEXT NOT NULL,
      "metadata_json" TEXT NOT NULL DEFAULT '{}',
      "read_at" TEXT,
      "dismissed_at" TEXT,
      "created_at" TEXT NOT NULL
    );`,

    // policyDecisions
    `CREATE TABLE IF NOT EXISTS "policy_decisions" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "workspace_id" TEXT,
      "agent_id" TEXT NOT NULL,
      "session_id" TEXT,
      "run_id" TEXT,
      "task_id" TEXT,
      "decision" TEXT NOT NULL,
      "reason" TEXT NOT NULL,
      "policy_source" TEXT NOT NULL,
      "checks_json" TEXT NOT NULL DEFAULT '{}',
      "actor_user" TEXT NOT NULL DEFAULT '',
      "created_at" TEXT NOT NULL
    );`,

    `CREATE TABLE IF NOT EXISTS "run_grants" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "workspace_id" TEXT NOT NULL,
      "run_id" TEXT NOT NULL UNIQUE,
      "agent_id" TEXT NOT NULL,
      "attempt" INTEGER NOT NULL DEFAULT 1,
      "payload_json" TEXT NOT NULL,
      "payload_digest" TEXT NOT NULL,
      "signature" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'issued',
      "issued_at" TEXT NOT NULL,
      "expires_at" TEXT NOT NULL,
      "revoked_at" TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS "sandbox_instances" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "workspace_id" TEXT NOT NULL,
      "run_id" TEXT NOT NULL,
      "attempt" INTEGER NOT NULL DEFAULT 1,
      "worker_id" TEXT,
      "provider" TEXT NOT NULL,
      "backend_ref" TEXT,
      "image_digest" TEXT NOT NULL DEFAULT '',
      "state" TEXT NOT NULL DEFAULT 'provisioning',
      "policy_digest" TEXT NOT NULL,
      "created_at" TEXT NOT NULL,
      "started_at" TEXT,
      "heartbeat_at" TEXT,
      "expires_at" TEXT NOT NULL,
      "destroyed_at" TEXT,
      "failure_code" TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS "sandbox_run_bindings" (
      "run_id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "instance_id" TEXT NOT NULL,
      "session_id" TEXT NOT NULL,
      "agent_id" TEXT NOT NULL,
      "policy_digest" TEXT NOT NULL,
      "reused" INTEGER NOT NULL,
      "created_at" TEXT NOT NULL
    );`,

    `CREATE TABLE IF NOT EXISTS "workspace_run_leases" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "workspace_id" TEXT NOT NULL,
      "run_id" TEXT NOT NULL,
      "lease_type" TEXT NOT NULL,
      "worker_id" TEXT,
      "lease_token_hash" TEXT NOT NULL UNIQUE,
      "expires_at" TEXT NOT NULL,
      "heartbeat_at" TEXT NOT NULL,
      "created_at" TEXT NOT NULL,
      "released_at" TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS "approval_requests" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "workspace_id" TEXT,
      "session_id" TEXT NOT NULL,
      "run_id" TEXT,
      "agent_id" TEXT,
      "action_digest" TEXT NOT NULL UNIQUE,
      "tool_name" TEXT NOT NULL,
      "tool_input_json" TEXT NOT NULL DEFAULT '{}',
      "severity" TEXT NOT NULL,
      "summary" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'pending',
      "timeout_ms" INTEGER NOT NULL,
      "requested_by" TEXT NOT NULL DEFAULT '',
      "decided_by" TEXT,
      "decision_reason" TEXT,
      "created_at" INTEGER NOT NULL,
      "expires_at" INTEGER NOT NULL,
      "decided_at" INTEGER
    );`,

    // eventOutbox
    `CREATE TABLE IF NOT EXISTS "event_outbox" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "action" TEXT NOT NULL,
      "object_type" TEXT NOT NULL,
      "object_id" TEXT NOT NULL,
      "actor_user" TEXT NOT NULL DEFAULT '',
      "actor_workstation" TEXT NOT NULL DEFAULT '',
      "payload_json" TEXT NOT NULL DEFAULT '',
      "status" TEXT NOT NULL DEFAULT 'pending',
      "attempts" INTEGER NOT NULL DEFAULT 0,
      "available_at" TEXT NOT NULL,
      "lease_owner" TEXT,
      "lease_until" TEXT,
      "delivered_at" TEXT,
      "dead_lettered_at" TEXT,
      "last_error" TEXT,
      "created_at" TEXT NOT NULL
    );`,

    // catalogItems
    `CREATE TABLE IF NOT EXISTS "catalog_items" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "scope" TEXT NOT NULL DEFAULT 'organization',
      "kind" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "description" TEXT DEFAULT '',
      "author" TEXT DEFAULT '',
      "version" TEXT DEFAULT '1.0.0',
      "dependencies_json" TEXT NOT NULL DEFAULT '[]',
      "capabilities_json" TEXT DEFAULT '[]',
      "blob_ref" TEXT,
      "metadata_json" TEXT DEFAULT '{}',
      "published_by" TEXT,
      "review_status" TEXT NOT NULL DEFAULT 'approved',
      "lifecycle_status" TEXT NOT NULL DEFAULT 'active',
      "current_version_id" TEXT,
      "source" TEXT NOT NULL DEFAULT 'database',
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL
    );`,

    // catalogVersions — immutable published versions of one Catalog item
    `CREATE TABLE IF NOT EXISTS "catalog_versions" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "item_id" TEXT NOT NULL,
      "kind" TEXT NOT NULL,
      "version" TEXT NOT NULL,
      "blob_ref" TEXT,
      "sha256" TEXT NOT NULL DEFAULT '',
      "size" INTEGER NOT NULL DEFAULT 0,
      "metadata_json" TEXT NOT NULL DEFAULT '{}',
      "published_by" TEXT NOT NULL DEFAULT '',
      "review_status" TEXT NOT NULL DEFAULT 'approved',
      "submitted_at" TEXT,
      "reviewed_at" TEXT,
      "reviewed_by" TEXT NOT NULL DEFAULT '',
      "review_reason" TEXT NOT NULL DEFAULT '',
      "created_at" TEXT NOT NULL,
      CONSTRAINT "catalog_versions_item_version" UNIQUE ("item_id", "version")
    );`,

    // catalogInstalls
    `CREATE TABLE IF NOT EXISTS "catalog_installs" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "workspace_id" TEXT NOT NULL,
      "item_id" TEXT NOT NULL,
      "version" TEXT NOT NULL,
      "installed_by" TEXT NOT NULL,
      "enabled" INTEGER NOT NULL DEFAULT 1,
      "installed_at" TEXT NOT NULL,
      "revoked_at" TEXT,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "catalog_installs_org_workspace_item" UNIQUE ("organization_id", "workspace_id", "item_id")
    );`,

    // agentCatalogBindings
    `CREATE TABLE IF NOT EXISTS "agent_catalog_bindings" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "workspace_id" TEXT NOT NULL,
      "agent_id" TEXT NOT NULL,
      "item_id" TEXT NOT NULL,
      "version" TEXT NOT NULL,
      "enabled" INTEGER NOT NULL DEFAULT 1,
      "bound_by" TEXT NOT NULL,
      "bound_at" TEXT NOT NULL,
      "revoked_at" TEXT,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "agent_catalog_bindings_org_workspace_agent_item" UNIQUE ("organization_id", "workspace_id", "agent_id", "item_id")
    );`,

    // Agent-owned portable Skill bindings (not tied to a Workspace)
    `CREATE TABLE IF NOT EXISTS "agent_portable_skill_bindings" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "agent_id" TEXT NOT NULL,
      "item_id" TEXT NOT NULL,
      "version" TEXT NOT NULL,
      "enabled" INTEGER NOT NULL DEFAULT 1,
      "bound_by" TEXT NOT NULL,
      "bound_at" TEXT NOT NULL,
      "revoked_at" TEXT,
      "updated_at" TEXT NOT NULL,
      CONSTRAINT "agent_portable_skills_org_agent_item" UNIQUE ("organization_id", "agent_id", "item_id")
    );`,

    // Owner-managed professional memory carried by an Agent
    `CREATE TABLE IF NOT EXISTS "agent_memories" (
      "agent_id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "content" TEXT NOT NULL DEFAULT '',
      "version" INTEGER NOT NULL DEFAULT 1,
      "updated_by" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL
    );`,

    `CREATE TABLE IF NOT EXISTS "agent_memory_versions" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "agent_id" TEXT NOT NULL,
      "version" INTEGER NOT NULL,
      "content" TEXT NOT NULL DEFAULT '',
      "change_summary" TEXT NOT NULL DEFAULT '',
      "created_by" TEXT NOT NULL,
      "created_at" TEXT NOT NULL,
      CONSTRAINT "agent_memory_versions_org_agent_version" UNIQUE ("organization_id", "agent_id", "version")
    );`,

    `CREATE TABLE IF NOT EXISTS "agent_homes" (
      "agent_id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "lifecycle_state" TEXT NOT NULL DEFAULT 'awake',
      "state_json" TEXT NOT NULL DEFAULT '{}',
      "version" INTEGER NOT NULL DEFAULT 1,
      "sleep_reason" TEXT NOT NULL DEFAULT '',
      "slept_at" TEXT,
      "woke_at" TEXT,
      "last_wake_reason" TEXT NOT NULL DEFAULT '',
      "updated_by" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL
    );`,

    `CREATE TABLE IF NOT EXISTS "agent_routines" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "agent_id" TEXT NOT NULL,
      "owner_user_id" INTEGER NOT NULL,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "prompt" TEXT NOT NULL DEFAULT '',
      "trigger_type" TEXT NOT NULL,
      "cron_expression" TEXT,
      "timezone" TEXT NOT NULL DEFAULT 'UTC',
      "event_pattern" TEXT,
      "workspace_id" TEXT,
      "room_id" TEXT,
      "enabled" INTEGER NOT NULL DEFAULT 1,
      "wake_on_trigger" INTEGER NOT NULL DEFAULT 1,
      "last_event_id" INTEGER NOT NULL DEFAULT 0,
      "last_run_at" TEXT,
      "next_run_at" TEXT,
      "created_by" TEXT NOT NULL,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL
    );`,

    `CREATE TABLE IF NOT EXISTS "agent_routine_runs" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "routine_id" TEXT NOT NULL,
      "agent_id" TEXT NOT NULL,
      "trigger_key" TEXT NOT NULL,
      "source_event_id" INTEGER,
      "status" TEXT NOT NULL DEFAULT 'queued',
      "error" TEXT,
      "queued_at" TEXT NOT NULL,
      "started_at" TEXT,
      "completed_at" TEXT,
      CONSTRAINT "agent_routine_runs_routine_trigger" UNIQUE ("routine_id", "trigger_key")
    );`,

    // taskTransitions
    `CREATE TABLE IF NOT EXISTS "task_transitions" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "run_id" TEXT NOT NULL,
      "from_task_id" TEXT,
      "to_task_id" TEXT,
      "kind" TEXT NOT NULL,
      "reason" TEXT DEFAULT '',
      "actor_user" TEXT DEFAULT '',
      "actor_workstation" TEXT DEFAULT '',
      "round" INTEGER,
      "metadata_json" TEXT DEFAULT '{}',
      "created_at" TEXT NOT NULL
    );`,

    // nodeActivations
    `CREATE TABLE IF NOT EXISTS "node_activations" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "run_id" TEXT NOT NULL,
      "sequence" INTEGER NOT NULL,
      "station_id" TEXT NOT NULL,
      "node_type" TEXT NOT NULL,
      "round" INTEGER,
      "state" TEXT NOT NULL,
      "task_id" TEXT,
      "arrival_from_station_id" TEXT,
      "route" TEXT NOT NULL DEFAULT '',
      "details_json" TEXT NOT NULL DEFAULT '{}',
      "created_at" TEXT NOT NULL
    );`,

    // edgeTraversals
    `CREATE TABLE IF NOT EXISTS "edge_traversals" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "run_id" TEXT NOT NULL,
      "sequence" INTEGER NOT NULL,
      "from_station_id" TEXT NOT NULL,
      "to_station_id" TEXT NOT NULL,
      "source_round" INTEGER,
      "route" TEXT NOT NULL DEFAULT '',
      "condition" TEXT NOT NULL DEFAULT '',
      "is_default" INTEGER NOT NULL DEFAULT 0,
      "created_at" TEXT NOT NULL
    );`,

    // graphCommands
    `CREATE TABLE IF NOT EXISTS "graph_commands" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "run_id" TEXT NOT NULL,
      "command_key" TEXT NOT NULL,
      "kind" TEXT NOT NULL,
      "source_task_id" TEXT,
      "route" TEXT NOT NULL DEFAULT '',
      "status" TEXT NOT NULL DEFAULT 'processing',
      "created_at" TEXT NOT NULL,
      "applied_at" TEXT,
      CONSTRAINT "graph_commands_org_run_command" UNIQUE ("organization_id", "run_id", "command_key")
    );`,

    // agents
    `CREATE TABLE IF NOT EXISTS "agents" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "name" TEXT NOT NULL,
      "harness_kind" TEXT NOT NULL,
      "avatar_data_url" TEXT,
      "harness_config_json" TEXT DEFAULT '{}',
      "llm_provider" TEXT,
      "llm_model" TEXT,
      "capabilities_json" TEXT DEFAULT '[]',
      "created_by" TEXT,
      "created_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL
    );`,

    // llmProviders
    `CREATE TABLE IF NOT EXISTS "llm_providers" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "user_id" INTEGER,
      "kind" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "api_key" TEXT,
      "base_url" TEXT,
      "models_json" TEXT DEFAULT '[]',
      "model_capabilities_json" TEXT DEFAULT '{}',
      "enabled" INTEGER NOT NULL DEFAULT 1,
      "created_at" TEXT NOT NULL
    );`,

    // sessions
    `CREATE TABLE IF NOT EXISTS "sessions" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "agent_id" TEXT NOT NULL,
      "user_id" INTEGER,
      "workspace_id" TEXT,
      "room_id" TEXT,
      "work_item_id" TEXT,
      "task_id" TEXT,
      "scope" TEXT NOT NULL DEFAULT 'private',
      "runtime_session_json" TEXT,
      "created_at" TEXT NOT NULL,
      "closed_at" TEXT
    , "title" TEXT);`,

    // runs
    `CREATE TABLE IF NOT EXISTS "runs" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "session_id" TEXT NOT NULL,
      "workspace_id" TEXT,
      "state" TEXT NOT NULL DEFAULT 'running',
      "attempt" INTEGER NOT NULL DEFAULT 1,
      "parent_run_id" TEXT,
      "task_id" TEXT,
      "failure_code" TEXT,
      "failure_message" TEXT,
      "timeout_at" TEXT,
      "started_at" TEXT NOT NULL,
      "ended_at" TEXT
    );`,

    // messages
    `CREATE TABLE IF NOT EXISTS "messages" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "run_id" TEXT NOT NULL,
      "role" TEXT NOT NULL,
      "content" TEXT NOT NULL,
      "tool_name" TEXT,
      "tool_call_id" TEXT,
      "is_error" INTEGER DEFAULT 0,
      "created_at" TEXT NOT NULL
    );`,

    `CREATE TABLE IF NOT EXISTS "runtime_subagents" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL,
      "session_id" TEXT NOT NULL,
      "run_id" TEXT NOT NULL,
      "subagent_id" TEXT NOT NULL,
      "parent_session_id" TEXT,
      "label" TEXT NOT NULL DEFAULT '',
      "task" TEXT NOT NULL DEFAULT '',
      "mode" TEXT NOT NULL DEFAULT 'foreground',
      "harness" TEXT NOT NULL DEFAULT '',
      "status" TEXT NOT NULL DEFAULT 'queued',
      "summary" TEXT NOT NULL DEFAULT '',
      "output" TEXT NOT NULL DEFAULT '',
      "event_count" INTEGER NOT NULL DEFAULT 0,
      "last_event_json" TEXT NOT NULL DEFAULT '{}',
      "started_at" TEXT NOT NULL,
      "updated_at" TEXT NOT NULL,
      "ended_at" TEXT,
      CONSTRAINT "runtime_subagents_org_run_native" UNIQUE ("organization_id", "run_id", "subagent_id")
    );`,

    // schedules
    `CREATE TABLE IF NOT EXISTS "schedules" (
      "id" TEXT PRIMARY KEY,
      "organization_id" TEXT NOT NULL DEFAULT 'org-default',
      "user_id" INTEGER NOT NULL,
      "name" TEXT NOT NULL,
      "description" TEXT DEFAULT '',
      "cron_expression" TEXT NOT NULL,
      "timezone" TEXT DEFAULT 'UTC',
      "enabled" INTEGER NOT NULL DEFAULT 1,
      "agent_id" TEXT,
      "room_id" TEXT,
      "session_id" TEXT,
      "prompt" TEXT DEFAULT '',
      "last_run_at" TEXT,
      "next_run_at" TEXT,
      "created_at" TEXT NOT NULL
    );`,

    `CREATE TABLE IF NOT EXISTS "schedule_runs" (
      "id" TEXT PRIMARY KEY, "organization_id" TEXT NOT NULL, "schedule_id" TEXT NOT NULL,
      "trigger_key" TEXT NOT NULL, "status" TEXT NOT NULL,
      "session_id" TEXT, "runtime_run_id" TEXT, "result_text" TEXT NOT NULL DEFAULT '', "error" TEXT,
      "queued_at" TEXT NOT NULL, "started_at" TEXT, "completed_at" TEXT,
      UNIQUE("schedule_id", "trigger_key")
    );`,

    `CREATE TABLE IF NOT EXISTS "model_usage" (
      "id" TEXT PRIMARY KEY, "organization_id" TEXT NOT NULL, "user_id" INTEGER NOT NULL,
      "agent_id" TEXT, "run_id" TEXT, "room_id" TEXT, "chain_id" TEXT,
      "provider_id" TEXT NOT NULL, "model" TEXT NOT NULL, "funding" TEXT NOT NULL,
      "source" TEXT NOT NULL, "status" TEXT NOT NULL,
      "input_tokens" INTEGER, "output_tokens" INTEGER, "cache_read_tokens" INTEGER, "cache_write_tokens" INTEGER,
      "created_at" TEXT NOT NULL, "completed_at" TEXT
    );`,

    // Indexes for frequently queried columns
    `CREATE INDEX IF NOT EXISTS "idx_model_usage_chain" ON "model_usage" ("organization_id", "room_id", "chain_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_model_usage_org_time" ON "model_usage" ("organization_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_model_usage_owner" ON "model_usage" ("organization_id", "user_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_model_usage_run" ON "model_usage" ("organization_id", "run_id", "source");`,
    `CREATE INDEX IF NOT EXISTS "idx_memberships_org" ON "memberships" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_org_policies_updated" ON "organization_policies" ("updated_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_workspaces_org" ON "workspaces" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_workspace_policies_org_workspace" ON "workspace_policies" ("organization_id", "workspace_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_workspace_members_org_workspace" ON "workspace_members" ("organization_id", "workspace_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_workspace_members_user" ON "workspace_members" ("user_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_workspace_invitations_invitee" ON "workspace_invitations" ("organization_id", "invitee_user_id", "status");`,
    `CREATE INDEX IF NOT EXISTS "idx_workspace_invitations_workspace" ON "workspace_invitations" ("organization_id", "workspace_id", "status");`,
    `CREATE INDEX IF NOT EXISTS "idx_memberships_user" ON "memberships" ("user_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_workstations_owner" ON "workstations" ("owner_user");`,
    `CREATE INDEX IF NOT EXISTS "idx_workstations_membership" ON "workstations" ("owner_membership_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_workstations_org" ON "workstations" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_agent_endpoints_ws" ON "agent_endpoints" ("workstation_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_agent_endpoints_membership" ON "agent_endpoints" ("owner_membership_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_agent_endpoints_org" ON "agent_endpoints" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_workspace_mounts_workspace" ON "workspace_mounts" ("organization_id", "workspace_id", "status");`,
    `CREATE INDEX IF NOT EXISTS "idx_workspace_mounts_host" ON "workspace_mounts" ("organization_id", "workstation_id", "status");`,
    `CREATE INDEX IF NOT EXISTS "idx_workspace_mounts_owner" ON "workspace_mounts" ("owner_membership_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_pipeline_runs_def" ON "pipeline_runs" ("def_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_pipeline_defs_org" ON "pipeline_defs" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_pipeline_runs_org" ON "pipeline_runs" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_work_items_org_workspace" ON "work_items" ("organization_id", "workspace_id", "updated_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_work_items_creator" ON "work_items" ("organization_id", "creator_user_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_rooms_org_updated" ON "team_rooms" ("organization_id", "status", "updated_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_rooms_workspace" ON "team_rooms" ("organization_id", "workspace_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_room_members_subject" ON "team_room_members" ("organization_id", "subject_type", "subject_id", "status");`,
    `CREATE INDEX IF NOT EXISTS "idx_room_delivery_notice" ON "team_room_messages" ("organization_id", "room_id", "sender_type", json_extract("metadata_json", '$.event'), json_extract("metadata_json", '$.task_id'));`,
    `CREATE INDEX IF NOT EXISTS "idx_team_room_messages_room" ON "team_room_messages" ("organization_id", "room_id", "sequence");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_room_work_items_item" ON "team_room_work_items" ("organization_id", "work_item_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_room_read_cursors_user" ON "team_room_read_cursors" ("organization_id", "user_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_tasks_org" ON "tasks" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_task_messages_org_task" ON "task_messages" ("organization_id", "task_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_work_item_messages_org_run" ON "work_item_messages" ("organization_id", "run_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_work_item_messages_thread" ON "work_item_messages" ("organization_id", "run_id", "thread_key", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_work_item_agent_members_item" ON "work_item_agent_members" ("organization_id", "work_item_id", "status");`,
    `CREATE INDEX IF NOT EXISTS "idx_work_item_agent_members_agent" ON "work_item_agent_members" ("organization_id", "agent_id", "status");`,
    `CREATE INDEX IF NOT EXISTS "idx_work_item_read_cursors_org_user" ON "work_item_read_cursors" ("organization_id", "user_id", "updated_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_agent_catalog_usages_org_run" ON "agent_catalog_usages" ("organization_id", "run_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_change_sets_org_item" ON "change_sets" ("organization_id", "work_item_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_change_sets_org_status" ON "change_sets" ("organization_id", "status", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_change_sets_org_run" ON "change_sets" ("organization_id", "run_id");`,
    // At most one pending change set per (org, work item, agent) — a fresh
    // collect supersedes the previous pending snapshot race-safely.
    `CREATE UNIQUE INDEX IF NOT EXISTS "idx_change_sets_pending_item_agent" ON "change_sets" ("organization_id", "work_item_id", "agent_id") WHERE "status" = 'pending_review';`,
    `CREATE INDEX IF NOT EXISTS "idx_blobs_org" ON "blobs" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_artifacts_org_run" ON "artifacts" ("organization_id", "run_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_artifacts_org_task" ON "artifacts" ("organization_id", "task_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_artifacts_blob" ON "artifacts" ("blob_ref");`,
    `CREATE INDEX IF NOT EXISTS "idx_events_org" ON "events" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_agents_org" ON "agents" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_agent_memory_versions_org_agent" ON "agent_memory_versions" ("organization_id", "agent_id", "version");`,
    `CREATE INDEX IF NOT EXISTS "idx_agent_homes_org_state" ON "agent_homes" ("organization_id", "lifecycle_state");`,
    `CREATE INDEX IF NOT EXISTS "idx_agent_routines_agent" ON "agent_routines" ("organization_id", "agent_id", "enabled");`,
    `CREATE INDEX IF NOT EXISTS "idx_agent_routines_due" ON "agent_routines" ("enabled", "trigger_type", "next_run_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_agent_routine_runs_status" ON "agent_routine_runs" ("status", "queued_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_llm_providers_org" ON "llm_providers" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_sessions_agent_history" ON "sessions" ("organization_id", "agent_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_runs_session_history" ON "runs" ("organization_id", "session_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_messages_run_history" ON "messages" ("organization_id", "run_id", "id");`,
    `CREATE INDEX IF NOT EXISTS "idx_sessions_org" ON "sessions" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_runs_org" ON "runs" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_messages_org" ON "messages" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_schedules_org" ON "schedules" ("organization_id", "user_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_schedule_runs_schedule" ON "schedule_runs" ("organization_id", "schedule_id", "queued_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_catalog_items_org" ON "catalog_items" ("organization_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_catalog_items_status" ON "catalog_items" ("review_status");`,
    `CREATE INDEX IF NOT EXISTS "idx_catalog_installs_org_workspace" ON "catalog_installs" ("organization_id", "workspace_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_catalog_installs_item" ON "catalog_installs" ("item_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_agent_catalog_bindings_org_workspace_agent" ON "agent_catalog_bindings" ("organization_id", "workspace_id", "agent_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_agent_catalog_bindings_item" ON "agent_catalog_bindings" ("item_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_task_transitions_org_run" ON "task_transitions" ("organization_id", "run_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_task_transitions_from" ON "task_transitions" ("from_task_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_task_transitions_to" ON "task_transitions" ("to_task_id");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "idx_node_activations_org_run_sequence" ON "node_activations" ("organization_id", "run_id", "sequence");`,
    `CREATE INDEX IF NOT EXISTS "idx_node_activations_task" ON "node_activations" ("task_id");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "idx_edge_traversals_org_run_sequence" ON "edge_traversals" ("organization_id", "run_id", "sequence");`,
    `CREATE INDEX IF NOT EXISTS "idx_edge_traversals_target" ON "edge_traversals" ("run_id", "to_station_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_graph_commands_org_run" ON "graph_commands" ("organization_id", "run_id", "status");`,
    `CREATE INDEX IF NOT EXISTS "idx_graph_commands_source_task" ON "graph_commands" ("source_task_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_tasks_run" ON "tasks" ("run_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_tasks_to_user" ON "tasks" ("to_user");`,
    `CREATE INDEX IF NOT EXISTS "idx_tasks_target_ws" ON "tasks" ("target_workstation_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_tasks_target_agent" ON "tasks" ("target_agent_endpoint_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_tasks_membership" ON "tasks" ("claimed_by_membership_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_tasks_assigned_membership" ON "tasks" ("assigned_to_membership_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_events_ts" ON "events" ("ts");`,
    `CREATE INDEX IF NOT EXISTS "idx_events_action" ON "events" ("action");`,
    `CREATE INDEX IF NOT EXISTS "idx_events_object_type" ON "events" ("object_type");`,
    `CREATE INDEX IF NOT EXISTS "idx_events_object_id" ON "events" ("object_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_runtime_alerts_org_status" ON "runtime_alerts" ("organization_id", "status");`,
    `CREATE INDEX IF NOT EXISTS "idx_runtime_alerts_org_last_seen" ON "runtime_alerts" ("organization_id", "last_seen_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_notifications_org_user" ON "notifications" ("organization_id", "user_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_direct_messages_sender" ON "team_direct_messages" ("organization_id", "sender_user_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_direct_messages_recipient" ON "team_direct_messages" ("organization_id", "recipient_user_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_contacts_owner" ON "team_contacts" ("organization_id", "owner_user_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_room_agent_jobs_status" ON "team_room_agent_jobs" ("status", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_room_agent_jobs_room" ON "team_room_agent_jobs" ("organization_id", "room_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_room_memory_proposals_room" ON "team_room_memory_proposals" ("organization_id", "room_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_room_memory_proposals_status" ON "team_room_memory_proposals" ("organization_id", "room_id", "status");`,
    `CREATE INDEX IF NOT EXISTS "idx_team_room_handoffs_assignee" ON "team_room_handoffs" ("organization_id", "assignee_user_id", "status");`,
    `CREATE INDEX IF NOT EXISTS "idx_notifications_org_user_unread" ON "notifications" ("organization_id", "user_id", "read_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_notifications_visible_inbox" ON "notifications" ("organization_id", "user_id", "read_at", "created_at") WHERE "dismissed_at" IS NULL;`,
    `CREATE INDEX IF NOT EXISTS "idx_policy_decisions_org_created" ON "policy_decisions" ("organization_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_policy_decisions_org_agent" ON "policy_decisions" ("organization_id", "agent_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_run_grants_org_run" ON "run_grants" ("organization_id", "run_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_sandbox_instances_run" ON "sandbox_instances" ("organization_id", "run_id", "attempt");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "sandbox_instances_org_run_attempt" ON "sandbox_instances" ("organization_id", "run_id", "attempt");`,
    `CREATE INDEX IF NOT EXISTS "idx_sandbox_instances_worker_state" ON "sandbox_instances" ("worker_id", "state", "heartbeat_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_workspace_run_leases_active" ON "workspace_run_leases" ("organization_id", "workspace_id", "released_at", "expires_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_approval_requests_session_status" ON "approval_requests" ("session_id", "status", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_approval_requests_org_status" ON "approval_requests" ("organization_id", "status", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_event_outbox_pending" ON "event_outbox" ("status", "available_at", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_event_outbox_org" ON "event_outbox" ("organization_id", "created_at");`,
    `CREATE INDEX IF NOT EXISTS "idx_sessions_workspace" ON "sessions" ("organization_id", "workspace_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_sessions_room" ON "sessions" ("organization_id", "room_id");`,
    `CREATE INDEX IF NOT EXISTS "idx_sessions_work_item" ON "sessions" ("organization_id", "work_item_id");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "idx_team_rooms_dedicated_workspace"
    ON "team_rooms" ("organization_id", "workspace_id") WHERE "space_mode" = 'dedicated';`,
    `CREATE TABLE IF NOT EXISTS desktop_binding_workspaces (organization_id TEXT NOT NULL,room_id TEXT NOT NULL,agent_id TEXT NOT NULL,workspace_id TEXT NOT NULL,PRIMARY KEY(organization_id,room_id,agent_id));`,
    `CREATE TABLE IF NOT EXISTS room_workspace_resources (
    workspace_id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, room_id TEXT NOT NULL, created_at TEXT NOT NULL
  );`,
    `CREATE INDEX IF NOT EXISTS room_workspace_resources_room ON room_workspace_resources(organization_id,room_id);`,
    `CREATE TABLE IF NOT EXISTS conversation_workspace_selections (
    id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, workspace_id TEXT NOT NULL, updated_at TEXT NOT NULL
  );`,
  ];
}
