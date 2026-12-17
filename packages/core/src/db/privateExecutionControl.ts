export const privateExecutionControlSQL = [
  `CREATE TABLE IF NOT EXISTS private_execution_bindings (
    session_id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id INTEGER NOT NULL, agent_id TEXT NOT NULL,
    node_id TEXT NOT NULL, consent_id TEXT NOT NULL, workspace_ref TEXT NOT NULL, workspace_name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS private_execution_tasks (
    id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id INTEGER NOT NULL, agent_id TEXT NOT NULL,
    session_id TEXT NOT NULL, node_id TEXT NOT NULL, consent_id TEXT NOT NULL, workspace_ref TEXT NOT NULL,
    request_id TEXT NOT NULL, message TEXT NOT NULL, state TEXT NOT NULL, epoch TEXT, lease_until TEXT,
    snapshot_revision INTEGER NOT NULL DEFAULT 0, snapshot_digest TEXT NOT NULL DEFAULT '',
    snapshot_json TEXT NOT NULL DEFAULT '{"phase":"waiting","output":"","approvals":[]}',
    command_cursor INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, ended_at TEXT, error TEXT NOT NULL DEFAULT '',
    UNIQUE(organization_id,user_id,request_id)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS private_execution_active_session ON private_execution_tasks(session_id)
    WHERE state IN ('queued','running','cancelling')`,
  `CREATE INDEX IF NOT EXISTS private_execution_device_tasks ON private_execution_tasks(node_id,state,created_at)`,
  `CREATE TABLE IF NOT EXISTS private_execution_commands (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, request_id TEXT NOT NULL,
    command_json TEXT NOT NULL, UNIQUE(task_id,request_id)
  )`,
  `CREATE TABLE IF NOT EXISTS private_execution_continuations (
    task_id TEXT PRIMARY KEY, source_task_id TEXT NOT NULL, request_id TEXT NOT NULL,
    UNIQUE(source_task_id,request_id)
  )`,
]
