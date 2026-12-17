/** Separate from managed Runs: these records cannot mint Provider capabilities. */
export const nativeRuntimeTaskSQL = [
  `CREATE TABLE IF NOT EXISTS native_runtime_tasks (
    id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id INTEGER NOT NULL,
    agent_id TEXT NOT NULL, session_id TEXT NOT NULL, node_id TEXT NOT NULL, node_epoch TEXT NOT NULL,
    connection_id TEXT NOT NULL, binding_revision INTEGER NOT NULL,
    workspace_grant_id TEXT NOT NULL, workspace_ref TEXT NOT NULL,
    request_id TEXT NOT NULL, message TEXT NOT NULL, configuration_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued','running','cancelling','completed','failed','cancelled','unknown')),
    created_at TEXT NOT NULL, deadline_at TEXT NOT NULL, lease_until TEXT, ended_at TEXT,
    grant_json TEXT, report_json TEXT,
    UNIQUE(organization_id,user_id,request_id)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS native_runtime_task_agent_lock
    ON native_runtime_tasks(organization_id,agent_id) WHERE state IN ('queued','running','cancelling','unknown')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS native_runtime_task_workspace_lock
    ON native_runtime_tasks(organization_id,node_id,workspace_ref) WHERE state IN ('queued','running','cancelling','unknown')`,
  `CREATE INDEX IF NOT EXISTS native_runtime_task_node ON native_runtime_tasks(node_id,state)`,
]

// Invalidation keeps uncertain attempts locked. A new epoch must never replay an old task.
export const nativeRuntimeTaskInvalidationSQL = [
  { name: 'connection', table: 'native_runtime_connections', change: 'UPDATE OF revoked_at', when: 'NEW.revoked_at IS NOT NULL', scope: 'connection_id=NEW.id' },
  { name: 'node', table: 'desktop_execution_nodes', change: 'UPDATE OF epoch,revoked', when: 'NEW.epoch<>OLD.epoch OR NEW.revoked<>0', scope: 'node_id=NEW.id' },
  { name: 'workspace_delete', table: 'agent_device_workspace_grants', change: 'DELETE', when: '1', scope: 'workspace_grant_id=OLD.id' },
  { name: 'workspace_change', table: 'agent_device_workspace_grants', change: 'UPDATE', when: '1', scope: 'workspace_grant_id=OLD.id' },
  { name: 'binding', table: 'agent_runtime_bindings', change: 'UPDATE', when: 'NEW.revision<>OLD.revision OR NEW.connection_id IS NOT OLD.connection_id OR NEW.owner_user_id<>OLD.owner_user_id', scope: 'organization_id=OLD.organization_id AND agent_id=OLD.agent_id' },
  { name: 'binding_delete', table: 'agent_runtime_bindings', change: 'DELETE', when: '1', scope: 'organization_id=OLD.organization_id AND agent_id=OLD.agent_id' },
].map(({ name, table, change, when, scope }) =>
  `CREATE TRIGGER IF NOT EXISTS native_runtime_invalidate_${name} AFTER ${change} ON ${table}
    WHEN ${when} BEGIN
    UPDATE native_runtime_tasks SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'unknown' END,
      ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE (${scope}) AND state IN ('queued','running','cancelling'); END`
)

/** Lost/replaced binding metadata cannot release an uncertain native execution lock. */
export const nativeRuntimeTaskGuardSQL = [
  { table: 'runs', state: 'state', active: "'running','cancel_requested','cancel_failed'", scope: 'EXISTS (SELECT 1 FROM sessions s JOIN native_runtime_tasks n ON n.organization_id=s.organization_id AND n.agent_id=s.agent_id WHERE s.id=NEW.session_id AND s.organization_id=NEW.organization_id AND n.state IN (\'queued\',\'running\',\'cancelling\',\'unknown\'))' },
  ...[
    { table: 'private_execution_tasks', state: 'state', active: "'queued','running','cancelling'" },
    { table: 'cloud_tool_tasks', state: 'state', active: "'running','cancelling'" },
    { table: 'desktop_execution_runs', state: 'state', active: "'queued','claimed','cancel_requested'" },
    { table: 'remote_tool_runs', state: 'state', active: "'active','review'" },
    { table: 'team_room_agent_jobs', state: 'status', active: "'queued','retry_wait','running','cancel_requested'" },
  ].map(entry => ({ ...entry, scope: 'EXISTS (SELECT 1 FROM native_runtime_tasks n WHERE n.organization_id=NEW.organization_id AND n.agent_id=NEW.agent_id AND n.state IN (\'queued\',\'running\',\'cancelling\',\'unknown\'))' })),
].flatMap(({ table, state, active, scope }) => ['INSERT', 'UPDATE OF ' + state].map((operation, index) =>
  `CREATE TRIGGER IF NOT EXISTS native_task_busy_${table}_${index} BEFORE ${operation} ON ${table}
    WHEN NEW.${state} IN (${active}) AND ${scope}
    BEGIN SELECT RAISE(ABORT, '原生任务仍在执行或结果待检查，不能启动受管任务。'); END`
))
