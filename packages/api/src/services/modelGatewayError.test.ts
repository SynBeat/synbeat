import { describe, expect, it, vi } from 'vitest'
import { ModelUsageError } from '@synbeat/core/postgres'
import type { SignedRunGrant } from '@synbeat/types'
import { createStoredModelGateway } from '../routes/modelGatewayStored.js'
import { formatModelFailureMessage } from './modelGatewayError.js'
import { openPostgresLoopModelProxy } from './postgresLoopModelProxy.js'

describe('modelGatewayError formatting and classification', () => {
  it('preserves Chinese gateway quota errors verbatim with structured error codes', () => {
    const formatted = formatModelFailureMessage(429, JSON.stringify({ error: '今日内测模型额度已用完。' }), 'official_daily_limit')
    expect(formatted).toEqual({
      status: 429,
      errorCode: 'official_daily_limit',
      message: '今日内测模型额度已用完。',
    })
  })

  it('classifies upstream 429 and 502 distinctly and strips HTML/secrets', () => {
    const rateLimited = formatModelFailureMessage(429, JSON.stringify({ error: { message: 'Rate limit exceeded for key Bearer secret123' } }))
    expect(rateLimited.errorCode).toBe('upstream_rate_limit')
    expect(rateLimited.message).toContain('模型服务限流（HTTP 429）')
    expect(rateLimited.message).toContain('[已隐藏]')
    expect(rateLimited.message).not.toContain('secret123')

    const html502 = formatModelFailureMessage(502, '<!DOCTYPE html><html><body>Bad Gateway</body></html>')
    expect(html502).toEqual({
      status: 502,
      errorCode: 'upstream_server_error',
      message: '模型上游服务异常（HTTP 502），请稍后重试。',
    })
  })

  it('records pre-admission quota rejections with structured error_code in the gateway', async () => {
    const recordModelRequest = vi.fn(async () => {})
    const service = {
      prepareRequest: vi.fn(async () => {
        throw new ModelUsageError(429, '今日内测模型额度已用完。', 'official_daily_limit')
      }),
      recordModelRequest,
    } as any
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const app = createStoredModelGateway(service)
      const res = await app.fetch(new Request('http://model.invalid/prov-1/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer cap-token' },
        body: JSON.stringify({ model: 'glm-5.3', messages: [] }),
      }))
      expect(res.status).toBe(429)
      expect(res.headers.get('x-synbeat-error-code')).toBe('official_daily_limit')
      expect(await res.json()).toEqual({ error: '今日内测模型额度已用完。' })
      expect(recordModelRequest).toHaveBeenCalledWith(
        { capability: 'cap-token' },
        { httpStatus: 429, errorCode: 'official_daily_limit', errorMessage: '今日内测模型额度已用完。' },
      )
    } finally {
      warn.mockRestore()
    }
  })

  it('forwards exact error body through loopback proxy while surfacing structured detail and stripping internal header', async () => {
    const onModelResponse = vi.fn()
    const service = {
      prepareRequest: vi.fn(async () => {
        throw new ModelUsageError(429, '今日内测模型额度已用完。', 'official_daily_limit')
      }),
      recordModelRequest: vi.fn(async () => {}),
    } as any
    const controller = new AbortController()
    const grant = {
      payload: { runId: 'job-1', attempt: 1, organizationId: 'org-1', expiresAt: new Date(Date.now() + 60_000).toISOString() },
      payloadDigest: '0'.repeat(64),
      signature: 'sig',
    } as unknown as SignedRunGrant
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const proxy = await openPostgresLoopModelProxy({
      authorization: service,
      grant,
      providerId: 'prov-1',
      signal: controller.signal,
      onModelResponse,
    })
    try {
      const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${proxy.apiKey}` },
        body: JSON.stringify({ model: 'glm-5.3', messages: [] }),
      })
      expect(res.status).toBe(429)
      expect(res.headers.get('x-synbeat-error-code')).toBeNull()
      expect(await res.json()).toEqual({ error: '今日内测模型额度已用完。' })
      expect(onModelResponse).toHaveBeenCalledWith(429, {
        status: 429,
        errorCode: 'official_daily_limit',
        message: '今日内测模型额度已用完。',
      })
    } finally {
      await proxy.close()
      warn.mockRestore()
    }
  })
})
