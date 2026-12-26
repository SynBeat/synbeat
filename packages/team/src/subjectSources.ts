import { localText } from './language'
import { directoryId, rememberOrganization } from './organizationContext'
import { api, ApiError, type DirectConversation, type OrganizationInfo } from './api'

const labels = { get agents() { return localText("Agent", "智能体") }, get workspaces() { return localText("Workspace", "工作空间") }, get rooms() { return localText("Group chat", "群聊") }, get members() { return localText("Organization members", "组织成员") }, get notifications() { return localText("Notifications", "通知") }, get directUnreads() { return localText("Unread messages", "未读消息") }, get contacts() { return localText("Contacts", "联系人") }, get directConversations() { return localText("Direct chat", "私聊") } } as const
type Source = keyof typeof labels
export type SubjectSources = { [K in Source]: Awaited<ReturnType<typeof api[K]>> }
export function emptySubjectSources(): SubjectSources {
  return { agents: { items: [] }, workspaces: { items: [] }, rooms: { items: [] }, members: { items: [] }, notifications: { items: [], unread_count: 0 }, directUnreads: { items: [] }, contacts: { items: [] }, directConversations: { items: [] } }
}

// One unavailable service must not discard successfully loaded conversations.
// Retain the last successful result per source, except after an access denial.
export async function loadSubjectSources(previous: SubjectSources, onProgress?: (data: SubjectSources, failures: string[], settled: ReadonlySet<Source>) => void, home?: string) {
  const settled = new Set<Source>()
  const data = { ...previous }, failures: string[] = []
  const organizationList = home ? api.organizations().then(result => result.items.filter(org => org.id !== home)).catch(error => {
    failures.push(localText("Organization directory: ", "组织目录：") + (error instanceof Error ? error.message : localText("Connection failed", "连接失败")))
    return []
  }) : Promise.resolve([])
  async function inOrganization(key: Exclude<Source, 'agents'>, org?: OrganizationInfo) {
    const id = org?.id
    switch (key) {
      case 'members':
      case 'contacts': {
        const result = await api[key](id)
        return { items: result.items.map(m => ({ ...m, user_id: directoryId(m.user_id, id), organization_id: id || home, organization_name: org?.name })) }
      }
      case 'rooms': {
        const result = await api.rooms(true, id)
        for (const room of result.items) {
          rememberOrganization(room.id, id)
          rememberOrganization(room.workspace_id, id)
          for (const space of room.workspace_choices || []) rememberOrganization(space.id, id)
          if (room.active_work_item) rememberOrganization(room.active_work_item.id, id)
        }
        return result
      }
      case 'workspaces': {
        const result = await api.workspaces(id)
        for (const space of result.items) rememberOrganization(space.id, id)
        return { items: result.items.filter(space => !id || space.kind !== 'personal') }
      }
      case 'directConversations': {
        const result = await api.directConversations(id)
        return { items: result.items.map(item => ({ ...item, peer_user_id: directoryId(item.peer_user_id, id) })) }
      }
      case 'directUnreads': {
        const result = await api.directUnreads(id)
        return { items: result.items.map(item => ({ ...item, sender_user_id: directoryId(item.sender_user_id, id) })) }
      }
      case 'notifications': {
        const result = await api.notifications(id)
        for (const item of result.items) rememberOrganization(item.id, id)
        return { ...result, items: result.items.map(item => item.kind === 'direct_message' ? { ...item, source_id: directoryId(item.source_id, id) } : item) }
      }
    }
  }
  // Each directory is read once per refresh. Unread badges come from the same
  // conversation rows when the Hub reports them; older Hubs keep a separate read.
  const directory = new Map<Exclude<Source, 'agents'>, Promise<{ items: unknown[]; unread_count: number }>>()
  const load = (key: Exclude<Source, 'agents'>) => {
    let pending = directory.get(key)
    if (!pending) {
      pending = (async () => {
        const results = await Promise.all([inOrganization(key), ...(await organizationList).map(org => inOrganization(key, org))])
        return { items: results.flatMap(result => result.items as unknown[]), unread_count: results.reduce((n, r) => n + ('unread_count' in r ? Number(r.unread_count) : 0), 0) }
      })()
      directory.set(key, pending)
    }
    return pending
  }
  await Promise.all((Object.keys(labels) as Source[]).map(async key => {
    try {
      let value
      if (key === 'agents') value = await api.agents(true)
      else if (key === 'directUnreads') {
        value = await load('directConversations').then(directory => {
          const rows = directory.items as (DirectConversation & { unread?: number })[]
          return rows.every(item => typeof item.unread === 'number')
            ? { items: rows.filter(item => item.unread! > 0).map(item => ({ sender_user_id: item.peer_user_id, count: item.unread! })), unread_count: 0 }
            : load(key)
        }).catch(() => load(key))
      } else value = await load(key)
      if (!Array.isArray(value?.items)) throw new Error(localText("Incompatible server response", "服务器返回的数据格式不兼容"))
      Object.assign(data, { [key]: value })
    } catch (error) {
      if (error instanceof ApiError && [401, 403].includes(error.status)) Object.assign(data, { [key]: emptySubjectSources()[key] })
      const detail = error instanceof Error ? error.message : localText("Connection failed", "连接失败")
      const status = error instanceof ApiError && error.status > 0 ? localText(` (${error.status})`, `（${error.status}）`) : ''
      failures.push(`${labels[key]}${status}${localText(': ', '：')}${detail}`)
    }
    settled.add(key)
    onProgress?.({ ...data }, [...failures], new Set(settled))
  }))
  return { data, failures }
}
