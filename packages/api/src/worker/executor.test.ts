import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'

const harness = vi.hoisted(() => {
  const created: any[] = []
  const submitted: any[] = []
  const closed: string[] = []
  return {
    created,
    submitted,
    closed,
    gateway: {
      createSession: async (request: any) => {
        created.push(request)
        return { type: request.agentConfig.harnessKind, id: 'native-1' }
      },
      submit: (_session: any, request: any) => {
        submitted.push(request)
        return {
          runId: 'run-1',
          events: (async function* () {
            yield { type: 'run.started', runId: 'run-1', source: 'pi', payload: {} }
            yield { type: 'text_delta', runId: 'run-1', source: 'pi', delta: 'done' }
            yield { type: 'run.completed', runId: 'run-1', source: 'pi' }
          })(),
          result: Promise.resolve({ outputText: 'done', runtimeSessionId: 'native-1' }),
          cancel: () => Promise.resolve(),
        }
      },
      closeSession: async (session: any) => {
        closed.push(session?.id)
      },
    },
  }
})

vi.mock('@synbeat/harness', () => ({ createRuntimeGateway: () => harness.gateway }))

import { buildAgentConfig, executeTask } from './executor.js'

const now = '2026-09-04T00:00:00.000Z'
const workspaceRoot = process.platform === 'win32' ? 'C:\\ws\\workspace-a' : '/srv/ws/workspace-a'

// 存量 JSON 里的字段名与租户字段一致时，模拟一次“旧配置试图劫持租户凭据”的存量数据。
const staleHarnessConfigJson = JSON.stringify({
  apiKey: 'stale-json-key',
  baseUrl: 'https://stale.example/v1',
  providerId: 'stale-provider',
  credentialFingerprint: 'stale-fingerprint',
  organizationId: 'foreign-org',
  processCwd: '/stale/cwd',
  customPolicy: 'keep-me',
})

const agentRow = {
  id: 'agent-1',
  name: 'Worker Agent',
  harness_kind: 'pi',
  harness_config_json: staleHarnessConfigJson,
  llm_provider: 'provider-1',
  llm_model: 'kimi-k2',
  organization_id: 'org-tenant',
  created_by: 'user-1',
  created_at: now,
  capabilities_json: '[]',
}

const providerRow = {
  id: 'provider-1',
  kind: 'deepseek',
  baseUrl: 'https://tenant.example/v1',
  apiKey: 'tenant-secret',
}

describe('buildAgentConfig tenant boundaries', () => {
  it('does not enable private delegation from background job agent settings', () => {
    const config = buildAgentConfig({ ...agentRow, harness_config_json: '{"subagentsEnabled":true}', harnessConfigJson: '{"subagentsEnabled":true}' }, providerRow, workspaceRoot)
    expect(config.harnessConfig.subagentsEnabled).toBe(false)
  })
  it('tenant provider fields survive stored harness JSON with the same keys', () => {
    const config = buildAgentConfig(agentRow, providerRow, workspaceRoot)

    expect(config.harnessConfig.apiKey).toBe('tenant-secret')
    expect(config.harnessConfig.baseUrl).toBe('https://tenant.example/v1')
    expect(config.harnessConfig.providerId).toBe('provider-1')
    expect(config.harnessConfig.credentialFingerprint).toBe(
      createHash('sha256').update('tenant-secret').digest('hex'),
    )
    expect(config.harnessConfig.organizationId).toBe('org-tenant')
  })

  it('falls back to empty credentials instead of the stored JSON values when no provider row exists', () => {
    const config = buildAgentConfig(agentRow, undefined, workspaceRoot)

    expect(config.harnessConfig.apiKey).toBe('')
    expect(config.harnessConfig.baseUrl).toBe('')
    expect(config.harnessConfig.providerId).toBe('provider-1')
    expect(config.harnessConfig.credentialFingerprint).toBe('')
    expect(config.harnessConfig.organizationId).toBe('org-tenant')
  })

  it('pins processCwd to the workspace root and keeps non-tenant JSON options', () => {
    const config = buildAgentConfig(agentRow, providerRow, workspaceRoot)

    expect(config.harnessConfig.processCwd).toBe(workspaceRoot)
    expect((config.harnessConfig as any).customPolicy).toBe('keep-me')

    const unpinned = buildAgentConfig(agentRow, providerRow, undefined)
    expect(unpinned.harnessConfig.processCwd).toBeUndefined()
  })
})

describe('executeTask workspace passthrough', () => {
  it('forwards the workspace root to createSession and submit', async () => {
    const result = await executeTask({
      task: { id: 'task-1', runId: 'run-1', stationId: 'station-1', toAgent: 'agent-1', message: 'do the thing' },
      agentConfig: buildAgentConfig(agentRow, providerRow, workspaceRoot),
      workspaceRoot,
    })

    expect(result.success).toBe(true)
    expect(result.text).toBe('done')
    expect(harness.created).toHaveLength(1)
    expect(harness.created[0].workspace).toBe(workspaceRoot)
    expect(harness.created[0].agentConfig.harnessConfig.apiKey).toBe('tenant-secret')
    expect(harness.submitted).toHaveLength(1)
    expect(harness.submitted[0].workspace).toBe(workspaceRoot)
    expect(harness.closed).toEqual(['native-1'])
  })
})
