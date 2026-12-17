import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { closeDatabase, getRawDatabase, initDatabase } from './init.js'

describe('current database schema', () => {
  let directory = ''
  afterEach(() => {
    closeDatabase()
    if (directory) rmSync(directory, { recursive: true, force: true })
  })

  it('creates current columns and resource tables directly', () => {
    initDatabase()
    const db = getRawDatabase()
    const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>).map(row => row.name)
    expect(columns('sessions')).toEqual(expect.arrayContaining(['organization_id', 'workspace_id', 'room_id', 'work_item_id', 'task_id']))
    expect(columns('shared_conversation_turns')).toContain('ordinal')
    expect(columns('desktop_execution_nodes')).toContain('capabilities_json')
    expect(columns('conversation_workspace_selections')).toContain('workspace_id')
    expect(columns('room_workspace_resources')).toContain('workspace_id')
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
  })

  it('backfills legacy accounts into SynBeat once and preserves membership removals', () => {
    directory = mkdtempSync(join(tmpdir(), 'synbeat-organization-upgrade-'))
    const path = join(directory, 'legacy.db')
    initDatabase(path)
    const db = getRawDatabase()
    db.exec("DROP TABLE account_migrations")
    const insert = db.prepare("INSERT INTO users(public_id,username,password_hash,created_at) VALUES (?,?,?,?)")
    insert.run('old','old','fixture','2026-11-01')
    insert.run('left','left','fixture','2026-11-01')
    db.exec("INSERT INTO memberships(id,organization_id,user_id,role,status,created_at) VALUES ('left','org-default',2,'member','removed','2026-11-01')")
    closeDatabase()
    initDatabase(path)
    expect(getRawDatabase().prepare('SELECT name FROM organizations WHERE id=?').get('org-default')).toEqual({name:'SynBeat'})
    expect(getRawDatabase().prepare('SELECT status FROM memberships ORDER BY user_id').all()).toEqual([{status:'active'},{status:'removed'}])
    getRawDatabase().prepare("UPDATE memberships SET status='removed' WHERE user_id=1").run()
    closeDatabase()
    initDatabase(path)
    expect(getRawDatabase().prepare("SELECT count(*) AS n FROM memberships WHERE status='active'").get()).toEqual({n:0})
  })

  it('allows separate admissions on the same device', () => {
    initDatabase()
    const db = getRawDatabase()
    const insert = db.prepare('INSERT INTO room_execution_admissions(id,job_id,node_id,run_id,lease_owner,lease_until) VALUES (?,?,?,?,?,?)')
    insert.run('a','job-a','node','run-a','worker','2099-01-01')
    insert.run('b','job-b','node','run-b','worker','2099-01-01')
    expect(db.prepare('SELECT count(*) AS count FROM room_execution_admissions').get()).toEqual({count:2})
  })

  it('reopens a current database without replaying historical backfills', () => {
    directory = mkdtempSync(join(tmpdir(), 'synbeat-current-schema-'))
    const path = join(directory, 'current.db')
    initDatabase(path)
    getRawDatabase().prepare("INSERT INTO agent_memories(agent_id,organization_id,content,version,updated_by,updated_at) VALUES ('agent','org','memory',1,'user','2026-11-12')").run()
    closeDatabase()
    initDatabase(path)
    expect(getRawDatabase().prepare('SELECT content FROM agent_memories').get()).toEqual({content:'memory'})
    expect(getRawDatabase().prepare('SELECT count(*) AS count FROM agent_memory_versions').get()).toEqual({count:0})
  })

  it('upgrades an existing notification inbox and preserves dismissal across restarts', () => {
    directory = mkdtempSync(join(tmpdir(), 'synbeat-notification-schema-'))
    const path = join(directory, 'legacy.db')
    const legacy = new Database(path)
    legacy.exec(`CREATE TABLE notifications (
      id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id INTEGER NOT NULL,
      kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      source_type TEXT NOT NULL, source_id TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}',
      read_at TEXT, created_at TEXT NOT NULL
    ); INSERT INTO notifications VALUES ('notice','org',1,'task','Title','Body','task','task','{}',NULL,'2026-11-19');`)
    legacy.close()
    initDatabase(path)
    expect(getRawDatabase().prepare('SELECT title, dismissed_at FROM notifications').get()).toEqual({title:'Title',dismissed_at:null})
    getRawDatabase().prepare("UPDATE notifications SET dismissed_at='2026-11-20'").run()
    closeDatabase()
    initDatabase(path)
    expect(getRawDatabase().prepare('SELECT title, dismissed_at FROM notifications').get()).toEqual({title:'Title',dismissed_at:'2026-11-20'})
    expect(getRawDatabase().pragma('integrity_check', { simple: true })).toBe('ok')
  })
})
