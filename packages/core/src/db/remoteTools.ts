export const remoteToolSQL = [
  `CREATE TABLE IF NOT EXISTS agent_device_workspace_grants (
    id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,user_id INTEGER NOT NULL,agent_id TEXT NOT NULL,
    node_id TEXT NOT NULL,workspace_ref TEXT NOT NULL,workspace_name TEXT NOT NULL,
    read_only INTEGER NOT NULL,project_memory INTEGER NOT NULL,
    UNIQUE(organization_id,user_id,agent_id,node_id,workspace_ref)
  )`,
  `CREATE TABLE IF NOT EXISTS device_workspace_file_access (
    grant_id TEXT PRIMARY KEY REFERENCES agent_device_workspace_grants(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS mobile_client_presence (
    organization_id TEXT NOT NULL,user_id INTEGER NOT NULL,device_id TEXT NOT NULL,
    platform TEXT NOT NULL,last_seen_at TEXT NOT NULL,PRIMARY KEY(organization_id,user_id,device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS cloud_sandbox_bindings (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    organization_id TEXT NOT NULL,user_id INTEGER NOT NULL,agent_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,consent_id TEXT NOT NULL,read_only INTEGER NOT NULL,project_memory INTEGER NOT NULL,enabled INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS remote_project_memory_consents (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    consent_id TEXT NOT NULL,enabled INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS agent_memory_calls (
    run_id TEXT NOT NULL,call_id TEXT NOT NULL,digest TEXT NOT NULL,receipt_json TEXT NOT NULL,
    PRIMARY KEY(run_id,call_id)
  )`,
  `CREATE TABLE IF NOT EXISTS remote_tool_bindings (
    session_id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,user_id INTEGER NOT NULL,agent_id TEXT NOT NULL,
    node_id TEXT NOT NULL,consent_id TEXT NOT NULL,workspace_ref TEXT NOT NULL,workspace_name TEXT NOT NULL,
    read_only INTEGER NOT NULL,enabled INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS remote_tool_runs (
    run_id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,user_id INTEGER NOT NULL,agent_id TEXT NOT NULL,session_id TEXT NOT NULL,
    node_id TEXT NOT NULL,epoch TEXT NOT NULL,consent_id TEXT NOT NULL,workspace_ref TEXT NOT NULL,
    scope_json TEXT NOT NULL,read_only INTEGER NOT NULL,deadline_at INTEGER NOT NULL,
    owner_nonce TEXT NOT NULL,owner_lease INTEGER NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,error TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS remote_tool_node_runs ON remote_tool_runs(node_id,state)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS remote_tool_active_node ON remote_tool_runs(node_id) WHERE state IN ('active','review')`,
  `CREATE TABLE IF NOT EXISTS remote_tool_calls (
    id TEXT PRIMARY KEY,run_id TEXT NOT NULL,node_id TEXT NOT NULL,digest TEXT NOT NULL,call_json TEXT NOT NULL,
    state TEXT NOT NULL,result_json TEXT,result_source TEXT,created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS remote_tool_pending_calls ON remote_tool_calls(run_id,state)`,
  `CREATE TABLE IF NOT EXISTS cloud_tool_settings (session_id TEXT PRIMARY KEY,provider_id TEXT NOT NULL,model TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS private_session_permissions (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    consent_id TEXT NOT NULL,mode TEXT NOT NULL CHECK(mode IN ('request','auto','full'))
  )`,
  `CREATE TABLE IF NOT EXISTS cloud_tool_tasks (
    id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,user_id INTEGER NOT NULL,agent_id TEXT NOT NULL,session_id TEXT NOT NULL,
    node_id TEXT NOT NULL,consent_id TEXT NOT NULL,workspace_ref TEXT NOT NULL,request_id TEXT NOT NULL,request_json TEXT NOT NULL,
    message TEXT NOT NULL,state TEXT NOT NULL,snapshot_json TEXT NOT NULL,created_at TEXT NOT NULL,ended_at TEXT,error TEXT NOT NULL DEFAULT '',reviewed INTEGER NOT NULL DEFAULT 0,
    UNIQUE(organization_id,user_id,request_id)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS cloud_tool_session_active ON cloud_tool_tasks(session_id) WHERE state IN ('running','cancelling')`,
  `CREATE TABLE IF NOT EXISTS cloud_tool_contexts (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    organization_id TEXT NOT NULL,user_id INTEGER NOT NULL,agent_id TEXT NOT NULL,scope_hash TEXT NOT NULL,
    covered_runs INTEGER NOT NULL,source_digest TEXT NOT NULL,checkpoint_json TEXT NOT NULL,updated_at TEXT NOT NULL
  )`,
]
