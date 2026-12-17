import { closeDatabase, getDatabase, initDatabase, llmProviders, runs } from '@synbeat/core'
import { encodeRunGrantCapability } from '@synbeat/security'
import type { RunGrantV1 } from '@synbeat/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { issueRunGrant } from '../security/runGrant.js'
import modelGatewayRoutes from './modelGateway.js'

function issue(providerId = 'provider-a') {
  const now = new Date()
  const payload: RunGrantV1 = {
    version: 1,
    organizationId: 'org-a',
    workspaceId: 'workspace-a',
    agentId: 'agent-a',
    systemSessionId: 'session-a',
    runId: 'run-a',
    attempt: 1,
    harness: 'pi',
    permissionMode: 'workspace-write',
    workspace: { access: 'write', mountPath: '/workspace' },
    skills: [],
    network: { mode: 'model-only', allowedDomains: ['api.example.test'] },
    secrets: [{ alias: `model-provider:${providerId}`, allowedHosts: ['api.example.test'] }],
    limits: { cpu: 1, memoryMb: 512, diskMb: 512, pids: 64, timeoutSeconds: 60 },
    policyDecisionId: 'policy-a',
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  }
  return issueRunGrant(payload, {})
}

describe('Model Gateway', () => {
  beforeEach(() => {
    closeDatabase()
    initDatabase(':memory:')
    getDatabase().insert(runs).values({
      id: 'run-a', organizationId: 'org-a', sessionId: 'session-a', workspaceId: 'workspace-a', attempt: 1, state: 'running',
    }).run()
    getDatabase().insert(llmProviders).values({
      id: 'provider-a', organizationId: 'org-a', kind: 'openai', name: 'Provider', apiKey: 'real-provider-key',
      baseUrl: 'https://api.example.test/v1', enabled: true,
    }).run()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    closeDatabase()
  })

  it('exchanges an exact active RunGrant for the selected provider credential', async () => {
    const grant = issue()
    const upstream = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', upstream)
    const response = await modelGatewayRoutes.request('http://hub/provider-a/chat/completions?stream=true', {
      method: 'POST',
      headers: { authorization: `Bearer ${encodeRunGrantCapability(grant)}`, 'content-type': 'application/json' },
      body: '{"model":"test"}',
    })
    expect(response.status).toBe(200)
    expect(upstream).toHaveBeenCalledOnce()
    const [target, init] = upstream.mock.calls[0]!
    expect(String(target)).toBe('https://api.example.test/v1/chat/completions?stream=true')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer real-provider-key')
  })

  it('does not allow a valid grant to select another organization provider credential', async () => {
    const grant = issue('provider-b')
    const upstream = vi.fn()
    vi.stubGlobal('fetch', upstream)
    const response = await modelGatewayRoutes.request('http://hub/provider-a/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${encodeRunGrantCapability(grant)}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(403)
    expect(upstream).not.toHaveBeenCalled()
  })
})
