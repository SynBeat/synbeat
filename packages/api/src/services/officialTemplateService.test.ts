import '../context.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDatabase, getDatabase, getRawDatabase, initDatabase, llmProviders, memberships, organizations, users, type AuthUserRow } from '@synbeat/core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { applyOfficialModel, installOfficialTemplate, listOfficialTemplates } from './officialTemplateService.js'
import { configureOfficialModel, limitOfficialModelRequest, officialModelView } from './officialModelService.js'
import { beginModelUsage, endModelUsage } from './modelUsageService.js'
import { HubConversationService } from './hubConversationService.js'
import { CloudSandboxService } from './cloudSandboxService.js'

let root: string, alice: AuthUserRow, bob: AuthUserRow
const defaults = { provider_id: 'shared', model: 'fixture-model', user_daily_requests: 5, org_daily_requests: 8, concurrent_requests: 2, task_requests: 3 }
beforeEach(async () => {
  closeDatabase(); root = await mkdtemp(join(tmpdir(), 'synbeat-official-')); vi.stubEnv('SYNBEAT_WORKSPACE_DIR', join(root, 'workspaces'))
  initDatabase()
  const db = getDatabase()
  db.insert(organizations).values({ id: 'org', slug: 'org', name: 'Org' }).run()
  for (const username of ['alice', 'bob']) {
    db.insert(users).values({ publicId: username, username, passwordHash: 'fixture', status: 'active' }).run()
    const user = db.select().from(users).where(eq(users.username, username)).get()! as AuthUserRow
    Object.assign(user, { __jwtPayload: { org_id: 'org' }, __membership: { organizationId: 'org', role: username === 'alice' ? 'owner' : 'member' } })
    db.insert(memberships).values({ id: username, organizationId: 'org', userId: user.id, role: username === 'alice' ? 'owner' : 'member', status: 'active' }).run()
    if (username === 'alice') alice = user; else bob = user
  }
  db.insert(llmProviders).values({ id: 'shared', organizationId: 'org', kind: 'openai', name: 'Beta', apiKey: 'fixture-secret', baseUrl: 'https://example.test/v1', modelsJson: '["fixture-model"]', enabled: true }).run()
})
afterEach(async () => { closeDatabase(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) })

describe('official assistants for all accounts', () => {
  it('defaults new official and ordinary chats to their own cloud workspace without granting project memory', () => {
    configureOfficialModel(alice, defaults)
    const installed = installOfficialTemplate(alice, 'synbeat-assistant')
    vi.spyOn(CloudSandboxService.prototype, 'available').mockReturnValue(true)
    const conversations = new HubConversationService()
    const session = conversations.create(alice, installed.agent_id!, { request_id: 'cloud-first' }).session
    const row = () => getRawDatabase().prepare('SELECT * FROM cloud_sandbox_bindings WHERE session_id=?').get(session.id) as any
    expect(row()).toMatchObject({ workspace_id: session.workspace_id, user_id: alice.id, read_only: 0, project_memory: 0, enabled: 1 })
    getRawDatabase().prepare('UPDATE cloud_sandbox_bindings SET enabled=0 WHERE session_id=?').run(session.id)
    conversations.create(alice, installed.agent_id!, { request_id: 'cloud-first' })
    expect(row().enabled).toBe(0)
    new HubDatabaseAdapter(getDatabase(), 'org').createAgent({ id: 'ordinary', name: 'Ordinary', harnessKind: 'pi', createdBy: 'alice' })
    const ordinary = conversations.create(alice, 'ordinary', { request_id: 'ordinary-first' }).session
    expect(getRawDatabase().prepare('SELECT * FROM cloud_sandbox_bindings WHERE session_id=?').get(ordinary.id)).toMatchObject({
      workspace_id: ordinary.workspace_id, enabled: 1, read_only: 0, project_memory: 0,
    })
  })
  it('provisions one private assistant per owner, preserves edits, and remembers deletion', () => {
    configureOfficialModel(alice, defaults)
    const adapter = new HubDatabaseAdapter(getDatabase(), 'org')
    adapter.createAgent({ id: 'old', name: 'Existing', harnessKind: 'pi', llmProvider: 'custom', llmModel: 'my-model', createdBy: 'alice' })
    const a = installOfficialTemplate(alice, 'synbeat-assistant', true)
    const b = installOfficialTemplate(bob, 'synbeat-assistant', true)
    expect(a.agent_id).not.toBe(b.agent_id)
    const portrait = listOfficialTemplates(alice).items.find(t => t.id === 'synbeat-assistant')!.avatar_data_url
    expect(adapter.getAgent(a.agent_id!).avatarDataUrl).toBe(portrait)
    expect(adapter.getAgent(b.agent_id!).avatarDataUrl).toBe(portrait)
    expect(adapter.getAgent(a.agent_id!)).toMatchObject({ createdBy: 'alice', llmProvider: 'shared', llmModel: 'fixture-model' })
    expect(adapter.getAgent(b.agent_id!)).toMatchObject({ createdBy: 'bob' })
    const customPortrait = listOfficialTemplates(alice).items.find(t => t.id === 'synbeat-researcher')!.avatar_data_url
    adapter.updateAgent(a.agent_id!, { name: 'My renamed assistant', llmModel: 'customized', avatarDataUrl: customPortrait })
    expect(installOfficialTemplate(alice, 'synbeat-assistant', true)).toMatchObject({ created: false, agent_id: a.agent_id })
    expect(adapter.getAgent(a.agent_id!)).toMatchObject({ name: 'My renamed assistant', llmModel: 'customized', avatarDataUrl: customPortrait })
    expect(adapter.getAgent('old')).toMatchObject({ llmProvider: 'custom', llmModel: 'my-model' })
    adapter.deleteAgent(a.agent_id!)
    expect(installOfficialTemplate(alice, 'synbeat-assistant', true)).toMatchObject({ created: false, available: false })
    const reinstall = installOfficialTemplate(alice, 'synbeat-assistant')
    expect(reinstall).toMatchObject({ created: true, available: true })
    expect(reinstall.agent_id).not.toBe(a.agent_id)
  })
  it('creates the complete team atomically and reuses it on retry', () => {
    configureOfficialModel(alice, defaults)
    const installed = installOfficialTemplate(alice, 'synbeat-review-team')
    expect(installed.agent_ids).toHaveLength(3)
    const members = listOfficialTemplates(alice).items.find(t => t.id === 'synbeat-review-team')!.members
    expect(members.map(member => member.name)).toEqual(['评审管家', '方案分析师', '独立复核员'])
    expect(members.every(member => member.description.length > 10 && member.avatar_data_url)).toBe(true)
    expect(members[0].role).toBe('steward')
    expect(members.some(member => 'instructions' in member)).toBe(false)
    const portraits = listOfficialTemplates(alice).items.find(t => t.id === 'synbeat-review-team')!.avatar_members.map(m => m.avatar_data_url)
    expect(installed.agent_ids.map(id => new HubDatabaseAdapter(getDatabase(), 'org').getAgent(id).avatarDataUrl)).toEqual(portraits)
    expect(installOfficialTemplate(alice, 'synbeat-review-team')).toMatchObject({ created: false, room_id: installed.room_id })
    const room = getRawDatabase().prepare('SELECT * FROM team_rooms WHERE id=?').get(installed.room_id) as any
    expect(room).toMatchObject({ conversation_kind: 'agent_team', created_by_user_id: alice.id, steward_agent_id: installed.agent_ids[0] })
    expect(getRawDatabase().prepare('SELECT count(*) AS n FROM team_room_members WHERE room_id=?').get(installed.room_id)).toEqual({ n: 3 })
    expect(listOfficialTemplates(bob).items.every(t => !t.installation)).toBe(true)
    const create = vi.spyOn(HubDatabaseAdapter.prototype, 'createAgent')
    const original = create.getMockImplementation()!
    create.mockImplementationOnce(original).mockImplementationOnce(() => { throw new Error('fixture failure') })
    expect(() => installOfficialTemplate(bob, 'synbeat-review-team')).toThrow('fixture failure')
    create.mockRestore()
    expect(getRawDatabase().prepare('SELECT count(*) AS n FROM official_template_installs WHERE user_id=?').get(bob.id)).toEqual({ n: 0 })
    expect(new HubDatabaseAdapter(getDatabase(), 'org').listAgents().filter(a => a.createdBy === bob.username)).toHaveLength(0)
  })
  it('does not pretend an unconfigured model or cloud environment is available', () => {
    expect(officialModelView(alice).configured).toBe(false)
    const installed = installOfficialTemplate(alice, 'synbeat-assistant', true)
    const session = new HubConversationService().create(alice, installed.agent_id!, { request_id: 'first' }).session
    expect(getRawDatabase().prepare('SELECT * FROM cloud_sandbox_bindings WHERE session_id=? AND enabled=1').get(session.id)).toBeUndefined()
    configureOfficialModel(alice, defaults)
    expect(() => applyOfficialModel(bob, installed.agent_id!)).toThrow('智能体不存在')
    expect(applyOfficialModel(alice, installed.agent_id!)).toMatchObject({ provider_id: 'shared' })
    expect(() => applyOfficialModel(alice, installed.agent_id!)).toThrow('已有模型配置')
  })
})
describe('beta model governance', () => {
  it('preserves existing providers on default changes and shares quota with the previous default', () => {
    configureOfficialModel(alice, defaults)
    const installed = installOfficialTemplate(alice, 'synbeat-assistant')
    getDatabase().insert(llmProviders).values({ id: 'next-shared', organizationId: 'org', kind: 'openai', name: 'Next beta', apiKey: 'fixture-next', baseUrl: 'https://example.test/v1', modelsJson: '["next-model"]', enabled: true }).run()
    const context = { organizationId: 'org', userId: alice.id }
    endModelUsage(beginModelUsage(context, { id: 'shared' }, 'fixture-model'), 'completed')
    configureOfficialModel(alice, { ...defaults, provider_id: 'next-shared', model: 'next-model' })
    expect(new HubDatabaseAdapter(getDatabase(), 'org').getLlmProvider('shared')).toMatchObject({ enabled: true })
    expect(new HubDatabaseAdapter(getDatabase(), 'org').getAgent(installed.agent_id!)).toMatchObject({ llmProvider: 'shared', llmModel: 'fixture-model' })
    endModelUsage(beginModelUsage(context, { id: 'shared' }, 'fixture-model'), 'completed')
    endModelUsage(beginModelUsage(context, { id: 'next-shared' }, 'next-model'), 'completed')
    expect(officialModelView(alice)).toMatchObject({ used_requests: 3, remaining_requests: 2 })
  })
  it('does not convert an in-use general provider into a restricted beta service', () => {
    const adapter = new HubDatabaseAdapter(getDatabase(), 'org')
    adapter.createAgent({ id: 'existing', name: 'Existing shared user', harnessKind: 'pi', llmProvider: 'shared', llmModel: 'fixture-model', createdBy: 'bob' })
    expect(() => configureOfficialModel(alice, defaults)).toThrow('专用内测共享服务')
    expect(adapter.getLlmProvider('shared')).toMatchObject({ enabled: true })
    expect(adapter.getAgent('existing')).toMatchObject({ llmProvider: 'shared', llmModel: 'fixture-model' })
  })
  it('requires admin choice of a shared model and never returns credentials', () => {
    expect(() => configureOfficialModel(bob, defaults)).toThrow('组织管理员')
    expect(() => configureOfficialModel(alice, { ...defaults, model: 'unknown' })).toThrow('共享模型')
    const view = configureOfficialModel(alice, defaults)
    expect(view).toMatchObject({ configured: true, remaining_requests: 5 })
    expect(JSON.stringify(view)).not.toContain('fixture-secret')
    getDatabase().update(llmProviders).set({ enabled: false }).where(eq(llmProviders.id, 'shared')).run()
    expect(officialModelView(alice).configured).toBe(false)
  })
  it('reserves quota before calls and shares task limits between team members and retries', () => {
    configureOfficialModel(alice, { ...defaults, user_daily_requests: 4, task_requests: 2 })
    const context = { organizationId: 'org', userId: alice.id, chainId: 'same-work' }
    const one = beginModelUsage({ ...context, agentId: 'analyst' }, { id: 'shared' }, 'fixture-model')
    const two = beginModelUsage({ ...context, agentId: 'reviewer' }, { id: 'shared' }, 'fixture-model')
    expect(() => beginModelUsage({ ...context, chainId: 'other' }, { id: 'shared' }, 'fixture-model')).toThrow('并发')
    endModelUsage(one, 'failed'); endModelUsage(two, 'completed')
    expect(() => beginModelUsage(context, { id: 'shared' }, 'fixture-model')).toThrow('任务')
    expect(officialModelView(alice).used_requests).toBe(2)
    for (let i = 0; i < 2; i++) endModelUsage(beginModelUsage({ ...context, chainId: `new-${i}` }, { id: 'shared' }, 'fixture-model'), 'completed')
    expect(() => beginModelUsage({ ...context, chainId: 'extra' }, { id: 'shared' }, 'fixture-model')).toThrow('额度')
    expect(officialModelView(bob).remaining_requests).toBe(4)
    expect(() => beginModelUsage({ ...context, userId: bob.id }, { id: 'shared' }, 'expensive-model')).toThrow('指定的内测模型')
  })
  it('caps requests for both API families without changing personal providers', () => {
    configureOfficialModel(alice, defaults)
    const input = new TextEncoder().encode(JSON.stringify({ model: 'fixture-model', max_tokens: 9000 }))
    const chat = JSON.parse(new TextDecoder().decode(limitOfficialModelRequest('org', 'shared', input, 'chat')))
    expect(chat.max_tokens).toBe(4096)
    const responses = JSON.parse(new TextDecoder().decode(limitOfficialModelRequest('org', 'shared', input, 'responses')))
    expect(responses.max_output_tokens).toBe(4096)
    expect(new Uint8Array(limitOfficialModelRequest('org', 'personal', input, 'chat'))).toEqual(input)
    expect(() => limitOfficialModelRequest('org', 'shared', new Uint8Array(128 * 1024 + 1), 'chat')).toThrow('128 KiB')
  })
})
