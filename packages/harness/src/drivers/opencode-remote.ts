import { accessSync, constants, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { RuntimeMemoryExecutor, RuntimeFollowupExecutor, RelayDispatcher } from '@synbeat/types'
import { InMemoryApprovalService } from '../approval-service.js'
import type { RemoteToolExecutor } from '../remote-tool-client.js'
import { createOpenCodeClient, installOpenCodePlugin, OpenCodeAcpDriver } from './opencode-acp.js'
import { opencodeRemoteToolNames, opencodeRoomToolNames } from './opencode-remote-tool-names.js'
import { remoteAcpToolClient, type RemoteAcpToolScope } from './remote-acp-tool-bridge.js'

/** The Hub operator opts in by configuring a trusted executable on the Hub host. */
export function hubOpenCodeExecutable(): string | undefined {
  const path = process.env.SYNBEAT_OPENCODE_BIN?.trim()
  if (process.platform === 'win32' || !path || !isAbsolute(path)) return undefined
  try { accessSync(path, constants.X_OK); return statSync(path).isFile() ? path : undefined } catch { return undefined }
}

export function createOpenCodeRemoteDriver(scope: RemoteAcpToolScope, execute: RemoteToolExecutor, memory: RuntimeMemoryExecutor, followup?: RuntimeFollowupExecutor, relay?: RelayDispatcher) {
  return new OpenCodeAcpDriver(remoteAcpToolClient(scope, execute, memory, followup, async (options, toolEnvironment) => {
    const command = hubOpenCodeExecutable()
    if (!command) throw new Error('Hub OpenCode executable is unavailable.')
    const home = join(scope.workspace, 'home')
    const config = JSON.parse(options.env.OPENCODE_CONFIG_CONTENT!)
    const children = options.env.SYNBEAT_OPENCODE_SUBAGENTS === '1'
    config.permission = { '*': 'deny', ...Object.fromEntries([...opencodeRemoteToolNames, ...(scope.schedule?['manage_schedule']:[]), ...(scope.roomTools ? opencodeRoomToolNames : [])].map(name => [name, 'allow'])) }
    config.agent = { build: { prompt: 'Use only the provided SynBeat tools. File and command paths belong to the selected execution environment. Use workspace-relative paths.' } }
    if (children) {
      config.agent['synbeat-worker'] = { description: 'Independent task in the authorized environment.', mode: 'subagent', permission: { ...config.permission, memory: 'deny', manage_followup: 'deny', send_to_agent: 'deny', manage_team: 'deny', manage_schedule: 'deny', task: 'deny' } }
      config.permission.task = { '*': 'deny', 'synbeat-worker': 'allow' }
    }
    config.snapshot = false
    const launch = {
      ...options, command, cwd: scope.workspace, args: ['acp', '--hostname', '127.0.0.1', '--port', '0'],
      env: {
        PATH: process.env.PATH, HOME: home, TMPDIR: scope.workspace, SystemRoot: process.env.SystemRoot,
        XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
        XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache'),
        OPENCODE_TEST_MANAGED_CONFIG_DIR: join(home, 'managed'),
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
        OPENCODE_DISABLE_CLAUDE_CODE: 'true', OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
        OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true',
        OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: options.env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX,
        SYNBEAT_OPENCODE_SUBAGENTS: options.env.SYNBEAT_OPENCODE_SUBAGENTS,
        OPENCODE_SERVER_PASSWORD: randomUUID(), SYNBEAT_MODEL_TOKEN: options.env.SYNBEAT_MODEL_TOKEN,
        ...toolEnvironment,
      },
    }
    await installOpenCodePlugin(launch, 'remote')
    const client = await createOpenCodeClient(launch)
    return {
      ...client,
      async newSession(params) {
        const session = await client.newSession(params)
        if (await readFile(join(home, 'remote-plugin-loaded.txt'), 'utf8').catch(() => '') !== 'ready') {
          throw new Error('OpenCode trusted Hub tool plugin did not load.')
        }
        return session
      },
    }
  }), new InMemoryApprovalService(), relay)
}
