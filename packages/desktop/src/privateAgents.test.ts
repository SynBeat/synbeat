import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DesktopPrivateData } from './privateData.js'

const user = { user_id: 'alice', username: 'alice', organization_id: 'org', role: 'user', membership_role: 'member', email: '' }
const base = '/api/desktop/private/agents'
const roots: string[] = [], services: DesktopPrivateData[] = []
const request = (path: string, method = 'GET', input?: unknown) => new Request(`synbeat://team${path}`, { method, ...(input === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }) })
function fixture(failure?:{status:number;detail:string}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'synbeat-private-agents-'))); roots.push(root)
  const shared = new Map<string, Record<string, unknown>>()
  const reads: string[] = [], writes: Array<{ path: string; body: unknown }> = []
  const config = { stateRoot: join(root, 'profile'), filesRoot: join(root, 'files'), user,
    readHub: async (path: string) => {
      reads.push(path)
      if (path === '/api/agents') return Response.json({ items: [...shared.values()] })
      const match = /^\/api\/agents\/([^/]+)$/.exec(path)
      return match && shared.has(match[1]) ? Response.json(shared.get(match[1])) : Response.json({}, { status: 404 })
    },
    writeHub: async (path: string, input: { method: 'POST' | 'PATCH' | 'DELETE'; body?: unknown }) => {
      writes.push({ path, body: input.body })
      if(failure)return Response.json({detail:failure.detail},{status:failure.status})
      const body = input.body as Record<string, unknown>
      shared.set(String(body.id), { id: body.id, name: body.name, harnessKind: body.harness_kind, harnessConfigJson: '{}', llmModel: body.llm_model })
      return Response.json({ id: body.id }, { status: 201 })
    },
  }
  const service = new DesktopPrivateData(config); services.push(service)
  const call = async (path: string, method = 'GET', input?: unknown) => {
    const result = await service.handle(request(path, method, input))
    if (!result) throw new Error('Unexpected forwarded request')
    return result
  }
  const create = async (input = {}) => (await (await call(base, 'POST', { name: '私人助手', harness_kind: 'pi', harness_config: { systemPrompt: 'private instruction', custom: { secret: 'private config' } }, llm_model: 'model-a', ...input })).json()) as { id: string; revision: number }
  return { root, shared, reads, writes, service, config, call, create }
}
afterEach(() => { for (const service of services.splice(0)) service.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('private Agent profiles', () => {
  it('syncs native binding intent while preserving local settings and never publishes it with the identity', async () => {
    const f = fixture()
    const remote = { id: 'old', name: '旧助手', harnessKind: 'pi', harnessConfigJson: '{}', nativeRuntimeConnectionId: null as string | null | undefined }
    f.shared.set('old', remote)
    await f.call(base)
    await f.call(base + '/old', 'PATCH', { name: '私人别名', llm_model: 'private-model' })
    remote.nativeRuntimeConnectionId = 'native-connection'
    expect(await (await f.call(base)).json()).toMatchObject({ items: [{ name: '私人别名', llmModel: 'private-model', nativeRuntimeConnectionId: 'native-connection' }] })
    remote.nativeRuntimeConnectionId = undefined
    expect(await (await f.call(base)).json()).toMatchObject({ items: [{ nativeRuntimeConnectionId: 'native-connection' }] })
    remote.nativeRuntimeConnectionId = null
    expect(await (await f.call(base)).json()).toMatchObject({ items: [{ nativeRuntimeConnectionId: null, llmModel: 'private-model' }] })
    expect(f.writes).toEqual([])
  })
  it('creates and edits locally, restores settings after reopen and never uploads the profile', async () => {
    const f = fixture(), agent = await f.create()
    expect(f.reads).toEqual([]); expect(f.writes).toEqual([])
    expect(await (await f.call(`${base}/${agent.id}`, 'PATCH', { name: '新名称', harness_config: { systemPrompt: 'new private instruction' }, expected_revision: 1 })).json()).toMatchObject({ name: '新名称', revision: 2 })
    f.service.close()
    const reopened = new DesktopPrivateData(f.config); services.push(reopened)
    expect(await (await reopened.handle(request(`${base}/${agent.id}`)))!.json()).toMatchObject({ name: '新名称', harnessConfigJson: JSON.stringify({ systemPrompt: 'new private instruction' }), revision: 2 })
    expect(f.reads).toEqual([]); expect(f.writes).toEqual([])
  })
  it('imports the old Hub profile once and does not overwrite a local edit on refresh', async () => {
    const f = fixture()
    f.shared.set('old', { id: 'old', name: '旧助手', harnessKind: 'pi', harnessConfigJson: '{"systemPrompt":"old prompt"}' })
    expect(await (await f.call(base)).json()).toMatchObject({ items: [{ id: 'old', harnessConfigJson: '{"systemPrompt":"old prompt"}' }] })
    await f.call(`${base}/old`, 'PATCH', { name: '私人别名', harness_config: { systemPrompt: 'private edit' } })
    f.shared.get('old')!.harnessConfigJson = '{"systemPrompt":"changed on Hub"}'
    expect(await (await f.call(base)).json()).toMatchObject({ items: [{ name: '私人别名', harnessConfigJson: '{"systemPrompt":"private edit"}' }] })
    expect(f.writes).toEqual([])
  })
  it('registers only the collaboration identity and initial runtime choices on explicit invitation', async () => {
    const f = fixture(), agent = await f.create()
    await f.call(`${base}/${agent.id}/memory`, 'PUT', { content: 'private memory', expected_version: 0 })
    expect((await f.call(`${base}/${agent.id}/collaboration-identity`, 'POST', {})).status).toBe(200)
    expect(f.writes).toEqual([{ path: '/api/agents', body: { id: agent.id, name: '私人助手', harness_kind: 'pi', llm_provider: '', llm_model: 'model-a', avatar_data_url: null } }])
    expect(JSON.stringify(f.writes)).not.toContain('private')
    await f.call(`${base}/${agent.id}`, 'PATCH', { harness_config: { systemPrompt: 'another private edit' }, llm_model: 'model-b' })
    await f.call(`${base}/${agent.id}/collaboration-identity`, 'POST', {})
    expect(f.writes).toHaveLength(1)
    expect(f.shared.get(agent.id)).toMatchObject({ harnessConfigJson: '{}', llmModel: 'model-a' })
  })
  it.each([
    [422,'已存在名为「私人助手」的智能体（opencode），组织内智能体名称不能重复，请换一个名字。','组织内已存在同名智能体'],
    [403,'无权使用该模型凭证。','模型凭证不可用'],
    [400,'Invalid harness_kind: opencode','服务器尚不支持此智能体引擎'],
    [500,'private-debug-secret','稍后重试'],
  ])('explains collaboration identity rejection without echoing private diagnostics (%s)',async(status,detail,expected)=>{
    const f=fixture({status:Number(status),detail:String(detail)}),agent=await f.create()
    const response=await f.call(`${base}/${agent.id}/collaboration-identity`,'POST',{})
    expect(response.status).toBe(Number(status))
    const error=JSON.stringify(await response.json())
    expect(error).toContain(expected)
    expect(error).not.toContain('private-debug-secret')
  })
  it('does not alter an existing shared identity, even when private configuration has changed', async () => {
    const f = fixture()
    f.shared.set('old', { id: 'old', name: '旧助手', harnessKind: 'pi', harnessConfigJson: '{"systemPrompt":"shared prompt"}' })
    await f.call(`${base}/old`, 'PATCH', { harness_config: { systemPrompt: 'private' } })
    await f.call(`${base}/old/collaboration-identity`, 'POST', {})
    expect(f.writes).toEqual([])
    expect(f.shared.get('old')!.harnessConfigJson).toBe('{"systemPrompt":"shared prompt"}')
  })
  it('registers one identity when simultaneous collaboration requests invite the same Agent', async () => {
    const f = fixture(), agent = await f.create()
    const results = await Promise.all([f.call(`${base}/${agent.id}/collaboration-identity`, 'POST', {}), f.call(`${base}/${agent.id}/collaboration-identity`, 'POST', {})])
    expect(results.map(result => result.status)).toEqual([200, 200])
    expect(f.writes).toHaveLength(1)
  })
  it('prevents deleted profiles from reappearing on Hub refresh but preserves their work files', async () => {
    const f = fixture()
    f.shared.set('old', { id: 'old', name: '旧助手' })
    await f.call(base)
    const files = '/api/workspace/workspaces/local-agent%3Aold/files'
    await f.call(`${files}/directory`, 'POST', { path: 'keep' })
    await f.call(`${base}/old`, 'DELETE')
    expect(await (await f.call(base)).json()).toEqual({ items: [] })
    expect((await f.call(`${base}/old`)).status).toBe(404)
    expect(await (await f.call(`${files}/directory`)).json()).toMatchObject({ entries: [{ name: 'keep' }] })
    expect(f.writes).toEqual([])
  })
  it('rejects stale revisions, duplicate names, active avatars, invalid configurations and foreign profile IDs', async () => {
    const f = fixture(), agent = await f.create()
    expect((await f.call(`${base}/${agent.id}`, 'PATCH', { name: 'overwrite', expected_revision: 9 })).status).toBe(409)
    expect((await f.call(base, 'POST', { name: '私人助手' })).status).toBe(422)
    for (const input of [{ harness_kind: 'unknown' }, { harness_config: [] }, { avatar_data_url: 'data:image/svg+xml;base64,PHN2Zy8+' }]) expect((await f.call(`${base}/${agent.id}`, 'PATCH', input)).status).toBe(422)
    expect((await f.call(`${base}/foreign`, 'PATCH', { name: 'steal' })).status).toBe(404)
    expect(f.writes).toEqual([])
  })
  it('leaves schedule creation and edits to the authenticated Hub proxy', async () => {
    const f = fixture()
    expect(await f.service.handle(request('/api/schedules', 'POST', { name: 'private', prompt: 'daily summary', agent_id: 'a', session_id: 'hub-chat' }))).toBeUndefined()
    expect(await f.service.handle(request('/api/schedules/plan', 'PATCH', { prompt: 'new summary' }))).toBeUndefined()
    expect(f.writes).toEqual([])
    expect(f.reads).toEqual([])
  })
})
