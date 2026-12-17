import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, getRawDatabase, initDatabase, type AuthUserRow } from '@synbeat/core'
import { SharedConversationService } from './sharedConversationService.js'

const user = { id: 1, username: 'alice' } as AuthUserRow
const agent = { id: 'agent', createdBy: 'alice', harnessKind: 'dsh' }
const now = '2026-11-05T00:00:00.000Z'
const payload = () => ({ version: 1, device_id: 'device-a', session: { id: 'local-chat', title: '跨设备对话', created_at: now }, run: {
  id: 'local-turn', state: 'completed', started_at: now, ended_at: now, failure_message: '', messages: [
    { role: 'user', content: '请整理资料', created_at: now },
    { role: 'toolCall', content: '{}', tool_name: 'read', tool_call_id: 'read-1', created_at: now },
    { role: 'toolResult', content: '授权资料片段', tool_name: 'read', tool_call_id: 'read-1', created_at: now },
    { role: 'assistant', content: '已完成整理', created_at: now },
  ],
} })
beforeEach(() => { closeDatabase(); initDatabase(':memory:')
 getRawDatabase().prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,scope,runtime_session_json,created_at) VALUES ('local-chat','org','agent',1,'private',?,?)").run(JSON.stringify({type:'dsh',metadata:{execution_location:'hub-device'}}),now)
 getRawDatabase().exec("INSERT INTO shared_conversation_sessions VALUES ('local-chat','org',1,'agent','device-a',NULL)")
})
afterEach(() => closeDatabase())
const upload = (value = payload(), actor = user, org = 'org', profile = agent) => new SharedConversationService().upload(actor, org, profile, 'workspace', value,value.run.id)

describe('shared private conversation history', () => {
  it('writes claimed Hub device sessions, runs and messages under the original identities', () => {
    expect(upload()).toMatchObject({ session_id: 'local-chat', run_id: 'local-turn', synced: true })
    expect(getRawDatabase().prepare('SELECT agent_id,user_id,scope,organization_id FROM sessions').get()).toEqual({ agent_id: 'agent', user_id: 1, scope: 'private', organization_id: 'org' })
    expect(getRawDatabase().prepare('SELECT role,tool_call_id FROM messages ORDER BY id').all()).toEqual([
      { role: 'user', tool_call_id: null }, { role: 'toolCall', tool_call_id: 'read-1' }, { role: 'toolResult', tool_call_id: 'read-1' }, { role: 'assistant', tool_call_id: null },
    ])
  })
  it('deduplicates a lost acknowledgement, and refuses to rewrite an accepted turn', () => {
    upload(); upload()
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 4 })
    const changed = payload(); changed.run.messages[3].content = '不能覆盖'
    expect(() => upload(changed)).toThrow('不能被覆盖')
  })
  it('keeps another device’s next turn on the same conversation', () => {
    upload()
    const next = payload(); next.device_id = 'device-b'; next.run.id = 'local-turn-b'
    upload(next)
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 })
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 2 })
  })
  it('never accepts another user, organization, agent or group session', () => {
    upload()
    expect(() => upload(payload(), { id: 2, username: 'alice' } as AuthUserRow)).toThrow('Session not found')
    expect(() => upload(payload(), user, 'other-org')).toThrow('Session not found')
    expect(() => upload(payload(), user, 'org', { ...agent, id: 'other' })).toThrow('Session not found')
    expect(() => upload(payload(), { id: 2, username: 'bob' } as AuthUserRow)).toThrow('Agent not found')
    getRawDatabase().prepare("UPDATE sessions SET scope='group'").run()
    expect(() => upload()).toThrow('Session not found')
  })
  it('cannot resurrect deleted history or overwrite a server-owned session', () => {
    upload()
    getRawDatabase().prepare('UPDATE shared_conversation_sessions SET deleted_at=?').run(now)
    getRawDatabase().prepare('DELETE FROM sessions').run()
    expect(() => upload()).toThrow('会话已删除')
    const other = payload(); other.session.id = 'cloud-chat'
    getRawDatabase().prepare("INSERT INTO sessions(id,organization_id,agent_id,user_id,scope,created_at) VALUES ('cloud-chat','org','agent',1,'private',?)").run(now)
    expect(() => upload(other)).toThrow('已派发任务')
  })
  it('validates the whole payload before any transcript is written', () => {
    const bad = payload(); bad.run.state = 'running'
    expect(() => upload(bad)).toThrow('格式无效')
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 0 })
    const withExtras = { ...payload(), token: 'must-not-persist', host_path: 'C:/private' }
    upload(withExtras)
    const row = getRawDatabase().prepare('SELECT runtime_session_json FROM sessions').get()
    expect(JSON.stringify(row)).not.toMatch(/must-not-persist|C:\/private/)
  })
})
