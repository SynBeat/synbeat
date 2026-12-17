import { dshDeepSeekMessagesBaseUrl } from '@synbeat/harness'

/** Resolve provider API families while preserving a custom gateway namespace. */
export function modelUpstreamUrl(kind: string, configuredBase: string, path: string): URL {
  const messagesRequest = /^v1\/(?:messages|files)(?:\/|$)/.test(path)
  const upstreamBase = kind === 'deepseek' && messagesRequest
    ? dshDeepSeekMessagesBaseUrl(configuredBase) : configuredBase
  // DSH appends /v1 itself; configured upstreams may already include it.
  if (messagesRequest && new URL(upstreamBase).pathname.replace(/\/$/, '').endsWith('/v1')) path = path.slice(3)
  const base = upstreamBase.endsWith('/') ? upstreamBase : `${upstreamBase}/`
  return new URL(path, base)
}
