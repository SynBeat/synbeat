import type { SharedConversationRun } from '@synbeat/types'
import { LocalDataError, PrivateStore } from './privateStore.js'
import type { HubMutation } from './privateAgentService.js'

export interface SharedSession {
  version?: number
  id: string; agent_id: string; title: string | null; created_at: string; workspace_id: string | null
  scope?: string; closed_at: string | null; execution_kind?: string; execution_device_id?: string; execution_preference?:'cloud_loop'|'device_loop'
}

/** Local replicas of Hub-owned conversations; task peers handle device result receipts. */
export class SharedConversations {
  private readonly lifetime = new AbortController()
  private readonly remote = new Map<string, SharedSession[]>()
  private readonly pulls = new Map<string,Promise<void>>()
  private readonly pulledAt = new Map<string,number>()
  private readonly refreshed = new Map<string, number>()
  constructor(private readonly store: PrivateStore,
    private readonly read: (path: string, signal?: AbortSignal) => Promise<Response>, private readonly write: HubMutation) {}
  close() { this.lifetime.abort() }
  private signal() { return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(15000)]) }
  private alive() { this.lifetime.signal.throwIfAborted(); this.store.assertOpen() }
  private async ok(response: Response) {
    this.alive()
    if (!response.ok) throw new LocalDataError(response.status, response.status === 410 ? '会话已在 Hub 删除，本机保留副本。' : '记录已保存在本机，Hub 同步未完成，请重试。')
    return response
  }
  invalidateList(agentId:string) { this.refreshed.delete(agentId) }
  async createHub(agentId:string,requestId:string) {
    let response:Response
    try{response=await this.write(`/api/agents/${encodeURIComponent(agentId)}/conversations`,{method:'POST',body:{request_id:requestId},signal:this.signal()})}
    catch{this.alive();throw new LocalDataError(503,'尚未收到 Hub 新会话确认，请重试；相同请求不会创建重复会话。')}
    this.alive()
    if(!response.ok){const value=await response.json().catch(()=>({})) as any;throw new LocalDataError(response.status,value.detail||'Hub 会话未能创建，请重试。')}
    const session=await response.json().catch(()=>{throw new LocalDataError(502,'Hub 会话回执无效，请重试确认同一会话。')}) as SharedSession
    if(!session||session.agent_id!==agentId||(session.execution_kind!=='hub-loop'&&session.execution_kind!=='hub-device')||typeof session.id!=='string'||!session.id||typeof session.workspace_id!=='string'||!session.workspace_id||session.scope!=='private')throw new LocalDataError(502,'Hub 会话创建回执不匹配。')
    this.store.importHubConversation(agentId,session)
    this.invalidateList(agentId)
    return {...session,system_session_id:session.id,shared:true,storage:'hub'}
  }
  async list(agentId: string, force = false) {
    // Avoid serial Hub reads on ordinary room/agent refreshes.
    if (force || !this.remote.has(agentId) || Date.now() - (this.refreshed.get(agentId) || 0) > 10000) {
      const response = await this.read(`/api/agents/${encodeURIComponent(agentId)}/sessions`, this.signal())
      await this.ok(response)
      const value = await response.json() as { items: SharedSession[] }
      this.alive()
      const items = value.items.filter(s => s.agent_id === agentId && s.scope !== 'group')
      this.remote.set(agentId, items); this.refreshed.set(agentId, Date.now())
      for (const session of items.filter(s => s.execution_kind==='hub-loop'||s.execution_kind==='hub-device')) {
        this.store.importHubConversation(agentId,session)
      }
      for (const session of this.store.sharedSessions(agentId)) {
        if (this.store.conversationLink(session.id)?.registered && !items.some(s => s.id === session.id)) this.store.conversationSyncFailed(session.id, '会话已在 Hub 删除，本机保留副本。', true)
      }
    }
    const local = this.store.sessions(agentId).filter(s => this.store.hubConversation(s.id) && !this.store.conversationLink(s.id)?.deleted).map(s=>{
      const remote=this.remote.get(agentId)?.find(r=>r.id===s.id)
      const hub=this.store.hubConversation(s.id)
      const consent=s.execution_preference==='cloud_loop'?this.store.cloudToolConsent(s.id):this.store.remoteConsent(s.id)
      return {...s,...(remote||{}),workspace_id:consent?.enabled?s.workspace_id:hub!.workspace_id,shared:true,storage:'hub' as const,execution_kind:hub!.kind}
    })
    const hub = (this.remote.get(agentId) || []).filter(s => !local.some(l => l.id === s.id)).map(s => ({ ...s, storage: 'hub' as const }))
    // A local transcript can be linked before the first task reaches the Hub.
    const links=this.store.nativeTasks.linkedConnections(agentId)
    return [...local, ...hub].map(s=>links.has(s.id)?{...s,native_connection_id:links.get(s.id)}:s)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
  }
  pull(agentId:string,sessionId:string,force=false):Promise<void>{
    const old=this.pulls.get(sessionId);if(old)return force?old.catch(()=>undefined).then(()=>this.pull(agentId,sessionId,true)):old
    if(!force&&Date.now()-(this.pulledAt.get(sessionId)||0)<10000)return Promise.resolve()
    this.pulledAt.set(sessionId,Date.now())
    const job=this.download(agentId,sessionId,force)
    this.pulls.set(sessionId,job)
    void job.then(()=>this.pulledAt.set(sessionId,Date.now())).finally(()=>this.pulls.delete(sessionId)).catch(()=>undefined)
    return job
  }
  private async download(agentId: string, sessionId: string, force=false) {
    const hub=this.store.hubConversation(sessionId)
    if(!hub)throw new LocalDataError(409, '会话尚未转换为 Hub 管理。')
    const sessions = await this.list(agentId,Boolean(hub))
    const session = sessions.find(s => s.id === sessionId)
    if (!session || hub && session.execution_kind!==hub.kind) throw new LocalDataError(hub?410:404, '会话不存在。')
    if(hub?.kind==='hub-loop')return
    if (!this.store.conversationLink(sessionId)?.registered) return
    const base = `/api/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}`
    const [runsResponse, messagesResponse] = await Promise.all([this.read(base + '/runs', this.signal()), this.read(base + '/messages', this.signal())])
    await this.ok(runsResponse); await this.ok(messagesResponse)
    const runs = await runsResponse.json() as { items: Array<{ run_id: string; history_order?:number; state: string; started_at: string; ended_at: string; failure_message?: string }> }
    const messages = await messagesResponse.json() as { items: Array<{ run_id: string } & SharedConversationRun['messages'][number]> }
    this.alive()
    const incoming = runs.items.filter(r => ['completed', 'failed', 'cancelled'].includes(r.state)).map(r => ({ id: r.run_id, history_order:r.history_order, state: r.state as SharedConversationRun['state'], started_at: r.started_at, ended_at: r.ended_at, failure_message: r.failure_message || '', messages: messages.items.filter(m => m.run_id === r.run_id) }))
    this.store.importSharedConversation(agentId, session, incoming)
  }
  async remoteRead(agentId: string, sessionId: string, operation: string, params?: URLSearchParams) {
    if (!['messages', 'runs'].includes(operation)) throw new LocalDataError(409, '此会话在云端执行，请在 Web 中继续，或新建本机会话。')
    const knownHubSession = this.store.hasSession(agentId,sessionId) && this.store.hubConversation(sessionId)
    if (!knownHubSession) {
      const list = await this.list(agentId)
      if (!list.some(s => s.id === sessionId && s.storage === 'hub')) throw new LocalDataError(404, '云端私聊不存在。')
    }
    const query = new URLSearchParams()
    if (operation === 'messages') for (const key of ['after','limit','revision']) {
      const value = params?.get(key)
      if (value != null) query.set(key,value)
    }
    const response = await this.read(`/api/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}/${operation}` + (query.size ? '?' + query.toString() : ''), this.signal())
    this.alive()
    return this.store.hubConversation(sessionId) ? response : this.ok(response)
  }
  async change(agentId: string, sessionId: string, method: 'PATCH' | 'DELETE', body?: unknown, version?: string) {
    const query = method === 'DELETE' && version !== undefined ? '?version=' + encodeURIComponent(version) : ''
    const response = await this.ok(await this.write(`/api/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}` + query, { method, body, signal: this.signal() }))
    this.refreshed.delete(agentId)
    return response
  }
}
