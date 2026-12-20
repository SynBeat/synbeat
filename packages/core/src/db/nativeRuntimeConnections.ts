/** Native login material stays on its host. Hub records only ownership and intent. */
export const nativeRuntimeConnectionSQL = [
  `CREATE TABLE IF NOT EXISTS native_runtime_connections (
    id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, owner_user_id INTEGER NOT NULL,
    node_id TEXT NOT NULL, harness_kind TEXT NOT NULL CHECK(harness_kind IN ('codex','claude-code')),
    created_at TEXT NOT NULL, revoked_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS native_runtime_connection_active
    ON native_runtime_connections(organization_id,owner_user_id,node_id,harness_kind) WHERE revoked_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS agent_runtime_bindings (
    organization_id TEXT NOT NULL, agent_id TEXT NOT NULL, owner_user_id INTEGER NOT NULL,
    connection_id TEXT, revision INTEGER NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(organization_id,agent_id)
  )`,
  `CREATE INDEX IF NOT EXISTS agent_runtime_binding_connection ON agent_runtime_bindings(connection_id)`,
]

/** Also fence stale executor snapshots atomically at durable admission. */
export const nativeRuntimeGuardSQL = [
  { table: 'runs', state: 'state', active: "'running','cancel_requested','cancel_failed'", scope: 'EXISTS (SELECT 1 FROM sessions s JOIN agent_runtime_bindings b ON b.organization_id=s.organization_id AND b.agent_id=s.agent_id WHERE s.id=NEW.session_id AND s.organization_id=NEW.organization_id AND b.connection_id IS NOT NULL)' },
  ...[
    { table: 'private_execution_tasks', state: 'state', active: "'queued','running','cancelling'" },
    { table: 'cloud_tool_tasks', state: 'state', active: "'running','cancelling'" },
    { table: 'desktop_execution_runs', state: 'state', active: "'queued','claimed','cancel_requested'" },
    { table: 'remote_tool_runs', state: 'state', active: "'active','review'" },
    { table: 'team_room_agent_jobs', state: 'status', active: "'queued','retry_wait','running','cancel_requested'" },
  ].map(entry => ({ ...entry, scope: 'EXISTS (SELECT 1 FROM agent_runtime_bindings b WHERE b.organization_id=NEW.organization_id AND b.agent_id=NEW.agent_id AND b.connection_id IS NOT NULL)' })),
].flatMap(({ table, state, active, scope }) => ['INSERT', `UPDATE OF ${state}`].map((operation, index) =>
  `CREATE TRIGGER IF NOT EXISTS native_binding_${table}_${index} BEFORE ${operation} ON ${table}
    WHEN NEW.${state} IN (${active}) AND ${scope}
    BEGIN SELECT RAISE(ABORT, '原生连接尚未开放任务执行，不能回退到受管模型。'); END`
))
