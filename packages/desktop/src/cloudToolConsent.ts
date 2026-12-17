import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { deviceWorkspaceGrantId, type RemoteToolRun } from '@synbeat/types'
import { DesktopDeviceFilePeer } from './deviceFilePeer.js'
import type { PrivateFiles } from './privateFiles.js'
import { LocalToolApprovals } from './localToolApprovals.js'
import { PrivateStore, LocalDataError } from './privateStore.js'
import { DesktopRemoteToolPeer } from './remoteToolPeer.js'
import type { RemoteToolSandboxFactory } from './remoteToolSandbox.js'

/** Profile-owned local consent. Hub membership and binding alone never grant filesystem authority. */
export class CloudToolConsent {
  readonly peer: DesktopRemoteToolPeer
  readonly filePeer?: DesktopDeviceFilePeer
  private readonly approvals = new LocalToolApprovals()
  constructor(private readonly store:PrivateStore,private readonly input:{organizationId:string;userId:string;files?:PrivateFiles;factory:RemoteToolSandboxFactory;workspace(id:string):string;busyAgents():string[]}) {
    this.peer=new DesktopRemoteToolPeer(store,{...input,authorizeRun:run=>this.authorize(run)})
    if (input.files) this.filePeer = new DesktopDeviceFilePeer({ ...input, files: input.files, authorize: request => {
      const { grant } = this.workspaceGrant(request.agentId, request.grantId, request.nodeId, request.workspaceId)
      if (!grant.file_access) throw new LocalDataError(403, '本机未授权跨端文件访问。')
      if (request.operation === 'upload' || request.operation === 'edit') {
        if (grant.read_only) throw new LocalDataError(403, '此文件夹为只读授权。')
        if (this.input.busyAgents().length || this.peer.busyAgents().length) throw new LocalDataError(409, '电脑正在执行任务，请结束后再保存文件。')
      }
    } })
  }
  private identity(path:string) {
    const stat=lstatSync(path)
    if(!stat.isDirectory()||stat.isSymbolicLink())throw new LocalDataError(409,'工作文件夹已变化，请重新授权。')
    return createHash('sha256').update(JSON.stringify([realpathSync(path),stat.dev,stat.ino])).digest('hex')
  }
  workspaceGrant(agent: string, grantOrConsentId: string, node: string, workspaceId: string) {
    this.store.profile(agent)
    const id = deviceWorkspaceGrantId(grantOrConsentId) ?? (grantOrConsentId.trim() || undefined)
    const grant = id && this.store.workspaceGrant(agent, id)
    if (!grant || !this.store.isSharedAgent(agent) || grant.node_id !== node || grant.workspace_id !== workspaceId) {
      throw new LocalDataError(403, '本机未授权智能体使用此工作空间。')
    }
    const workspace = this.input.workspace(grant.workspace_id)
    if (this.identity(workspace) !== grant.workspace_identity) throw new LocalDataError(409, '工作文件夹已被替换，请重新授权。')
    return { grant, workspace }
  }
  private async authorize(run:RemoteToolRun) {
    this.store.profile(run.scope.agentId)
    if (deviceWorkspaceGrantId(run.scope.consentId)) {
      const { grant, workspace } = this.workspaceGrant(run.scope.agentId, run.scope.consentId, run.scope.nodeId, run.scope.workspaceRef)
      if (grant.read_only && !run.readOnly || run.projectMemory && !grant.project_memory || this.input.busyAgents().includes(run.scope.agentId)) {
        throw new LocalDataError(403, '本机未授权智能体使用此工作空间。')
      }
      return { workspace, approve: (request: Parameters<LocalToolApprovals['request']>[1], signal: AbortSignal) => this.approvals.request(run.scope.sessionId, request, signal) }
    }
    const session=this.store.session(run.scope.agentId,run.scope.sessionId),c=this.store.cloudToolConsent(session.id)
    const link=this.store.conversationLink(session.id)
    if(!c?.enabled||!link?.registered||link.deleted||!this.store.isSharedAgent(run.scope.agentId)||c.node_id!==run.scope.nodeId||c.consent_id!==run.scope.consentId||c.workspace_id!==run.scope.workspaceRef||session.workspace_id!==c.workspace_id||c.read_only&&!run.readOnly||this.input.busyAgents().includes(run.scope.agentId))throw new LocalDataError(403,'本机未授权本轮云端工具执行。')
    if(run.projectMemory&&!this.store.projectMemoryConsent(session.id,c.consent_id))throw new LocalDataError(403,'本机未允许自动读取项目记忆。')
    const workspace=this.input.workspace(c.workspace_id)
    if(this.identity(workspace)!==c.workspace_identity)throw new LocalDataError(409,'工作文件夹已被替换，请重新授权。')
    return {workspace,approve:(request:Parameters<LocalToolApprovals['request']>[1],signal:AbortSignal)=>this.approvals.request(session.id,request,signal)}
  }
  status(agent:string,sid:string,grantOrConsentId?:string) {
    this.store.profile(agent)
    const grantId = deviceWorkspaceGrantId(grantOrConsentId) ?? (grantOrConsentId?.trim() || undefined)
    const grant = grantId && this.store.workspaceGrant(agent, grantId)
    if (grant && grant.node_id === this.peer.connection()?.nodeId) {
      return { enabled: true, workspace_grant_id: grant.id, consent_id: grantOrConsentId, read_only: Boolean(grant.read_only), project_memory: Boolean(grant.project_memory), connected: true, approvals: this.approvals.list().filter(a=>a.sessionId===sid) }
    }
    this.store.session(agent,sid)
    const c=this.store.cloudToolConsent(sid)
    return {enabled:Boolean(c?.enabled),consent_id:c?.enabled?c.consent_id:undefined,read_only:Boolean(c?.read_only),project_memory:Boolean(c?.enabled&&this.store.projectMemoryConsent(sid,c.consent_id)),connected:Boolean(this.peer.connection()),approvals:this.approvals.list().filter(a=>a.sessionId===sid)}
  }
  async grantWorkspace(agent: string, workspaceId: string, readOnly: boolean, projectMemory: boolean, fileAccess = false) {
    if (fileAccess && !this.filePeer) throw new LocalDataError(409, '请更新 Hub 和电脑 App 后启用跨端文件访问。')
    const node = this.peer.connection()
    const workspace = this.store.workspaceChoices(agent).items.find(item => item.id === workspaceId)
    if (!node) throw new LocalDataError(503, '本机工具服务正在连接，请稍后重试。')
    if(fileAccess&&node.control?.managedTasks===false&&!node.control.deviceFiles)throw new LocalDataError(409,'此 Hub 的设备文件通道尚未就绪。')
    if (!workspace || !this.store.isSharedAgent(agent)) throw new LocalDataError(403, '请先同步智能体并选择本机工作空间。')
    let id = randomUUID()
    const path = this.input.workspace(workspace.id)
    const identity=this.identity(path),versioned=node.control?.workspaceConsentVersion===2
    if(!versioned)this.store.saveWorkspaceGrant(agent, id, node.nodeId, workspace.id, identity, readOnly, projectMemory, fileAccess)
    const result = await this.peer.publishWorkspaceGrant({
      id, agent_id: agent, workspace_ref: workspace.id, workspace_name: workspace.name, read_only: readOnly, project_memory: projectMemory, file_access: fileAccess,
    })
    if(versioned){
      if(!result||typeof result.id!=='string'||!/^[a-f0-9-]{36}$/.test(result.id)||result.agent_id!==agent||result.node_id!==node.nodeId||result.node_epoch!==node.epoch||result.workspace_ref!==workspace.id||result.read_only!==readOnly||result.project_memory!==projectMemory||result.file_access!==fileAccess||!result.usable||this.peer.connection()?.epoch!==node.epoch||this.identity(path)!==identity)throw new LocalDataError(409,'空间或连接已变化，请重新授权。')
      id=result.id
      this.store.replaceWorkspaceGrant(agent,id,node.nodeId,workspace.id,identity,readOnly,projectMemory,fileAccess)
    }else if (result?.id !== id || fileAccess && result?.file_access !== true) throw new LocalDataError(409, 'Hub 尚未确认工作空间授权，请刷新后重试。')
    this.store.retireWorkspaceGrants(agent, workspace.id, node.nodeId, id)
    return { id }
  }
  decide(agent:string,sid:string,id:string,decision:unknown,digest:unknown) {
    this.store.session(agent,sid)
    const item=this.approvals.list().find(a=>a.id===id&&a.sessionId===sid)
    if(!item||item.actionDigest!==digest||item.createdAt+item.timeoutMs<=Date.now())throw new LocalDataError(409,'审批已结束或内容已变化。')
    this.approvals.decide(id,decision)
  }
  async allow(agent:string,sid:string,enabled:boolean,readOnly:boolean,projectMemory=false) {
    const reg=this.peer.connection(),previous=this.store.cloudToolConsent(sid)
    if(!reg&&enabled)throw new LocalDataError(503,'本机工具服务正在连接，请稍后重试。')
    const session=this.store.session(agent,sid),consent=randomUUID(),workspace=enabled?this.input.workspace(session.workspace_id):'',identity=enabled?this.identity(workspace):previous?.workspace_identity||''
    this.store.setCloudToolConsent(agent,sid,reg?.nodeId||previous?.node_id||'offline',false,consent,readOnly,identity)
    this.store.setProjectMemoryConsent(sid,consent,false)
    for(const approval of this.approvals.list())if(approval.sessionId===sid)this.approvals.decide(approval.id,'rejected')
    await this.peer.stopSession(sid)
    if(!reg)throw new LocalDataError(503,'本机授权已关闭，Hub 尚未连接；连接后请再次关闭服务器绑定。')
    const name=this.store.workspaceChoices(agent,sid).items.find(w=>w.id===session.workspace_id)?.name||'本机工作空间'
    const result=await this.peer.bind({agent_id:agent,session_id:sid,enabled,read_only:readOnly,project_memory:enabled&&projectMemory,consent_id:consent,workspace_ref:session.workspace_id,workspace_name:name})
    if(enabled&&projectMemory&&result?.binding?.projectMemory!==true)throw new LocalDataError(409,'Hub 尚未确认项目记忆授权，请更新 Hub 后重新授权。')
    const current=this.store.cloudToolConsent(sid),connection=this.peer.connection()
    if(current?.consent_id!==consent||connection?.nodeId!==reg.nodeId||connection.epoch!==reg.epoch||enabled&&(this.store.session(agent,sid).workspace_id!==session.workspace_id||this.identity(workspace)!==identity))throw new LocalDataError(409,'连接或目录已变化，请重新授权。')
    if(enabled){this.store.setProjectMemoryConsent(sid,consent,projectMemory);this.store.setCloudToolConsent(agent,sid,reg.nodeId,true,consent,readOnly,identity)}
    return result
  }
  async close(){this.approvals.clear();await Promise.all([this.peer.close(), this.filePeer?.close()])}
}
