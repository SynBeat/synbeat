/** Trusted host configuration may authorize individual HTTP origins, never a subnet or wildcard. */
export function normalizeHubOrigin(value: string, trustedHttpOrigins: readonly string[] = []): string {
  const url = new URL(value)
  const httpAllowed = url.protocol === 'http:' && (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || trustedHttpOrigins.includes(url.origin))
  if (url.username || url.password || url.hostname.includes('*') || url.search || url.hash || url.pathname !== '/' || url.protocol !== 'https:' && !httpAllowed) {
    throw new Error('Hub requires HTTPS, loopback HTTP or an explicitly trusted HTTP origin, without a path or credentials.')
  }
  return url.origin
}
