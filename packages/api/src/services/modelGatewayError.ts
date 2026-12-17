import { safeFailureMessage } from '@synbeat/core/postgres'

export interface ModelResponseFailure {
  status: number
  errorCode: string
  message: string
}

const KNOWN_GATEWAY_MESSAGES: Record<string, string> = {
  'Model request body is too large': '模型请求内容过大，超出限制。',
  'Model execution authorization denied': '模型执行授权已失效或不在允许范围内。',
  'Model request accounting unavailable': '模型用量计费服务暂时不可用，请稍后重试。',
  'Model provider request failed': '模型上游服务连接失败，请稍后重试。',
  'Invalid model request': '模型请求参数无效。',
  'Unsupported model operation': '模型接口路径不受支持。',
  'Unsupported model query': '模型请求查询参数不受支持。',
  'RunGrant capability required': '缺少模型执行授权凭证。',
}

export function classifyUpstreamHttpStatus(status: number): string {
  if (status === 429) return 'upstream_rate_limit'
  if (status === 401 || status === 403) return 'upstream_auth_error'
  if (status === 400 || status === 404 || status === 422) return 'upstream_client_error'
  if (status === 408) return 'upstream_timeout'
  if (status === 413) return 'body_too_large'
  if (status >= 500 && status <= 599) return 'upstream_server_error'
  return 'upstream_http_error'
}

export function extractRawErrorText(raw: string): { message?: string; code?: string } {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const err = parsed.error
      if (typeof err === 'string' && err.trim()) {
        const code = typeof parsed.code === 'string' ? parsed.code : undefined
        return { message: err, code }
      }
      if (err && typeof err === 'object' && !Array.isArray(err)) {
        const obj = err as Record<string, unknown>
        const msg = typeof obj.message === 'string' ? obj.message : typeof obj.detail === 'string' ? obj.detail : undefined
        const code = typeof obj.code === 'string' ? obj.code : typeof obj.type === 'string' ? obj.type : undefined
        if (msg || code) return { message: msg, code }
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) return { message: parsed.message }
      if (typeof parsed.detail === 'string' && parsed.detail.trim()) return { message: parsed.detail }
    }
  } catch { /* Non-JSON error body. */ }
  // Never surface raw HTML error pages from upstream gateways or CDNs.
  if (/^\s*(?:<!doctype|<html\b|<head\b|<body\b)/i.test(trimmed)) return {}
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? ''
  return firstLine ? { message: firstLine } : {}
}

export function formatModelFailureMessage(status: number, rawBody: string, headerCode?: string | null): ModelResponseFailure {
  const extracted = extractRawErrorText(rawBody)
  const sanitized = safeFailureMessage(extracted.message)
  const errorCode = headerCode && /^[a-z][a-z0-9_]{0,79}$/.test(headerCode)
    ? headerCode
    : classifyUpstreamHttpStatus(status)
  if (sanitized) {
    const mapped = KNOWN_GATEWAY_MESSAGES[sanitized]
    if (mapped) return { status, errorCode, message: mapped }
    if (/[一-鿿]/.test(sanitized.replace(/\[已隐藏\]/g, ''))) return { status, errorCode, message: sanitized }
    const prefix = status === 429 ? '模型服务限流'
      : status === 401 || status === 403 ? '模型服务鉴权或权限失败'
      : status >= 500 ? '模型上游服务异常'
      : '模型请求失败'
    return { status, errorCode, message: `${prefix}（HTTP ${status}）：${sanitized.slice(0, 260)}` }
  }
  const fallback = status === 429 ? '模型服务限流（HTTP 429），请稍后重试。'
    : status === 401 || status === 403 ? `模型服务鉴权失败或无访问权限（HTTP ${status}）。`
    : status === 413 ? '模型请求内容过大（HTTP 413）。'
    : status >= 500 ? `模型上游服务异常（HTTP ${status}），请稍后重试。`
    : `模型请求失败（HTTP ${status}）。`
  return { status, errorCode, message: fallback }
}
