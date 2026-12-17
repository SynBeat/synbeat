import { describe, expect, it } from 'vitest'
import type { AgentConfig, RuntimeStreamEvent } from '@synbeat/types'
import { InMemoryApprovalService } from '../approval-service.js'
import { collectRuntimeEvents, featureMatrixShape, unsupportedFeatureClaims } from '../conformance/runtime-driver-conformance.js'
import { createBuiltinRuntimeRegistry } from '../registry.js'
import { OpenCodeAcpDriver, opencodeLaunchOptions, opencodeWorkerKey } from './opencode-acp.js'
import type { AcpClient, AcpClientFactoryOptions } from './acp-client.js'

const agent = (patch: Partial<AgentConfig> = {}): AgentConfig => ({
  id: 'opencode-member', name: 'Researcher', harnessKind: 'opencode', llmProvider: 'openai-compatible', llmModel: 'test-model',
  harnessConfig: { kind: 'opencode', organizationId: 'org', apiKey: 'tenant-key', baseUrl: 'https://model.example/v1', permissionMode: 'default' },
  capabilities: [], createdBy: 'alice', createdAt: new Date(0).toISOString(), ...patch,
})
const workspace = '/tmp/synbeat-opencode-unit'
class FakeClient implements AcpClient {
  readonly resumed: string[] = []
  disposed = false
  cancelCalls = 0
  promptImpl: AcpClient['prompt'] = async () => ({ stopReason: 'end_turn' })
  newSession = async () => ({ sessionId: 'native-opencode' })
  resumeSession = async ({ sessionId }: { sessionId: string }) => { this.resumed.push(sessionId); return {} }
  setSessionConfigOption = async () => ({ configOptions: [] })
  prompt: AcpClient['prompt'] = (params) => this.promptImpl(params)
  cancel = async () => { this.cancelCalls++ }
  closeSession = async () => {}
  dispose = async () => { this.disposed = true }
}

function setup(approvals = new InMemoryApprovalService()) {
  let options!: AcpClientFactoryOptions
  const client = new FakeClient()
  const driver = new OpenCodeAcpDriver(async (value) => { options = value; return client }, approvals)
  return { client, driver, options: () => options }
}

describe('OpenCode ACP', () => {
  it('projects shared model capacity into native model limits and the output ceiling',()=>{
    const config=agent({llmModel:'glm-5.3-flash'})
    const options=opencodeLaunchOptions(config,workspace)
    expect(JSON.parse(options.env.OPENCODE_CONFIG_CONTENT!).provider.synbeat.models['glm-5.3-flash'].limit).toEqual({context:1048576,output:131072})
    expect(options.env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX).toBe('131072')
    const changed={...config,harnessConfig:{...config.harnessConfig,modelMetadata:{contextWindow:262144,maxOutputTokens:32768}}}
    expect(JSON.parse(opencodeLaunchOptions(changed,workspace).env.OPENCODE_CONFIG_CONTENT!).provider.synbeat.models['glm-5.3-flash'].limit).toEqual({context:262144,output:32768})
    expect(opencodeWorkerKey(changed)).not.toBe(opencodeWorkerKey(config))
  })
  it('maps streamed tools and results into existing chat events and certifies the registry matrix', async () => {
    const { driver, client, options } = setup()
    const ref = await driver.createSession({ agentConfig: agent(), workspace })
    client.promptImpl = async () => {
      for (const update of [
        { sessionUpdate: 'agent_thought_chunk', content: {type:'text',text:'fixture reasoning'} },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
        { sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'Read file', kind: 'read', status: 'in_progress', rawInput: { filePath: '/workspace/a.txt' } },
        { sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'contents' } }] },
      ]) await options().onUpdate({ sessionId: ref.id, update } as Parameters<AcpClientFactoryOptions['onUpdate']>[0])
      return { stopReason: 'end_turn' }
    }
    const events = await collectRuntimeEvents(driver.submit(ref, { query: 'read' }))
    expect(events[0].type).toBe('run.started')
    expect(events.at(-1)?.type).toBe('run.completed')
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'opencode', type: 'reasoning_delta', delta:'fixture reasoning' }),
      expect.objectContaining({ source: 'opencode', type: 'text_delta', delta: 'answer' }),
      expect.objectContaining({ type: 'tool_call', toolCallId: 'read-1' }),
      expect.objectContaining({ type: 'tool_result', content: 'contents', isError: false }),
    ]))
    const registration = createBuiltinRuntimeRegistry().get('opencode')!
    expect(featureMatrixShape(driver.features)).toEqual(featureMatrixShape(registration.features))
    expect(unsupportedFeatureClaims(driver, driver.features, { approval: () => true, mcpProjection: () => true, subagents: () => true })).toEqual([])
    await driver.closeSession(ref)
  })

  it('keeps organization, credentials, endpoint, permission and MCP changes out of an old native session', async () => {
    const original = agent()
    const key = opencodeWorkerKey(original)
    for (const harnessConfig of [
      { ...original.harnessConfig, organizationId: 'other-org' }, { ...original.harnessConfig, apiKey: 'other-key' },
      { ...original.harnessConfig, baseUrl: 'https://other.example/v1' }, { ...original.harnessConfig, permissionMode: 'bypass' },
    ]) expect(opencodeWorkerKey(agent({ harnessConfig }))).not.toBe(key)
    const first = setup()
    const ref = await first.driver.createSession({ agentConfig: original, workspace })
    await first.driver.closeSession(ref)
    const next = setup()
    await next.driver.createSession({ agentConfig: agent({ harnessConfig: { ...original.harnessConfig, permissionMode: 'explore' } }), workspace, runtimeSession: ref })
    expect(next.client.resumed).toEqual([])
    await next.driver.closeSession(ref)
  })

  it('loads a native session, and rebuilds history only when native loading fails', async () => {
    const first = setup()
    const ref = await first.driver.createSession({ agentConfig: agent(), workspace })
    await first.driver.closeSession(ref)
    for (const failLoad of [false, true]) {
      const next = setup()
      if (failLoad) next.client.resumeSession = async () => { throw new Error('missing session') }
      let prompt = ''
      next.client.promptImpl = async (params) => { prompt = params.prompt[0].text; return { stopReason: 'end_turn' } }
      const restored = await next.driver.createSession({ agentConfig: agent(), workspace, runtimeSession: ref })
      await collectRuntimeEvents(next.driver.submit(restored, { query: 'continue', history: [{ role: 'user', content: [{ type: 'text', text: 'history-marker' }] }] }))
      expect(prompt.includes('history-marker')).toBe(failLoad)
      await next.driver.closeSession(restored)
    }
  })

  it('routes one-shot approvals and rejects requests in read-only mode', async () => {
    for (const mode of ['default', 'explore']) {
      const approvals = new InMemoryApprovalService()
      let requested = 0
      approvals.waitForDecision = async () => { requested++; return 'approved' }
      const { driver, options } = setup(approvals)
      const ref = await driver.createSession({ agentConfig: agent({ harnessConfig: { ...agent().harnessConfig, permissionMode: mode } }), workspace })
      const response = await options().onPermission({ sessionId: ref.id,
        toolCall: { toolCallId: 'write-1', title: 'Write report', kind: 'edit', rawInput: { filePath: '/workspace/report.txt' } },
        options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
      })
      expect(response.outcome).toEqual({ outcome: 'selected', optionId: mode === 'default' ? 'yes' : 'no' })
      expect(requested).toBe(mode === 'default' ? 1 : 0)
      await driver.closeSession(ref)
    }
  })

  it('cancels only the active run, rejects overlap, and preserves a unique terminal event', async () => {
    const { driver, client } = setup()
    const ref = await driver.createSession({ agentConfig: agent(), workspace })
    let release!: () => void
    client.promptImpl = async () => { await new Promise<void>((resolve) => { release = resolve }); return { stopReason: 'cancelled' } }
    const handle = driver.submit(ref, { query: 'hold' })
    const events: RuntimeStreamEvent[] = []
    const drain = (async () => { for await (const event of handle.events) events.push(event) })()
    await Promise.resolve()
    expect(() => driver.submit(ref, { query: 'overlap' })).toThrow('active run')
    await driver.cancelTurn(ref, 'stale-run')
    expect(client.cancelCalls).toBe(0)
    await handle.cancel(); await handle.cancel()
    expect(client.cancelCalls).toBe(1)
    release(); await handle.result; await drain
    expect(events.filter((event) => ['run.completed', 'run.cancelled', 'run.failed'].includes(event.type))).toEqual([expect.objectContaining({ type: 'run.cancelled' })])
    await driver.closeSession(ref)
  })

  it('projects exact MCP endpoints while rejecting unsupported skills and limits', async () => {
    const { driver, client } = setup()
    let servers: unknown
    client.newSession = async (...args: unknown[]) => { servers = (args[0] as { mcpServers: unknown }).mcpServers; return { sessionId: 'mcp' } }
    const ref = await driver.createSession({ agentConfig: agent({ catalogMcps: [{ id: 'm', name: 'Catalog server', version: '1', sha256: 'a'.repeat(64), transport: 'http', url: 'https://mcp.example/v1' }] }), workspace })
    expect(servers).toEqual([{ type: 'http', name: 'Catalog server', url: 'https://mcp.example/v1', headers: [] }])
    await driver.closeSession(ref)
    await expect(driver.createSession({ agentConfig: agent({ harnessConfig: { ...agent().harnessConfig, maxTokens: 99 } }), workspace })).rejects.toThrow('maxTokens')
    await expect(driver.createSession({ agentConfig: agent({ catalogSkills: [{ id: 's', version: '1', sha256: 'b'.repeat(64), path: '/tmp/skill' }] }), workspace })).rejects.toThrow('skill projection')
  })

  it('isolates native auth/config homes and pins the selected model and permission policy', () => {
    const options = opencodeLaunchOptions(agent(), workspace)
    const config = JSON.parse(options.env.OPENCODE_CONFIG_CONTENT!)
    expect(config.model).toBe('synbeat/test-model')
    expect(config.permission['*']).toBe('ask')
    expect(config.permission.external_directory).toBe('deny')
    expect(options.restoreMethod).toBe('load')
    expect(options.env.SYNBEAT_MODEL_TOKEN).toBe('tenant-key')
    expect(options.env.XDG_DATA_HOME).toContain(opencodeWorkerKey(agent()))
    expect(options.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('true')
    expect(config.provider.synbeat.options.apiKey).toBe('{env:SYNBEAT_MODEL_TOKEN}')
    expect(options.env.OPENAI_API_KEY).toBeUndefined()
  })
})


it('isolates delegation workers and preserves the parent grant without management tools', () => {
  const base = agent()
  const privateAgent = agent({harnessConfig:{...base.harnessConfig,subagentsEnabled:true,permissionMode:'explore'}})
  const config = JSON.parse(opencodeLaunchOptions(privateAgent,workspace).env.OPENCODE_CONFIG_CONTENT!)
  expect(config.permission.task).toEqual({'*':'deny','synbeat-worker':'allow'})
  expect(config.agent['synbeat-worker'].permission).toMatchObject({'*':'deny',read:'allow',task:'deny',memory:'deny'})
  expect(config.agent['synbeat-worker']).not.toHaveProperty('model')
  expect(JSON.parse(opencodeLaunchOptions(base,workspace).env.OPENCODE_CONFIG_CONTENT!).permission.task).toBe('deny')
  expect(opencodeWorkerKey(privateAgent)).not.toBe(opencodeWorkerKey(base))
})

it('keeps child text out of the parent answer and completes foreground tasks', async () => {
  const {driver,client,options}=setup()
  const ref=await driver.createSession({agentConfig:agent(),workspace})
  client.promptImpl=async()=>{
    await options().onUpdate({sessionId:ref.id,update:{sessionUpdate:'tool_call',toolCallId:'child',name:'task',title:'Task',rawInput:{prompt:'Review'},status:'in_progress'}})
    await options().onUpdate({sessionId:ref.id,update:{sessionUpdate:'tool_call_update',toolCallId:'child',status:'in_progress',rawInput:{description:'Review changes',prompt:'Review full output'}}})
    for(const delta of ['child ','answer'])await options().onUpdate({sessionId:ref.id,update:{sessionUpdate:'tool_call_update',toolCallId:'child',status:'in_progress',_meta:{'synbeat/childText':delta}}})
    await options().onUpdate({sessionId:ref.id,update:{sessionUpdate:'tool_call_update',toolCallId:'child',status:'completed',rawOutput:'done'}})
    return {stopReason:'end_turn'}
  }
  const handle=driver.submit(ref,{query:'delegate'})
  const events=await collectRuntimeEvents(handle)
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({type:'subagent_started',mode:'foreground',label:'Review changes',task:'Review full output'}),
    expect.objectContaining({type:'subagent_event',event:{type:'text_delta',delta:'answer',partial:'child answer'}}),
    expect.objectContaining({type:'subagent_completed'}),
  ]))
  expect((await handle.result).outputText).toBe('')
  await driver.closeSession(ref)
})

it('reports cancellation even when native ACP returns end_turn after aborting a child', async()=>{
  const {driver,client}=setup()
  const ref=await driver.createSession({agentConfig:agent(),workspace})
  let finish!:()=>void
  client.promptImpl=async()=>{await new Promise<void>(resolve=>{finish=resolve});return {stopReason:'end_turn'}}
  const handle=driver.submit(ref,{query:'delegate'})
  await new Promise(resolve=>setTimeout(resolve,0))
  await handle.cancel();finish()
  expect((await handle.result).error).toBe('cancelled')
  await driver.closeSession(ref)
})
