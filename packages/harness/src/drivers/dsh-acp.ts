/** DeepSeek Harness ACP runtime driver. */

import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdir, writeFile } from 'node:fs/promises'
import type { McpServer, SessionConfigOption } from '@agentclientprotocol/sdk'
import type {AgentConfig,ApprovalService,RelayDispatcher} from '@synbeat/types'
import {modelCapacity as dshModelCapacity} from '../model-capacity.js'
export {modelCapacity as dshModelCapacity} from '../model-capacity.js'
import { createAcpClient, type AcpClient, type AcpClientFactoryOptions } from './acp-client.js'
import { AcpRuntimeDriver } from './acp-runtime.js'
import { scrubParentEnvironment } from './process-environment.js'
export { scrubParentEnvironment } from './process-environment.js'
import { getApprovalService } from '../approval-service.js'
import { dshDeepSeekMessagesBaseUrl, dshCatalogSkillRoot, installedDshBin, normalizeDshProvider } from './dsh-util.js'
import { DSH_ACP_FEATURES } from './dsh-features.js'
import { resolveDshRuntimeConfig } from '../runtime-config.js'

export type DshAcpClient = AcpClient
export type DshAcpClientFactoryOptions = AcpClientFactoryOptions & { profilePatch?: { provider: string; model: string; key: string; api?:string; baseUrl?:string; imageInput?:boolean; contextWindow?:number; maxOutputTokens?:number; nativeSandbox?:boolean; subagentsEnabled?:boolean; skillRoot?:string; toolOverlay?:string } }
export type DshAcpClientFactory = (options: DshAcpClientFactoryOptions) => Promise<DshAcpClient>

const defaultDshHome = resolve(dirname(fileURLToPath(import.meta.url)), '../../dsh-home')
/** Map platform permission modes to DSH's process-wide sandbox floor. */
export function dshSandboxMode(mode: unknown): 'read-only' | 'workspace-write' | 'danger-full-access' {
  if (mode === 'bypass') return 'danger-full-access'
  if (mode === 'accept_edits' || mode === 'request' || mode === 'auto' || mode === 'full') return 'workspace-write'
  // A writable standing floor lets native writes bypass ACP approval entirely.
  // Default mutations must instead request a one-shot escalation from Hub.
  return 'read-only'
}

function stableHash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function stringConfig(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function credentialFingerprint(agentConfig: AgentConfig): string {
  return stringConfig(agentConfig.harnessConfig.credentialFingerprint)
    || (stringConfig(agentConfig.harnessConfig.apiKey) ? stableHash(stringConfig(agentConfig.harnessConfig.apiKey)) : 'anonymous')
}
const selectedProvider=(agent:AgentConfig)=>!agent.llmProvider||agent.llmProvider==='deepseek'?normalizeDshProvider('deepseek'):`synbeat-${agent.llmProvider}`

function storageDomain(agentConfig: AgentConfig): string {
  const organization = stringConfig(agentConfig.harnessConfig.organizationId) || agentConfig.createdBy || 'unscoped'
  return stableHash(`${organization}\0${credentialFingerprint(agentConfig)}`).slice(0, 24)
}

/** A worker never spans organizations, credentials, permission floors, endpoints or skill roots. */
export function dshAcpWorkerKey(agentConfig: AgentConfig): string {
  const config = resolveDshRuntimeConfig(agentConfig.harnessConfig)
  const skillRoot = dshCatalogSkillRoot(agentConfig) || ''
  const mcpSet = (agentConfig.catalogMcps || [])
    .map((mcp) => `${mcp.id}@${mcp.version}:${mcp.sha256}:${mcp.transport}:${mcp.url}`)
    .sort()
    .join('\n')
  return stableHash([
    storageDomain(agentConfig),
    normalizeDshProvider(agentConfig.llmProvider || config.provider),
    agentConfig.llmModel,
    stringConfig(agentConfig.harnessConfig.baseUrl),
    JSON.stringify(dshModelCapacity(agentConfig)),
    dshSandboxMode(agentConfig.harnessConfig.permissionMode),
    config.profile || 'acp',
    config.dshBin || '',
    skillRoot,
    String(agentConfig.harnessConfig.subagentsEnabled === true),
    mcpSet,
  ].join('\0'))
}

/** Project only credential-free Catalog endpoints into the ACP session. */
export function dshMcpServers(agentConfig: AgentConfig): McpServer[] {
  return (agentConfig.catalogMcps || []).map((mcp) => ({
    type: mcp.transport,
    name: mcp.name,
    url: mcp.url,
    headers: [],
  }))
}

function resolvePath(value: string): string {
  return isAbsolute(value) ? value : resolve(process.cwd(), value)
}

function providerCredentialEnvironment(agentConfig: AgentConfig): NodeJS.ProcessEnv {
  const provider = normalizeDshProvider(agentConfig.llmProvider)
  const apiKey = stringConfig(agentConfig.harnessConfig.apiKey)
  const baseUrl = stringConfig(agentConfig.harnessConfig.baseUrl)
  if (provider === 'deepseek-official' || provider === 'deepseek') {
    return {
      ...(apiKey ? { DEEPSEEK_API_KEY: apiKey } : {}),
      ...(baseUrl ? { DEEPSEEK_BASE_URL: dshDeepSeekMessagesBaseUrl(baseUrl) } : {}),
    }
  }
  if (provider.includes('anthropic')) {
    return {
      ...(apiKey ? { ANTHROPIC_API_KEY: apiKey } : {}),
      ...(baseUrl ? { ANTHROPIC_BASE_URL: baseUrl } : {}),
    }
  }
  return {
    ...(apiKey ? { OPENAI_API_KEY: apiKey } : {}),
    ...(baseUrl ? { OPENAI_BASE_URL: baseUrl } : {}),
  }
}

function isSubagentTool(name: string): boolean {
  // spawn_teammate is the 0.2.x Team-mode delegation tool; harmless to
  // recognize alongside the 0.1.x subagent/subagent_fork names.
  return /(?:^|[-_])subagent(?:$|[-_])|delegate|spawn_teammate/i.test(name)
}

function subagentTask(input: Record<string, unknown>): string | undefined {
  const value = input.task ?? input.prompt ?? input.message ?? input.description
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function subagentLabel(input: Record<string, unknown>, fallback?: string): string {
  // teammate/member carry the spawned member name in the 0.2.x Team mode.
  const value = input.description ?? input.agent ?? input.teammate ?? input.member ?? input.label
  return typeof value === 'string' && value.trim() ? value.trim() : fallback || 'DSH 子 Agent'
}

function launchOptions(agentConfig: AgentConfig, workspace: string): Omit<DshAcpClientFactoryOptions, 'onUpdate' | 'onPermission'> {
  const config = resolveDshRuntimeConfig(agentConfig.harnessConfig)
  const executable = config.dshBin ? resolvePath(config.dshBin) : installedDshBin()
  const javascriptEntry = executable.endsWith('.js')
  const nativeHome=process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE?process.env.HOME:undefined
  const baseHome = nativeHome?join(nativeHome,'.dsh'):config.dshHome
    ? resolvePath(config.dshHome)
    : process.env.SYNBEAT_DSH_HOME || process.env.DSH_HOME || defaultDshHome
  const skillRoot = dshCatalogSkillRoot(agentConfig)
  return {
    inheritProcessGroup:Boolean(nativeHome),
    command: javascriptEntry ? process.execPath : executable,
    args: [...(javascriptEntry ? [executable] : []), '--profile', config.profile || 'acp'],
    cwd: config.processCwd ? resolvePath(config.processCwd) : workspace,
    env: {
      ...scrubParentEnvironment(),
      ...providerCredentialEnvironment(agentConfig),
      SYNBEAT_DSH_MODEL_KEY: stringConfig(agentConfig.harnessConfig.apiKey),
      DSH_HOME: join(baseHome, 'tenants', storageDomain(agentConfig)),
      DSH_PERMISSION_MODE: dshSandboxMode(agentConfig.harnessConfig.nativeToolMode ? 'request' : agentConfig.harnessConfig.permissionMode),
      ...(nativeHome&&agentConfig.harnessConfig.nativeToolMode?{SYNBEAT_NATIVE_MCP:agentConfig.harnessConfig.nativeMcp?'1':'0',SYNBEAT_NATIVE_TOOL_MODE:String(agentConfig.harnessConfig.nativeToolMode),SYNBEAT_NATIVE_READ_ONLY:String(agentConfig.harnessConfig.permissionMode==='explore')}:{}),
      DSH_TELEMETRY_DISABLED: '1',
      // Only cloud executor images opt into the pinned fs-local publication patch.
      ...(process.env.SYNBEAT_DSH_NEW_FILE_MODE === '0640' ? { SYNBEAT_DSH_NEW_FILE_MODE: '0640' } : {}),
      ...(skillRoot ? { DSH_BUNDLED_SKILL_DIR: skillRoot } : {}),
    },
    ...(agentConfig.llmModel ? {
      profilePatch: {
        ...dshModelCapacity(agentConfig),
        imageInput:agentConfig.harnessConfig.modelSupportsImages===true,
        api:agentConfig.llmProvider==='anthropic'?'anthropic-messages':'openai-completions',
        baseUrl:stringConfig(agentConfig.harnessConfig.baseUrl),
        provider: selectedProvider(agentConfig),
        model: agentConfig.llmModel,
        key: dshAcpWorkerKey(agentConfig).slice(0, 24),
        nativeSandbox:Boolean(nativeHome),
        subagentsEnabled:agentConfig.harnessConfig.subagentsEnabled === true,
        skillRoot,
      },
    } : {}),
  }
}

/** Host-only native profile: project/user skill and plugin discovery never extends the grant. */
export const disabledDshDelegation = ['tool-subagent-control', 'tool-subagent-list-agents', 'tool-subagent', 'tool-subagent-fork', 'tool-workflow']
export const dshPrivateDelegationPatch = `- id: tool-subagent
  disabled: false
  config:
    provider: spawn
    enableRunInBackground: false
    backgroundMode: one-shot
    modelSelectionSettings: false
    maxDepth: 1
- insert:
    - id: synbeat-child-tools
      name: ${JSON.stringify(fileURLToPath(new URL('./dsh-child-tools.js', import.meta.url)))}
`
export function nativeDshProfilePatch(skillRoot?:string, subagents = false):string {
  const disabled=['tool-plugin-manager','plugin-manager','config-editor','agent-instructions','tool-jobs','tool-subagent-control','tool-subagent-list-agents','tool-subagent','tool-subagent-fork','tool-workflow','tool-web','mcp-resources','tool-ralph','tool-bash','tool-pwsh','tool-goal','tool-fs']
  const commandTool=fileURLToPath(new URL('./dsh-native-bash.js',import.meta.url))
  const memoryTool=fileURLToPath(new URL('./dsh-native-memory.js',import.meta.url))
  const fileTools=fileURLToPath(new URL('./dsh-native-files.js',import.meta.url))
  return disabled.filter(id=>!subagents || id!=='tool-subagent').map(id=>`- id: ${id}\n  disabled: true\n`).join('')+`- insert:\n    - id: synbeat-native-bash\n      name: ${JSON.stringify(commandTool)}\n    - id: synbeat-native-files\n      name: ${JSON.stringify(fileTools)}\n    - id: synbeat-native-memory\n      name: ${JSON.stringify(memoryTool)}\n- id: skill-filesystem\n  config:\n    includeDefaultRoots: false\n    customSkillDirs: ${JSON.stringify(skillRoot?[skillRoot]:[])}\n    watch: false\n`
}

export const createDshAcpClient: DshAcpClientFactory = async (options) => {
  const args = [...options.args]
  if (options.profilePatch) {
    const home = options.env.DSH_HOME
    if (!home) throw new Error('DSH ACP launch requires DSH_HOME')
    const patchDirectory = join(home, 'synbeat')
    const patchPath = join(patchDirectory, `runtime-${options.profilePatch.key}.patch.yml`)
    await mkdir(patchDirectory, { recursive: true })
    const provider = JSON.stringify(options.profilePatch.provider)
    const model = JSON.stringify(options.profilePatch.model)
    const deepseekCatalog = options.profilePatch.provider === 'deepseek-official'
      ? `\n- id: llm-deepseek\n  config:\n    apiKeyEnv: DEEPSEEK_API_KEY\n    models:\n      - id: ${model}\n        name: ${model}\n        contextWindow: 1000000\n`
      : `\n- id: llm-pi-ai\n  config:\n    providers: ${JSON.stringify({[options.profilePatch.provider]:{api:options.profilePatch.api||'openai-completions',baseURL:options.profilePatch.baseUrl,apiKeyEnv:'SYNBEAT_DSH_MODEL_KEY',models:[{id:options.profilePatch.model,name:options.profilePatch.model,contextWindow:options.profilePatch.contextWindow||128000,maxTokens:options.profilePatch.maxOutputTokens||16384,input:options.profilePatch.imageInput?['text','image']:['text']}]}})}\n`
    let toolPatch=options.profilePatch.toolOverlay ?? (options.profilePatch.nativeSandbox?nativeDshProfilePatch(options.profilePatch.skillRoot, options.profilePatch.subagentsEnabled):disabledDshDelegation.map(id=>`- id: ${id}\n  disabled: true\n`).join(''))
    if(options.env.SYNBEAT_FOLLOWUP_SOCKET) toolPatch += `- insert:\n    - id: synbeat-followup\n      name: ${JSON.stringify(fileURLToPath(new URL('./dsh-followup-tool.js',import.meta.url)))}\n`
    await writeFile(patchPath, `- id: acp\n  config:\n    provider: ${provider}\n    model: ${model}\n${deepseekCatalog}${toolPatch}${options.profilePatch.subagentsEnabled ? dshPrivateDelegationPatch : ''}`, { mode: 0o600 })
    args.push('--patch', patchPath)
  }
  return createAcpClient({ ...options, args, clientName: 'synbeat-dsh-acp' })
}

function flattenConfigValues(option: SessionConfigOption | undefined): string[] {
  if (!option || option.type !== 'select') return []
  return option.options.flatMap((entry) => ('group' in entry ? entry.options : [entry])).map((entry) => entry.value)
}

async function configureSession(
  client: DshAcpClient,
  sessionId: string,
  options: SessionConfigOption[] | null | undefined,
  agentConfig: AgentConfig,
): Promise<void> {
  let current = options || []
  const provider = selectedProvider(agentConfig)
  const model = agentConfig.llmModel
  if (model) {
    const value = JSON.stringify([provider, model])
    const advertised = flattenConfigValues(current.find((option) => option.id === 'model'))
    if (!advertised.includes(value)) {
      throw new Error(`DSH ACP model is unavailable: ${provider}/${model}`)
    }
    if (current.find(option => option.id === 'model')?.currentValue !== value) {
      const selected = await client.setSessionConfigOption({ sessionId, configId: 'model', value })
      current = selected.configOptions
    }
  }
  const effort = stringConfig(agentConfig.harnessConfig.reasoningEffort)
  if (effort) {
    const advertised = flattenConfigValues(current.find((option) => option.id === 'reasoning_effort'))
    if (!advertised.includes(effort)) {
      throw new Error(`DSH ACP reasoning effort is unavailable: ${effort}`)
    }
    if (current.find(option => option.id === 'reasoning_effort')?.currentValue !== effort) {
      await client.setSessionConfigOption({ sessionId, configId: 'reasoning_effort', value: effort })
    }
  }
}


export class DshAcpDriver extends AcpRuntimeDriver {
  constructor(clientFactory: DshAcpClientFactory = createDshAcpClient, approvals: ApprovalService = getApprovalService(), relay?: RelayDispatcher) {
    super({
      descriptor: { id: 'dsh', kind: 'dsh', displayName: 'DeepSeek Harness', version: '0.2.0-rc.2/acp-v1' },
      features: DSH_ACP_FEATURES,
      canUse: () => { try { installedDshBin(); return { usable: true } } catch (error) { return { usable: false, reason: String(error) } } },
      validateConfig: (agent) => { if (agent.harnessConfig.maxTokens !== undefined) throw new Error('DSH ACP does not support maxTokens; remove this turn override or use a compatible runtime') },
      restoreMetadataKeys: ['transport', 'sandboxMode'],
      workerKey: dshAcpWorkerKey,
      launchOptions,
      mcpServers: dshMcpServers,
      sessionMetadata: (agent) => ({ transport: 'acp-v1', storageDomain: storageDomain(agent), sandboxMode: dshSandboxMode(agent.harnessConfig.permissionMode) }),
      configureSession,
      compactSession: async (client, sessionId, instructions) => {
        await client.prompt({ sessionId, prompt: [{ type: 'text', text: instructions?.trim() ? `/compact ${instructions.trim()}` : '/compact' }] })
        return { summary: 'DSH 已完成原生上下文压缩' }
      },
    }, clientFactory, approvals, relay)
  }
}
