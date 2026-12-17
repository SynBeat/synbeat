/** Installation tombstones intentionally survive deletion of personal instances. */
export const officialTemplateSQL = [
  `CREATE TABLE IF NOT EXISTS official_template_installs (
    organization_id TEXT NOT NULL, user_id INTEGER NOT NULL, template_id TEXT NOT NULL,
    version TEXT NOT NULL, agent_ids_json TEXT NOT NULL, room_id TEXT, created_at TEXT NOT NULL,
    PRIMARY KEY (organization_id,user_id,template_id)
  )`,
  `CREATE TABLE IF NOT EXISTS official_model_settings (
    organization_id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, model TEXT NOT NULL,
    user_daily_requests INTEGER NOT NULL, org_daily_requests INTEGER NOT NULL,
    concurrent_requests INTEGER NOT NULL, task_requests INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS official_model_models (
    organization_id TEXT NOT NULL, provider_id TEXT NOT NULL, model TEXT NOT NULL,
    PRIMARY KEY (organization_id,provider_id,model)
  )`,
  `INSERT OR IGNORE INTO official_model_models SELECT organization_id,provider_id,model FROM official_model_settings`,
]
