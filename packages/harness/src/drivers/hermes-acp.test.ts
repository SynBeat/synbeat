import { describe, expect, it } from 'vitest'
import type { AgentConfig, RuntimeStreamEvent } from '@synbeat/types'
import { InMemoryApprovalService } from '../approval-service.js'
import { collectRuntimeEvents, featureMatrixShape, unsupportedFeatureClaims } from '../conformance/runtime-driver-conformance.js'
import { createBuiltinRuntimeRegistry } from '../registry.js'
import { HermesAcpDriver, hermesLaunchOptions, hermesWorkerKey, hermesConfiguration } from './hermes-acp.js'
import type { AcpClient, AcpClientFactoryOptions } from './acp-client.js'
import {spawnSync} from 'node:child_process'
import {HERMES_ACP_EVENTS,HERMES_POLICY_PLUGIN,HERMES_BOOTSTRAP} from './hermes-policy.js'

it('uses the pinned Hermes dispatch context for stable MCP IDs and advertises the tool',()=>{
  const python=spawnSync('python',['--version'],{windowsHide:true})
  if(python.error)throw python.error
  const source=HERMES_POLICY_PLUGIN.replace('__SYNBEAT_MCP_SCHEMA__',JSON.stringify('{}'))
    .replace('__SYNBEAT_ROOM_SCHEMAS__',JSON.stringify('[]')).replace('__SYNBEAT_FOLLOWUP_SCHEMA__',JSON.stringify('{}')).replace('__SYNBEAT_MEMORY_SCHEMA__',JSON.stringify('{}'))
  const result=spawnSync('python',['-c',`
import sys,json,types,os,contextvars
os.environ['SYNBEAT_NATIVE_MCP']='1'
os.environ['SYNBEAT_EXECUTOR_MODEL_CAPABILITY']='test-only'
approval=types.ModuleType('tools.approval')
approval._approval_tool_call_id=contextvars.ContextVar('call',default='')
approval._approval_turn_id=contextvars.ContextVar('turn',default='')
sys.modules['tools']=types.ModuleType('tools');sys.modules['tools.approval']=approval
requests=[]
class Client:
    def __init__(self,**kwargs): pass
    def __enter__(self): return self
    def __exit__(self,*args): pass
    def post(self,url,**kwargs):
        requests.append(kwargs['json'])
        return types.SimpleNamespace(raise_for_status=lambda:None,text='result')
sys.modules['httpx']=types.SimpleNamespace(Client=Client)
registered={}
ctx=types.SimpleNamespace(register_hook=lambda *a:None,register_tool=lambda **kw:registered.update({kw['name']:kw}))
namespace={};exec(sys.stdin.read(),namespace);namespace['register'](ctx)
handler=registered['synbeat_mcp']['handler']
try:
    handler({'action':'servers'},session_id='session')
    raise AssertionError('missing ID was accepted')
except ValueError: pass
assert not requests
approval._approval_tool_call_id.set('original-call');approval._approval_turn_id.set('turn')
handler({'action':'servers'},session_id='session');handler({'action':'servers'},session_id='session')
assert requests[0]['callId']==requests[1]['callId']
handler({'action':'servers'},session_id='different-session')
assert requests[0]['callId']!=requests[2]['callId']
assert requests[0]['input']=={'action':'servers','operation':'mcp'}
`],{input:source,encoding:'utf8',windowsHide:true})
  expect(result.status,result.stderr).toBe(0)
  expect(HERMES_BOOTSTRAP).toContain('["synbeat_mcp"] if socket_path')
})

const agent = (patch: Partial<AgentConfig> = {}): AgentConfig => ({
  id: 'hermes-member', name: 'Researcher', harnessKind: 'hermes', llmProvider: 'openai-compatible', llmModel: 'test-model',
  harnessConfig: { kind: 'hermes', organizationId: 'org', apiKey: 'tenant-key', baseUrl: 'https://model.example/v1', permissionMode: 'default' },
  capabilities: [], createdBy: 'alice', createdAt: new Date(0).toISOString(), ...patch,
})
const workspace = '/tmp/synbeat-hermes-unit'
class FakeClient implements AcpClient {
  readonly resumed: string[] = []
  disposed = false
  cancelCalls = 0
  promptImpl: AcpClient['prompt'] = async () => ({ stopReason: 'end_turn' })
  newSession = async () => ({ sessionId: 'native-hermes' })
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
  const driver = new HermesAcpDriver(async (value) => { options = value; return client }, approvals)
  return { client, driver, options: () => options }
}

describe('Hermes ACP', () => {
  it('projects shared model capacity into native context and output configuration',()=>{
    const config=agent({llmModel:'glm-5.3-flash'})
    expect(hermesConfiguration(config,workspace).model).toMatchObject({context_length:1048576,max_tokens:131072})
    const changed={...config,harnessConfig:{...config.harnessConfig,modelMetadata:{contextWindow:262144,maxOutputTokens:32768}}}
    expect(hermesConfiguration(changed,workspace).model).toMatchObject({context_length:262144,max_tokens:32768})
    expect(hermesWorkerKey(changed)).not.toBe(hermesWorkerKey(config))
    // The Hub's beta-pool budget bounds the declared capacity and rotates the worker profile.
    const capped={...config,harnessConfig:{...config.harnessConfig,outputTokenCap:8192}}
    expect(hermesConfiguration(capped,workspace).model).toMatchObject({context_length:1048576,max_tokens:8192})
    expect(hermesWorkerKey(capped)).not.toBe(hermesWorkerKey(config))
    // The worker is told how to name the pool budget behind Hermes's fixed truncation sentence.
    expect(hermesLaunchOptions(agent(),workspace).env.SYNBEAT_OUTPUT_TRUNCATED_MESSAGE).toBeUndefined()
    expect(hermesLaunchOptions(capped,workspace).env.SYNBEAT_OUTPUT_TRUNCATED_MESSAGE).toBe('output_truncated: 模型输出达到内测模型单次输出上限（8192 tokens），结果不完整。该上限由组织管理员设置，请缩小单次任务范围后继续。')
  })
  it('maps streamed tools and results into existing chat events and certifies the registry matrix', async () => {
    const { driver, client, options } = setup()
    const ref = await driver.createSession({ agentConfig: agent(), workspace })
    client.promptImpl = async () => {
      for (const update of [
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
        { sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'Read file', kind: 'read', status: 'in_progress', rawInput: { filePath: '/workspace/a.txt' } },
        { sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'contents' } }] },
        { sessionUpdate:'tool_call', toolCallId:'bad', name:'synbeat_bash', status:'in_progress', rawInput:{} },
        { sessionUpdate:'tool_call_update', toolCallId:'bad', status:'completed', rawOutput:{synbeat_tool_error:true,error:'Invalid timeout'} },
        { sessionUpdate:'agent_message_chunk', content:{type:'text',text:'final '} },
        { sessionUpdate:'agent_message_chunk', content:{type:'text',text:'reply'} },
      ]) await options().onUpdate({ sessionId: ref.id, update } as Parameters<AcpClientFactoryOptions['onUpdate']>[0])
      return { stopReason: 'end_turn' }
    }
    const events = await collectRuntimeEvents(driver.submit(ref, { query: 'read' }))
    expect(events.at(-1)).toMatchObject({type:'run.completed',finalText:'final reply'})
    expect(events).toContainEqual(expect.objectContaining({type:'tool_result',toolCallId:'bad',isError:true}))
    expect(events[0].type).toBe('run.started')
    expect(events.at(-1)?.type).toBe('run.completed')
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'hermes', type: 'text_delta', delta: 'answer' }),
      expect.objectContaining({ type: 'tool_call', toolCallId: 'read-1' }),
      expect.objectContaining({ type: 'tool_result', content: 'contents', isError: false }),
    ]))
    const registration = createBuiltinRuntimeRegistry().get('hermes')!
    expect(featureMatrixShape(driver.features)).toEqual(featureMatrixShape(registration.features))
    expect(unsupportedFeatureClaims(driver, driver.features, { approval: () => true, subagents: () => true })).toEqual([])
    await driver.closeSession(ref)
  })

  it('advertises delegation only for private parents and completes joined child events', async () => {
    const { driver, client, options } = setup()
    const config = agent(); config.harnessConfig.subagentsEnabled = true
    expect(hermesLaunchOptions(config, workspace).env.SYNBEAT_SUBAGENTS_ENABLED).toBe('1')
    expect(hermesLaunchOptions(agent(), workspace).env.SYNBEAT_SUBAGENTS_ENABLED).toBe('0')
    const ref = await driver.createSession({ agentConfig: config, workspace })
    client.promptImpl = async () => {
      await options().onUpdate({ sessionId: ref.id, update: { sessionUpdate: 'tool_call', toolCallId: 'child', title: 'delegate_task', status: 'in_progress', rawInput: { goal: 'Write report' } } })
      await options().onUpdate({ sessionId: ref.id, update: { sessionUpdate: 'tool_call_update', toolCallId: 'child', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'report saved' } }] } })
      return { stopReason: 'end_turn' }
    }
    const events = await collectRuntimeEvents(driver.submit(ref, { query: 'delegate' }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'subagent_started', mode: 'foreground', task: 'Write report' }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'subagent_completed', output: 'report saved' }))
    await driver.closeSession(ref)
  })
  it('keeps organization, credentials, endpoint, permission and MCP changes out of an old native session', async () => {
    const original = agent()
    const key = hermesWorkerKey(original)
    for (const harnessConfig of [
      { ...original.harnessConfig, organizationId: 'other-org' }, { ...original.harnessConfig, apiKey: 'other-key' },
      { ...original.harnessConfig, baseUrl: 'https://other.example/v1' }, { ...original.harnessConfig, permissionMode: 'bypass' },
    ]) expect(hermesWorkerKey(agent({ harnessConfig }))).not.toBe(key)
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

  it('requires approval for terminal commands whose description mentions writing in accept_edits mode', async () => {
    const approvals = new InMemoryApprovalService()
    let requested = 0
    approvals.waitForDecision = async () => { requested++; return 'rejected' }
    const { driver, options } = setup(approvals)
    const ref = await driver.createSession({ agentConfig: agent({ harnessConfig: { ...agent().harnessConfig, permissionMode: 'accept_edits' } }), workspace })
    const response = await options().onPermission({ sessionId: ref.id,
      toolCall: { toolCallId: 'shell-1', title: 'terminal: write_file through shell', kind: 'execute', rawInput: { command: 'echo write_file' } },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
    })
    expect(response.outcome).toEqual({ outcome: 'selected', optionId: 'no' })
    expect(requested).toBe(1)
    await driver.closeSession(ref)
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

  it('rejects unverified projections and model controls before launching a process', async () => {
    const { driver } = setup()
    await expect(driver.createSession({ agentConfig: agent({ harnessConfig: { ...agent().harnessConfig, maxTokens: 99 } }), workspace })).rejects.toThrow('maxTokens')
    await expect(driver.createSession({ agentConfig: agent({ catalogMcps: [{ id: 'm', name: 'Server', version: '1', sha256: 'a'.repeat(64), transport: 'http', url: 'https://mcp.example' }] }), workspace })).rejects.toThrow('projection')
    expect(hermesConfiguration(agent({ llmProvider: 'anthropic' }), workspace).model.api_mode).toBe('anthropic_messages')
  })

  it('isolates homes, credentials and plugin discovery while pinning the selected model', () => {
    const options = hermesLaunchOptions(agent(), workspace)
    const config = hermesConfiguration(agent(), workspace)
    expect(config.model).toEqual({ default: 'test-model', provider: 'custom', base_url: 'https://model.example/v1', api_mode: 'chat_completions', context_length: 128000, max_tokens: 16384 })
    expect(config.security.tirith_enabled).toBe(false)
    expect(hermesLaunchOptions(agent(), '/different/workspace').env.HERMES_HOME).not.toBe(options.env.HERMES_HOME)
    expect(config.custom_providers[0].key_env).toBe('SYNBEAT_MODEL_TOKEN')
    expect(JSON.stringify(config)).not.toContain('tenant-key')
    expect(options.env.SYNBEAT_MODEL_TOKEN).toBe('tenant-key')
    expect(options.env.HERMES_HOME).toContain(hermesWorkerKey(agent()))
    expect(options.env.HERMES_ENABLE_PROJECT_PLUGINS).toBe('0')
    expect(options.env.OPENAI_API_KEY).toBeUndefined()
    expect(options.args).toContain('-I')
    expect(options.args.join(' ')).toContain('SynBeat policy plugin did not load')
    expect(() => hermesConfiguration(agent({ harnessConfig: { kind: 'hermes', baseUrl: 'https://user:password@model.example' } }), workspace)).toThrow('credential-free')
  })

  it('fails the turn on ACP refusal stopReason instead of reporting completion', async () => {
    const { driver, client, options } = setup()
    const ref = await driver.createSession({ agentConfig: agent(), workspace })
    client.promptImpl = async () => {
      await options().onUpdate({ sessionId: ref.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Request refused' } } })
      return { stopReason: 'refusal' }
    }
    const handle = driver.submit(ref, { query: 'test' })
    const events = await collectRuntimeEvents(handle)
    const outcome = await handle.result
    expect(events.at(-1)).toMatchObject({ type: 'run.failed', message: 'Request refused' })
    expect(outcome.error).toBe('Request refused')
    await driver.closeSession(ref)
  })

  it('fails the turn on ACP max_tokens stopReason by naming the budget instead of reporting completion', async () => {
    const { driver, client, options } = setup()
    const ref = await driver.createSession({ agentConfig: agent({ harnessConfig: { ...agent().harnessConfig, outputTokenCap: 8192 } }), workspace })
    client.promptImpl = async () => {
      await options().onUpdate({ sessionId: ref.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '报告的前半' } } })
      return { stopReason: 'max_tokens' }
    }
    const handle = driver.submit(ref, { query: 'test' })
    const events = await collectRuntimeEvents(handle)
    const outcome = await handle.result
    const message = 'output_truncated: 模型输出达到内测模型单次输出上限（8192 tokens），结果不完整。该上限由组织管理员设置，请缩小单次任务范围后继续。'
    expect(events.at(-1)).toMatchObject({ type: 'run.failed', message })
    // The partial answer stays available for review; it is never presented as a finished reply.
    expect(outcome).toMatchObject({ error: message, outputText: '报告的前半' })
    await driver.closeSession(ref)
  })

  it('keeps the personal-provider wording when no pool budget applies', async () => {
    const { driver, client } = setup()
    const ref = await driver.createSession({ agentConfig: agent(), workspace })
    client.promptImpl = async () => ({ stopReason: 'max_tokens' })
    const events = await collectRuntimeEvents(driver.submit(ref, { query: 'test' }))
    expect(events.at(-1)).toMatchObject({ type: 'run.failed', message: 'output_truncated: 模型输出达到 token 上限，结果不完整。请提高输出预算后重试。' })
    await driver.closeSession(ref)
  })

  it('propagates failed Hermes run_conversation turns out of ACP prompt as JSON-RPC errors', () => {
    const pyBin = process.platform === 'win32' ? 'python' : 'python3'
    const result = spawnSync(pyBin, ['-c', `
import asyncio, sys, types
acp_pkg = types.ModuleType('acp')
acp_exc = types.ModuleType('acp.exceptions')
class RequestError(Exception):
    def __init__(self, code, message, data=None):
        super().__init__(message); self.code = code; self.data = data
acp_exc.RequestError = RequestError
sys.modules['acp'] = acp_pkg
sys.modules['acp.exceptions'] = acp_exc

adapter_pkg = types.ModuleType('acp_adapter')
tools_mod = types.ModuleType('acp_adapter.tools')
tools_mod.build_tool_start = lambda cid, name, args, **kw: types.SimpleNamespace(title=name, raw_input=args)
events_mod = types.ModuleType('acp_adapter.events')
events_mod.make_step_cb = lambda *a, **kw: (lambda count, prev=None: prev)
server_mod = types.ModuleType('acp_adapter.server')
run_agent_mod = types.ModuleType('run_agent')

outcome_holder = {'value': {'completed': False, 'failed': True, 'error': 'HTTP 403 denied', 'final_response': 'HTTP 403 denied'}}
class AIAgent:
    def run_conversation(self, *args, **kwargs):
        return outcome_holder['value']
class HermesACPAgent:
    async def prompt(self, prompt, session_id, **kwargs):
        AIAgent().run_conversation(task_id=session_id)
        return types.SimpleNamespace(stop_reason='end_turn')

run_agent_mod.AIAgent = AIAgent
server_mod.HermesACPAgent = HermesACPAgent
sys.modules['acp_adapter'] = adapter_pkg
sys.modules['acp_adapter.tools'] = tools_mod
sys.modules['acp_adapter.events'] = events_mod
sys.modules['acp_adapter.server'] = server_mod
sys.modules['run_agent'] = run_agent_mod

exec(sys.stdin.read(), {})

async def verify():
    srv = server_mod.HermesACPAgent()
    try:
        await srv.prompt(prompt=[], session_id='s-403')
        raise AssertionError('expected RequestError for failed turn')
    except RequestError as err:
        assert err.code == -32603
        assert '403' in str(err)
    # Hermes folds an output-cap stop into a fixed sentence with stop_reason='end_turn'.
    outcome_holder['value'] = {'completed': False, 'partial': True, 'error': 'Response truncated due to output length limit', 'final_response': 'Response truncated due to output length limit'}
    try:
        await srv.prompt(prompt=[], session_id='s-length')
        raise AssertionError('expected RequestError for truncated turn')
    except RequestError as err:
        assert str(err) == 'output_truncated: beta pool message', str(err)
    __import__('os').environ.pop('SYNBEAT_OUTPUT_TRUNCATED_MESSAGE')
    try:
        await srv.prompt(prompt=[], session_id='s-length-personal')
        raise AssertionError('expected RequestError for truncated turn')
    except RequestError as err:
        # Without a pool budget the native explanation is kept verbatim.
        assert str(err) == 'Response truncated due to output length limit', str(err)
    outcome_holder['value'] = {'completed': True, 'final_response': 'ok'}
    resp = await srv.prompt(prompt=[], session_id='s-ok')
    assert resp.stop_reason == 'end_turn'

asyncio.run(verify())
`], { input: HERMES_ACP_EVENTS, encoding: 'utf8', windowsHide: true, env: { ...process.env, SYNBEAT_OUTPUT_TRUNCATED_MESSAGE: 'output_truncated: beta pool message' } })
    expect(result.status, result.stderr).toBe(0)
  })
})
