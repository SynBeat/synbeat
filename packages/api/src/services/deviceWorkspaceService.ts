import { randomUUID } from 'node:crypto'
import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { deviceWorkspaceGrantId, type AgentDeviceWorkspaceGrant, type ExecutionDeviceList } from '@synbeat/types'
import { organizationIdForUser } from '../middleware/auth.js'
import { CloudSandboxService } from './cloudSandboxService.js'
import { NODE_LEASE_MS, nodeSupportsHarness, type ExecutionNode } from './executionNodeService.js'
import { PrivateExecutionControlService } from './privateExecutionControlService.js'
import { RemoteToolQueueService } from './remoteToolQueueService.js'
import { NativeRuntimeConnectionService } from './nativeRuntimeConnectionService.js'

interface GrantRow {
  id: string
  agent_id: string
  workspace_ref: string
  workspace_name: string
  node_id: string
  read_only: number
  project_memory: number
  file_access: number
}
type ListedGrant = GrantRow & Pick<ExecutionNode, 'name' | 'heartbeat_at' | 'capabilities_json' | 'revoked'>
const PHONE_LEASE_MS = 90_000
const PHONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
const workspaceRef = (value: unknown): value is string => typeof value === 'string' && /^[\w.:-]{1,160}$/.test(value)

export class DeviceWorkspaceService {
  constructor(private readonly now = () => Date.now()) {}
  private get db() { return getRawDatabase() }
  private account(user: AuthUserRow): [string, number] {
    if (user.token_use === 'worker' || (user as AuthUserRow & { __jwtPayload?: { token_use?: string } }).__jwtPayload?.token_use === 'worker') {
      throw new HttpError(403, '设备管理需要用户身份。')
    }
    return [organizationIdForUser(user), user.id]
  }
  private agent(user: AuthUserRow, agent: string) {
    const [org] = this.account(user)
    if (!this.db.prepare('SELECT 1 FROM agents WHERE id=? AND organization_id=? AND created_by=?').get(agent, org, user.username)) {
      throw new HttpError(404, '智能体不存在。')
    }
  }
  private online(lastSeen: string, lease: number) { return Date.parse(lastSeen) > this.now() - lease }
  grants(user: AuthUserRow, agent?: string): AgentDeviceWorkspaceGrant[] {
    if (agent !== undefined) this.agent(user, agent)
    const rows = this.db.prepare(`
      SELECT g.*, EXISTS(SELECT 1 FROM device_workspace_file_access WHERE grant_id=g.id) AS file_access, n.name, n.heartbeat_at, n.capabilities_json, n.revoked FROM agent_device_workspace_grants g
      JOIN desktop_execution_nodes n ON n.id=g.node_id AND n.organization_id=g.organization_id AND n.user_id=g.user_id
      JOIN agents a ON a.id=g.agent_id AND a.organization_id=g.organization_id AND a.created_by=?
      WHERE g.organization_id=? AND g.user_id=? AND (? IS NULL OR g.agent_id=?)
      ORDER BY n.name, g.workspace_name, g.id
    `).all(user.username, ...this.account(user), agent ?? null, agent ?? null) as unknown as ListedGrant[]
    return rows.map(row => {
      const capabilities = JSON.parse(row.capabilities_json)
      return {
        id: row.id, agent_id: row.agent_id, device_id: row.node_id, device_name: row.name,
        workspace_id: row.workspace_ref, workspace_name: row.workspace_name,
        read_only: Boolean(row.read_only), project_memory: Boolean(row.project_memory), file_access: Boolean(row.file_access),
        online: !row.revoked && capabilities.remoteToolExecution === 1 && this.online(row.heartbeat_at, NODE_LEASE_MS),
        native_dsh: capabilities.privateTaskControl === 1 && capabilities.harnesses?.includes('dsh') === true,
      }
    })
  }
  devices(user: AuthUserRow): ExecutionDeviceList {
    const account = this.account(user)
    const nodes = this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE organization_id=? AND user_id=? ORDER BY name,id').all(...account) as unknown as ExecutionNode[]
    const phones = this.db.prepare('SELECT device_id AS id,platform,last_seen_at FROM mobile_client_presence WHERE organization_id=? AND user_id=? AND last_seen_at>? ORDER BY last_seen_at DESC').all(...account, new Date(this.now() - PHONE_RETENTION_MS).toISOString()) as unknown as Omit<ExecutionDeviceList['phones'][number], 'online'>[]
    return {
      cloud_available: new CloudSandboxService().available(),
      computers: nodes.map(node => ({ id: node.id, name: node.name, platform: JSON.parse(node.capabilities_json).platform, online: !node.revoked && this.online(node.heartbeat_at, NODE_LEASE_MS), last_seen_at: node.heartbeat_at })),
      phones: phones.map(phone => ({ ...phone, online: this.online(phone.last_seen_at, PHONE_LEASE_MS) })),
      grants: this.grants(user),
    }
  }
  removePhone(user: AuthUserRow, id: string) {
    const account = this.account(user)
    if (!uuid(id)) throw new HttpError(422, '设备信息无效。')
    this.db.transaction(() => {
      const row = this.db.prepare('SELECT last_seen_at FROM mobile_client_presence WHERE organization_id=? AND user_id=? AND device_id=?').get(...account, id) as { last_seen_at: string } | undefined
      if (row && this.online(row.last_seen_at, PHONE_LEASE_MS)) throw new HttpError(409, '手机仍在线，请稍后再移除记录。')
      this.db.prepare('DELETE FROM mobile_client_presence WHERE organization_id=? AND user_id=? AND device_id=?').run(...account, id)
    }).immediate()
  }
  touchPhone(user: AuthUserRow, value: Record<string, unknown>) {
    const account = this.account(user)
    if (!uuid(value.id) || (value.platform !== 'android' && value.platform !== 'ios' && value.platform !== 'web')) throw new HttpError(422, '设备信息无效。')
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM mobile_client_presence WHERE organization_id=? AND user_id=? AND last_seen_at<=?').run(...account, new Date(this.now() - PHONE_RETENTION_MS).toISOString())
      this.db.prepare('INSERT INTO mobile_client_presence VALUES (?,?,?,?,?) ON CONFLICT(organization_id,user_id,device_id) DO UPDATE SET platform=excluded.platform,last_seen_at=excluded.last_seen_at').run(...account, value.id, value.platform, new Date(this.now()).toISOString())
      this.db.prepare('DELETE FROM mobile_client_presence WHERE organization_id=? AND user_id=? AND device_id IN (SELECT device_id FROM mobile_client_presence WHERE organization_id=? AND user_id=? ORDER BY last_seen_at DESC, device_id LIMIT -1 OFFSET 20)').run(...account, ...account)
    }).immediate()
  }
  authorize(user: AuthUserRow, node: ExecutionNode, value: Record<string, unknown>) {
    const { id, agent_id, workspace_ref, workspace_name, read_only, project_memory, file_access = false } = value
    if (typeof file_access !== 'boolean') throw new HttpError(422, '文件访问授权格式无效。')
    if (!uuid(id) || !workspaceRef(agent_id) || !workspaceRef(workspace_ref) || typeof workspace_name !== 'string' || !workspace_name.trim() || workspace_name.length > 120 || typeof read_only !== 'boolean' || typeof project_memory !== 'boolean') {
      throw new HttpError(422, '工作空间授权格式无效。')
    }
    const account = this.account(user)
    this.db.transaction(() => {
      this.agent(user, agent_id)
      const currentNode = this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE id=? AND organization_id=? AND user_id=? AND epoch=? AND revoked=0').get(node.id, ...account, node.epoch) as ExecutionNode | undefined
      if (!currentNode || JSON.parse(currentNode.capabilities_json).remoteToolExecution !== 1) throw new HttpError(409, '此电脑的执行服务尚未就绪。')
      if (file_access && JSON.parse(currentNode.capabilities_json).deviceFiles !== 1) throw new HttpError(409, '请更新电脑 App 后启用文件访问。')
      const previous = this.db.prepare('SELECT * FROM agent_device_workspace_grants WHERE organization_id=? AND user_id=? AND agent_id=? AND node_id=? AND workspace_ref=?').get(...account, agent_id, node.id, workspace_ref) as GrantRow | undefined
      if (previous?.id === id) {
        if (previous.read_only === Number(read_only) && previous.project_memory === Number(project_memory) && previous.workspace_name === workspace_name && Boolean(this.db.prepare('SELECT 1 FROM device_workspace_file_access WHERE grant_id=?').get(id)) === file_access) return
        throw new HttpError(409, '授权内容已变化，请重新确认。')
      }
      if (previous) this.remove(previous.id)
      this.db.prepare('INSERT INTO agent_device_workspace_grants VALUES (?,?,?,?,?,?,?,?,?)').run(id, ...account, agent_id, node.id, workspace_ref, workspace_name, Number(read_only), Number(project_memory))
      if (file_access) this.db.prepare('INSERT INTO device_workspace_file_access VALUES (?)').run(id)
    }).immediate()
    return { id, ...(file_access ? { file_access: true } : {}) }
  }
  revoke(user: AuthUserRow, agent: string, id: string) {
    this.db.transaction(() => {
      this.agent(user, agent)
      if (this.db.prepare('SELECT 1 FROM agent_device_workspace_grants WHERE id=? AND agent_id=? AND organization_id=? AND user_id=?').get(id, agent, ...this.account(user))) this.remove(id)
    }).immediate()
  }
  private remove(id: string) {
    new RemoteToolQueueService(this.now).revokeWorkspaceGrant(id)
    new PrivateExecutionControlService(this.now).revokeWorkspaceGrant(id)
    this.db.prepare('DELETE FROM agent_device_workspace_grants WHERE id=?').run(id)
  }
  select(user: AuthUserRow, agent: string, sessionId: string, id: unknown, mode: unknown) {
    if (!uuid(id) || (mode !== 'cloud_loop' && mode !== 'device_loop')) throw new HttpError(422, '请选择已授权的工作空间和运行方式。')
    this.db.transaction(() => this.selectLocked(user, agent, sessionId, id, mode)).immediate()
  }
  private selectLocked(user: AuthUserRow, agent: string, sessionId: string, id: string, mode: 'cloud_loop' | 'device_loop') {
    const privateTasks = new PrivateExecutionControlService(this.now)
    privateTasks.session(user, agent, sessionId)
    const grant = this.db.prepare('SELECT * FROM agent_device_workspace_grants WHERE id=? AND agent_id=? AND organization_id=? AND user_id=?').get(id, agent, ...this.account(user)) as GrantRow | undefined
    if (!grant) throw new HttpError(404, '此智能体的工作空间授权已失效。')
    const node = this.db.prepare('SELECT * FROM desktop_execution_nodes WHERE id=? AND organization_id=? AND user_id=?').get(grant.node_id, ...this.account(user)) as ExecutionNode | undefined
    if (!node) throw new HttpError(409, '这台电脑的设备授权已失效。')
    const native = new NativeRuntimeConnectionService(this.now).binding(user, agent)
    if (native.access && (mode !== 'cloud_loop' || !native.connection || native.connection.revokedAt || native.connection.host.nodeId !== node.id)) {
      throw new HttpError(409, '请选择原生 Codex 所在电脑的工作目录。')
    }
    const current = mode === 'device_loop'
      ? this.db.prepare('SELECT consent_id FROM private_execution_bindings WHERE session_id=? AND enabled=1').get(sessionId)
      : this.db.prepare('SELECT consent_id FROM remote_tool_bindings WHERE session_id=? AND enabled=1').get(sessionId)
    if (deviceWorkspaceGrantId((current as { consent_id?: string } | undefined)?.consent_id) === id) return
    if (this.db.prepare("SELECT 1 FROM runs WHERE session_id=? AND state IN ('running','cancel_requested','cancel_failed')").get(sessionId)
      || this.db.prepare("SELECT 1 FROM private_execution_tasks WHERE session_id=? AND state IN ('queued','running','cancelling')").get(sessionId)
      || this.db.prepare("SELECT 1 FROM cloud_tool_tasks WHERE session_id=? AND (state IN ('running','cancelling') OR state='interrupted' AND reviewed=0)").get(sessionId)
      || this.db.prepare("SELECT 1 FROM native_runtime_tasks WHERE session_id=? AND state IN ('queued','running','cancelling','unknown')").get(sessionId)) {
      throw new HttpError(409, '请先停止当前任务并完成结果检查，再切换环境。')
    }
    const value = {
      agent_id: agent, session_id: sessionId, enabled: true, consent_id: `workspace-grant:${grant.id}:${randomUUID()}`,
      workspace_ref: grant.workspace_ref, workspace_name: grant.workspace_name,
      read_only: Boolean(grant.read_only), project_memory: Boolean(grant.project_memory),
    }
    if (mode === 'device_loop') {
      if (!nodeSupportsHarness(node, 'dsh')) throw new HttpError(422, '这台电脑的 App 未启用 DSH。')
      this.db.prepare('UPDATE remote_tool_bindings SET enabled=0 WHERE session_id=?').run(sessionId)
      privateTasks.bind(user, node, value, true)
    } else {
      if (JSON.parse(node.capabilities_json).remoteToolExecution !== 1) throw new HttpError(422, '这台电脑的工具服务不可用。')
      this.db.prepare('UPDATE private_execution_bindings SET enabled=0 WHERE session_id=?').run(sessionId)
      new RemoteToolQueueService(this.now).bind(user, node, value, true)
    }
  }
}
