import { describe, expect, it, vi } from 'vitest'
import type { AgentConfig, ApprovalService, RuntimeStreamEvent } from '@synbeat/types'
import { InMemoryApprovalService } from '../approval-service.js'
import {
  DshAcpDriver,
  dshModelCapacity,
  nativeDshProfilePatch,
  dshAcpWorkerKey,
  dshSandboxMode,
  scrubParentEnvironment,
  type DshAcpClient,
  type DshAcpClientFactoryOptions,
} from './dsh-acp.js'

const workspace = '/tmp/synbeat-dsh-acp-test'

function agent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'agent-1',
    name: 'DSH ACP test',
    harnessKind: 'dsh',
    harnessConfig: {
      kind: 'dsh',
      organizationId: 'org-1',
      apiKey: 'tenant-secret',
      credentialFingerprint: 'fingerprint-1',
      permissionMode: 'default',
    },
    llmProvider: 'deepseek',
    llmModel: 'deepseek-v4-flash',
    capabilities: [],
    createdBy: 'alice',
    createdAt: new Date(0).toISOString(),
    ...overrides,
  }
}

function modelOptions() {
  return [{
    id: 'model',
    name: 'Model',
    type: 'select' as const,
    currentValue: JSON.stringify(['deepseek-official', 'deepseek-v4-flash']),
    options: [{ value: JSON.stringify(['deepseek-official', 'deepseek-v4-flash']), name: 'Flash' }],
  }]
}

class FakeClient implements DshAcpClient {
  readonly configured: Array<{ configId: string; value: string }> = []
  readonly resumed: string[] = []
  readonly cancelled: string[] = []
  newSessionParams?: Parameters<DshAcpClient['newSession']>[0]
  disposed = false
  promptImpl: DshAcpClient['prompt'] = async () => ({ stopReason: 'end_turn' })

  constructor(readonly options: DshAcpClientFactoryOptions, readonly sessionId = `native-${crypto.randomUUID()}`) {}

  async newSession(params: Parameters<DshAcpClient['newSession']>[0]) {
    this.newSessionParams = params
    return { sessionId: this.sessionId, configOptions: modelOptions() }
  }
  async resumeSession(params: { sessionId: string }) {
    this.resumed.push(params.sessionId)
    return { configOptions: modelOptions() }
  }
  async setSessionConfigOption(params: { sessionId: string; configId: string; value: string }) {
    this.configured.push({ configId: params.configId, value: params.value })
    return { configOptions: modelOptions() }
  }
  prompt(params: { sessionId: string; prompt: Array<{ type: 'text'; text: string }> }) { return this.promptImpl(params) }
  async cancel(params: { sessionId: string }) { this.cancelled.push(params.sessionId) }
  async closeSession() {}
  async dispose() { this.disposed = true }
}

async function collect(handle: ReturnType<DshAcpDriver['submit']>): Promise<RuntimeStreamEvent[]> {
  const events: RuntimeStreamEvent[] = []
  for await (const event of handle.events) events.push(event)
  await handle.result
  return events
}

describe('DshAcpDriver', () => {
  it.each([true, false])('only sends model configuration when needed (already selected: %s)', async selected => {
    let client!: FakeClient
    const driver = new DshAcpDriver(async options => {
      client = new FakeClient(options, 'configuration')
      client.newSession = async () => ({ sessionId: client.sessionId, configOptions: modelOptions().map(option => ({ ...option, currentValue: selected ? option.currentValue : 'another-model' })) })
      return client
    })
    const ref = await driver.createSession({ agentConfig: agent(), workspace })
    expect(client.configured).toHaveLength(selected ? 0 : 1)
    if (!selected) expect(client.configured[0]).toEqual({ configId: 'model', value: modelOptions()[0].currentValue })
    await driver.closeSession(ref)
  })
  it('passes native GLM capacity to DSH and invalidates workers when model capacity changes',async()=>{
    const config=agent({llmProvider:'anthropic',llmModel:'glm-5.3-flash'})
    expect(dshModelCapacity(config)).toEqual({contextWindow:1048576,maxOutputTokens:131072})
    let client:FakeClient|undefined
    const driver=new DshAcpDriver(async options=>{client=new FakeClient(options,'glm-capacity');client.newSession=async()=>({sessionId:'glm-capacity',configOptions:[{...modelOptions()[0],currentValue:JSON.stringify(['synbeat-anthropic','glm-5.3-flash']),options:[{value:JSON.stringify(['synbeat-anthropic','glm-5.3-flash']),name:'GLM'}]}]});return client})
    const ref=await driver.createSession({agentConfig:config,workspace})
    expect(client!.options.profilePatch).toMatchObject({contextWindow:1048576,maxOutputTokens:131072})
    const changed={...config,harnessConfig:{...config.harnessConfig,modelMetadata:{contextWindow:262144,maxOutputTokens:32768}}}
    expect(dshModelCapacity(changed)).toEqual({contextWindow:262144,maxOutputTokens:32768})
    expect(dshAcpWorkerKey(changed)).not.toBe(dshAcpWorkerKey(config))
    await driver.closeSession(ref)
  })

  it('forwards only the supported cloud publication mode after filtering ambient DSH settings', async () => {
    vi.stubEnv('SYNBEAT_DSH_NEW_FILE_MODE', '0640')
    let client: FakeClient | undefined
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'cloud-file-mode')))
    try {
      const ref = await driver.createSession({ agentConfig: agent(), workspace })
      expect(client!.options.env.SYNBEAT_DSH_NEW_FILE_MODE).toBe('0640')
      await driver.closeSession(ref)
    } finally { vi.unstubAllEnvs() }
  })

  it('preserves the ACP process and session across turns while refreshing managed context', async () => {
    const clients: FakeClient[] = []
    const driver = new DshAcpDriver(async (options) => {
      const client = new FakeClient(options, 'warm-native')
      clients.push(client)
      return client
    })
    const ref = await driver.createSession({ agentConfig: agent(), systemSessionId: 'warm-system', workspace })
    const prompts: string[] = []
    clients[0]!.promptImpl = async (params) => { prompts.push(params.prompt[0]!.text); return { stopReason: 'end_turn' } }
    await collect(driver.submit(ref, { query: 'first', systemPrompt: 'context one' }))
    await collect(driver.submit(ref, { query: 'second', systemPrompt: 'context two', history: [{ role: 'user', content: 'do not replay history' }] as any }))
    expect(clients).toHaveLength(1)
    expect(clients[0]!.disposed).toBe(false)
    expect(prompts[1]).toContain('context two')
    expect(prompts[1]).not.toContain('do not replay history')
    await driver.closeSession(ref)
    expect(clients[0]!.disposed).toBe(true)
  })

  it('keeps native DSH in the supervised process group and puts its state under the isolated HOME',async()=>{
    vi.stubEnv('SYNBEAT_EXECUTOR_LOCAL_WORKSPACE','/native/workspace');vi.stubEnv('HOME','/native/home')
    let client:FakeClient|undefined
    const driver=new DshAcpDriver(async options=>(client=new FakeClient(options,'native-scope')))
    try{
      const ref=await driver.createSession({agentConfig:agent(),workspace,systemSessionId:'native-scope'})
      expect(client!.options.inheritProcessGroup).toBe(true)
      expect(client!.options.env.DSH_HOME?.replaceAll('\\', '/')).toContain('/native/home/.dsh/tenants/')
      expect(client!.options.profilePatch?.nativeSandbox).toBe(true)
      await driver.closeSession(ref)
      expect(client!.disposed).toBe(true)
    }finally{vi.unstubAllEnvs()}
  })
  it('isolates worker security domains and strips ambient credentials', () => {
    expect(dshSandboxMode('explore')).toBe('read-only')
    expect(dshSandboxMode('default')).toBe('read-only')
    expect(dshSandboxMode('dont_ask')).toBe('read-only')
    expect(dshSandboxMode('accept_edits')).toBe('workspace-write')
    expect(dshSandboxMode('bypass')).toBe('danger-full-access')
    expect(scrubParentEnvironment({ PATH: '/bin', OTHER_API_KEY: 'leak', SESSION_TOKEN: 'leak', SAFE: 'yes' })).toEqual({
      PATH: '/bin', SAFE: 'yes',
    })
    expect(dshAcpWorkerKey(agent())).not.toBe(dshAcpWorkerKey(agent({
      harnessConfig: { ...agent().harnessConfig, organizationId: 'org-2' },
    })))
    expect(dshAcpWorkerKey(agent())).not.toBe(dshAcpWorkerKey(agent({
      catalogMcps: [{ id: 'search', version: '1.0.0', name: 'Search', transport: 'http', url: 'https://mcp.example.test', sha256: 'a'.repeat(64) }],
    })))
  })

  it('creates a native session with the selected model and maps semantic updates', async () => {
    let client: FakeClient | undefined
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'native-1')))
    const ref = await driver.createSession({ agentConfig: agent(), systemSessionId: 'system-1', workspace })
    expect(ref).toEqual(expect.objectContaining({ type: 'dsh', id: 'native-1', metadata: { transport: 'acp-v1', storageDomain: expect.any(String), sandboxMode: 'read-only' } }))
    expect(client?.configured).toEqual([])
    expect(client?.options.env.DEEPSEEK_API_KEY).toBe('tenant-secret')
    expect((client?.options.env.DSH_HOME || '').replaceAll('\\', '/')).toContain('/tenants/')

    client!.promptImpl = async () => {
      await client!.options.onUpdate({ sessionId: ref.id, update: {
        sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' }, messageId: 'thought-1',
      } })
      await client!.options.onUpdate({ sessionId: ref.id, update: {
        sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Run checks', name: 'bash', status: 'in_progress', rawInput: { command: 'test' },
      } })
      await client!.options.onUpdate({ sessionId: ref.id, update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
      } })
      await client!.options.onUpdate({ sessionId: ref.id, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' }, messageId: 'message-1',
      } })
      return { stopReason: 'end_turn', usage: { totalTokens: 7, inputTokens: 5, outputTokens: 2 } }
    }
    const events = await collect(driver.submit(ref, { query: 'work', history: [], workspace }))
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'reasoning_delta', delta: 'think' }),
      expect.objectContaining({ type: 'tool_call', toolName: 'bash', arguments: '{"command":"test"}' }),
      expect.objectContaining({ type: 'tool_result', toolName: 'bash', content: 'ok', isError: false }),
      expect.objectContaining({ type: 'text_delta', delta: 'done', partial: 'done' }),
      expect.objectContaining({ type: 'run.completed', usage: { input: 5, output: 2 } }),
    ]))
  })

  it('flattens string-content history without crashing an unseeded session', async () => {
    let client: FakeClient | undefined
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'native-history')))
    const ref = await driver.createSession({ agentConfig: agent(), systemSessionId: 'system-history', workspace })
    const prompts: string[] = []
    client!.promptImpl = async (params) => {
      prompts.push(params.prompt.map((part) => part.text).join(''))
      return { stopReason: 'end_turn' }
    }
    // A first turn that never completed leaves the session unseeded while the
    // user message is already persisted; Hub history carries plain strings.
    const events = await collect(driver.submit(ref, {
      query: '在吗',
      systemPrompt: 'be brief',
      history: [
        { role: 'user', content: '在吗' },
        { role: 'assistant', content: [{ type: 'text', text: '来了' }] },
      ] as any,
      workspace,
    }))
    expect(events.at(-1)?.type).toBe('run.completed')
    expect(prompts[0]).toContain('System instructions:')
    expect(prompts[0]).toContain('user: 在吗')
    expect(prompts[0]).toContain('assistant: 来了')
    expect(prompts[0]).toContain('Current task:')
  })

  it('maps ACP subagent tools to expandable subagent events', async () => {
    let client: FakeClient | undefined
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'native-subagent')))
    const ref = await driver.createSession({ agentConfig: agent(), systemSessionId: 'system-subagent', workspace })
    client!.promptImpl = async () => {
      await client!.options.onUpdate({ sessionId: ref.id, update: {
        sessionUpdate: 'tool_call', toolCallId: 'child-1', title: 'Explore repository', name: 'subagent', status: 'in_progress',
        rawInput: { agent: 'explorer', task: 'Find the routing code', run_in_background: false },
      } })
      await client!.options.onUpdate({ sessionId: ref.id, update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'child-1', title: 'Explore repository', name: 'subagent', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Found it in routes.ts' } }],
      } })
      return { stopReason: 'end_turn' }
    }

    const events = await collect(driver.submit(ref, { query: 'delegate', history: [], workspace }))
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'subagent_started', subagentId: 'child-1', label: 'explorer', task: 'Find the routing code', mode: 'foreground', harness: 'dsh' }),
      expect.objectContaining({ type: 'subagent_completed', subagentId: 'child-1', output: 'Found it in routes.ts' }),
    ]))
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
  })

  it('maps the 0.2.x Team-mode spawn_teammate tool to subagent events too', async () => {
    let client: FakeClient | undefined
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'native-teammate')))
    const ref = await driver.createSession({ agentConfig: agent(), systemSessionId: 'system-teammate', workspace })
    client!.promptImpl = async () => {
      await client!.options.onUpdate({ sessionId: ref.id, update: {
        sessionUpdate: 'tool_call', toolCallId: 'mate-1', title: 'Spawn teammate', name: 'spawn_teammate', status: 'in_progress',
        rawInput: { teammate: 'researcher', task: 'Survey the market' },
      } })
      return { stopReason: 'end_turn' }
    }

    const events = await collect(driver.submit(ref, { query: 'team up', history: [], workspace }))
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'subagent_started', subagentId: 'mate-1', label: 'researcher', task: 'Survey the market', harness: 'dsh' }),
    ]))
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
  })

  it('resumes only refs explicitly minted by the ACP driver', async () => {
    let client: FakeClient | undefined
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'unused')))
    const ref = await driver.createSession({
      agentConfig: agent(),
      systemSessionId: 'system-1',
      runtimeSession: { type: 'dsh', id: 'persisted', metadata: { transport: 'acp-v1', sandboxMode: 'read-only' } },
      workspace,
    })
    expect(ref.id).toBe('persisted')
    expect(client?.resumed).toEqual(['persisted'])
  })

  it('recreates old or wider native permission state and seeds Hub history', async () => {
    for (const sandboxMode of [undefined, 'workspace-write']) {
      let client: FakeClient | undefined
      const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'safe-new')))
      const ref = await driver.createSession({
        agentConfig: agent(), systemSessionId: `old-${sandboxMode}`, workspace,
        runtimeSession: { type: 'dsh', id: 'old', metadata: { transport: 'acp-v1', ...(sandboxMode ? { sandboxMode } : {}) } },
      })
      expect(ref.id).toBe('safe-new')
      expect(client?.resumed).toEqual([])
      expect(client?.options.env.DSH_PERMISSION_MODE).toBe('read-only')
      let prompt = ''
      client!.promptImpl = async (params) => { prompt = params.prompt[0].text; return { stopReason: 'end_turn' } }
      await collect(driver.submit(ref, { query: 'Continue', history: [{ role: 'user', content: [{ type: 'text', text: 'Remember PRIOR_CONTEXT' }] }], workspace }))
      expect(prompt).toContain('PRIOR_CONTEXT')
      await driver.closeSession(ref)
    }
  })

  it('enforces one active turn and sends run-scoped native cancellation', async () => {
    let client: FakeClient | undefined
    let settle: ((response: { stopReason: 'cancelled' }) => void) | undefined
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'native-cancel')))
    const ref = await driver.createSession({ agentConfig: agent(), systemSessionId: 'system-cancel', workspace })
    client!.promptImpl = async () => new Promise((resolve) => { settle = resolve })
    const first = driver.submit(ref, { query: 'long task', workspace })
    expect(() => driver.submit(ref, { query: 'overlap', workspace })).toThrow(/active run/)
    await first.cancel()
    settle?.({ stopReason: 'cancelled' })
    const events = await collect(first)
    expect(client?.cancelled).toEqual(['native-cancel'])
    expect(events).toContainEqual(expect.objectContaining({ type: 'run.cancelled' }))
  })

  it('projects the exact Catalog MCP snapshot into ACP session setup', async () => {
    let client: FakeClient | undefined
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'native-mcp')))
    await driver.createSession({
      agentConfig: agent({
        catalogMcps: [{
          id: 'search', version: '1.2.0', name: 'Search', transport: 'http',
          url: 'https://mcp.example.test/service', sha256: 'a'.repeat(64),
        }],
      }),
      systemSessionId: 'system-mcp',
      workspace,
    })
    expect(client?.newSessionParams?.mcpServers).toEqual([{
      type: 'http', name: 'Search', url: 'https://mcp.example.test/service', headers: [],
    }])
    expect(driver.features.mcpProjection).toMatchObject({ status: 'supported', mode: 'catalog_acp_session' })
  })

  it('bounds native session creation by the Run deadline and disposes the worker', async () => {
    let client: FakeClient | undefined
    const driver = new DshAcpDriver(async (options) => {
      client = new FakeClient(options, 'native-deadline')
      client.newSession = async () => new Promise(() => undefined)
      return client
    })
    await expect(driver.createSession({
      agentConfig: agent(), systemSessionId: 'system-deadline', workspace, deadlineAt: Date.now() + 50,
    })).rejects.toThrow('time limit')
    await vi.waitFor(() => expect(client?.disposed).toBe(true))
  })

  it('force-terminates a stuck ACP worker after cooperative cancellation grace expires', async () => {
    let client: FakeClient | undefined
    let rejectPrompt: ((error: Error) => void) | undefined
    const driver = new DshAcpDriver(async (options) => {
      client = new FakeClient(options, 'native-force')
      client.promptImpl = async () => new Promise((_, reject) => { rejectPrompt = reject })
      client.dispose = async () => { client!.disposed = true; rejectPrompt?.(new Error('ACP process terminated')) }
      return client
    })
    const ref = await driver.createSession({ agentConfig: agent(), systemSessionId: 'system-force', workspace })
    const handle = driver.submit(ref, { query: 'never finish', workspace })
    await Promise.resolve()
    await handle.forceTerminate?.('test timeout')
    const events = await collect(handle)
    expect(client?.disposed).toBe(true)
    expect(events).toContainEqual(expect.objectContaining({ type: 'run.cancelled' }))
  })

  it('continues queued follow-ups in the same ACP session and run', async () => {
    let client: FakeClient | undefined
    let settleFirst: ((response: { stopReason: 'end_turn' }) => void) | undefined
    const prompts: string[] = []
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'native-queue')))
    const ref = await driver.createSession({ agentConfig: agent(), systemSessionId: 'system-queue', workspace })
    client!.promptImpl = async (params) => {
      prompts.push(params.prompt[0].text)
      if (prompts.length === 1) return new Promise((resolve) => { settleFirst = resolve })
      return { stopReason: 'end_turn' }
    }
    const handle = driver.submit(ref, { query: 'first', workspace })
    await Promise.resolve()
    await driver.sendMessage(ref, handle.runId, 'second', 'follow_up')
    settleFirst?.({ stopReason: 'end_turn' })
    const events = await collect(handle)
    expect(prompts).toEqual(['first', 'second'])
    expect(events).toContainEqual(expect.objectContaining({ type: 'run.completed' }))
  })

  it('cooperatively cancels the active ACP prompt before applying steering', async () => {
    let client: FakeClient | undefined
    let settleFirst: ((response: { stopReason: 'cancelled' }) => void) | undefined
    const prompts: string[] = []
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'native-steer')))
    const ref = await driver.createSession({ agentConfig: agent(), systemSessionId: 'system-steer', workspace })
    client!.promptImpl = async (params) => {
      prompts.push(params.prompt[0].text)
      if (prompts.length === 1) return new Promise((resolve) => { settleFirst = resolve })
      return { stopReason: 'end_turn' }
    }
    const handle = driver.submit(ref, { query: 'old direction', workspace })
    await Promise.resolve()
    const steering = driver.sendMessage(ref, handle.runId, 'new direction', 'steer')
    settleFirst?.({ stopReason: 'cancelled' })
    await steering
    const events = await collect(handle)
    expect(client?.cancelled).toEqual(['native-steer'])
    expect(prompts).toEqual(['old direction', 'new direction'])
    expect(events).toContainEqual(expect.objectContaining({ type: 'run.completed' }))
    expect(events.some((event) => event.type === 'run.cancelled')).toBe(false)
  })

  it('delegates manual context compaction to the native DSH command', async () => {
    let client: FakeClient | undefined
    const prompts: string[] = []
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'native-compact')))
    const ref = await driver.createSession({ agentConfig: agent(), systemSessionId: 'system-compact', workspace })
    client!.promptImpl = async (params) => {
      prompts.push(params.prompt[0].text)
      return { stopReason: 'end_turn' }
    }
    await expect(driver.compactSession(ref, '保留当前实现决策')).resolves.toMatchObject({ summary: expect.stringContaining('DSH') })
    expect(prompts).toEqual(['/compact 保留当前实现决策'])
  })

  it('bridges ACP permission requests through the platform approval service', async () => {
    let client: FakeClient | undefined
    const approvals: ApprovalService = new InMemoryApprovalService()
    const driver = new DshAcpDriver(async (options) => (client = new FakeClient(options, 'native-approval')), approvals)
    const ref = await driver.createSession({ agentConfig: agent(), systemSessionId: 'system-approval', workspace })
    const decision = client!.options.onPermission({
      sessionId: ref.id,
      toolCall: { toolCallId: 'tool-approval', title: 'Run command', name: 'bash', kind: 'execute', rawInput: { command: 'deploy' } },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
      ],
    })
    await Promise.resolve()
    const pending = await approvals.getPendingRequests('system-approval')
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ toolName: 'bash', toolInput: { command: 'deploy' }, severity: 'high' })
    await approvals.approve(pending[0]!.id)
    await expect(decision).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
  })
})

describe('native DSH profile projection',()=>{
  it('limits discovery and optional tools to the host-approved native scope',()=>{
    const patch=nativeDshProfilePatch('/trusted/skills')
    expect(patch).toContain('includeDefaultRoots: false')
    expect(patch).toContain('- insert:\n    - id: synbeat-native-bash')
    expect(patch).toContain('dsh-native-bash.js')
    expect(patch).toContain('dsh-native-memory.js')
    expect(patch).toContain('customSkillDirs: ["/trusted/skills"]')
    for(const id of ['agent-instructions','tool-web','tool-subagent','tool-subagent-fork','tool-workflow','tool-jobs','tool-goal','plugin-manager'])expect(patch).toContain(`- id: ${id}\n  disabled: true`)
    expect(nativeDshProfilePatch()).toContain('customSkillDirs: []')
  })
})

it('keeps group delegation disabled and restricts private native children', () => {
  const disabled = nativeDshProfilePatch()
  expect(disabled).toContain('- id: tool-subagent\n  disabled: true')
  const enabled = nativeDshProfilePatch(undefined, true)
  expect(enabled).not.toContain('- id: tool-subagent\n  disabled: true')
  for (const name of ['tool-subagent-fork','tool-subagent-control','tool-jobs','tool-workflow']) expect(enabled).toContain(`- id: ${name}\n  disabled: true`)
})
