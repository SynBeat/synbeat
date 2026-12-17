import { expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { initAgentSchedules } from './agentSchedules.js'

it('upgrades existing schedules in place and remains safe to rerun', () => {
  const db = new Database(':memory:')
  try {
    db.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, prompt TEXT); CREATE TABLE schedule_runs (id TEXT PRIMARY KEY, result_text TEXT); INSERT INTO schedules VALUES ('existing', 'Keep this plan'); INSERT INTO schedule_runs VALUES ('history', 'Keep this result');")
    initAgentSchedules(db)
    initAgentSchedules(db)
    expect(db.prepare('SELECT id,prompt,notification_mode,expires_at,consent_id,execution_mode,source_run_id FROM schedules').get()).toEqual({id:'existing',prompt:'Keep this plan',notification_mode:'always',expires_at:null,consent_id:null,execution_mode:null,source_run_id:null})
    expect(db.prepare('SELECT id,result_text,room_job_id,notification_mode,prompt_snapshot FROM schedule_runs').get()).toEqual({id:'history',result_text:'Keep this result',room_job_id:null,notification_mode:null,prompt_snapshot:null})
    expect(db.pragma('integrity_check',{simple:true})).toBe('ok')
  } finally { db.close() }
})
