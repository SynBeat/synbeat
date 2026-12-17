import {MCP_TOOL_DESCRIPTION,MCP_TOOL_PARAMETERS} from '@synbeat/types'
import { SCHEDULE_TOOL_DESCRIPTION, SCHEDULE_TOOL_PARAMETERS } from '@synbeat/types'
import { FOLLOWUP_TOOL_DESCRIPTION, FOLLOWUP_TOOL_PARAMETERS } from '@synbeat/types'
import {modelCapacity,outputTokenCap,outputTruncatedMessage} from '../model-capacity.js'
/** Hermes owns its agent loop. SynBeat supplies model routing, policy and ACP presentation. */
import { createHash } from 'node:crypto'
import { join, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, writeFile } from 'node:fs/promises'
import type { AgentConfig, ApprovalService, RelayDispatcher } from '@synbeat/types'
import { getApprovalService } from '../approval-service.js'
import { AcpRuntimeDriver } from './acp-runtime.js'
import { createAcpClient, type AcpClientFactory, type AcpClientFactoryOptions } from './acp-client.js'
import { scrubParentEnvironment } from './process-environment.js'
import { HERMES_FEATURES, HERMES_VERSION } from './hermes-features.js'
import { HERMES_BOOTSTRAP, HERMES_POLICY_PLUGIN, HERMES_POLICY_REVISION } from './hermes-policy.js'
import { AGENT_MEMORY_DESCRIPTION } from '@synbeat/types'
import { memoryParameters } from './dsh-native-memory.js'
import { ROOM_RELAY_DESCRIPTION, ROOM_RELAY_PARAMETERS, ROOM_MANAGEMENT_DESCRIPTION, ROOM_MANAGEMENT_PARAMETERS } from '@synbeat/types'
export { HERMES_VERSION, HERMES_FEATURES } from './hermes-features.js'
const str = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const python = () => process.env.SYNBEAT_HERMES_PYTHON || '/opt/synbeat/hermes/bin/python'
import { checkHermesInstallation, HermesInstallationError } from './hermes-installation.js'

export function hermesWorkerKey(agent: AgentConfig): string {
  return createHash('sha256').update(JSON.stringify([HERMES_VERSION, HERMES_POLICY_REVISION,
    agent.harnessConfig.organizationId || agent.createdBy, agent.id, agent.llmProvider, agent.llmModel, agent.harnessConfig,modelCapacity(agent)])).digest('hex')
}

export function hermesConfiguration(agent: AgentConfig, workspace: string) {
  const baseUrl = str(agent.harnessConfig.baseUrl)
  if (!baseUrl) throw new Error('Hermes requires the selected Provider baseUrl')
  const endpoint = new URL(baseUrl)
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('Hermes Provider baseUrl must be a credential-free HTTP(S) endpoint')
  if (!agent.llmModel) throw new Error('Hermes requires an explicit model')
  const capacity=modelCapacity(agent)
  return {
    model: { default: agent.llmModel, provider: 'custom', base_url: baseUrl, api_mode: agent.llmProvider==='anthropic'?'anthropic_messages':'chat_completions', context_length:capacity.contextWindow,max_tokens:capacity.maxOutputTokens, ...(typeof agent.harnessConfig.modelSupportsImages==='boolean'?{supports_vision:agent.harnessConfig.modelSupportsImages}:{}) },
    custom_providers: [{ name: 'custom', base_url: baseUrl, key_env: 'SYNBEAT_MODEL_TOKEN', api_mode: agent.llmProvider==='anthropic'?'anthropic_messages':'chat_completions' }],
    terminal: { backend: 'local', cwd: workspace, env_passthrough: [], home_mode: 'profile' },
    // Do not download an unpinned scanner during a tenant run. Native command rules remain enabled.
    security: { tirith_enabled: false, allow_lazy_installs: false },
    approvals: { mode: 'manual', cron_mode: 'deny', command_allowlist: [] },
    plugins: { enabled: ['synbeat-policy'] },
    memory: { memory_enabled: false, user_profile_enabled: false },
    checkpoints: { enabled: false },
    delegation: { max_spawn_depth: 1, orchestrator_enabled: false, subagent_auto_approve: false },
    mcp_servers: {},
  }
}

export function hermesLaunchOptions(agent: AgentConfig, workspace: string): Omit<AcpClientFactoryOptions, 'onUpdate' | 'onPermission'> {
  hermesConfiguration(agent, workspace)
  const nativeHome=process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE?process.env.HOME:undefined
  const home = nativeHome?join(nativeHome,'.hermes'):join(process.env.SYNBEAT_HERMES_HOME || join(tmpdir(), 'synbeat-hermes'), hermesWorkerKey(agent), createHash('sha256').update(workspace).digest('hex'))
  const ambient = Object.fromEntries(Object.entries(scrubParentEnvironment()).filter(([name]) => !/^(?:HERMES_|XDG_|PYTHON|VIRTUAL_ENV$|CONDA_|SYNBEAT_|CUSTOM_|OPENAI_|OPENROUTER_|TIRITH_|NODE_OPTIONS$)/.test(name)))
  return { inheritProcessGroup:Boolean(nativeHome), command: python(), args: ['-I', '-B', '-c', HERMES_BOOTSTRAP], cwd: workspace, clientName: 'synbeat-hermes-acp', restoreMethod: 'load',
    env: { ...ambient, HOME: home, HERMES_HOME: home, HERMES_CONFIG: join(home, 'config.yaml'),
      XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
      HERMES_MANAGED_DIR:join(home,'managed'), HERMES_ENABLE_PROJECT_PLUGINS: '0', HERMES_INTERACTIVE: '1',
      SYNBEAT_SUBAGENTS_ENABLED: agent.harnessConfig.subagentsEnabled === true && !agent.harnessConfig.subagentChild ? '1' : '0',
      ...(outputTokenCap(agent)?{SYNBEAT_OUTPUT_TRUNCATED_MESSAGE:outputTruncatedMessage(outputTokenCap(agent))}:{}),
      SYNBEAT_PERMISSION_MODE: nativeHome?agent.harnessConfig.nativeToolMode==='full'?'bypass':agent.harnessConfig.nativeToolMode==='auto'?'accept_edits':str(agent.harnessConfig.permissionMode)||'default':str(agent.harnessConfig.permissionMode)||'default', SYNBEAT_MODEL_TOKEN: str(agent.harnessConfig.apiKey),
      ...(nativeHome?{SYNBEAT_NATIVE_MCP:agent.harnessConfig.nativeMcp?'1':'0',SYNBEAT_EXECUTOR_MODEL_SOCKET:process.env.SYNBEAT_EXECUTOR_MODEL_SOCKET,SYNBEAT_EXECUTOR_MODEL_CAPABILITY:str(agent.harnessConfig.apiKey)}:{}),
    },
  }
}

export async function prepareHermesClient(options: AcpClientFactoryOptions, plugin: string) {
  const startedAt = Date.now()
  const home = options.env.HERMES_HOME!
  await mkdir(join(home, 'plugins', 'synbeat-policy'), { recursive: true, mode: 0o700 })
  await mkdir(join(home, 'home'), { recursive: true, mode: 0o700 })
  await checkHermesInstallation(options.command, options.env, Math.max(1, Math.min(5_000, options.requestTimeoutMs ?? 5_000)))
  // The profile passes configuration to startup through a private environment entry; credentials remain environment-only.
  const config = options.env.SYNBEAT_HERMES_CONFIG_JSON!
  const env = { ...options.env }
  delete env.SYNBEAT_HERMES_CONFIG_JSON
  await writeFile(join(home, 'config.yaml'), config, { mode: 0o600 })
  await writeFile(join(home, 'plugins', 'synbeat-policy', 'plugin.yaml'), 'name: synbeat-policy\nversion: "1.0.0"\ndescription: SynBeat tool policy\n', { mode: 0o600 })
  await writeFile(join(home, 'plugins', 'synbeat-policy', '__init__.py'), plugin, { mode: 0o600 })
  const requestTimeoutMs = options.requestTimeoutMs === undefined ? undefined : options.requestTimeoutMs - (Date.now() - startedAt)
  if (requestTimeoutMs !== undefined && requestTimeoutMs <= 0) { const error = new Error('Hermes startup exceeded the Agent Run time limit'); error.name = 'RuntimeDeadlineError'; throw error }
  return createAcpClient({ ...options, env, requestTimeoutMs })
}

const createHermesClient: AcpClientFactory = options => prepareHermesClient(options, HERMES_POLICY_PLUGIN.replace('__SYNBEAT_MCP_SCHEMA__',JSON.stringify(JSON.stringify({name:'synbeat_mcp',description:MCP_TOOL_DESCRIPTION,parameters:MCP_TOOL_PARAMETERS}))).replace('__SYNBEAT_ROOM_SCHEMAS__',JSON.stringify(JSON.stringify([{name:'send_to_agent',description:ROOM_RELAY_DESCRIPTION,parameters:ROOM_RELAY_PARAMETERS},{name:'manage_team',description:ROOM_MANAGEMENT_DESCRIPTION,parameters:ROOM_MANAGEMENT_PARAMETERS},{name:'manage_schedule',description:SCHEDULE_TOOL_DESCRIPTION,parameters:SCHEDULE_TOOL_PARAMETERS}]))).replace('__SYNBEAT_FOLLOWUP_SCHEMA__',JSON.stringify(JSON.stringify({name:'synbeat_followup',description:FOLLOWUP_TOOL_DESCRIPTION,parameters:FOLLOWUP_TOOL_PARAMETERS}))).replace('__SYNBEAT_MEMORY_SCHEMA__',JSON.stringify(JSON.stringify({name:'synbeat_memory',description:AGENT_MEMORY_DESCRIPTION,parameters:memoryParameters}))))

export class HermesAcpDriver extends AcpRuntimeDriver {
  constructor(clientFactory: AcpClientFactory = createHermesClient, approvals: ApprovalService = getApprovalService(), relay?: RelayDispatcher) {
    super({
      descriptor: { id: 'hermes', kind: 'hermes', displayName: 'Hermes', version: `${HERMES_VERSION}/acp-v1` }, features: HERMES_FEATURES,
      canUse: async () => { try {
        await checkHermesInstallation(python())
        return { usable: true }
      } catch (error) { return { usable: false, reason: error instanceof HermesInstallationError ? error.message : 'Hermes runtime check failed' } } },
      validateConfig: (agent) => {
        if (process.env.SYNBEAT_HERMES_PYTHON && !isAbsolute(python())) throw new Error('SYNBEAT_HERMES_PYTHON must be an absolute path')
        if (agent.catalogSkills?.length || agent.catalogMcps?.length) throw new Error('Hermes Catalog skill and MCP projection are not yet supported')
        if (agent.harnessConfig.maxTokens !== undefined || agent.harnessConfig.reasoningEffort) throw new Error('Hermes ACP does not support maxTokens or reasoningEffort overrides')
      },
      workerKey: hermesWorkerKey,
      launchOptions: (agent, workspace) => { const options = hermesLaunchOptions(agent, workspace); options.env.SYNBEAT_HERMES_CONFIG_JSON = JSON.stringify(hermesConfiguration(agent, workspace)); return options },
      sessionMetadata: (agent) => ({ transport: 'acp-v1', boundary: hermesWorkerKey(agent) }),
      mcpServers: () => [], configureSession: async () => {},
    }, clientFactory, approvals, relay)
  }
}
