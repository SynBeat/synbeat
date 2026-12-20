import { LocalDataError, PrivateStore, type PrivateAgentProfile } from './privateStore.js'
import { collaborationIdentity, importPrivateAgent, privateAgentProfile } from './privateAgents.js'

export type HubMutation = (path: string, input: { method: 'POST' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal }) => Promise<Response>
export class PrivateAgentService {
  private readonly publishing = new Map<string, Promise<{ id: string }>>()
  constructor(private readonly store: PrivateStore, private readonly owner: string, private readonly readHub: (path: string) => Promise<Response>, private readonly writeHub?: HubMutation, private readonly shared = false) {}
  importOnce(value: Record<string, unknown>) {
    const id = String(value.id || '')
    if (!this.store.hasProfile(id)) this.store.saveProfile(importPrivateAgent(value, this.owner))
  }
  async ensure(id: string) {
    this.store.assertOpen()
    if (this.store.hasProfile(id)) return this.store.profile(id)
    const response = await this.readHub(`/api/agents/${encodeURIComponent(id)}`)
    this.store.assertOpen()
    if (!response.ok) throw new LocalDataError(response.status, '无法访问此智能体。')
    const value = await response.json() as Record<string, unknown>
    this.store.assertOpen()
    if (value.id !== id) throw new LocalDataError(403, '智能体身份不匹配。')
    this.importOnce(value)
    return this.store.profile(id)
  }
  async list() {
    const response = await this.readHub('/api/agents').catch(() => undefined)
    this.store.assertOpen()
    if (response?.ok) {
      const value = await response.json() as { items: Array<Record<string, unknown>> }
      this.store.assertOpen()
      for (const agent of value.items) {
        this.importOnce(agent)
        try {
          const local = this.store.profile(String(agent.id))
          const nativeRuntimeConnectionId = typeof agent.nativeRuntimeConnectionId === 'string' || agent.nativeRuntimeConnectionId === null ? agent.nativeRuntimeConnectionId : local.nativeRuntimeConnectionId
          const nativeRuntimeRevision = typeof agent.nativeRuntimeRevision === 'number' ? agent.nativeRuntimeRevision : local.nativeRuntimeRevision
          const nativeHarness = agent.nativeHarness === 'codex' || agent.nativeHarness === 'claude-code' ? agent.nativeHarness : nativeRuntimeConnectionId ? local.nativeHarness : null
          const hubRevision = typeof agent.revision === 'number' ? agent.revision : local.hubRevision
          const name = this.shared ? String(agent.name) : local.name
          const avatarDataUrl = this.shared ? agent.avatarDataUrl as string || null : local.avatarDataUrl
          if (local.name !== name || local.avatarDataUrl !== avatarDataUrl || local.nativeRuntimeConnectionId !== nativeRuntimeConnectionId || local.nativeRuntimeRevision !== nativeRuntimeRevision || local.nativeHarness !== nativeHarness || local.hubRevision !== hubRevision) {
            this.store.saveProfile({ ...local, name, avatarDataUrl, nativeRuntimeConnectionId, nativeRuntimeRevision, nativeHarness, hubRevision, revision: local.revision + 1, updatedAt: new Date().toISOString() })
          }
          if (this.shared) this.store.markSharedAgent(local.id)
        } catch (e) { if (!(e instanceof LocalDataError && e.status === 404)) throw e }
      }
      if(this.shared)for(const local of this.store.profiles())if(this.store.isSharedAgent(local.id)&&!value.items.some(a=>a.id===local.id))this.store.deleteProfile(local.id)
    }
    return this.store.profiles()
  }
  create(input: Record<string, unknown>) { return this.store.saveProfile(privateAgentProfile(input, this.owner)) }
  async createShared(input:Record<string,unknown>){
    const profile=privateAgentProfile(input,this.owner)
    if(!this.writeHub)throw new LocalDataError(503,'Hub 连接未就绪。')
    const response=await this.writeHub('/api/agents',{method:'POST',body:collaborationIdentity(profile)})
    this.store.assertOpen()
    if(!response.ok)throw new LocalDataError(response.status,'智能体身份未能保存到 Hub，请重试。')
    const value=await response.json() as {id:string}
    if(value.id!==profile.id)throw new LocalDataError(502,'智能体身份不匹配。')
    this.store.saveProfile(profile);this.store.markSharedAgent(profile.id);return profile
  }
  async remove(id:string){
    await this.ensure(id)
    if(this.shared&&this.store.isSharedAgent(id)){
      const response=await this.writeHub?.('/api/agents/'+encodeURIComponent(id),{method:'DELETE'})
      this.store.assertOpen()
      if(!response?.ok&&response?.status!==404)throw new LocalDataError(response?.status||503,'Hub 身份删除失败，请重试。')
    }
    this.store.deleteProfile(id)
  }
  async update(id: string, input: Record<string, unknown>) {
    const existing = await this.ensure(id)
    if (input.expected_revision !== undefined && !Number.isSafeInteger(input.expected_revision)) throw new LocalDataError(422, '智能体版本无效。')
    const profile=privateAgentProfile(input,this.owner,existing)
    if(input.expected_revision!==undefined&&input.expected_revision!==existing.revision)throw new LocalDataError(409,'智能体已修改，请刷新后重试。')
    if (input.runtime_binding !== undefined) {
      if(!this.shared || !this.store.isSharedAgent(id) || !existing.hubRevision)throw new LocalDataError(409,'请刷新智能体并确认 Hub 已更新。')
      const runtime = input.runtime_binding as {connection_id?:unknown; expected_revision?:unknown}
      if (!runtime || (runtime.connection_id!==null && typeof runtime.connection_id!=='string') || !Number.isSafeInteger(runtime.expected_revision))throw new LocalDataError(422,'运行方式无效。')
      // Private prompt and local harness settings are not part of the Hub identity.
      const response=await this.writeHub?.('/api/agents/'+encodeURIComponent(id),{method:'PATCH',body:{
        name:profile.name,avatar_data_url:profile.avatarDataUrl,expected_revision:existing.hubRevision,
        runtime_binding:{connection_id:runtime.connection_id,expected_revision:runtime.expected_revision},
        ...(runtime.connection_id===null?{harness_kind:profile.harnessKind,llm_provider:profile.llmProvider,llm_model:profile.llmModel}:{})
      }})
      if(!response?.ok)throw new LocalDataError(response?.status||503,'运行方式未切换。请检查连接、未结束的任务并刷新资料。')
      const saved=await response.json() as Partial<PrivateAgentProfile>
      if(saved.id!==id||saved.nativeRuntimeConnectionId!==runtime.connection_id)throw new LocalDataError(409,'请刷新后核对运行方式。')
      return this.store.saveProfile({...profile,hubRevision:saved.revision,nativeRuntimeConnectionId:saved.nativeRuntimeConnectionId,nativeRuntimeRevision:saved.nativeRuntimeRevision,nativeHarness:saved.nativeHarness},existing.revision)
    }
    if(this.shared&&this.store.isSharedAgent(id)&&('name' in input||'avatar_data_url' in input)){
      const response=await this.writeHub?.('/api/agents/'+encodeURIComponent(id),{method:'PATCH',body:{name:profile.name,avatar_data_url:profile.avatarDataUrl}})
      this.store.assertOpen();if(!response?.ok)throw new LocalDataError(response?.status||503,'Hub 身份更新失败，请重试。')
    }
    return this.store.saveProfile(profile,(input.expected_revision as number|undefined)??existing.revision)
  }
  async publishIdentity(id: string) {
    const previous = this.publishing.get(id)
    if (previous) return previous
    const pending = this.registerIdentity(id)
    this.publishing.set(id, pending)
    try { return await pending } finally { if (this.publishing.get(id) === pending) this.publishing.delete(id) }
  }
  private async registerIdentity(id: string) {
    const profile = await this.ensure(id)
    const existing = await this.readHub(`/api/agents/${encodeURIComponent(id)}`)
    this.store.assertOpen()
    if (existing.ok) {
      const value = await existing.json() as { id?: string }; this.store.assertOpen()
      if (value.id !== id) throw new LocalDataError(502, '智能体身份不匹配。')
      if(this.shared)this.store.markSharedAgent(id)
      return { id } // Preserve all existing group behavior and configuration.
    }
    if(existing.status===404&&this.shared&&this.store.isSharedAgent(id))throw new LocalDataError(410,'智能体已在 Hub 删除，不会重新创建。')
    if (existing.status !== 404) throw new LocalDataError(existing.status, '暂时无法邀请此智能体。')
    if (!this.writeHub) throw new LocalDataError(503, '暂时无法邀请此智能体。')
    const response = await this.writeHub('/api/agents', { method: 'POST', body: collaborationIdentity(profile) })
    this.store.assertOpen()
    if (!response.ok) {
      // Classify known Hub validation failures; never echo arbitrary diagnostics.
      const error=await response.json().catch(()=>null) as {detail?:unknown}|null
      const detail=typeof error?.detail==='string'?error.detail:''
      if(response.status===422&&detail.includes('组织内智能体名称不能重复'))throw new LocalDataError(422,`组织内已存在同名智能体「${profile.name}」，请先在智能体设置中修改名称，再邀请加入团队。`)
      if(response.status===403&&detail==='无权使用该模型凭证。')throw new LocalDataError(403,'此智能体配置的模型凭证不可用，请检查模型服务授权后再邀请。')
      if(response.status===400&&detail.startsWith('Invalid harness_kind:'))throw new LocalDataError(400,'服务器尚不支持此智能体引擎，请更新 Hub 后再邀请。')
      throw new LocalDataError(response.status, '无法邀请此智能体，请检查名称及模型服务授权，或稍后重试。')
    }
    const value = await response.json() as { id?: string }
    this.store.assertOpen()
    if (value.id !== id) throw new LocalDataError(502, '智能体身份不匹配。')
    if(this.shared)this.store.markSharedAgent(id)
    return { id }
  }
}
