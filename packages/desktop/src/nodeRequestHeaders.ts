/** Construct Hub request URL and headers for a desktop node without duplicating
 * case-insensitive Authorization headers when passed into Fetch / Request. */
export function desktopNodeRequestUrl(origin: string, path: string, org: string, personal: boolean): string {
  const url = new URL(origin + path)
  if (!personal && !path.startsWith('/api/model-gateway/')) url.searchParams.set('organization_context', org)
  return url.toString()
}

export function desktopNodeRequestHeaders(path: string, initHeaders: HeadersInit | undefined, accountToken: string): Headers {
  const headers = new Headers(initHeaders)
  if (!path.startsWith('/api/model-gateway/') || !headers.get('authorization')) {
    headers.set('authorization', `Bearer ${accountToken}`)
  }
  return headers
}
