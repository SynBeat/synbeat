/** Durable dispatch receipts and fencing are separate from ephemeral HTTP/SSE viewers. */
export const executionNodeSQL = [
  `CREATE TABLE IF NOT EXISTS room_execution_admissions (
    id TEXT PRIMARY KEY, job_id TEXT UNIQUE, node_id TEXT, run_id TEXT UNIQUE,
    lease_owner TEXT NOT NULL, lease_until TEXT NOT NULL, slot_held INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE TABLE IF NOT EXISTS desktop_execution_nodes (
    id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id INTEGER NOT NULL, device_id TEXT NOT NULL,
    epoch TEXT NOT NULL, token_hash TEXT NOT NULL, name TEXT NOT NULL, heartbeat_at TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0, capabilities_json TEXT NOT NULL DEFAULT '{}', UNIQUE(organization_id,user_id,device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS desktop_execution_bindings (
    organization_id TEXT NOT NULL, room_id TEXT NOT NULL, agent_id TEXT NOT NULL, node_id TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(organization_id,room_id,agent_id)
  )`,
  `CREATE TABLE IF NOT EXISTS desktop_execution_runs (
    run_id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, room_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    node_id TEXT NOT NULL, epoch TEXT, state TEXT NOT NULL, payload_json TEXT NOT NULL,
    lease_until TEXT, result_json TEXT, event_bytes INTEGER NOT NULL DEFAULT 0, last_sequence INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS desktop_execution_events (
    run_id TEXT NOT NULL, sequence INTEGER NOT NULL, digest TEXT NOT NULL, event_json TEXT NOT NULL,
    PRIMARY KEY(run_id,sequence)
  )`,
  `CREATE TABLE IF NOT EXISTS desktop_execution_commands (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, command_json TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS desktop_execution_artifacts (
    run_id TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL,
    PRIMARY KEY(run_id,path)
  )`,
  `CREATE TABLE IF NOT EXISTS desktop_shared_agent_folders (
    workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, folder TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY(workspace_id,agent_id), UNIQUE(workspace_id,folder)
  )`,
  `CREATE TABLE IF NOT EXISTS desktop_execution_publications (
    run_id TEXT NOT NULL, source_path TEXT NOT NULL, path TEXT NOT NULL,
    PRIMARY KEY(run_id,source_path)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_desktop_node_runs ON desktop_execution_runs(node_id,state,created_at)`,
]
