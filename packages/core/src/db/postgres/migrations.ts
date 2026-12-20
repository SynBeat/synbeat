import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { postgresTransaction } from './client.js'
import { initialSchema } from './initialSchema.js'

export interface PostgresMigration {
  version: number; name: string; sql: string
  /** Transaction-scoped owner access for backfills; never grants runtime roles a bypass. */
  ownerBackfillTables?: readonly string[]
}

export const postgresMigrations: readonly PostgresMigration[] = [
  { version: 1, name: 'initial_schema', sql: initialSchema },
  { version: 2, name: 'restrict_public_schema_usage', sql: 'REVOKE USAGE ON SCHEMA public FROM PUBLIC;' },
  { version: 3, name: 'native_claude_code', sql: `
    ALTER TABLE public.native_runtime_connections DROP CONSTRAINT native_runtime_connections_harness_kind_check,
      ADD CONSTRAINT native_runtime_connections_harness_kind_check CHECK (harness_kind IN ('codex','claude-code'));
    DO $migration$
    DECLARE original text; updated text;
    BEGIN
      original := pg_get_functiondef('public.synbeat_check_execution_policy(text,text,boolean,boolean)'::regprocedure);
      updated := replace(original, $old$CASE WHEN native_runtime THEN 'codex'$old$,
        $new$CASE WHEN native_runtime THEN COALESCE((SELECT nc.harness_kind FROM public.agent_runtime_bindings nb
          JOIN public.native_runtime_connections nc ON nc.id=nb.connection_id AND nc.organization_id=nb.organization_id AND nc.user_id=nb.user_id
          WHERE nb.agent_id=agent AND nb.organization_id=org AND nc.revoked_at IS NULL),'')$new$);
      IF original = updated THEN RAISE EXCEPTION 'Unexpected native execution policy'; END IF;
      EXECUTE updated;
    END $migration$;
  ` },
]

export const migrationChecksum = (migration: PostgresMigration) => createHash('sha256').update(migration.name + '\n' + migration.sql).digest('hex')

/** Startup validation only. Ordinary services never apply DDL or use migration credentials. */
export async function assertPostgresSchemaCurrent(pool:Pool):Promise<void> {
  const {rows}=await pool.query<{version:number;name:string;checksum:string}>('SELECT version,name,checksum FROM public.synbeat_schema_migrations ORDER BY version')
  if(rows.length!==postgresMigrations.length||rows.some((row,index)=>{
    const expected=postgresMigrations[index]
    return !expected||row.version!==expected.version||row.name!==expected.name||row.checksum!==migrationChecksum(expected)
  }))throw new Error('PostgreSQL schema is not current. Run the separate migration command before starting the service.')
}

/** Explicit operator command. Never called implicitly by the request server. */
export async function migratePostgres(pool: Pool, migrations: readonly PostgresMigration[] = postgresMigrations): Promise<number[]> {
  return postgresTransaction(pool, client => applyMigrations(client, migrations))
}

export const ledgerSql = `CREATE TABLE IF NOT EXISTS public.synbeat_schema_migrations (
      version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`

/** Run inside a single transaction. The lock also serializes concurrent first installs. */
export async function applyMigrations(client: PoolClient, migrations: readonly PostgresMigration[]): Promise<number[]> {
  if (migrations.some((m,i) => !Number.isSafeInteger(m.version) || m.version < 1 || (i > 0 && m.version <= migrations[i-1].version))) {
    throw new Error('PostgreSQL migrations must have strictly increasing positive versions.')
  }
  await client.query('SELECT pg_advisory_xact_lock(1937337954,1)')
  const ledger = await client.query("SELECT to_regclass('public.synbeat_schema_migrations') AS name")
  if (!ledger.rows[0].name) {
    const occupied = await client.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
      WHERE n.nspname='public' AND c.relname IN ('users','organizations','memberships','knowledge_bases','knowledge_documents') LIMIT 1`)
    if (occupied.rowCount) throw new Error('Refusing to adopt an unmanaged PostgreSQL schema; use an empty dedicated database.')
  }
  await client.query(ledgerSql)
  const applied = await client.query<{ version: number; name: string; checksum: string }>('SELECT version,name,checksum FROM public.synbeat_schema_migrations ORDER BY version')
  for (const [index,row] of applied.rows.entries()) {
    const expected = migrations[index]
    if (!expected || row.version !== expected.version || row.name !== expected.name || row.checksum !== migrationChecksum(expected)) {
      throw new Error(`PostgreSQL migration history mismatch at version ${row.version}; refusing to continue.`)
    }
  }
  const versions: number[] = []
  for (const migration of migrations.slice(applied.rows.length)) {
    // Keep published SQL/checksums immutable. Execution metadata can repair a
    // backfill's owner visibility without rewriting already-applied history.
    const tables=[...new Set(migration.ownerBackfillTables??[])]
    if(tables.some(table=>!/^[_a-z][_a-z0-9]*$/.test(table)))throw new Error('Invalid migration backfill table.')
    const forced:string[]=[]
    if(tables.length){
      await client.query(`LOCK TABLE ${tables.map(table=>`public."${table}"`).join(',')} IN ACCESS EXCLUSIVE MODE`)
      for(const table of tables){
        const row=(await client.query('SELECT relforcerowsecurity FROM pg_class WHERE oid=$1::regclass',['public.'+table])).rows[0]
        if(row.relforcerowsecurity){
          await client.query(`ALTER TABLE public."${table}" NO FORCE ROW LEVEL SECURITY`)
          forced.push(table)
        }
      }
    }
    await client.query(migration.sql)
    for(const table of forced)await client.query(`ALTER TABLE public."${table}" FORCE ROW LEVEL SECURITY`)
    await client.query('INSERT INTO public.synbeat_schema_migrations(version,name,checksum) VALUES ($1,$2,$3)',
      [migration.version,migration.name,migrationChecksum(migration)])
    versions.push(migration.version)
  }
  return versions
}

/** Grants knowledge permissions; the role must already exist. */
export async function grantPostgresKnowledgeRole(pool: Pool, role: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role) || role === 'public') throw new Error('Invalid PostgreSQL runtime role name.')
  await postgresTransaction(pool, async client => {
    const found = await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb', [role])
    if (!found.rowCount) throw new Error('Runtime role must already exist without administrative privileges.')
    await client.query(`GRANT USAGE ON SCHEMA public TO "${role}";
      GRANT SELECT (id,status) ON public.users TO "${role}";
      GRANT SELECT (organization_id,user_id,status) ON public.memberships TO "${role}";
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.knowledge_bases,public.knowledge_documents TO "${role}";`)
  })
}

/** Same tenant data role, separate explicit grant while the new domain is rolled out. */
export async function grantPostgresConversationRole(pool: Pool, role: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role) || role === 'public') throw new Error('Invalid PostgreSQL runtime role name.')
  await postgresTransaction(pool,async client => {
    const found = await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb',[role])
    if (!found.rowCount) throw new Error('Runtime role must already exist without administrative privileges.')
    await client.query(`GRANT USAGE ON SCHEMA public TO "${role}";
      GRANT SELECT (id,status) ON public.users TO "${role}";
      GRANT SELECT (organization_id,user_id,status) ON public.memberships TO "${role}";
      GRANT SELECT,INSERT ON public.retired_agents TO "${role}";
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.workspaces,public.agents,public.sessions TO "${role}";
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.official_template_installs TO "${role}";
      GRANT SELECT,INSERT ON public.runs,public.messages TO "${role}";
      GRANT DELETE ON public.messages TO "${role}";
      GRANT SELECT,INSERT ON public.agent_memories,public.agent_memory_versions,public.memory_calls TO "${role}";
      GRANT SELECT ON public.agent_homes TO "${role}";
      REVOKE INSERT,UPDATE ON public.agent_homes FROM "${role}";
      REVOKE UPDATE(lifecycle_state,state,version,sleep_reason,slept_at,woke_at,last_wake_reason,updated_by,updated_at) ON public.agent_homes FROM "${role}";
      GRANT SELECT,INSERT ON public.workspace_memories,public.workspace_memory_versions,public.team_room_memory_proposals TO "${role}";
      GRANT UPDATE(content,version,updated_at) ON public.workspace_memories TO "${role}";
      GRANT UPDATE(version,status,proposed_content,generation_mode,reviewed_by_user_id,reviewed_by,reviewed_at,applied_at,updated_at) ON public.team_room_memory_proposals TO "${role}";
      GRANT UPDATE(content,version,updated_at) ON public.agent_memories TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_lock_execution_users(INTEGER[]) TO "${role}";
      GRANT SELECT ON public.workspace_members,public.team_rooms,public.team_room_agents,public.official_model_settings,public.official_model_models TO "${role}";
      GRANT SELECT (access_version) ON public.memberships TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_workspace_access(TEXT,TEXT) TO "${role}";
      GRANT USAGE,SELECT ON SEQUENCE public.messages_id_seq TO "${role}";`)
  })
}

/** Account credentials never flow through the tenant data connection pool. */
export async function grantPostgresIdentityRole(pool: Pool, role: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role) || role === 'public') throw new Error('Invalid PostgreSQL identity role name.')
  await postgresTransaction(pool, async client => {
    const found = await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb', [role])
    if (!found.rowCount) throw new Error('Identity role must already exist without administrative privileges.')
    await client.query(`GRANT USAGE ON SCHEMA public TO "${role}";
      GRANT SELECT ON public.users,public.organizations,public.memberships,public.organization_invitations TO "${role}";
      GRANT INSERT (public_id,username,email,password_hash) ON public.users TO "${role}";
      GRANT UPDATE (password_hash,email,avatar_data_url,token_version) ON public.users TO "${role}";
      GRANT USAGE,SELECT ON SEQUENCE public.users_id_seq TO "${role}";
      GRANT INSERT ON public.organizations,public.memberships,public.organization_invitations TO "${role}";
      GRANT UPDATE (name) ON public.organizations TO "${role}";
      GRANT UPDATE (role,status) ON public.memberships TO "${role}";
      GRANT UPDATE (status,accepted_by) ON public.organization_invitations TO "${role}";`)
  })
}

/** Model credentials never flow through the account or ordinary tenant data pools. */
export async function grantPostgresModelRole(pool:Pool,role:string):Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role) || role==='public') throw new Error('Invalid PostgreSQL model role name.')
  await postgresTransaction(pool,async client => {
    const found=await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb',[role])
    if (!found.rowCount) throw new Error('Model role must already exist without administrative privileges.')
    await client.query(`GRANT USAGE ON SCHEMA public TO "${role}";
      GRANT SELECT (id,public_id,status) ON public.users TO "${role}";
      GRANT SELECT (organization_id,user_id,role,status) ON public.memberships TO "${role}";
      GRANT SELECT (id,name) ON public.organizations TO "${role}";
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.llm_providers TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_lock_model_access(TEXT) TO "${role}";`)
  })
}

export async function grantPostgresCollaborationRole(pool:Pool,role:string):Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role) || role==='public') throw new Error('Invalid PostgreSQL runtime role name.')
  await postgresTransaction(pool,async client=> {
    const found=await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb',[role])
    if (!found.rowCount) throw new Error('Runtime role must already exist without administrative privileges.')
    await client.query(`GRANT SELECT (id,public_id,username,status) ON public.users TO "${role}";
      GRANT SELECT (organization_id,user_id,role,status,access_version) ON public.memberships TO "${role}";
      GRANT SELECT,INSERT ON public.direct_threads,public.direct_messages,public.direct_read_cursors TO "${role}";
      GRANT SELECT ON public.notification_inbox TO "${role}";
      GRANT SELECT ON public.work_discussion_messages,public.work_change_sets TO "${role}";
      GRANT SELECT,INSERT ON public.work_discussion_read_cursors TO "${role}";
      GRANT UPDATE(last_read_sequence,updated_at) ON public.work_discussion_read_cursors TO "${role}";
      GRANT SELECT ON public.workflow_runs,public.workflow_nodes TO "${role}";
      GRANT UPDATE(dismissed_at,read_at) ON public.notification_inbox TO "${role}";
      GRANT UPDATE(last_sequence) ON public.direct_threads,public.direct_read_cursors TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_direct_access(TEXT,INTEGER,INTEGER) TO "${role}";
      GRANT SELECT,INSERT,DELETE ON public.team_contacts TO "${role}";
      GRANT USAGE ON SEQUENCE public.team_contacts_id_seq TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_contact_page(BIGINT,INTEGER) TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_room_invitation(TEXT,TEXT,TEXT,BOOLEAN) TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_room_avatar_members(TEXT) TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_room_member_portraits(TEXT,TEXT[],BOOLEAN) TO "${role}";
      GRANT SELECT,INSERT,UPDATE ON public.workspace_members,public.team_rooms,public.team_room_read_cursors TO "${role}";
      GRANT SELECT,INSERT ON public.team_room_messages TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_delete_archived_room(TEXT,INTEGER) TO "${role}";
      GRANT UPDATE(deleted_at) ON public.legacy_context_sessions TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_admin_run_page(TEXT,TEXT,TEXT,TEXT,INTEGER,TIMESTAMPTZ,TIMESTAMPTZ,TEXT) TO "${role}";
      GRANT SELECT ON public.legacy_state_history,public.legacy_artifacts,public.legacy_work_records,public.legacy_work_readers,public.legacy_agent_memories,public.legacy_agent_memory_versions,public.legacy_context_sessions,public.legacy_context_runs,public.legacy_context_messages TO "${role}";
      GRANT SELECT,INSERT,DELETE ON public.team_room_pins TO "${role}";
      GRANT SELECT ON public.execution_jobs TO "${role}";
      GRANT SELECT,INSERT,DELETE ON public.team_room_agents TO "${role}";
      GRANT UPDATE(grant_id,version,updated_at) ON public.team_room_agents TO "${role}";
      GRANT SELECT,INSERT,DELETE ON public.room_agent_memories TO "${role}";
      GRANT SELECT,INSERT ON public.room_agent_memory_versions TO "${role}";
      GRANT SELECT,INSERT,DELETE ON public.room_agent_skills TO "${role}";
      GRANT SELECT,INSERT ON public.room_agent_skill_versions TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_workspace_access(TEXT,TEXT),public.synbeat_lock_collaboration_users(INTEGER[]) TO "${role}";`)
  })
}

export async function grantPostgresExecutionRole(pool:Pool,role:string):Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)||role==='public') throw new Error('Invalid PostgreSQL runtime role name.')
  await postgresTransaction(pool,async c=> {
    if (!(await c.query('SELECT 1 FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb',[role])).rowCount) throw new Error('Runtime role must already exist without administrative privileges.')
    await c.query(`GRANT SELECT ON public.synbeat_schema_migrations TO "${role}";
      GRANT SELECT(username) ON public.users TO "${role}";
      GRANT SELECT(role) ON public.memberships TO "${role}";
      GRANT SELECT ON public.runtime_audit_events,public.runtime_alert_acknowledgements TO "${role}";
      GRANT SELECT ON public.agent_routines,public.agent_routine_runs TO "${role}";
      REVOKE INSERT,UPDATE ON public.agent_routines,public.agent_routine_runs FROM "${role}";
      REVOKE UPDATE(name,description,prompt,trigger_type,cron_expression,event_pattern,timezone,enabled,wake_on_trigger,next_run_at,last_run_at,blocked_reason,version,updated_at,deleted_at) ON public.agent_routines FROM "${role}";
      REVOKE UPDATE(available_at,state,job_id) ON public.agent_routine_runs FROM "${role}";
      GRANT SELECT(id,event_id,organization_id,status,attempts,available_at,created_at,lease_until,lease_owner,delivered_at,last_error) ON public.runtime_external_events TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_runtime_admin(),public.synbeat_acknowledge_runtime_alert(BIGINT),
        public.synbeat_requeue_external_event(UUID),public.synbeat_runtime_operations(TEXT,TEXT,TEXT,TEXT,INTEGER) TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_runtime_inventory(TEXT,TEXT,TEXT,INTEGER) TO "${role}";
      GRANT SELECT,INSERT ON public.execution_policies TO "${role}";
      GRANT SELECT,INSERT ON public.execution_steering,public.session_context_checkpoints TO "${role}";
      GRANT UPDATE(state,output_position) ON public.execution_steering TO "${role}";
      GRANT UPDATE(through_run,summary,updated_at) ON public.session_context_checkpoints TO "${role}";
      GRANT UPDATE(allowed_capabilities,allowed_harnesses,max_concurrent_runs,max_run_seconds,max_run_starts_per_minute,updated_by,updated_at)
        ON public.execution_policies TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_execution_policy_access(TEXT,TEXT,BOOLEAN),public.synbeat_check_execution_policy(TEXT,TEXT,BOOLEAN,BOOLEAN) TO "${role}";
      GRANT SELECT,INSERT,UPDATE ON public.execution_jobs,public.execution_attempts,public.execution_grants TO "${role}";
      GRANT SELECT,INSERT ON public.execution_approvals TO "${role}";
      GRANT SELECT,INSERT ON public.execution_environments,public.execution_environment_bindings,public.execution_workspace_fences TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_notify_workspace_files(TEXT) TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_workspace_fence_busy(TEXT,TEXT),public.synbeat_environment_transition(TEXT,TEXT,TEXT,TEXT,TEXT) TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_idle_environment(TEXT,TEXT,TIMESTAMPTZ),public.synbeat_keep_idle_environment(TEXT,TEXT),public.synbeat_reuse_environment(TEXT,TEXT,TEXT,INTEGER,TEXT,TEXT) TO "${role}";
      GRANT SELECT,INSERT ON public.execution_tool_grants,public.execution_tool_calls TO "${role}";
      GRANT UPDATE(payload,payload_digest,signature,issued_at,expires_at,previous_payload_digest,previous_expires_at) ON public.execution_tool_grants TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_renew_execution_environment(TEXT,INTEGER,TEXT,TEXT,TEXT,TIMESTAMPTZ) TO "${role}";
      GRANT SELECT,INSERT,UPDATE ON public.session_execution_settings TO "${role}";
      GRANT SELECT,INSERT,UPDATE ON public.room_execution_settings TO "${role}";
      GRANT SELECT,INSERT,UPDATE ON public.execution_devices,public.device_workspace_grants TO "${role}";
      GRANT SELECT,INSERT,UPDATE ON public.native_runtime_connections,public.agent_runtime_bindings TO "${role}";
      GRANT SELECT,INSERT,UPDATE ON public.native_runtime_tasks TO "${role}";
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.native_runtime_configurations TO "${role}";
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.mobile_device_presence TO "${role}";
      GRANT SELECT,INSERT,UPDATE ON public.device_file_requests TO "${role}";
      GRANT SELECT,INSERT,UPDATE ON public.device_file_payloads TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_agent_uses_native(TEXT),public.synbeat_agent_source_busy(TEXT) TO "${role}";
      GRANT SELECT(token_version) ON public.users TO "${role}";
      GRANT SELECT,INSERT ON public.room_relay_calls TO "${role}";
      GRANT SELECT,INSERT ON public.team_management_calls TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_team_member_blocker(TEXT,TEXT,BOOLEAN) TO "${role}";
      GRANT SELECT,INSERT,UPDATE ON public.execution_schedules TO "${role}";
      GRANT SELECT,INSERT ON public.workflow_runs,public.workflow_nodes,public.workflow_events,public.workflow_reviews,public.workflow_loop_turns TO "${role}";
      GRANT SELECT,INSERT ON public.work_items TO "${role}";
      GRANT SELECT,INSERT ON public.work_assistant_delegations TO "${role}";
      GRANT SELECT,INSERT ON public.workflow_delivery_files TO "${role}";
      GRANT SELECT,INSERT ON public.work_discussion_messages,public.work_discussion_read_cursors TO "${role}";
      GRANT UPDATE(last_read_sequence,updated_at) ON public.work_discussion_read_cursors TO "${role}";
      GRANT SELECT ON public.hub_event_outbox TO "${role}";
      GRANT SELECT,INSERT ON public.execution_working_copies,public.execution_working_copy_files TO "${role}";
      GRANT UPDATE(status) ON public.execution_working_copies TO "${role}";
      GRANT SELECT,INSERT ON public.work_change_sets,public.work_change_set_files TO "${role}";
      GRANT UPDATE(status,review_reason,rollback_reason) ON public.work_change_sets TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_change_set_fence_busy(TEXT,TEXT) TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_publish_hub_events(INTEGER) TO "${role}";
      GRANT UPDATE(submitted_at,delivery_digest) ON public.work_assistant_delegations TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_delegation_source_active(TEXT,INTEGER),public.synbeat_delegation_session_active(TEXT),public.synbeat_team_delegation_active(TEXT,TEXT),public.synbeat_room_retry_source(TEXT,TEXT) TO "${role}";
      GRANT SELECT,INSERT ON public.pipeline_definitions,public.pipeline_definition_versions,public.pipeline_definition_events TO "${role}";
      GRANT UPDATE(name,version,revision,archived_at,updated_at) ON public.pipeline_definitions TO "${role}";
      GRANT USAGE ON SEQUENCE public.pipeline_definition_events_sequence_seq TO "${role}";
      GRANT UPDATE(authorizations,membership_version) ON public.workflow_runs TO "${role}";
      GRANT UPDATE(archived_at,version,updated_at) ON public.work_items TO "${role}";
      GRANT UPDATE(state,version,blocked_reason,next_check_at,updated_at) ON public.workflow_runs TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_workflow_reviewer(TEXT,TEXT,INTEGER) TO "${role}";
      GRANT UPDATE(state,result,job_id,version,updated_at,wait_until,form_data,chosen_to) ON public.workflow_nodes TO "${role}";
      GRANT UPDATE(failure_kind,failure_code,failure_routed,input_file_ids) ON public.workflow_nodes TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_workflow_job_deadline(TEXT) TO "${role}";
      GRANT SELECT,INSERT ON public.execution_schedule_runs,public.execution_schedule_calls,public.execution_schedule_checks TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_schedule_history(TEXT) TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_room_tasks(TEXT,TEXT,INTEGER),public.synbeat_room_workspace_unsettled(TEXT,TEXT),public.synbeat_private_workspace_busy(TEXT) TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_control_room_task(TEXT,TEXT,TEXT,INTEGER,INTEGER) TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_revoke_room_executions(TEXT,TEXT) TO "${role}";
      GRANT SELECT,INSERT ON public.execution_review_acknowledgements TO "${role}";
      GRANT SELECT,INSERT ON public.execution_dispatch,public.execution_progress TO "${role}";
      GRANT UPDATE(snapshot,revision,updated_at) ON public.execution_progress TO "${role}";
      GRANT UPDATE (state,dispatched_at,device_result) ON public.execution_tool_calls TO "${role}";
      GRANT UPDATE(cloud_tool_heartbeat_at) ON public.execution_devices TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_tool_grant_actor(TEXT,TEXT,INTEGER,TEXT),public.synbeat_finish_tool_call(TEXT,INTEGER,TEXT,TEXT,JSONB,TEXT),public.synbeat_revoke_execution_tools(TEXT,TEXT,INTEGER,TEXT) TO "${role}";
      GRANT UPDATE (status,decided_at,decided_by,decision_reason) ON public.execution_approvals TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_cancel_execution_approvals(TEXT,TEXT,INTEGER,TEXT,TEXT,TEXT) TO "${role}";
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.agent_model_bindings TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_execution_grant_actor(TEXT,TEXT,INTEGER,TEXT) TO "${role}";
      GRANT SELECT,INSERT ON public.model_usage TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_finish_model_usage(TEXT,TEXT,TEXT,BIGINT[],TEXT) TO "${role}";
      GRANT SELECT,INSERT ON public.execution_model_requests TO "${role}";
      GRANT SELECT ON public.official_model_settings,public.official_model_models TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_configure_official_model(TEXT,TEXT,INTEGER,INTEGER,INTEGER,INTEGER,INTEGER,TEXT[],INTEGER),public.synbeat_official_model_used() TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_lock_execution_users(INTEGER[]),public.synbeat_execution_busy(TEXT),public.synbeat_supersede_queued_mentions(TEXT,TEXT) TO "${role}";`)
  })
}

export async function grantPostgresExecutionMaintenanceRole(pool:Pool,role:string):Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)||role==='public') throw new Error('Invalid PostgreSQL maintenance role name.')
  await postgresTransaction(pool,async c=> {
    if (!(await c.query('SELECT 1 FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb',[role])).rowCount) throw new Error('Maintenance role must already exist without administrative privileges.')
    await c.query(`GRANT USAGE ON SCHEMA public TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_recover_execution_leases(INTEGER) TO "${role}";`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_recover_native_tasks(INTEGER) TO "${role}"`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_claim_file_cleanup(INTEGER),public.synbeat_ack_file_cleanup(TEXT,UUID) TO "${role}"`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_recover_model_usage(INTEGER) TO "${role}"`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_expire_execution_approvals(INTEGER) TO "${role}"`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_claim_environment_recovery(TEXT,TEXT,INTEGER),public.synbeat_environment_transition(TEXT,TEXT,TEXT,TEXT,TEXT) TO "${role}"`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_recover_tool_calls(INTEGER) TO "${role}"`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_private_dispatch_scopes(INTEGER) TO "${role}"`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_cloud_dispatch_scopes(INTEGER) TO "${role}"`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_schedule_scopes(INTEGER) TO "${role}"`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_schedule_scopes(INTEGER,BOOLEAN) TO "${role}"`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_workflow_scopes(INTEGER) TO "${role}"`)
    await c.query(`GRANT EXECUTE ON FUNCTION public.synbeat_claim_external_events(INTEGER,UUID),public.synbeat_finish_external_event(UUID,UUID,BOOLEAN) TO "${role}"`)
  })
}

/** Tenant catalog access excludes mutable artifact bytes and immutable audit updates. */
export async function grantPostgresCatalogRole(pool:Pool,role:string):Promise<void> {
  if(!/^[a-z_][a-z0-9_]{0,62}$/.test(role)||role==='public')throw new Error('Invalid PostgreSQL catalog role name.')
  await postgresTransaction(pool,async c=>{
    if(!(await c.query('SELECT 1 FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb',[role])).rowCount)
      throw new Error('Catalog role must exist without administrative privileges.')
    await c.query(`GRANT USAGE ON SCHEMA public TO "${role}";
      GRANT SELECT(id,username,status,role) ON public.users TO "${role}";
      GRANT SELECT(organization_id,user_id,role,status,access_version) ON public.memberships TO "${role}";
      GRANT SELECT,INSERT ON public.catalog_items,public.catalog_versions,public.catalog_events TO "${role}";
      GRANT UPDATE(current_version_id,lifecycle_status,grant_epoch,revision,updated_at) ON public.catalog_items TO "${role}";
      GRANT UPDATE(review_status,review_revision,reviewed_by_user_id,review_reason,reviewed_at) ON public.catalog_versions TO "${role}";
      GRANT SELECT,INSERT ON public.catalog_installs,public.agent_catalog_bindings,public.agent_portable_skill_bindings TO "${role}";
      GRANT UPDATE(version_id,review_revision,catalog_epoch,enabled,grant_id,revision,installed_by_user_id,updated_at) ON public.catalog_installs TO "${role}";
      GRANT UPDATE(version_id,review_revision,catalog_epoch,install_grant_id,enabled,grant_id,revision,updated_at) ON public.agent_catalog_bindings TO "${role}";
      GRANT UPDATE(version_id,review_revision,catalog_epoch,enabled,grant_id,revision,updated_at) ON public.agent_portable_skill_bindings TO "${role}";
      GRANT EXECUTE ON FUNCTION public.synbeat_catalog_actor(TEXT,INTEGER,TEXT,TEXT,BOOLEAN),public.synbeat_catalog_workspace(TEXT,BOOLEAN),public.synbeat_lock_execution_users(INTEGER[]) TO "${role}";`)
  })
}
