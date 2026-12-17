import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RuntimeMemoryExecutor, RuntimeFollowupExecutor, RelayDispatcher } from '@synbeat/types'
import { InMemoryApprovalService } from '../approval-service.js'
import type { RemoteToolExecutor } from '../remote-tool-client.js'
import { createDshAcpClient, DshAcpDriver, type DshAcpClientFactoryOptions } from './dsh-acp.js'
import { installedDshBin } from './dsh-util.js'
import { remoteAcpToolClient, type RemoteAcpToolScope } from './remote-acp-tool-bridge.js'

const disabledPlugins = [
  'tool-plugin-manager', 'plugin-manager', 'hmr', 'config-editor', 'agent-instructions', 'tool-bash', 'tool-pwsh',
  'tool-jobs', 'tool-fs', 'tool-fs-search', 'skill-filesystem', 'tool-skill', 'tool-subagent-control',
  'tool-subagent-list-agents', 'tool-subagent', 'tool-subagent-fork', 'tool-workflow', 'tool-todo',
  'tool-goal', 'tool-ralph', 'tool-web', 'mcp-resources', 'command-feedback', 'command-goal', 'plan-mode',
  // An execution-side file reader cannot open results spilled into Hub storage.
  'spill-policy',
]
const pluginPath = fileURLToPath(new URL('./dsh-remote-tools.js', import.meta.url))
const toolOverlayFor = (subagents:boolean) => disabledPlugins.filter(id=>!subagents || id!=='tool-subagent').map(id => `- id: ${id}\n  disabled: true\n`).join('') + `- insert:
    - id: synbeat-remote-tools
      name: ${JSON.stringify(pluginPath)}
- id: system-prompt
  config:
    personaSuffix: Tools use the authorized execution environment. Use workspace-relative paths for project files, and the exact read-only skill paths supplied in the system prompt.
`

export function createDshRemoteDriver(scope: RemoteAcpToolScope, execute: RemoteToolExecutor, memory: RuntimeMemoryExecutor, followup?: RuntimeFollowupExecutor, relay?: RelayDispatcher) {
  return new DshAcpDriver(remoteAcpToolClient<DshAcpClientFactoryOptions>(scope, execute, memory, followup, async (options, toolEnvironment) => {
    if (!options.profilePatch) throw new Error('Hub DSH requires an explicit model configuration.')
    const profilePatch = { ...options.profilePatch, toolOverlay: toolOverlayFor(options.profilePatch.subagentsEnabled === true) }
    if (profilePatch.api === 'anthropic-messages' && profilePatch.baseUrl) {
      // Anthropic SDK adds /v1/messages below the provider's API root.
      const url = new URL(profilePatch.baseUrl)
      url.pathname = url.pathname.replace(/\/v1\/?$/, '')
      profilePatch.baseUrl = url.toString()
    }
    return createDshAcpClient({
      ...options, command: process.execPath, args: [installedDshBin(), '--profile', 'acp'], cwd: scope.workspace, profilePatch,
      env: {
        PATH: process.env.PATH, HOME: scope.workspace, TMPDIR: scope.workspace,
        DEEPSEEK_API_KEY: options.env.DEEPSEEK_API_KEY, DEEPSEEK_BASE_URL: options.env.DEEPSEEK_BASE_URL,
        SYNBEAT_DSH_MODEL_KEY: options.env.SYNBEAT_DSH_MODEL_KEY,
        DSH_HOME: join(scope.workspace, 'dsh'), DSH_PERMISSION_MODE: 'read-only', DSH_TELEMETRY_DISABLED: '1',
        SYNBEAT_SUBAGENTS_ENABLED: options.profilePatch.subagentsEnabled ? '1' : '0',
        ...toolEnvironment,
      },
    })
  }), new InMemoryApprovalService(), relay)
}
