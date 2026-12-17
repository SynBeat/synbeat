import type Database from 'better-sqlite3'

/** Additive upgrade: existing manual schedules retain their behavior and history. */
export function initAgentSchedules(db: Database.Database) {
  for (const [table, additions] of Object.entries({
    schedules: {consent_id:'TEXT',execution_mode:'TEXT',source_run_id:'TEXT',workspace_id:'TEXT',source_message_id:'TEXT',created_by_agent_id:'TEXT',expires_at:'TEXT',cancelled_at:'TEXT',notification_mode:"TEXT NOT NULL DEFAULT 'always'"},
    schedule_runs: {room_job_id:'TEXT',notification_mode:'TEXT',prompt_snapshot:'TEXT'},
  })) {
    const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row:any)=>row.name))
    for (const [column,type] of Object.entries(additions)) if (!columns.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  }
  db.exec(`CREATE TABLE IF NOT EXISTS schedule_tool_receipts (run_key TEXT NOT NULL, call_id TEXT NOT NULL, digest TEXT NOT NULL, result_json TEXT NOT NULL, PRIMARY KEY(run_key,call_id));
    CREATE TABLE IF NOT EXISTS schedule_check_results (job_id TEXT PRIMARY KEY, result_json TEXT NOT NULL);`)
}
