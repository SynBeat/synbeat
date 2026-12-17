import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentConfig, ApprovalDecision, ApprovalRequest, ApprovalService, RelayDispatcher, RelayTurnContext } from '@synbeat/types'
import { createAgentSession, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent'
import { createPiApprovalGateExtension, createPiCatalogResourceLoader, createPiRelayExtension, PiAdapter, piRuntimeFingerprint, piToolsForPermissionMode, toPiMessages } from './pi.js'
import { replayablePiMessages, toPiModel, piThinkingLevel } from './pi-bridge.js'
import { PiEventMapper } from '../event-mappers/pi.js'
import { collectRuntimeEvents, terminalRuntimeEvents } from '../conformance/runtime-driver-conformance.js'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('Pi history conversion', () => {
  it('keeps signed native thinking and ordinary English text without mutating the displayed history',()=>{
    const model=toPiModel({llmProvider:'anthropic',llmModel:'glm-5.3-flash',harnessConfig:{kind:'pi'}} as AgentConfig)
    const messages=[{role:'assistant',content:[{type:'thinking',thinking:'unsigned thought'}]},{role:'assistant',content:[
      {type:'thinking',thinking:'signed thought',thinkingSignature:'authentic-signature'},
      {type:'text',text:'Let me think about your question in English.'},
      {type:'toolCall',id:'read-1',name:'read',arguments:{path:'note.txt'}},
    ]}]
    const replay=replayablePiMessages(messages,model)
    expect(replay).toEqual([messages[1]])
    expect(messages[0].content).toHaveLength(1)
    expect(replayablePiMessages(messages,{...model,compat:{allowEmptySignature:true}} as any)).toBe(messages)
  })
  it('uses catalog capacity independently of thinking and preserves an explicit owner budget',()=>{
    const agent:AgentConfig={id:'test',name:'test',harnessKind:'pi',capabilities:[],createdBy:'test',createdAt:'',llmProvider:'deepseek',llmModel:'deepseek-chat',harnessConfig:{kind:'pi',reasoningEffort:'high'}}
    const catalog={maxTokens:65536,contextWindow:131072,reasoning:true}
    expect(toPiModel(agent,catalog).maxTokens).toBe(65536)
    expect(toPiModel({...agent,harnessConfig:{kind:'pi'}},catalog).maxTokens).toBe(65536)
    expect(toPiModel({...agent,harnessConfig:{...agent.harnessConfig,maxTokens:1024}},catalog).maxTokens).toBe(1024)
  })
  it.each(['anthropic','openai-compatible'])('uses GLM native capacity and required thinking through %s',provider=>{
    const base:AgentConfig={id:'glm',name:'glm',harnessKind:'pi',capabilities:[],createdBy:'test',createdAt:'',llmProvider:provider,llmModel:'glm-5.3-flash',harnessConfig:{kind:'pi'}}
    const model=toPiModel({...base,harnessConfig:{kind:'pi',reasoningEffort:'off'}})
    expect(model).toMatchObject({maxTokens:131072,contextWindow:1048576,reasoning:true,thinkingLevelMap:{off:null}})
    expect(toPiModel({...base,harnessConfig:{kind:'pi',reasoningEffort:'high'}}).maxTokens).toBe(131072)
    expect(toPiModel({...base,harnessConfig:{kind:'pi',modelMetadata:{maxOutputTokens:100000,contextWindow:900000}}})).toMatchObject({maxTokens:100000,contextWindow:900000})
  })
  it('requests only the output budget the Hub gateway enforces for the beta pool', () => {
    const base:AgentConfig={id:'pool',name:'pool',harnessKind:'pi',capabilities:[],createdBy:'test',createdAt:'',llmProvider:'openai-compatible',llmModel:'fixture',harnessConfig:{kind:'pi',modelMetadata:{maxOutputTokens:32768}}}
    expect(toPiModel(base).maxTokens).toBe(32768)
    expect(toPiModel({...base,harnessConfig:{...base.harnessConfig,outputTokenCap:8192}}).maxTokens).toBe(8192)
    // A turn override never exceeds the pool's budget; a lower one is the requester's choice.
    expect(toPiModel({...base,harnessConfig:{...base.harnessConfig,outputTokenCap:8192,maxTokens:20000}}).maxTokens).toBe(8192)
    expect(toPiModel({...base,harnessConfig:{...base.harnessConfig,outputTokenCap:8192,maxTokens:4096}}).maxTokens).toBe(4096)
  })
  it('retains the host-provided model capability without enabling thinking by default', () => {
    const base = {llmProvider:'openai-compatible',llmModel:'fixture',harnessConfig:{kind:'pi'}} as AgentConfig
    expect(toPiModel(base).input).toEqual(['text'])
    expect(toPiModel({...base,harnessConfig:{...base.harnessConfig,modelSupportsImages:true}}).input).toEqual(['text','image'])
    expect(toPiModel(base).reasoning).toBe(false)
    expect(toPiModel({...base,harnessConfig:{...base.harnessConfig,modelSupportsReasoning:true}}).reasoning).toBe(true)
    const reasoning = {...base, llmProvider:'deepseek', harnessConfig:{...base.harnessConfig, reasoningEffort:'high'}}
    expect(piThinkingLevel(base)).toBe('off')
    expect(piThinkingLevel(reasoning)).toBe('high')
    expect(piThinkingLevel({...reasoning,harnessConfig:{...reasoning.harnessConfig,modelSupportsReasoning:false}})).toBe('off')
    expect(piThinkingLevel({...reasoning,harnessConfig:{...reasoning.harnessConfig,reasoningEffort:'invalid'}})).toBe('off')
  })
  it('restores DeepSeek reasoning with its answer and tool calls under the selected model identity', () => {
    const config = {llmProvider:'deepseek',llmModel:'deepseek-flash',harnessConfig:{}} as AgentConfig
    const messages = toPiMessages([
      {role:'assistant',content:[{type:'reasoning',text:'fixture reasoning'}]},
      {role:'assistant',content:[{type:'text',text:'calling tool'}]},
      {role:'toolCall',content:'{}',toolName:'read',toolCallId:'one'},
      {role:'toolResult',content:'result',toolName:'read',toolCallId:'one'},
    ] as any, toPiModel(config))
    expect(messages.map(m=>m.role)).toEqual(['assistant','toolResult'])
    expect(messages[0]).toMatchObject({provider:'deepseek',model:'deepseek-flash',stopReason:'toolUse',content:[
      {type:'thinking',thinking:'fixture reasoning',thinkingSignature:'reasoning_content'},
      {type:'text',text:'calling tool'}, {type:'toolCall',id:'one'},
    ]})
  })
  it('rebuilds durable tool call rows into a valid assistant/toolResult sequence', () => {
    const messages = toPiMessages([
      { role: 'user', content: [{ type: 'text', text: '查看目录' }] },
      { role: 'toolCall', content: '{"path":"."}', toolName: 'read', toolCallId: 'call-1' },
      { role: 'toolCall', content: '{"path":"."}', toolName: 'read', toolCallId: 'call-1' },
      { role: 'toolCall', content: '{"command":"pwd"}', toolName: 'bash', toolCallId: 'call-2' },
      { role: 'toolResult', content: '目录内容', toolName: 'read', toolCallId: 'call-1', isError: false },
      { role: 'toolResult', content: '/workspace', toolName: 'bash', toolCallId: 'call-2', isError: false },
    ] as any)

    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'toolResult', 'toolResult'])
    expect(messages[1].content).toHaveLength(2)
    expect(messages[1].content[0]).toMatchObject({ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: '.' } })
    expect(messages[1].content[1]).toMatchObject({ type: 'toolCall', id: 'call-2', name: 'bash', arguments: { command: 'pwd' } })
    expect(messages[2]).toMatchObject({ toolCallId: 'call-1', toolName: 'read' })
  })
})

describe('Pi Catalog Skills', () => {
  it('loads the exact materialized Skill package passed by Runtime authorization', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synbeat-pi-skill-'))
    temporaryDirectories.push(root)
    const workspace = join(root, 'workspace')
    const skill = join(root, 'skill')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(skill, { recursive: true })
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: frontend-design\ndescription: Build polished interfaces\n---\nInstructions')
    const agent: AgentConfig = {
      id: 'agent', name: 'Agent', harnessKind: 'pi', harnessConfig: { kind: 'pi' },
      llmProvider: 'deepseek', llmModel: 'deepseek-chat', capabilities: [],
      catalogSkills: [{ id: 'frontend-design', version: '1.0.0', path: skill }],
      createdBy: 'test', createdAt: new Date(0).toISOString(),
    }

    const loader = await createPiCatalogResourceLoader(agent, workspace)
    expect(loader?.getSkills().skills).toMatchObject([{ name: 'frontend-design', filePath: join(skill, 'SKILL.md') }])
    const combined = await createPiCatalogResourceLoader(agent, workspace, 'managed prompt')
    expect(combined?.getSystemPrompt()).toBe('managed prompt')
    expect(combined?.getSkills().skills).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'frontend-design', filePath: join(skill, 'SKILL.md') }),
    ]))
  })
})

describe('Pi per-turn runtime configuration', () => {
  const agent: AgentConfig = {
    id: 'agent', name: 'Agent', harnessKind: 'pi', harnessConfig: { kind: 'pi' },
    llmProvider: 'deepseek', llmModel: 'deepseek-chat', capabilities: [],
    createdBy: 'test', createdAt: new Date(0).toISOString(),
  }

  it('changes the runtime fingerprint when the model, output limit, or permission mode changes', () => {
    const original = piRuntimeFingerprint(agent)
    expect(piRuntimeFingerprint({ ...agent, harnessConfig:{...agent.harnessConfig, modelSupportsReasoning:true, reasoningEffort:'high'} })).not.toBe(original)
    expect(piRuntimeFingerprint({ ...agent, llmModel: 'deepseek-reasoner' })).not.toBe(original)
    expect(piRuntimeFingerprint({ ...agent, harnessConfig: { ...agent.harnessConfig, providerId: 'provider-2' } })).not.toBe(original)
    // An administrator changing the beta pool budget must reach the model's own request budget.
    expect(piRuntimeFingerprint({ ...agent, harnessConfig: { ...agent.harnessConfig, outputTokenCap: 8192 } })).not.toBe(original)
    expect(piRuntimeFingerprint({ ...agent, harnessConfig: { ...agent.harnessConfig, maxTokens: 4096 } })).not.toBe(original)
    expect(piRuntimeFingerprint({ ...agent, harnessConfig: { ...agent.harnessConfig, permissionMode: 'explore' } })).not.toBe(original)
  })

  it('enforces permission modes as Pi tool-set boundaries', () => {
    expect(piToolsForPermissionMode('explore')).toEqual(['read'])
    expect(piToolsForPermissionMode('accept_edits')).toEqual(['read', 'edit', 'write'])
    expect(piToolsForPermissionMode('default', 'linux')).toEqual(['read', 'bash', 'edit', 'write'])
    expect(piToolsForPermissionMode('default', 'win32')).toEqual(['read', 'powershell', 'edit', 'write'])
    expect(piToolsForPermissionMode('default', 'linux', true)).toContain('delegate_tasks')
    expect(piToolsForPermissionMode('default', 'linux', true, true)).toContain('send_to_agent')
    expect(piToolsForPermissionMode('default', 'linux', true)).not.toContain('send_to_agent')
    expect(piToolsForPermissionMode('default', 'linux', true, true)).not.toContain('manage_team')
    expect(piToolsForPermissionMode('default', 'linux', true, true, true)).toContain('manage_team')
  })

  it('exposes managed delegation only when explicitly enabled for a private entry point', async () => {
    expect((await new PiAdapter().listTools(agent)).map(tool => tool.name)).not.toContain('delegate_tasks')
    expect((await new PiAdapter().listTools({ ...agent, harnessConfig: { ...agent.harnessConfig, subagentsEnabled: true } })).map(tool => tool.name)).toContain('delegate_tasks')
  })

  it('preserves the native call ID when dispatching team management',async()=>{
    const registered:any[]=[],dispatch=vi.fn(async()=>({ok:true,messageId:'receipt',jobQueued:false,summary:'updated'}))
    const context={teamSteward:true,roomId:'team'} as RelayTurnContext
    const extension=createPiRelayExtension({relaySeen:true,relayContext:context} as any,{dispatch} as any)
    if(typeof extension!=='function')throw new Error('Expected inline factory')
    await extension({registerTool:(tool:any)=>registered.push(tool)} as any)
    const tool=registered.find(t=>t.name==='manage_team')
    expect(tool).toBeDefined()
    await tool.execute('native-team-call',{action:'create',name:'Writer',instructions:'Write reports.'})
    expect(dispatch).toHaveBeenCalledWith(context,expect.objectContaining({toolCallId:'native-team-call',teamAction:{action:'create',name:'Writer',instructions:'Write reports.'}}))
  })

  it('applies the managed system prompt through the final ResourceLoader', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synbeat-pi-system-prompt-'))
    temporaryDirectories.push(root)
    mkdirSync(join(root, '.pi'), { recursive: true })
    writeFileSync(join(root, '.pi', 'APPEND_SYSTEM.md'), 'ambient instructions must not be loaded')
    const relayExtension = createPiRelayExtension({ relaySeen: true, relayContext: { teamSteward: true } } as any, { dispatch: async () => ({ ok: false, error: 'no context' }) } as any)
    const loader = await createPiCatalogResourceLoader(agent, root, 'managed system prompt', [relayExtension])
    expect(loader?.getSystemPrompt()).toBe('managed system prompt')
    expect(loader?.getAppendSystemPrompt()).toEqual([])
    const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false, allowModelNetwork: false })
    const { session } = await createAgentSession({
      cwd: root,
      model: toPiModel(agent),
      modelRuntime,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(root),
      tools: piToolsForPermissionMode('explore', 'linux', false, true, true),
    })
    try {
      expect(session.getActiveToolNames()).toContain('send_to_agent')
      expect(session.getActiveToolNames()).toContain('manage_team')
      expect(session.systemPrompt).toMatch(/^managed system prompt/)
      expect(session.systemPrompt).not.toContain('pi-subagents')
      expect(session.systemPrompt).not.toContain('ambient instructions must not be loaded')
    } finally {
      session.dispose()
    }
  })

  it('renders actual pi-subagents tool execution as a child-agent lifecycle', () => {
    const mapper = new PiEventMapper()
    expect(mapper.convert({
      type: 'tool_execution_start', toolCallId: 'child-1', toolName: 'subagent', args: { agent: 'reviewer', task: 'Review the patch', async: false },
    } as any)).toEqual([expect.objectContaining({ type: 'subagent_started', subagentId: 'child-1', label: 'reviewer', task: 'Review the patch', mode: 'foreground' })])
    expect(mapper.convert({
      type: 'tool_execution_update', toolCallId: 'child-1', toolName: 'subagent', args: {}, partialResult: { content: [{ type: 'text', text: 'Reading files…' }] },
    } as any)).toEqual([{ type: 'subagent_status', subagentId: 'child-1', status: 'running', summary: 'Reading files…' }])
    expect(mapper.convert({
      type: 'tool_execution_end', toolCallId: 'child-1', toolName: 'subagent', result: { content: [{ type: 'text', text: 'Looks good' }] }, isError: false,
    } as any)).toEqual([{ type: 'subagent_completed', subagentId: 'child-1', output: 'Looks good' }])
  })
})

class ImmediateApprovalService implements ApprovalService {
  requests: ApprovalRequest[] = []
  constructor(private readonly decision: ApprovalDecision) {}
  async createRequest(request: Omit<ApprovalRequest, 'id' | 'createdAt'>) {
    const created = { ...request, id: `approval-${this.requests.length + 1}`, createdAt: Date.now() }
    this.requests.push(created)
    return created
  }
  async waitForDecision() { return this.decision }
  async approve() {}
  async reject() {}
  async getPendingRequests() { return this.requests }
  async cancelAllPending() { this.requests = [] }
}

async function approvalHandler(agent: AgentConfig, approvals: ApprovalService) {
  let handler: ((event: any) => Promise<any>) | undefined
  const extension = createPiApprovalGateExtension(agent, 'system-session', approvals)
  const factory = typeof extension === 'function' ? extension : extension.factory
  factory({
    on: (event: string, candidate: (value: any) => Promise<any>) => { if (event === 'tool_call') handler = candidate },
  } as any)
  if (!handler) throw new Error('approval handler was not registered')
  return handler
}

describe('Pi approval gate', () => {
  const agent: AgentConfig = {
    id: 'agent', name: 'Agent', harnessKind: 'pi', harnessConfig: { kind: 'pi', permissionMode: 'default' },
    llmProvider: 'deepseek', llmModel: 'deepseek-chat', capabilities: [], createdBy: 'test', createdAt: new Date(0).toISOString(),
  }

  it('delegates native memory authority to the host without a second filesystem approval', async () => {
    vi.stubEnv('SYNBEAT_EXECUTOR_LOCAL_WORKSPACE', '/workspace')
    try {
      const approvals = new ImmediateApprovalService('rejected')
      const native = { ...agent, harnessConfig: { ...agent.harnessConfig, nativeToolMode: 'request', permissionMode: 'explore' } }
      const handler = await approvalHandler(native, approvals)
      await expect(handler({ toolName: 'memory', input: { action: 'recall' } })).resolves.toBeUndefined()
      expect(approvals.requests).toHaveLength(0)
    } finally { vi.unstubAllEnvs() }
  })

  it('allows read-only tools without approval and gates mutating tools', async () => {
    const approvals = new ImmediateApprovalService('approved')
    const handler = await approvalHandler(agent, approvals)
    await expect(handler({ toolName: 'read', input: { path: 'file.ts' } })).resolves.toBeUndefined()
    await expect(handler({ toolName: 'bash', input: { command: 'pnpm test' } })).resolves.toBeUndefined()
    expect(approvals.requests).toEqual([expect.objectContaining({ sessionId: 'system-session', toolName: 'bash', severity: 'high' })])
  })

  it('uses the Hub team capability for management while respecting read-only modes', async () => {
    const approvals = new ImmediateApprovalService('approved')
    const handler = await approvalHandler(agent, approvals)
    await expect(handler({ toolName: 'manage_team', input: { action: 'create', name: 'Writer' } })).resolves.toBeUndefined()
    expect(approvals.requests).toEqual([])
    const explore = await approvalHandler({ ...agent, harnessConfig: { ...agent.harnessConfig, permissionMode: 'explore' } }, approvals)
    await expect(explore({ toolName: 'manage_team', input: { action: 'list' } })).resolves.toBeUndefined()
    await expect(explore({ toolName: 'manage_team', input: { action: 'create' } })).resolves.toMatchObject({ block: true })
  })

  it('blocks rejected, timed-out, and dont-ask mutations', async () => {
    const rejected = new ImmediateApprovalService('rejected')
    await expect((await approvalHandler(agent, rejected))({ toolName: 'write', input: { path: 'file.ts' } })).resolves.toMatchObject({ block: true })
    const timedOut = new ImmediateApprovalService('timeout')
    await expect((await approvalHandler(agent, timedOut))({ toolName: 'bash', input: { command: 'sleep 1' } })).resolves.toMatchObject({ block: true, reason: expect.stringMatching(/timed out/) })
    const dontAsk = { ...agent, harnessConfig: { ...agent.harnessConfig, permissionMode: 'dont_ask' } }
    const unused = new ImmediateApprovalService('approved')
    await expect((await approvalHandler(dontAsk, unused))({ toolName: 'edit', input: {} })).resolves.toMatchObject({ block: true })
    expect(unused.requests).toEqual([])
  })
})

describe('Pi native RuntimeDriver', () => {
  const nativeAgent: AgentConfig = {
    id: 'agent', name: 'Agent', harnessKind: 'pi', harnessConfig: { kind: 'pi' },
    llmProvider: 'deepseek', llmModel: 'deepseek-chat', capabilities: [],
    createdBy: 'test', createdAt: new Date(0).toISOString(),
  }

  it('owns single-flight, native message delivery, cancellation, and terminal events', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synbeat-pi-driver-'))
    temporaryDirectories.push(root)
    let releasePrompt: (() => void) | undefined
    let promptStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => { promptStarted = resolve })
    let streaming = false
    let abortCalls = 0
    const delivered: Array<{ mode: string; message: string }> = []
    let subscriber: ((event: any) => void) | undefined
    const nativeSession = {
      get isStreaming() { return streaming },
      subscribe(callback: (event: any) => void) { subscriber = callback; return () => { subscriber = undefined } },
      async prompt(query: string) {
        streaming = true
        subscriber?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'working', partial: { content: [{ type: 'text', text: 'working' }] } } })
        promptStarted?.()
        if (query === 'hold') await new Promise<void>((resolve) => { releasePrompt = resolve })
        subscriber?.({ type: 'agent_end', messages: [{ stopReason: 'stop' }] })
        streaming = false
      },
      async abort() { abortCalls += 1; streaming = false; releasePrompt?.() },
      async steer(message: string) { delivered.push({ mode: 'steer', message }) },
      async followUp(message: string) { delivered.push({ mode: 'follow_up', message }) },
      dispose() {},
      agent: { state: { messages: [] } },
    }
    const driver = new PiAdapter({ nativeSessionFactory: async () => nativeSession as any })
    const ref = await driver.createSession({ agentConfig: nativeAgent, systemSessionId: 'native-pi', workspace: root })
    const active = driver.submit(ref, { query: 'hold' })
    expect(() => driver.submit(ref, { query: 'overlap' })).toThrow(/active run/)
    await started
    await driver.sendMessage(ref, active.runId, 'later', 'follow_up')
    await driver.sendMessage(ref, active.runId, 'change', 'steer')
    subscriber?.({type:'message_update',assistantMessageEvent:{type:'thinking_delta',delta:'still finishing',partial:{content:[]}}})
    subscriber?.({type:'message_start',message:{role:'user',content:[{type:'text',text:'change'}],timestamp:Date.now()}})
    expect(abortCalls).toBe(0)
    await active.cancel()
    await active.cancel()
    const events = await collectRuntimeEvents(active)
    expect(events.find(event=>event.type==='message.delivered')).toMatchObject({message:'change',mode:'steer'})
    expect(events.findIndex(event=>event.type==='reasoning_delta')).toBeLessThan(events.findIndex(event=>event.type==='message.delivered'))
    expect(delivered).toEqual([{ mode: 'follow_up', message: 'later' }, { mode: 'steer', message: 'change' }])
    expect(abortCalls).toBe(1)
    expect(terminalRuntimeEvents(events)).toEqual([expect.objectContaining({ type: 'run.cancelled' })])
    expect(driver.getInterruptState(ref.id)).toMatchObject({ interrupted: true, partialOutput: 'working' })
    driver.clearInterruptState(ref.id)
    expect(driver.getInterruptState(ref.id)).toBeUndefined()
    await driver.closeSession(ref)
  })

  it('threads per-turn relay context through the binding and clears it at turn end', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synbeat-pi-relay-turn-'))
    temporaryDirectories.push(root)
    let contextDuringTurn: unknown
    let seenDuringTurn: unknown
    const nativeSession = {
      isStreaming: false,
      subscribe() { return () => undefined },
      async prompt() {
        const binding = (driver as any).sessions.get(ref.id)
        contextDuringTurn = binding?.relayContext
        seenDuringTurn = binding?.relaySeen
      },
      async abort() {}, async steer() {}, async followUp() {}, dispose() {}, agent: { state: { messages: [] } },
    }
    const driver = new PiAdapter({ nativeSessionFactory: async () => nativeSession as any })
    const ref = await driver.createSession({ agentConfig: nativeAgent, systemSessionId: 'relay-turn', workspace: root })
    const turn = driver.submit(ref, { query: 'go', relayContext: { organizationId: 'org-a', roomId: 'room-a', fromAgentId: 'agent-a', messageId: 'msg-1', chainId: 'msg-1', hop: 2, requesterUserId: 7 } })
    await turn.result
    expect(contextDuringTurn).toMatchObject({ roomId: 'room-a', fromAgentId: 'agent-a', hop: 2, requesterUserId: 7 })
    expect(seenDuringTurn).toBe(true)
    expect((driver as any).sessions.get(ref.id)?.relayContext).toBeUndefined()
    await driver.closeSession(ref)
  })

  it('manage_followup dispatches through the live room capability', async () => {
    const agent = { id: 'followup-agent', name: 'Followup', harnessKind: 'pi', harnessConfig: { kind: 'pi', permissionMode: 'default' }, capabilities: [], createdBy: 'alice', createdAt: '', llmProvider: 'mock', llmModel: 'mock' } as AgentConfig
    const binding = { relayContext: { organizationId: 'org', roomId: 'room', fromAgentId: 'agent', requesterUserId: 7, messageId: 'source', chainId: 'source', hop: 0 } } as any
    const calls: unknown[] = [], tools: any[] = []
    const extension = createPiRelayExtension(binding, { dispatch: async (context, input) => { calls.push({ context, input }); return { ok: true, messageId: 'source', jobQueued: false, summary: '{"id":"followup"}' } } })
    const factory = typeof extension === 'function' ? extension : extension.factory
    factory({ registerTool: (tool: any) => tools.push(tool) } as any)
    const tool = tools.find(tool => tool.name === 'manage_followup')
    await tool.execute('call', { action: 'create', title: 'check', instructions: 'check latest', due_at: '2026-11-20T00:00:00Z' })
    expect(calls[0]).toMatchObject({ context: { roomId: 'room', requesterUserId: 7 }, input: { followupAction: { action: 'create', title: 'check' } } })
    const approvals = new ImmediateApprovalService('rejected')
    const gate = await approvalHandler(agent, approvals)
    expect(await gate({ toolName: 'manage_followup', input: { action: 'create' } })).toBeUndefined()
    expect(approvals.requests).toHaveLength(0)
    const explore = await approvalHandler({ ...agent, harnessConfig: { ...agent.harnessConfig, permissionMode: 'explore' } }, approvals)
    expect(await explore({ toolName: 'manage_followup', input: { action: 'create' } })).toMatchObject({ block: true })
  })

  it('send_to_agent reads the live binding context and self-heals routing errors', async () => {
    const context: RelayTurnContext = { organizationId: 'org-a', roomId: 'room-a', fromAgentId: 'agent-a', messageId: 'msg-1', chainId: 'msg-1', hop: 0, requesterUserId: 7 }
    const binding = { relayContext: context, relaySeen: true } as any
    const calls: Array<{ context: unknown; input: unknown }> = []
    const dispatcher: RelayDispatcher = {
      dispatch: async (turnContext, input) => {
        calls.push({ context: turnContext, input })
        if (input.toAgentRef === 'Ghost') return { ok: false, error: '智能体「Ghost」不是本群的活跃成员。', roster: ['Aero', 'Bolt'] }
        return { ok: true, messageId: 'relay-msg-1', jobQueued: true }
      },
    }
    let registered: any
    const extension = createPiRelayExtension(binding, dispatcher)
    const factory = typeof extension === 'function' ? extension : extension.factory
    factory({ registerTool: (tool: any) => { registered = tool } } as any)
    expect(registered.name).toBe('send_to_agent')

    const ok = await registered.execute('call-1', { to: 'Bolt', intent: 'request', content: '请接手核对。' }, undefined, undefined, {} as any)
    expect(calls[0]).toMatchObject({ context: { roomId: 'room-a' }, input: { toolCallId:'call-1', toAgentRef: 'Bolt', intent: 'request' } })
    expect(ok.content[0].text).toContain('已发送协作消息给 Bolt')

    await expect(registered.execute('call-2', { to: 'Ghost', intent: 'fyi', content: '知会' }, undefined, undefined, {} as any))
      .rejects.toThrow(/当前可用智能体：Aero、Bolt/)
    // A later turn without context (relay disabled / non-room session) fails closed.
    binding.relayContext = undefined
    await expect(registered.execute('call-3', { to: 'Bolt', intent: 'fyi', content: '知会' }, undefined, undefined, {} as any))
      .rejects.toThrow(/没有群内智能体协作上下文/)
  })

  it.each(['length', 'stop'])('preserves final assistant text and handles stopReason=%s', async stopReason => {
    const root = mkdtempSync(join(tmpdir(), 'synbeat-pi-final-')); temporaryDirectories.push(root)
    let subscriber: ((event: any) => void) | undefined
    const driver = new PiAdapter({ nativeSessionFactory: async () => ({
      isStreaming: false,
      subscribe(callback: (event: any) => void) { subscriber = callback; return () => {} },
      async prompt() {
        subscriber?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '开场白' } })
        subscriber?.({ type: 'agent_end', messages: [
          { role: 'assistant', content: [{ type: 'text', text: '开场白' }], stopReason: 'toolUse' },
          { role: 'assistant', content: stopReason === 'length' ? [{ type: 'thinking', thinking: 'unfinished' }] : [{ type: 'text', text: '最终结果' }], stopReason },
        ] })
      }, async abort() {}, async steer() {}, async followUp() {}, dispose() {}, agent: { state: { messages: [] } },
    } as any) })
    const ref = await driver.createSession({ agentConfig: nativeAgent, workspace: root })
    const turn = driver.submit(ref, { query: 'test' }), events = await collectRuntimeEvents(turn)
    const terminal = terminalRuntimeEvents(events)
    expect(terminal).toHaveLength(1)
    if (stopReason === 'length') {
      expect(terminal[0]).toMatchObject({ type: 'run.failed', message: expect.stringContaining('output_truncated:') })
      expect((await turn.result).error).toContain('output_truncated:')
    } else expect(terminal[0]).toMatchObject({ type: 'run.completed', finalText: '最终结果' })
    await driver.closeSession(ref)
  })

  it('names the beta pool budget when output stops at its limit, without telling the requester to raise it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synbeat-pi-pool-limit-')); temporaryDirectories.push(root)
    let subscriber: ((event: any) => void) | undefined
    const driver = new PiAdapter({ nativeSessionFactory: async () => ({
      isStreaming: false,
      subscribe(callback: (event: any) => void) { subscriber = callback; return () => {} },
      async prompt() {
        subscriber?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '写到一半' } })
        subscriber?.({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: '写到一半' }], stopReason: 'length' }] })
      }, async abort() {}, async steer() {}, async followUp() {}, dispose() {}, agent: { state: { messages: [] } },
    } as any) })
    const ref = await driver.createSession({ agentConfig: { ...nativeAgent, harnessConfig: { ...nativeAgent.harnessConfig, outputTokenCap: 8192 } }, workspace: root })
    const turn = driver.submit(ref, { query: 'test' }), events = await collectRuntimeEvents(turn)
    const message = 'output_truncated: 模型输出达到内测模型单次输出上限（8192 tokens），结果不完整。该上限由组织管理员设置，请缩小单次任务范围后继续。'
    expect(terminalRuntimeEvents(events)).toEqual([expect.objectContaining({ type: 'run.failed', message })])
    expect(await turn.result).toMatchObject({ error: message })
    await driver.closeSession(ref)
  })

  it.each(['stop','length','error'])('uses the final response after compaction recovery, not the earlier truncation (%s)',async finalReason=>{
    const root=mkdtempSync(join(tmpdir(),'synbeat-pi-compact-recovery-'));temporaryDirectories.push(root)
    let subscriber:((event:any)=>void)|undefined
    const driver=new PiAdapter({nativeSessionFactory:async()=>({
      isStreaming:false,subscribe(callback:(event:any)=>void){subscriber=callback;return()=>{}},
      async prompt(){
        subscriber?.({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'initial partial'}})
        subscriber?.({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text:'initial partial'}],stopReason:'length'}]})
        subscriber?.({type:'compaction_start',reason:'overflow'})
        subscriber?.({type:'compaction_end',reason:'overflow',result:{summary:'context summary',firstKeptEntryId:'entry',tokensBefore:61565,estimatedTokensAfter:32090},aborted:false,willRetry:true})
        subscriber?.({type:'message_start',message:{role:'assistant',content:[],stopReason:'stop'}})
        subscriber?.({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'complete final answer'}})
        subscriber?.({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text:'complete final answer'}],stopReason:finalReason,...(finalReason==='error'?{errorMessage:'final provider error'}:{})}]})
      },async abort(){},async steer(){},async followUp(){},dispose(){},agent:{state:{messages:[]}},messages:[],
    } as any)})
    const ref=await driver.createSession({agentConfig:nativeAgent,workspace:root}),turn=driver.submit(ref,{query:'recover after compression'}),events=await collectRuntimeEvents(turn)
    const terminal=terminalRuntimeEvents(events);expect(terminal).toHaveLength(1)
    if(finalReason==='stop'){
      expect((await turn.result).error).toBeUndefined()
      expect(terminal[0]).toMatchObject({type:'run.completed',finalText:'complete final answer'})
    }else if(finalReason==='length')expect(terminal[0]).toMatchObject({type:'run.failed',message:expect.stringContaining('output_truncated:')})
    else expect(terminal[0]).toMatchObject({type:'run.failed',message:'final provider error'})
    await driver.closeSession(ref)
  })

  it('does not clear truncation when compaction fails without a later completed response',async()=>{
    const root=mkdtempSync(join(tmpdir(),'synbeat-pi-compact-failed-'));temporaryDirectories.push(root)
    let subscriber:((event:any)=>void)|undefined
    const driver=new PiAdapter({nativeSessionFactory:async()=>({
      isStreaming:false,subscribe(callback:(event:any)=>void){subscriber=callback;return()=>{}},
      async prompt(){
        subscriber?.({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text:'partial'}],stopReason:'length'}]})
        subscriber?.({type:'compaction_start',reason:'overflow'})
        subscriber?.({type:'compaction_end',reason:'overflow',aborted:false,errorMessage:'summary unavailable',willRetry:false})
      },async abort(){},async steer(){},async followUp(){},dispose(){},agent:{state:{messages:[]}},messages:[],
    } as any)})
    const ref=await driver.createSession({agentConfig:nativeAgent,workspace:root}),turn=driver.submit(ref,{query:'test'}),events=await collectRuntimeEvents(turn)
    expect(terminalRuntimeEvents(events)).toEqual([expect.objectContaining({type:'run.failed',message:expect.stringContaining('output_truncated:')})])
    await driver.closeSession(ref)
  })
  it('takes terminal status from the last assistant instead of a trailing tool result',()=>{
    const events=new PiEventMapper().convert({type:'agent_end',messages:[{role:'assistant',content:[],stopReason:'length'},{role:'toolResult',content:[],isError:false}]} as any)
    expect(events).toEqual([{type:'done',stopReason:'length'}])
  })

  it('emits one completed terminal event for a successful native turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synbeat-pi-driver-complete-'))
    temporaryDirectories.push(root)
    let subscriber: ((event: any) => void) | undefined
    const driver = new PiAdapter({ nativeSessionFactory: async () => ({
      isStreaming: false,
      subscribe(callback: (event: any) => void) { subscriber = callback; return () => { subscriber = undefined } },
      async prompt() {
        subscriber?.({ type: 'compaction_start', reason: 'threshold' })
        subscriber?.({ type: 'compaction_end', reason: 'threshold', result: { summary: 'Earlier work summary', firstKeptEntryId: 'entry-1', tokensBefore: 60000, estimatedTokensAfter: 18000 }, aborted: false, willRetry: false })
        subscriber?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done', partial: { content: [{ type: 'text', text: 'done' }] } } })
        subscriber?.({ type: 'agent_end', messages: [{ stopReason: 'stop' }] })
      },
      async abort() {}, async steer() {}, async followUp() {}, dispose() {}, agent: { state: { messages: [] } },
      messages: [{ role: 'user', content: 'retained context', timestamp: 1 }],
    } as any) })
    const ref = await driver.createSession({ agentConfig: nativeAgent, workspace: root })
    const turn = driver.submit(ref, { query: 'complete', captureContext: true })
    const events = await collectRuntimeEvents(turn)
    expect(events.map((event) => event.type)).toEqual(['run.started', 'runtime.timing', 'context_compaction.started', 'context_compaction.completed', 'runtime.timing', 'text_delta', 'run.completed'])
    expect(events.find((event) => event.type === 'context_compaction.completed')).toMatchObject({
      summary: 'Earlier work summary', tokensBefore: 60000, estimatedTokensAfter: 18000,
      checkpoint: { harness: 'pi', version: 1, data: { messages: [{ role: 'user', content: 'retained context', timestamp: 1 }] } },
    })
    expect(terminalRuntimeEvents(events)).toHaveLength(1)
    expect((await turn.result).contextCheckpoint).toMatchObject({ harness: 'pi', version: 1, summary: 'Earlier work summary', data: { messages: [{ role: 'user', content: 'retained context', timestamp: 1 }] } })
    await driver.closeSession(ref)
  })
})

describe('managed Pi model protocol', () => {
  it.each(['openai', 'deepseek', 'dashscope', 'ollama', 'vllm', 'custom'])('pins chat completions for %s even when Pi has a built-in provider', async provider => {
    const paths: string[] = []
    const server = createServer(async (request, response) => {
      paths.push(request.url || '')
      let text = ''; for await (const chunk of request) text += chunk
      const body = JSON.parse(text)
      expect(body.model).toBe('managed-fixture')
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'Managed answer.' }, finish_reason: 'stop' }] }
      response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const root = mkdtempSync(join(tmpdir(), 'synbeat-pi-protocol-')); temporaryDirectories.push(root)
    const driver = new PiAdapter()
    const ref = await driver.createSession({ systemSessionId: 'protocol', workspace: root, agentConfig: {
      id: 'protocol', name: 'Protocol', harnessKind: 'pi', llmProvider: provider, llmModel: 'managed-fixture', capabilities: [], createdBy: 'test', createdAt: '',
      harnessConfig: { kind: 'pi', subagentsEnabled: false, permissionMode: 'explore', apiKey: 'fixture-only', baseUrl: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/v1` },
    } })
    try {
      const turn = driver.submit(ref, { query: 'Reply briefly.' })
      const events = collectRuntimeEvents(turn)
      expect((await turn.result).error).toBeUndefined()
      await events
      expect(paths).toEqual(['/v1/chat/completions'])
    } finally {
      await driver.closeSession(ref)
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    }
  }, 10_000)
})

describe('Pi initialization lifecycle', () => {
  const agent: AgentConfig = { id: 'warm-agent', name: 'Warm', harnessKind: 'pi', llmProvider: 'test', llmModel: 'model', harnessConfig: { kind: 'pi' }, capabilities: [], createdBy: 'test', createdAt: '' }
  const native = () => ({ subscribe: () => () => {}, prompt: async () => {}, dispose: vi.fn(), agent: { state: { messages: [] } } })
  it('shares an in-flight native build with a foreground turn', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const session = native()
    const factory = vi.fn(async () => { await gate; return session as any })
    const driver = new PiAdapter({ nativeSessionFactory: factory })
    const ref = await driver.createSession({ agentConfig: agent, workspace: '/tmp/warm-lifecycle', systemSessionId: 'warm' })
    const warming = driver.prewarm(ref, { systemPrompt: 'same', history: [] })
    const run = driver.submit(ref, { query: 'hello', systemPrompt: 'same', history: [] })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(factory).toHaveBeenCalledTimes(1)
    release()
    await warming
    expect((await run.result).error).toBeUndefined()
    expect(factory).toHaveBeenCalledTimes(1)
    await driver.closeSession(ref)
    expect(session.dispose).toHaveBeenCalledTimes(1)
  })
  it('waits for preparation before close and disposes its native instance', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const session = native()
    const driver = new PiAdapter({ nativeSessionFactory: async () => { await gate; return session as any } })
    const ref = await driver.createSession({ agentConfig: agent, workspace: '/tmp/warm-lifecycle', systemSessionId: 'close-warm' })
    const warming = driver.prewarm(ref, {})
    const closing = driver.closeSession(ref)
    expect(session.dispose).not.toHaveBeenCalled()
    release()
    await Promise.all([warming, closing])
    expect(session.dispose).toHaveBeenCalledTimes(1)
    expect(() => driver.submit(ref, { query: 'closed' })).toThrow()
  })
  it('retries a failed warmup on a real submit', async () => {
    const session = native()
    const factory = vi.fn().mockRejectedValueOnce(new Error('warmup failed')).mockResolvedValue(session)
    const driver = new PiAdapter({ nativeSessionFactory: factory })
    const ref = await driver.createSession({ agentConfig: agent, workspace: '/tmp/warm-lifecycle', systemSessionId: 'retry-warm' })
    await expect(driver.prewarm(ref, {})).rejects.toThrow('warmup failed')
    expect((await driver.submit(ref, { query: 'retry' }).result).error).toBeUndefined()
    await driver.closeSession(ref)
  })
})

it('streams Anthropic text and completes a tool round trip through the real Pi SDK', async () => {
  const requests: Array<{path:string;body:any;key:unknown}> = []
  const root = mkdtempSync(join(tmpdir(), 'synbeat-pi-anthropic-')); temporaryDirectories.push(root)
  writeFileSync(join(root, 'note.txt'), 'anthropic tool fixture')
  const server = createServer(async (request, response) => {
    let text = ''; for await (const chunk of request) text += chunk
    const body = JSON.parse(text)
    requests.push({path:request.url || '',body,key:request.headers['x-api-key']})
    response.writeHead(200, {'Content-Type':'text/event-stream'})
    const send = (type:string, value:Record<string,unknown>) => response.write(`event: ${type}\ndata: ${JSON.stringify({type,...value})}\n\n`)
    const first = requests.length === 1
    send('message_start',{message:{id:`msg-${requests.length}`,type:'message',role:'assistant',model:'managed-fixture',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}})
    send('content_block_start',{index:0,content_block:first?{type:'tool_use',id:'tool_1',name:'read',input:{}}:{type:'text',text:''}})
    send('content_block_delta',{index:0,delta:first?{type:'input_json_delta',partial_json:JSON.stringify({path:join(root,'note.txt')})}:{type:'text_delta',text:'Anthropic final answer.'}})
    send('content_block_stop',{index:0})
    send('message_delta',{delta:{stop_reason:first?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:5}})
    send('message_stop',{})
    response.end()
  })
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve))
  const driver = new PiAdapter()
  const ref = await driver.createSession({systemSessionId:'anthropic-protocol',workspace:root,agentConfig:{id:'anthropic',name:'Anthropic',harnessKind:'pi',llmProvider:'anthropic',llmModel:'managed-fixture',capabilities:[],createdBy:'test',createdAt:'',harnessConfig:{kind:'pi',subagentsEnabled:false,permissionMode:'explore',apiKey:'fixture-only',baseUrl:`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`}}})
  try {
    const turn = driver.submit(ref,{query:'Read note.txt and answer.'})
    const events = collectRuntimeEvents(turn)
    expect((await turn.result).error).toBeUndefined()
    const collected = await events
    expect(requests).toHaveLength(2)
    expect(requests.every(request=>request.path==='/v1/messages'&&request.key==='fixture-only')).toBe(true)
    expect(JSON.stringify(requests[1].body.messages)).toContain('tool_result')
    expect(JSON.stringify(requests[1].body.messages)).toContain('anthropic tool fixture')
    expect(collected.some(event=>event.type==='tool_call')).toBe(true)
    expect(collected.find(event=>event.type==='run.completed')).toMatchObject({finalText:'Anthropic final answer.'})
  } finally {await driver.closeSession(ref);server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
},15_000)

it('recovers an interrupted Anthropic response without retaining its error or replaying completed tools', async () => {
  const requests: Array<{path:string;body:any;key:unknown}> = []
  const root = mkdtempSync(join(tmpdir(), 'synbeat-pi-anthropic-')); temporaryDirectories.push(root)
  writeFileSync(join(root, 'note.txt'), 'anthropic tool fixture')
  const server = createServer(async (request, response) => {
    let text = ''; for await (const chunk of request) text += chunk
    const body = JSON.parse(text)
    requests.push({path:request.url || '',body,key:request.headers['x-api-key']})
    response.writeHead(200, {'Content-Type':'text/event-stream'})
    const send = (type:string, value:Record<string,unknown>) => response.write(`event: ${type}\ndata: ${JSON.stringify({type,...value})}\n\n`)
    const first = requests.length === 1,broken=requests.length===2
    send('message_start',{message:{id:`msg-${requests.length}`,type:'message',role:'assistant',model:'managed-fixture',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}})
    if(broken){
      send('content_block_start',{index:0,content_block:{type:'thinking',thinking:''}})
      send('content_block_delta',{index:0,delta:{type:'thinking_delta',thinking:'Interrupted thought must not become speech.'}})
      send('content_block_stop',{index:0})
    }
    const index=broken?1:0
    send('content_block_start',{index,content_block:first?{type:'tool_use',id:'tool_1',name:'read',input:{}}:{type:'text',text:''}})
    send('content_block_delta',{index,delta:first?{type:'input_json_delta',partial_json:JSON.stringify({path:join(root,'note.txt')})}:{type:'text_delta',text:broken?'incomplete prefix':'Anthropic final answer.'}})
    send('content_block_stop',{index})
    if(broken){response.end();return}
    send('message_delta',{delta:{stop_reason:first?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:5}})
    send('message_stop',{})
    response.end()
  })
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve))
  const driver = new PiAdapter()
  const ref = await driver.createSession({systemSessionId:'anthropic-protocol',workspace:root,agentConfig:{id:'anthropic',name:'Anthropic',harnessKind:'pi',llmProvider:'anthropic',llmModel:'managed-fixture',capabilities:[],createdBy:'test',createdAt:'',harnessConfig:{kind:'pi',subagentsEnabled:false,permissionMode:'explore',apiKey:'fixture-only',baseUrl:`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`}}})
  try {
    const turn = driver.submit(ref,{query:'Read note.txt and answer.'})
    const events = collectRuntimeEvents(turn)
    expect((await turn.result).error).toBeUndefined()
    const collected = await events
    expect(requests).toHaveLength(3)
    expect((await turn.result).outputText).toBe('Anthropic final answer.')
    expect(collected.filter(event=>event.type==='tool_call')).toHaveLength(1)
    expect(collected.find(event=>event.type==='model_retry'&&event.state==='retrying')).toMatchObject({discardTextChars:17,discardReasoningChars:'Interrupted thought must not become speech.'.length})
    expect(JSON.stringify(requests[2].body.messages)).not.toContain('Interrupted thought must not become speech.')
    expect(JSON.stringify(requests[2].body.messages)).not.toContain('incomplete prefix')
    expect(collected.some(event=>event.type==='run.failed')).toBe(false)
    expect(requests.every(request=>request.path==='/v1/messages'&&request.key==='fixture-only')).toBe(true)
    expect(JSON.stringify(requests[1].body.messages)).toContain('tool_result')
    expect(JSON.stringify(requests[1].body.messages)).toContain('anthropic tool fixture')
    expect(collected.some(event=>event.type==='tool_call')).toBe(true)
    expect(collected.find(event=>event.type==='run.completed')).toMatchObject({finalText:'Anthropic final answer.'})
  } finally {await driver.closeSession(ref);server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
},15_000)

it('never replays unsigned persisted Anthropic thinking as spoken assistant text after a fresh session',async()=>{
 const root=mkdtempSync(join(tmpdir(),'synbeat-thinking-replay-'));temporaryDirectories.push(root)
 const requests:any[]=[]
 const server=createServer(async(request,response)=>{
  const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body)
  response.writeHead(200,{'Content-Type':'text/event-stream'})
  const send=(type:string,data:Record<string,unknown>)=>response.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`)
  send('message_start',{message:{id:'thinking-fixture',type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,usage:{input_tokens:10,output_tokens:0}}})
  send('content_block_start',{index:0,content_block:{type:'thinking',thinking:''}})
  send('content_block_delta',{index:0,delta:{type:'thinking_delta',thinking:'Fresh fixture thinking.'}})
  send('content_block_delta',{index:0,delta:{type:'signature_delta',signature:'fixture-signature'}})
  send('content_block_stop',{index:0})
  send('content_block_start',{index:1,content_block:{type:'text',text:''}})
  send('content_block_delta',{index:1,delta:{type:'text_delta',text:'Only the final answer.'}})
  send('content_block_stop',{index:1})
  send('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:10}});send('message_stop',{});response.end()
 })
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
 const driver=new PiAdapter()
 const ref=await driver.createSession({systemSessionId:'thinking-replay',workspace:root,agentConfig:{id:'fixture',name:'fixture',createdBy:'test',createdAt:'',harnessKind:'pi',llmProvider:'anthropic',llmModel:'glm-5.3-flash',capabilities:[],harnessConfig:{kind:'pi',permissionMode:'explore',subagentsEnabled:false,apiKey:'fixture-only',baseUrl:`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`}}})
 try{
  const turn=driver.submit(ref,{query:'Continue.',history:[{role:'user',content:'Previous question.'},{role:'assistant',content:[{type:'reasoning',text:'Synthetic past thought must never become speech.'}]},{role:'assistant',content:'Previous answer.'}] as any})
  const events=await collectRuntimeEvents(turn)
  expect((await turn.result).outputText).toBe('Only the final answer.')
  expect(events.some(event=>event.type==='reasoning_delta'&&event.delta==='Fresh fixture thinking.')).toBe(true)
  expect(events.filter(event=>event.type==='text_delta').map(event=>event.delta).join('')).toBe('Only the final answer.')
  expect(JSON.stringify(requests[0].messages)).toContain('Previous answer.')
  expect(JSON.stringify(requests[0].messages)).not.toContain('Synthetic past thought must never become speech.')
 }finally{await driver.closeSession(ref);await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

it.each(['low', 'high', 'max', undefined])('sends GLM-5.3 effort %s through a managed Pi proxy', async effort => {
  const requests: any[] = []
  const root = mkdtempSync(join(tmpdir(), 'synbeat-glm-'))
  temporaryDirectories.push(root)
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    requests.push(JSON.parse(text))
    response.writeHead(200, {'Content-Type':'text/event-stream'})
    const data = {id:'fixture',object:'chat.completion.chunk',created:1,model:'glm-5.3',choices:[{index:0,delta:{role:'assistant',content:'Done.'},finish_reason:'stop'}]}
    response.end('data: '+JSON.stringify(data)+'\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const driver=new PiAdapter()
  try {
    const ref=await driver.createSession({systemSessionId:'glm',workspace:root,agentConfig:{
      id:'glm',name:'glm',harnessKind:'pi',llmProvider:'openai',llmModel:'glm-5.3',capabilities:[],createdBy:'test',createdAt:'',
      harnessConfig:{kind:'pi',piCatalogProvider:'zai-coding-cn',reasoningEffort:effort,apiKey:'fixture',subagentsEnabled:false,
        outputTokenCap:8192,baseUrl:'http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port+'/v1'},
    }})
    try {
      const turn=driver.submit(ref,{query:'Reply briefly.'})
      const events=collectRuntimeEvents(turn)
      expect((await turn.result).error).toBeUndefined()
      await events
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({model:'glm-5.3',max_tokens:8192})
      if (effort) expect(requests[0]).toMatchObject({thinking:{type:'enabled'},reasoning_effort:effort})
      else {
        expect(requests[0]).not.toHaveProperty('reasoning_effort')
        expect(requests[0]).not.toHaveProperty('thinking')
      }
    } finally { await driver.closeSession(ref) }
  } finally {server.closeAllConnections();server.close()}
},30000)

it('keeps GLM effort levels separate from provider-specific wire settings', () => {
  const agent: AgentConfig = {
    id:'glm',name:'glm',harnessKind:'pi',capabilities:[],createdBy:'test',createdAt:'',
    llmModel:'glm-5.3',llmProvider:'openai',harnessConfig:{kind:'pi',baseUrl:'https://other.example/v1'},
  }
  expect(toPiModel(agent).compat).toBeUndefined()
  expect(toPiModel(agent).thinkingLevelMap).toMatchObject({off:null,medium:null,low:'low',high:'high',max:'max'})
  const direct = toPiModel({...agent,harnessConfig:{kind:'pi',baseUrl:'https://open.bigmodel.cn/api/paas/v4'}})
  expect(direct.compat).toMatchObject({supportsReasoningEffort:true,thinkingFormat:'zai'})
  expect(toPiModel({...agent,llmProvider:'anthropic'}).compat).toBeUndefined()
})
