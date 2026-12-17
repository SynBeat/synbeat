import { describe, expect, it } from 'vitest'
import { resolveAgentAccess } from './agent-access.js'
import { BUILTIN_RUNTIME_CATALOG } from './runtime-catalog.js'
import { MODEL_PROVIDER_KINDS } from './model-routing.js'

describe('Agent access intent', () => {
  it('preserves existing Provider IDs and model names independently of the harness/provider kind', () => {
    for (const runtime of BUILTIN_RUNTIME_CATALOG) {
      for (const kind of MODEL_PROVIDER_KINDS) {
        const agent = {
          id: `agent-${runtime.id}`, harnessKind: runtime.id,
          llmProvider: `personal-${kind}-id`, llmModel: 'company/model:version',
        }
        const before = { ...agent }
        expect(resolveAgentAccess(agent)).toEqual({
          ok: true, source: 'legacy',
          access: { mode: 'managed_model', providerId: agent.llmProvider, modelId: agent.llmModel },
        })
        expect(agent).toEqual(before)
      }
    }
  })

  it.each([
    [{}, ['providerId', 'modelId']],
    [{ llmProvider: null, llmModel: '' }, ['providerId', 'modelId']],
    [{ llmProvider: '  ', llmModel: 'model' }, ['providerId']],
    [{ llmProvider: 'provider-id', llmModel: null }, ['modelId']],
  ])('leaves incomplete legacy configuration unresolved rather than picking a default', (input, missing) => {
    expect(resolveAgentAccess(input)).toEqual({ ok: false, reason: 'configuration_required', missing })
  })

  it('uses the complete explicit selection without filling from stale legacy fields', () => {
    expect(resolveAgentAccess({
      access: { mode: 'managed_model', providerId: 'chosen-provider', modelId: 'chosen-model' },
      llmProvider: 'old-provider', llmModel: 'old-model',
    })).toEqual({
      ok: true, source: 'explicit',
      access: { mode: 'managed_model', providerId: 'chosen-provider', modelId: 'chosen-model' },
    })
  })

  it.each([
    null, false, [], '{"mode":"managed_model"}',
    { mode: 'future_mode' },
    { mode: 'managed_model', providerId: 'chosen-provider' },
    { mode: 'managed_model', providerId: '', modelId: 'model' },
    { mode: 'managed_model', providerId: 'provider', modelId: 'model', connectionId: 'native-id' },
    { mode: 'native_runtime', connectionId: 'native-id', providerId: 'provider', modelId: 'model' },
    { mode: 'native_runtime', connectionId: '' },
    { mode: 'native_runtime', connectionId: 'native-id', nativeModelId: null },
    { mode: 'native_runtime', connectionId: 'native-id', status: 'ready' },
    { mode: 'native_runtime', connectionId: 'native-id', apiKey: 'not-a-binding-field' },
  ])('rejects invalid, mixed or self-authorizing intent without falling back: %j', access => {
    expect(resolveAgentAccess({ access, llmProvider: 'paid-provider', llmModel: 'fallback-model' }))
      .toEqual({ ok: false, reason: 'invalid_access' })
  })

  it.each([
    { mode: 'native_runtime', connectionId: 'connection-id' },
    { mode: 'native_runtime', connectionId: 'connection-id', nativeModelId: 'native/model' },
  ])('keeps native access unsupported despite configured legacy credentials: %j', access => {
    expect(resolveAgentAccess({ access, llmProvider: 'paid-provider', llmModel: 'fallback-model' }))
      .toEqual({ ok: false, reason: 'native_runtime_unsupported', access })
  })

  it.each([
    { llmProvider: 42, llmModel: 'model' },
    { llmProvider: 'provider', llmModel: { id: 'model' } },
  ])('does not coerce malformed legacy data into executable configuration', input => {
    expect(resolveAgentAccess(input)).toEqual({ ok: false, reason: 'invalid_access' })
  })
})
