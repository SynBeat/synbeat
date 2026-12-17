/** Follow-ups are one-shot intentions; execution stays in the durable room queue. */
export const followupSQL = [
  `CREATE TABLE IF NOT EXISTS agent_followup_settings (organization_id TEXT NOT NULL, agent_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(organization_id,agent_id));`,
  `CREATE TABLE IF NOT EXISTS private_followups (
    id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL,
    owner_user_id INTEGER NOT NULL, source_run_id TEXT NOT NULL, title TEXT NOT NULL, instructions TEXT NOT NULL,
    due_at TEXT NOT NULL, expires_at TEXT NOT NULL, consent_id TEXT NOT NULL, mode TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', run_id TEXT UNIQUE, result TEXT NOT NULL DEFAULT '',
    visible INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(organization_id,session_id,source_run_id,title)
  );`,
  `CREATE INDEX IF NOT EXISTS private_followups_due ON private_followups(status,due_at);`,
  `CREATE TABLE IF NOT EXISTS private_followup_receipts (run_id TEXT PRIMARY KEY, result_text TEXT NOT NULL);`,
  `CREATE TABLE IF NOT EXISTS followup_tool_receipts (run_key TEXT NOT NULL, call_id TEXT NOT NULL, digest TEXT NOT NULL, result_json TEXT NOT NULL, PRIMARY KEY(run_key,call_id));`,
  `CREATE TABLE IF NOT EXISTS followup_check_results (run_key TEXT PRIMARY KEY, result_json TEXT NOT NULL);`,
  `CREATE TABLE IF NOT EXISTS room_followups (
    id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, room_id TEXT NOT NULL,
    agent_id TEXT NOT NULL, owner_user_id INTEGER NOT NULL, source_message_id TEXT NOT NULL,
    source_chain_id TEXT NOT NULL, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
    instructions TEXT NOT NULL, due_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', job_id TEXT UNIQUE, checks INTEGER NOT NULL DEFAULT 0,
    result TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (organization_id, room_id, agent_id, source_chain_id, title)
  );`,
  `CREATE INDEX IF NOT EXISTS idx_followups_due ON room_followups(status, due_at);`,
]
