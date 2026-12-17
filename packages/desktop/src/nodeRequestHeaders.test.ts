import { describe, expect, it } from 'vitest'
import { desktopNodeRequestHeaders, desktopNodeRequestUrl } from './nodeRequestHeaders.js'

describe('desktopNodeRequestHeaders', () => {
  it('preserves a single RunGrant Authorization header on model-gateway requests after new Request()', () => {
    const capability = 'Bearer eyJ2IjoxLCJzaWciOiJ0ZXN0In0.sig'
    const inputs: HeadersInit[] = [
      new Headers({ 'Content-Type': 'application/json', Authorization: capability }),
      { 'content-type': 'application/json', authorization: capability },
      { 'Content-Type': 'application/json', Authorization: capability },
    ]
    for (const input of inputs) {
      const headers = desktopNodeRequestHeaders('/api/model-gateway/prov-1/chat/completions', input, 'account-jwt')
      const req = new Request('https://hub.example/api/model-gateway/prov-1/chat/completions', {
        method: 'POST',
        headers,
      })
      expect(req.headers.get('authorization')).toBe(capability)
      expect(req.headers.get('authorization')).not.toContain(',')
      expect(req.headers.get('content-type')).toBe('application/json')
    }
  })

  it('replaces any preexisting Authorization header on non-gateway paths without comma concatenation', () => {
    const headers = desktopNodeRequestHeaders(
      '/api/hub/runtime/nodes/node-1/heartbeat',
      { authorization: 'Bearer stale-token', 'x-synbeat-node-token': 'node-secret' },
      'fresh-account-jwt',
    )
    const req = new Request('https://hub.example/api/hub/runtime/nodes/node-1/heartbeat', {
      method: 'POST',
      headers,
    })
    expect(req.headers.get('authorization')).toBe('Bearer fresh-account-jwt')
    expect(req.headers.get('authorization')).not.toContain(',')
    expect(req.headers.get('x-synbeat-node-token')).toBe('node-secret')
  })

  it('falls back to account token on model-gateway only if no Authorization header was provided', () => {
    const headers = desktopNodeRequestHeaders('/api/model-gateway/prov-1/messages', { 'content-type': 'application/json' }, 'account-jwt')
    const req = new Request('https://hub.example/api/model-gateway/prov-1/messages', { method: 'POST', headers })
    expect(req.headers.get('authorization')).toBe('Bearer account-jwt')
  })

  it('appends organization_context for organization nodes except on capability-authenticated model-gateway paths', () => {
    expect(desktopNodeRequestUrl('https://hub.example', '/api/hub/runtime/nodes/n/poll', 'org-1', false))
      .toBe('https://hub.example/api/hub/runtime/nodes/n/poll?organization_context=org-1')
    expect(desktopNodeRequestUrl('https://hub.example', '/api/model-gateway/prov-1/chat/completions', 'org-1', false))
      .toBe('https://hub.example/api/model-gateway/prov-1/chat/completions')
    expect(desktopNodeRequestUrl('https://hub.example', '/api/hub/runtime/nodes/n/poll', 'org-1', true))
      .toBe('https://hub.example/api/hub/runtime/nodes/n/poll')
  })
})
