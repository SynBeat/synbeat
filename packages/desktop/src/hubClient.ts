import { normalizeHubOrigin as hubOrigin } from '@synbeat/local-workspace/hubOrigin'
export { hubOrigin }

// Hub and App both use `user-root`; only this explicit alias bypasses the local root.
const cloudUserFiles = /^\/api\/workspace\/workspaces\/hub:user-root\/files(?:\/(?:directory|tree|read|download|new|content))?$/

export interface DesktopIdentity {
  personal_storage_origin?: string
  user_id: string
  username: string
  organization_id: string
  role: string
  membership_role: string
  email: string
  avatar_data_url?: string | null
  hub_capabilities?: { postgres_identity_preview?: boolean; legacy_context_history?: boolean; agent_home?: boolean; agent_routines?: boolean; runtime_administration?: boolean; working_copy_files?: boolean; durable_events?:boolean; unsafe_bypass_allowed: boolean; cloud_permission_modes?: boolean; shared_private_conversations?: boolean; private_execution_control?: boolean; remote_tool_execution?: boolean; device_file_access?: boolean; hub_private_conversations?:boolean; hub_device_conversations?:boolean; hub_execution_harnesses?:string[]; hub_dsh_conversations?:boolean; hub_opencode_conversations?:boolean; native_review_scope?:boolean }
}

function identity(value: Record<string, unknown>): DesktopIdentity {
  for (const key of ['user_id', 'username', 'organization_id']) if (typeof value[key] !== 'string' || !value[key] || String(value[key]).length > 256) throw new Error('Invalid Hub identity.')
  const hubConversations=(value.hub_capabilities as {hub_private_conversations?:unknown}|undefined)?.hub_private_conversations===true
  const harnesses=(value.hub_capabilities as {hub_execution_harnesses?:unknown}|undefined)?.hub_execution_harnesses
  return { personal_storage_origin: typeof value.personal_storage_origin === "string" ? value.personal_storage_origin : undefined, user_id: String(value.user_id), username: String(value.username), organization_id: String(value.organization_id),
    role: String(value.role || 'user'), membership_role: String(value.membership_role || 'member'), email: String(value.email || ''),
    avatar_data_url: typeof value.avatar_data_url === 'string' ? value.avatar_data_url : null,
    hub_capabilities: { postgres_identity_preview:(value.hub_capabilities as {postgres_identity_preview?:unknown}|undefined)?.postgres_identity_preview===true, legacy_context_history:(value.hub_capabilities as {legacy_context_history?:unknown}|undefined)?.legacy_context_history===true, agent_home:(value.hub_capabilities as {agent_home?:unknown}|undefined)?.agent_home===true, agent_routines:(value.hub_capabilities as {agent_routines?:unknown}|undefined)?.agent_routines===true, runtime_administration:(value.hub_capabilities as {runtime_administration?:unknown}|undefined)?.runtime_administration===true, working_copy_files:(value.hub_capabilities as {working_copy_files?:unknown}|undefined)?.working_copy_files===true, ...(Array.isArray(harnesses)?{hub_execution_harnesses:harnesses.filter((kind):kind is string=>typeof kind==='string')}:{}), hub_dsh_conversations:(value.hub_capabilities as {hub_dsh_conversations?:unknown}|undefined)?.hub_dsh_conversations===true, durable_events:(value.hub_capabilities as {durable_events?:unknown}|undefined)?.durable_events===true, device_file_access:(value.hub_capabilities as {device_file_access?:unknown}|undefined)?.device_file_access===true, cloud_permission_modes:(value.hub_capabilities as {cloud_permission_modes?:unknown}|undefined)?.cloud_permission_modes===true, hub_private_conversations:hubConversations, hub_device_conversations:(value.hub_capabilities as {hub_device_conversations?:unknown}|undefined)?.hub_device_conversations===true, hub_opencode_conversations:(value.hub_capabilities as {hub_opencode_conversations?:unknown}|undefined)?.hub_opencode_conversations===true, remote_tool_execution:(value.hub_capabilities as {remote_tool_execution?:unknown}|undefined)?.remote_tool_execution===true, private_execution_control:(value.hub_capabilities as {private_execution_control?:unknown}|undefined)?.private_execution_control===true, shared_private_conversations: (value.hub_capabilities as { shared_private_conversations?: unknown } | undefined)?.shared_private_conversations === true, unsafe_bypass_allowed: (value.hub_capabilities as { unsafe_bypass_allowed?: unknown } | undefined)?.unsafe_bypass_allowed === true, ...((value.hub_capabilities as { native_review_scope?: unknown } | undefined)?.native_review_scope === true ? { native_review_scope: true as const } : {}) } }
}

/** Fixed-Hub HTTP gateway. Tokens exist only in main-process memory in this first desktop cut. */
export class DesktopHubClient {
  readonly origin: string
  private token = ''
  private controller = new AbortController()
  private session?: DesktopIdentity
  private authentication = false
  private revision = 0
  private ending?: Promise<void>
  constructor(url: string, private readonly hooks: {
    cloudOnly?: boolean
    trustedHttpOrigins?: readonly string[]
    fetch?: typeof fetch
    endSession(): Promise<void>
    startSession(identity: DesktopIdentity): Promise<void>
    localRequest?(request: Request): Promise<Response | undefined>
  }) { this.origin = hubOrigin(url, hooks.trustedHttpOrigins) }
  userToken = () => this.token
  get currentIdentity() { return !this.ending && this.session ? { ...this.session } : null }
  logout(): Promise<void> {
    this.revision += 1
    if (this.ending) return this.ending
    // Close native authority before replacing credentials; abort old HTTP streams.
    this.controller.abort()
    this.ending = (async () => {
      try { await this.hooks.endSession() }
      finally { this.token = ''; this.session = undefined; this.controller = new AbortController() }
    })().finally(() => { this.ending = undefined })
    return this.ending
  }
  private async authenticate(path: string, request: Request): Promise<Response> {
    if (this.authentication) return Response.json({ detail: '登录操作正在进行，请稍候。' }, { status: 409 })
    this.authentication = true
    const previous = this.token
    try {
      const body = await request.text()
      if (body.length > 8192) return Response.json({ detail: '登录请求过大。' }, { status: 413 })
      await this.logout()
      const revision = this.revision
      const response = await (this.hooks.fetch ?? fetch)(this.origin + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { 'Content-Type': 'application/json', ...(previous && path !== '/api/hub/auth/login' ? { Authorization: `Bearer ${previous}` } : {}) }, body,
      })
      if (!response.ok) {
        const failure = await response.json().catch(() => null) as { detail?: unknown } | null
        return Response.json({ detail: typeof failure?.detail === 'string' ? failure.detail.slice(0, 500) : 'Hub 未接受登录请求。' }, { status: response.status })
      }
      const value = await response.json() as Record<string, unknown>
      if (typeof value.access_token !== 'string' || !value.access_token) throw new Error('Missing Hub token.')
      const verified = await (this.hooks.fetch ?? fetch)(this.origin + '/api/hub/auth/me', {
        redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { Authorization: `Bearer ${value.access_token}` },
      })
      if (!verified.ok) throw new Error('Hub identity verification failed.')
      const user = identity(await verified.json() as Record<string, unknown>)
      if (revision !== this.revision || request.signal.aborted) throw new Error('Desktop authentication was cancelled.')
      this.token = value.access_token; this.session = user
      await this.hooks.startSession(user)
      if (revision !== this.revision || request.signal.aborted) throw new Error('Desktop authentication was cancelled.')
      return Response.json(user, { headers: { 'Cache-Control': 'no-store' } })
    } catch {
      await this.logout()
      return Response.json({ detail: '无法完成桌面登录，请检查 Hub 地址与连接。' }, { status: 502 })
    } finally { this.authentication = false }
  }
  async proxy(request: Request): Promise<Response> {
    const url = new URL(request.url)
    let path: string
    try { path = decodeURIComponent(url.pathname) } catch { return new Response(null, { status: 403 }) }
    if (url.protocol !== 'synbeat:' || url.hostname !== 'team' || url.username || url.password || url.port || !path.startsWith('/api/') || (path.startsWith('/api/internal/') || path.startsWith('/api/hub/runtime/nodes')) || path.split('/').includes('..') || path.includes('\\')) return new Response(null, { status: 403 })
    if (url.pathname === '/api/desktop/logout' && request.method === 'POST') { await this.logout(); return Response.json({ ok: true }) }
    if (request.method === 'POST' && (['/api/hub/auth/login', '/api/hub/auth/register'].includes(url.pathname) || /^\/api\/hub\/organizations\/[^/]+\/switch$/.test(url.pathname))) return this.authenticate(url.pathname, request)
    if (request.method === 'GET' && url.pathname === '/api/hub/auth/registration' && !url.search) {
      try {
        const response = await (this.hooks.fetch ?? fetch)(this.origin + url.pathname, { redirect: 'error', signal: request.signal })
        if (!response.ok) return new Response(null, { status: response.status })
        const { mode } = await response.json()
        if (mode !== 'open' && mode !== 'invite-only') return new Response(null, { status: 502 })
        return Response.json({ mode }, { headers: { 'Cache-Control': 'no-store' } })
      } catch { return new Response(null, { status: 502 }) }
    }
    if (!this.token || this.authentication || this.ending) return Response.json({ detail: '请先登录。' }, { status: 401 })
    if (url.pathname.startsWith('/api/hub/auth/') && url.pathname !== '/api/hub/auth/me' && !url.pathname.startsWith('/api/hub/auth/me/')) return new Response(null, { status: 403 })
    if (!['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method) || url.searchParams.has('token') || url.searchParams.has('access_token')) return new Response(null, { status: 403 })
    const cloudFiles = cloudUserFiles.test(path)
    const localEpoch = this.controller
    let local: Response | undefined
    try { if (!cloudFiles) local = await this.hooks.localRequest?.(request) }
    catch { return Response.json({ detail: '本机资料服务暂时不可用。' }, { status: 503 }) }
    if (localEpoch !== this.controller || localEpoch.signal.aborted) return Response.json({ detail: '登录状态已变化。' }, { status: 401 })
    if (local) return local
    // A closed/unavailable local service is never a reason to upload private data.
    if (path.startsWith('/api/desktop/') || /^\/api\/workspace\/workspaces\/(?:local-agent:|local-space:|local-group:|legacy:)/.test(path) || (!this.hooks.cloudOnly && /^\/api\/workspace\/workspaces\/user-root(?:\/|$)/.test(path))) return Response.json({ detail: '本机资料服务尚未就绪。' }, { status: 503 })
    const headers = new Headers({ Authorization: `Bearer ${this.token}` })
    for (const name of ['content-type', 'accept', 'range', 'if-none-match']) if (request.headers.has(name)) headers.set(name, request.headers.get(name)!)
    if(path.startsWith('/api/hub/runtime/private-model/'))for(const name of ['anthropic-version','anthropic-beta','x-synbeat-run-id','x-synbeat-agent-id']){const value=request.headers.get(name);if(value&&value.length<=512)headers.set(name,value)}
    const epoch = this.controller
    try {
      const bytes = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined
      if (bytes && bytes.byteLength > 32 * 1024 * 1024) return new Response(null, { status: 413 })
      const upstreamPath = cloudFiles ? path.replace('/hub:user-root/', '/user-root/') : url.pathname
      const response = await (this.hooks.fetch ?? fetch)(this.origin + upstreamPath + url.search, {
        method: request.method, headers, body: bytes, redirect: 'error', signal: AbortSignal.any([request.signal, epoch.signal]),
      })
      // Execution teardown may be waiting for this request to return (e.g. Provider lookup).
      // Revoke synchronously, but do not create a request -> logout -> run -> request deadlock.
      if (response.status === 401 && epoch === this.controller) void this.logout().catch(() => undefined)
      const publicHeaders = new Headers()
      for (const name of ['content-type', 'content-disposition', 'cache-control', 'etag', 'x-accel-buffering']) if (response.headers.has(name)) publicHeaders.set(name, response.headers.get(name)!)
      publicHeaders.set('Cache-Control', 'no-store')
      return new Response(response.body, { status: response.status, headers: publicHeaders })
    } catch { return Response.json({ detail: '无法连接 SynBeat Hub。' }, { status: 502 }) }
  }
}
