// Room and workspace IDs are globally unique. A colleague can be in two
// directories, so conversation selection includes the shared organization.
const resources = new Map<string, string>()
export function rememberOrganization(id: string, organization?: string) {
  if (organization) resources.set(id, organization)
}
export function resourceOrganization(id: string) { return resources.get(id) }
export function clearOrganizationContext() { resources.clear() }
export function directoryId(id: string, organization?: string) {
  return organization ? `${organization}~${id}` : id
}
export function directoryEntry(value: string) {
  const index = value.indexOf('~')
  return index < 0 ? { id: value, organization: undefined } : { id: value.slice(index + 1), organization: value.slice(0, index) }
}
export function scopeResourceUrl(url: URL, body?: unknown) {
  const parts = url.pathname.split('/')
  let organization = url.searchParams.get('organization_context') || undefined
  for (const key of ['room_id', 'workspace_id', 'work_item_id']) {
    const id = url.searchParams.get(key) || (body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined)
    if (typeof id === 'string') organization ||= resources.get(id)
  }
  for (let i = 1; i < parts.length; i++) {
    const parent = parts[i - 1]
    const value = decodeURIComponent(parts[i])
    if (['direct', 'contacts'].includes(parent) && value.includes('~')) {
      const entry = directoryEntry(value)
      organization = entry.organization
      parts[i] = encodeURIComponent(entry.id)
    } else if (['rooms', 'workspaces', 'notifications', 'attachments', 'work-items', 'change-sets', 'followups', 'runs', 'tasks', 'schedules'].includes(parent)) {
      if (value.startsWith('direct:') && value.includes('~')) {
        const entry = directoryEntry(value.slice(7))
        organization = entry.organization
        parts[i] = encodeURIComponent('direct:' + entry.id)
      } else organization ||= resources.get(value)
    }
  }
  if (organization) {
    url.pathname = parts.join('/')
    url.searchParams.set('organization_context', organization)
  }
  return url
}
