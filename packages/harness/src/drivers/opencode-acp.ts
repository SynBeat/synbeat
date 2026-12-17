import { openOpenCodeChildBridge } from './opencode-child-bridge.js'
import {modelCapacity} from '../model-capacity.js'
import { pathToFileURL } from 'node:url'
/** OpenCode 1.19.5 ACP integration. SynBeat owns credentials, policy and team coordination. */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import { join, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, writeFile, symlink,readFile } from 'node:fs/promises'
import type { AgentConfig, ApprovalService, RelayDispatcher } from '@synbeat/types'
import { getApprovalService } from '../approval-service.js'
import { AcpRuntimeDriver } from './acp-runtime.js'
import { createAcpClient, type AcpClientFactory, type AcpClientFactoryOptions } from './acp-client.js'
import { scrubParentEnvironment } from './process-environment.js'
import { ExecutableVersionCache } from './executable-version.js'

import { OPENCODE_FEATURES, OPENCODE_VERSION } from './opencode-features.js'
export { OPENCODE_FEATURES, OPENCODE_VERSION } from './opencode-features.js'
const execFileAsync = promisify(execFile)
const certifiedExecutables = new ExecutableVersionCache()
const require = createRequire(import.meta.url)
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const str = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const executable = (agent?: AgentConfig) => str(agent?.harnessConfig.opencodeBin) || process.env.SYNBEAT_OPENCODE_BIN || 'opencode'

export function opencodeWorkerKey(agent: AgentConfig): string {
  return hash([agent.harnessConfig.organizationId || agent.createdBy, agent.id, agent.llmProvider, agent.llmModel,
    agent.harnessConfig,modelCapacity(agent), agent.catalogMcps || []])
}

export function opencodePermissions(mode: unknown): Record<string, string> {
  return {
    '*': mode === 'bypass' ? 'allow' : mode === 'explore' || mode === 'dont_ask' ? 'deny' : 'ask',
    synbeat_mcp:'allow', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow', manage_followup: 'allow', send_to_agent: 'allow', manage_team: 'allow', manage_schedule: 'allow',
    ...(mode === 'accept_edits' ? { edit: 'allow', write: 'allow', patch: 'allow' } : {}),
    external_directory: 'deny',
    // Only SynBeat-managed private delegation may create child agents.
    task: 'deny',
  }
}

export function opencodeLaunchOptions(agent: AgentConfig, workspace: string): Omit<AcpClientFactoryOptions, 'onUpdate' | 'onPermission'> {
  const baseUrl = str(agent.harnessConfig.baseUrl)
  if (!baseUrl) throw new Error('OpenCode requires the selected Provider baseUrl')
  const endpoint = new URL(baseUrl)
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('OpenCode Provider baseUrl must be a credential-free HTTP(S) endpoint')
  if (!agent.llmModel) throw new Error('OpenCode requires an explicit model')
  // AI SDK Anthropic appends /messages; Anthropic's own SDK appends /v1/messages.
  if(agent.llmProvider==='anthropic'&&!endpoint.pathname.replace(/\/$/,'').endsWith('/v1'))endpoint.pathname=endpoint.pathname.replace(/\/$/,'')+'/v1'
  const nativeHome=process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE?process.env.HOME:undefined
  const home = nativeHome ? join(nativeHome,'.opencode') : join(process.env.SYNBEAT_OPENCODE_HOME || join(tmpdir(), 'synbeat-opencode'), opencodeWorkerKey(agent))
  const capacity=modelCapacity(agent)
  const config = {
    $schema: 'https://opencode.ai/config.json', model: `synbeat/${agent.llmModel}`,
    enabled_providers: ['synbeat'], autoupdate: false, share: 'disabled',
    permission: opencodePermissions(nativeHome ? agent.harnessConfig.nativeToolMode==='full'?'bypass':agent.harnessConfig.nativeToolMode==='auto'?'accept_edits':agent.harnessConfig.permissionMode : agent.harnessConfig.permissionMode),
    provider: { synbeat: { npm: /anthropic/i.test(agent.llmProvider || '') ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible', name: 'SynBeat Model Gateway',
      options: { baseURL: endpoint.toString().replace(/\/$/, ''), apiKey: '{env:SYNBEAT_MODEL_TOKEN}' },
      models: { [agent.llmModel]: { name: agent.llmModel, limit:{context:capacity.contextWindow,output:capacity.maxOutputTokens}, attachment:agent.harnessConfig.modelSupportsImages===true, modalities:{input:agent.harnessConfig.modelSupportsImages===true?['text','image']:['text'],output:['text']} } },
    } },
  }
  if (agent.harnessConfig.subagentsEnabled === true) {
    Object.assign(config, { subagent_depth: 1, agent: {
      'synbeat-worker': { description: 'Independent task in the same authorized environment. No memory or delegation.', mode: 'subagent', permission: { ...config.permission, task: 'deny', memory: 'deny', manage_followup: 'deny', send_to_agent: 'deny', manage_team: 'deny', manage_schedule: 'deny', todowrite: 'deny', question: 'deny' } },
    } })
    Object.assign(config.permission, { task: { '*': 'deny', 'synbeat-worker': 'allow' } })
  }
  // Do not inherit user auth stores, OpenCode settings, preload flags or other tenants' keys.
  const ambient = Object.fromEntries(Object.entries(scrubParentEnvironment()).filter(([name]) => !/^(?:OPENCODE_|XDG_|NODE_OPTIONS$|BUN_OPTIONS$|SYNBEAT_)/.test(name)))
  return {
    inheritProcessGroup:Boolean(nativeHome),
    command: executable(agent), args: ['acp',...(nativeHome?['--hostname','127.0.0.1','--port',process.env.SYNBEAT_OPENCODE_INTERNAL_PORT!]:[])], cwd: workspace, clientName: 'synbeat-opencode-acp', restoreMethod: 'load',
    env: { ...ambient, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
      XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache'),
      OPENCODE_TEST_MANAGED_CONFIG_DIR:join(home,'managed'),OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
      OPENCODE_DISABLE_CLAUDE_CODE: 'true', OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
      OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX:String(capacity.maxOutputTokens),
      OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true',
      SYNBEAT_MODEL_TOKEN: str(agent.harnessConfig.apiKey),
      SYNBEAT_OPENCODE_SUBAGENTS: agent.harnessConfig.subagentsEnabled === true ? '1' : '0',
      ...(nativeHome?{SYNBEAT_NATIVE_MCP:agent.harnessConfig.nativeMcp?'1':'0',OPENCODE_SERVER_PASSWORD:str(agent.harnessConfig.apiKey),SYNBEAT_EXECUTOR_MODEL_SOCKET:process.env.SYNBEAT_EXECUTOR_MODEL_SOCKET,SYNBEAT_EXECUTOR_MODEL_CAPABILITY:str(agent.harnessConfig.apiKey)}:{}),
    },
  }
}

export async function installOpenCodePlugin(options: AcpClientFactoryOptions, plugin: 'native' | 'remote' | 'delegation') {
  const home = options.env.HOME!
  const configRoot = join(options.env.XDG_CONFIG_HOME!, 'opencode')
  const sdk = require.resolve.paths('@opencode-ai/plugin')?.map(path => join(path, '@opencode-ai/plugin'))
    .find(path => existsSync(join(path, 'package.json')))
  if (!sdk) throw new Error('OpenCode plugin SDK is unavailable.')
  // OpenCode checks both config roots and their lockfiles before loading plugins.
  const dependencies = { '@opencode-ai/plugin': OPENCODE_VERSION }
  for (const directory of [configRoot, join(home, '.opencode')]) {
    await mkdir(join(directory, 'node_modules/@opencode-ai'), { recursive: true, mode: 0o700 })
    await writeFile(join(directory, 'package.json'), JSON.stringify({ dependencies }), { mode: 0o600 })
    await writeFile(join(directory, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies } } }), { mode: 0o600 })
    await symlink(sdk, join(directory, 'node_modules/@opencode-ai/plugin')).catch(error => { if (error.code !== 'EEXIST') throw error })
  }
  const entry = join(home, `synbeat-${plugin}.mjs`)
  const exportName = plugin === 'native' ? 'SynBeatNative' : plugin === 'remote' ? 'SynBeatRemote' : 'SynBeatDelegation'
  const source = new URL(`./opencode-${plugin}-plugin.js`, import.meta.url).href
  const diagnostic = join(home, `${plugin}-plugin-error.txt`)
  await writeFile(join(configRoot, 'opencode.json'), JSON.stringify({ plugin: [pathToFileURL(entry).href] }), { mode: 0o600 })
  await writeFile(entry, `import { writeFileSync } from 'node:fs'
export const ${exportName} = async (...args) => {
  try {
    const module = await import(${JSON.stringify(source)})
    const hooks = await module.${exportName}(...args)
    if (process.env.SYNBEAT_FOLLOWUP_SOCKET || process.env.SYNBEAT_EXECUTOR_MODEL_SOCKET) {
      const followup = await import(${JSON.stringify(new URL('./opencode-followup-tool.js', import.meta.url).href)})
      hooks.tool = {...hooks.tool, manage_followup: followup.followupTool()}
      if (process.env.SYNBEAT_EXECUTOR_MODEL_SOCKET && !process.env.SYNBEAT_FOLLOWUP_SOCKET) {
        const room = await import(${JSON.stringify(new URL('./opencode-room-tools.js', import.meta.url).href)})
        hooks.tool = {...hooks.tool, manage_schedule:room.opencodeRoomTools().manage_schedule}
      }
      if (process.env.SYNBEAT_FOLLOWUP_SOCKET) {
        const room = await import(${JSON.stringify(new URL('./opencode-room-tools.js', import.meta.url).href)})
        hooks.tool = {...hooks.tool, ...room.opencodeRoomTools()}
      }
    }
    if (${plugin !== 'delegation'} && process.env.SYNBEAT_OPENCODE_SUBAGENTS === '1') {
      const delegation = await import(${JSON.stringify(new URL('./opencode-delegation-plugin.js', import.meta.url).href)})
      const child = await delegation.SynBeatDelegation(...args)
      for (const name of ['event', 'tool.execute.before']) {
        const original = hooks[name]
        hooks[name] = async (...values) => { await child[name]?.(...values); await original?.(...values) }
      }
    }
    return hooks
  } catch (error) {
    writeFileSync(${JSON.stringify(diagnostic)}, error.name + ': ' + error.message, { mode: 0o600 })
    throw error
  }
}
`, { mode: 0o600 })
}

export const createOpenCodeClient: AcpClientFactory = async (options) => {
  if(options.env.SYNBEAT_EXECUTOR_MODEL_SOCKET)await installOpenCodePlugin(options,'native')
  else if((options.env.SYNBEAT_OPENCODE_SUBAGENTS === '1' || options.env.SYNBEAT_FOLLOWUP_SOCKET) && !options.env.SYNBEAT_ACP_TOOL_SOCKET)await installOpenCodePlugin(options,'delegation')
  const startedAt = Date.now()
  await certifiedExecutables.check(options.command, OPENCODE_VERSION, async () => {
    const { stdout } = await execFileAsync(options.command, ['--version'], { env: options.env, encoding: 'utf8', timeout: Math.max(1, Math.min(5_000, options.requestTimeoutMs ?? 5_000)), signal: options.startupSignal })
    return stdout.trim()
  }, options.startupSignal)
  for (const name of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
    await mkdir(options.env[name]!, { recursive: true, mode: 0o700 })
  }
  const requestTimeoutMs = options.requestTimeoutMs === undefined ? undefined : options.requestTimeoutMs - (Date.now() - startedAt)
  if (requestTimeoutMs !== undefined && requestTimeoutMs <= 0) {
    const error = new Error('OpenCode startup exceeded the Agent Run time limit')
    error.name = 'RuntimeDeadlineError'
    throw error
  }
  const bridge = options.env.SYNBEAT_OPENCODE_SUBAGENTS === '1' ? await openOpenCodeChildBridge(options) : undefined
  let client
  try {
    const native = await createAcpClient({ ...options, env: { ...options.env, ...bridge?.env }, requestTimeoutMs })
    client = bridge ? bridge.wrap(native) : native
  } catch (error) { await bridge?.close(); throw error }
  const create=client.newSession.bind(client)
  const diagnosticPath = join(options.env.HOME!, options.env.SYNBEAT_ACP_TOOL_SOCKET ? 'remote-plugin-error.txt' : options.env.SYNBEAT_EXECUTOR_MODEL_SOCKET ? 'native-plugin-error.txt' : 'delegation-plugin-error.txt')
  client.newSession=async(...args)=>{try{return await create(...args)}catch(error){const diagnostic=await readFile(diagnosticPath,'utf8').catch(()=>undefined);if(diagnostic)throw new Error(`OpenCode tool plugin: ${diagnostic}`);throw error}}
  return client
}

export class OpenCodeAcpDriver extends AcpRuntimeDriver {
  constructor(clientFactory: AcpClientFactory = createOpenCodeClient, approvals: ApprovalService = getApprovalService(), relay?: RelayDispatcher) {
    super({
      descriptor: { id: 'opencode', kind: 'opencode', displayName: 'OpenCode', version: `${OPENCODE_VERSION}/acp-v1` },
      features: OPENCODE_FEATURES,
      canUse: async () => { try {
        const { stdout } = await execFileAsync(executable(), ['--version'], { encoding: 'utf8', timeout: 5_000 })
        const version = stdout.trim()
        return version === OPENCODE_VERSION ? { usable: true } : { usable: false, reason: `Install OpenCode ${OPENCODE_VERSION}; found ${version}` }
      } catch { return { usable: false, reason: `Install OpenCode ${OPENCODE_VERSION} or set SYNBEAT_OPENCODE_BIN` } } },
      validateConfig: (agent) => {
        if (agent.harnessConfig.opencodeBin && !isAbsolute(str(agent.harnessConfig.opencodeBin))) throw new Error('opencodeBin must be an absolute path')
        if (agent.catalogSkills?.length) throw new Error('OpenCode Catalog skill projection is not yet supported')
        if (agent.harnessConfig.maxTokens !== undefined || agent.harnessConfig.reasoningEffort) throw new Error('OpenCode ACP does not support maxTokens or reasoningEffort overrides')
      },
      workerKey: opencodeWorkerKey, launchOptions: opencodeLaunchOptions,
      sessionMetadata: (agent) => ({ transport: 'acp-v1', boundary: opencodeWorkerKey(agent) }),
      mcpServers: (agent) => (agent.catalogMcps || []).map((mcp) => ({ type: mcp.transport, name: mcp.name, url: mcp.url, headers: [] })),
      configureSession: async (_client, _sessionId, options, agent) => {
        if(process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE&&await readFile(join(process.env.HOME!,'.opencode/native-plugin-loaded.txt'),'utf8').catch(()=>'')!=='ready')throw new Error('OpenCode trusted model and memory plugin did not load')
        // Model is fixed at process launch; verify any advertised selection rather than guessing option IDs.
        const model = options?.find((option) => option.category === 'model' || option.id === 'model')
        if (model?.type === 'select' && model.currentValue !== `synbeat/${agent.llmModel}`) throw new Error('OpenCode did not select the authorized model')
      },
    }, clientFactory, approvals, relay)
  }
}
