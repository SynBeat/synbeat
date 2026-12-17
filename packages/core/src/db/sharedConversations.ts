export const sharedConversationSQL = [
  `CREATE TABLE IF NOT EXISTS hub_conversation_requests (
    organization_id TEXT NOT NULL, user_id INTEGER NOT NULL, agent_id TEXT NOT NULL,
    request_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY (organization_id,user_id,agent_id,request_id)
  )`,
  `CREATE TABLE IF NOT EXISTS shared_conversation_sessions (
    session_id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id INTEGER NOT NULL,
    agent_id TEXT NOT NULL, device_id TEXT NOT NULL, deleted_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS shared_conversation_turns (
    run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, digest TEXT NOT NULL, ordinal INTEGER NOT NULL DEFAULT 0
  )`,
]
