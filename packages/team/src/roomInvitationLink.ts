export function roomInvitationCode(value = location.hash) {
  const input = value.trim()
  if (input.includes('#')) return new URLSearchParams(input.slice(input.indexOf('#') + 1)).get('join_room') || ''
  return /^[a-zA-Z0-9_-]{32}$/.test(input) ? input : ''
}

export function roomInvitationLink(code: string, page: string) {
  const url = new URL(page)
  if (!['http:', 'https:'].includes(url.protocol)) return ''
  url.username = ''; url.password = ''; url.search = ''
  url.hash = new URLSearchParams({ join_room: code }).toString()
  return url.href
}
