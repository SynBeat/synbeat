/**
 * @synbeat/api — Task Executor
 *
 * Executes an autonomous task through the unified RuntimeGateway, sharing the
 * same driver registry and lifecycle events as Task Room sessions.
 */

import type { AgentConfig, Message, RuntimeStreamEvent } from '@synbeat/types'
import { assertManagedRuntimeAgent } from '@synbeat/types'
import { createRuntimeGateway } from '@synbeat/harness'
import { createHash, randomUUID } from 'node:crypto'
import { agentSystemPrompt } from '../agentSystemPrompt.js'

export interface ExecutionResult {
  success: boolean
  text: string
  error?: string
  events: RuntimeStreamEvent[]
}

export interface ExecuteOptions {
  task: {
    id: string
    runId: string
    stationId: string
    toAgent: string
    message: string
    formValues?: Record<string, unknown>
  }
  agentConfig: AgentConfig
  previousMessages?: Message[]
  /** Hub-resolved Workspace filesystem root confining the agent's tools. */
  workspaceRoot?: string
  signal?: AbortSignal
}

const runtimeGateway = createRuntimeGateway()

/**
 * Execute a task using the runtime gateway.
 * Returns the collected text output and all runtime stream events.
 */
export async function executeTask(options: ExecuteOptions): Promise<ExecutionResult> {
  const { task, agentConfig, previousMessages, workspaceRoot, signal } = options
  const events: RuntimeStreamEvent[] = []
  let text = ''

  const formText = task.formValues && Object.keys(task.formValues).length > 0
    ? `[表单数据]\n${Object.entries(task.formValues).map(([k, v]) => `${k}: ${v}`).join('\n')}`
    : ''
  const query = [task.message, formText].filter(Boolean).join('\n\n')
  if (!query) return { success: false, text, error: '任务没有可执行的消息内容', events }

  const session = await runtimeGateway.createSession({
    agentConfig,
    systemSessionId: `task-${task.id}-${randomUUID().slice(0, 8)}`,
    workspace: workspaceRoot,
  })

  let runError: string | undefined
  try {
    const handle = runtimeGateway.submit(session, {
      query,
      systemPrompt: agentSystemPrompt(agentConfig, `You are ${agentConfig.name}. Complete the assigned task and report the result.`),
      history: previousMessages ?? [],
      workspace: workspaceRoot,
    })
    const abort = () => { void handle.cancel().catch(() => undefined) }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      for await (const event of handle.events) {
        events.push(event)
        if (event.type === 'text_delta') text += event.delta
        if (event.type === 'run.failed') runError = event.message
      }
      const result = await handle.result
      if (result.error && result.error !== 'cancelled') runError = result.error
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  } finally {
    await runtimeGateway.closeSession(session).catch(() => undefined)
  }

  if (runError) return { success: false, text, error: runError, events }
  return { success: true, text, events }
}

/**
 * Build an AgentConfig from database rows. The provider row supplies tenant
 * credentials; workspaceRoot pins the agent's working directory.
 */
export function buildAgentConfig(agentRow: any, providerRow?: any, workspaceRoot?: string): AgentConfig {
  assertManagedRuntimeAgent(agentRow)
  const harnessConfigJson = agentRow.harness_config_json ?? agentRow.harnessConfigJson ?? '{}'
  return {
    id: agentRow.id,
    name: agentRow.name,
    harnessKind: agentRow.harness_kind ?? agentRow.harnessKind,
    harnessConfig: {
      ...JSON.parse(harnessConfigJson),
      kind: agentRow.harness_kind ?? agentRow.harnessKind,
      baseUrl: providerRow?.baseUrl || '',
      apiKey: providerRow?.apiKey || '',
      providerId: providerRow?.id || agentRow.llm_provider || agentRow.llmProvider || '',
      credentialFingerprint: providerRow?.apiKey
        ? createHash('sha256').update(String(providerRow.apiKey)).digest('hex')
        : '',
      organizationId: agentRow.organization_id ?? agentRow.organizationId ?? '',
      // 后台执行只信任 Hub 解析的 Workspace；未解析到时保持 undefined（fail closed），
      // 绝不能让存量 harness JSON 里的 processCwd 变成子进程的工作目录。
      processCwd: workspaceRoot,
      subagentsEnabled: false,
    },
    llmProvider: providerRow?.kind || agentRow.llm_provider || agentRow.llmProvider || '',
    llmModel: agentRow.llm_model ?? agentRow.llmModel ?? '',
    capabilities: JSON.parse(agentRow.capabilities_json ?? agentRow.capabilitiesJson ?? '[]'),
    createdBy: agentRow.created_by ?? agentRow.createdBy ?? '',
    createdAt: agentRow.created_at ?? agentRow.createdAt ?? '',
  }
}
