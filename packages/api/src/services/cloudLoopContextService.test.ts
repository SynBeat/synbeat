import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { closeDatabase, getDatabase, getRawDatabase, initDatabase } from '@synbeat/core'
import type { RuntimeContextCheckpoint } from '@synbeat/types'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { CloudLoopContextService, type CloudContextScope } from './cloudLoopContextService.js'

const scope: CloudContextScope = { organizationId: 'org', userId: 1, agentId: 'agent', sessionId: 'chat', nodeId: 'node', workspaceRef: 'opaque', providerId: 'provider', providerKind: 'anthropic', baseUrl: 'http://fixture.invalid', model: 'fixture' }
const native: RuntimeContextCheckpoint = { harness: 'pi', version: 1, createdAt: 10, summary: 'Verified task progress', data: { messages: [
  { role: 'compactionSummary', summary: 'Verified task progress', tokensBefore: 120000, timestamp: 10 },
  { role: 'assistant', content: [{ type: 'thinking', thinking: 'private context', thinkingSignature: 'authentic-fixture-signature' }, { type: 'text', text: 'Native answer' }], timestamp: 11 },
] } }
let root: string
beforeEach(() => {
  closeDatabase(); root = mkdtempSync(join(tmpdir(), 'synbeat-cloud-context-')); initDatabase(join(root, 'hub.sqlite'))
  getRawDatabase().prepare("INSERT INTO sessions(id,organization_id,user_id,agent_id,created_at) VALUES ('chat','org',1,'agent',?)").run(new Date().toISOString())
})
afterEach(() => { closeDatabase(); rmSync(root, { recursive: true, force: true }) })
function append(id: string, messages: Array<[string, string, string?, string?]>, state = 'completed', ordinal?: number) {
  const db = getRawDatabase()
  db.prepare('INSERT INTO runs(id,organization_id,session_id,state,started_at) VALUES (?,\'org\',\'chat\',?,?)').run(id, state, new Date().toISOString())
  for (const [role, content, toolName, toolCallId] of messages) db.prepare('INSERT INTO messages(organization_id,run_id,role,content,tool_name,tool_call_id,created_at) VALUES (\'org\',?,?,?,?,?,?)').run(id, role, content, toolName || null, toolCallId || null, new Date().toISOString())
  db.prepare('INSERT INTO shared_conversation_turns VALUES (?,\'chat\',\'fixture\',?)').run(id, ordinal ?? Number((db.prepare('SELECT COALESCE(MAX(ordinal),0)+1 AS n FROM shared_conversation_turns').get() as any).n))
}
function seed() {
  const service = new CloudLoopContextService(), input = service.load(scope, 'first')
  append('first', [['user', 'First question'], ['assistant', 'First answer']])
  expect(service.save(scope, 'first', input, native)).toBe(true)
  return service
}
describe('durable cloud conversation context', () => {
  it('invalidates changed or disabled project notes and never restores old project receipts as current context',()=>{
    const service=new CloudLoopContextService(),projectScope={...scope,projectMemoryRevision:'old-project'},input=service.load(projectScope,'first')
    append('first',[['user','Project question'],['toolCall','{"path":"AGENTS.md"}','project_memory','project-call'],['toolResult','old project fact','project_memory','project-call'],['assistant','Acknowledged']])
    expect(service.save(projectScope,'first',input,native)).toBe(true)
    expect(service.load(projectScope,'next').checkpoint).toEqual(native)
    for(const changed of [scope,{...scope,projectMemoryRevision:'new-project'}]){
      const next=service.load(changed,'next')
      expect(next.checkpoint).toBeUndefined();expect(next.history.map(m=>m.content)).toEqual(['Project question','Acknowledged'])
    }
    expect(getRawDatabase().prepare("SELECT COUNT(*) AS n FROM messages WHERE tool_name='project_memory'").get()).toEqual({n:2})
  })
  it('keeps the prior checkpoint fingerprint when no private memory has ever been saved',()=>{
    const service=seed(),legacy=createHash('sha256').update(JSON.stringify([scope.organizationId,scope.userId,scope.agentId,scope.sessionId,scope.nodeId,scope.workspaceRef,scope.providerId,scope.providerKind,scope.baseUrl,scope.model])).digest('hex')
    getRawDatabase().prepare('UPDATE cloud_tool_contexts SET scope_hash=?').run(legacy)
    expect(service.load({...scope,memoryRevision:''},'next').checkpoint).toEqual(native)
  })
  it('restores signed native context after reopening the database, with only the unseen canonical tail', () => {
    seed(); closeDatabase(); initDatabase(join(root, 'hub.sqlite'))
    append('later-device-turn', [['user', 'Later device question'], ['assistant', 'Later device answer']])
    const input = new CloudLoopContextService().load(scope, 'next')
    expect(input.checkpoint).toEqual(native)
    expect(input.history.map(m => m.content)).toEqual(['Later device question', 'Later device answer'])
    expect(input.runCount).toBe(2)
  })
  it('rebuilds more than 200 messages, retaining paired tools and canonical turn order rather than message insertion order', () => {
    append('second', [['user', 'Second'], ['toolCall', '{"path":"note.txt"}', 'read', 'call'], ['toolResult', 'Verified file content', 'read', 'call'], ['assistant', 'Done']], 'completed', 2)
    append('first', Array.from({ length: 110 }, (_, i) => [['user', `Question ${i}`], ['assistant', `Answer ${i}`]]).flat() as Array<[string, string]>, 'completed', 1)
    const input = new CloudLoopContextService().load(scope, 'next')
    expect(input.history).toHaveLength(224); expect(input.history[0].content).toBe('Question 0')
    expect(input.history.slice(-4).map(m => m.role)).toEqual(['user', 'toolCall', 'toolResult', 'assistant'])
    expect(input.history.at(-2)).toMatchObject({ content: 'Verified file content', toolCallId: 'call', toolName: 'read' })
  })
  it.each(['model', 'nodeId', 'workspaceRef', 'providerId', 'baseUrl','memoryRevision','projectMemoryRevision'] as const)('rebuilds instead of reusing a checkpoint after %s changes', key => {
    const service = seed(), input = service.load({ ...scope, [key]: 'changed' }, 'next')
    expect(input.checkpoint).toBeUndefined(); expect(input.history.map(m => m.content)).toEqual(['First question', 'First answer'])
  })
  it.each(['content', 'state', 'order'])('invalidates a checkpoint if covered history changes (%s)', kind => {
    const service = seed()
    if (kind === 'content') getRawDatabase().prepare("UPDATE messages SET content='Corrected first question' WHERE role='user'").run()
    if (kind === 'state') getRawDatabase().prepare("UPDATE runs SET state='failed' WHERE id='first'").run()
    if (kind === 'order') append('earlier', [['user', 'Earlier canonical turn']], 'completed', 0)
    expect(service.load(scope, 'next').checkpoint).toBeUndefined()
    if (kind === 'content') expect(service.load(scope, 'next').history[0].content).toBe('Corrected first question')
    if (kind === 'order') expect(service.load(scope, 'next').history[0].content).toBe('Earlier canonical turn')
  })
  it('does not checkpoint an unseen concurrent device upload or a non-completed run', () => {
    const service = seed(), input = service.load(scope, 'next')
    append('late-upload', [['user', 'Arrived while the Loop was running']])
    append('next', [['user', 'Next question'], ['assistant', 'Next answer']])
    expect(service.save(scope, 'next', input, native)).toBe(false)
    expect(service.load(scope, 'future').history.map(m => m.content)).toContain('Arrived while the Loop was running')
    const other = service.load(scope, 'stopped')
    append('stopped', [['user', 'Incomplete task']], 'failed')
    expect(service.save(scope, 'stopped', other, native)).toBe(false)
  })
  it('keeps interrupted tool outcomes explicit without dispatching or changing their stored records', () => {
    append('stopped', [['user', 'Modify a file'], ['toolCall', '{"path":"note.txt","content":"change"}', 'write', 'unknown-call']], 'failed')
    append('follow-up', [['user', 'Inspect the result']])
    const input = new CloudLoopContextService().load(scope, 'next')
    expect(input.history.map(m => m.role)).toEqual(['user', 'toolCall', 'toolResult', 'user'])
    expect(input.history[2]).toMatchObject({ toolCallId: 'unknown-call', isError: true, content: expect.stringContaining('不要重放') })
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 3 })
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM remote_tool_calls').get()).toEqual({ n: 0 })
  })
  it('rebuilds a corrupt checkpoint and refuses a different owner or organization', () => {
    const service = seed()
    getRawDatabase().prepare("UPDATE cloud_tool_contexts SET checkpoint_json='invalid-json'").run()
    expect(service.load(scope, 'next').checkpoint).toBeUndefined()
    expect(() => service.load({ ...scope, userId: 2 }, 'next')).toThrow('不存在')
    expect(() => service.load({ ...scope, organizationId: 'other' }, 'next')).toThrow('不存在')
    expect(() => service.load({ ...scope, agentId: 'other' }, 'next')).toThrow('不存在')
  })
  it('removes context when the owner deletes the session', () => {
    seed(); new HubDatabaseAdapter(getDatabase(), 'org').deleteSession('chat')
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM cloud_tool_contexts').get()).toEqual({ n: 0 })
  })
  it('refuses oversized history explicitly instead of silently losing earlier context', () => {
    append('large', [['user', 'x'.repeat(16 * 1024 * 1024)]])
    expect(() => new CloudLoopContextService().load(scope, 'next')).toThrow('未自动截断')
    expect(getRawDatabase().prepare('SELECT length(content) AS n FROM messages').get()).toEqual({ n: 16 * 1024 * 1024 })
  })
  it('keeps old memory tool receipts in storage but excludes them from rebuilt model context',()=>{
    append('prior', [['user','Recall memory'],['toolCall','{"action":"recall"}','memory','m1'],['toolResult','Forgotten private fact','memory','m1'],['assistant','Recalled.']])
    expect(new CloudLoopContextService().load(scope,'next').history.map(m=>m.content)).toEqual(['Recall memory','Recalled.'])
    expect(getRawDatabase().prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({n:4})
  })
})
