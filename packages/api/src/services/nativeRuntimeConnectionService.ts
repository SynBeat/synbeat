import { randomUUID } from 'node:crypto'
import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import type { AgentRuntimeBinding, NativeRuntimeConnection } from '@synbeat/types'
import { organizationIdForUser } from '../middleware/auth.js'

interface ConnectionRow {
  id: string; organization_id: string; owner_user_id: number; node_id: string
  harness_kind: 'codex' | 'claude-code'; created_at: string; revoked_at: string | null
}
interface BindingRow { connection_id: string | null; revision: number }
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value)

export class NativeRuntimeConnectionService {
  constructor(private readonly now = () => Date.now()) {}
  private get db() { return getRawDatabase() }
  private account(user: AuthUserRow) {
    if (user.token_use === 'worker' || (user as AuthUserRow & { __jwtPayload?: { token_use?: string } }).__jwtPayload?.token_use === 'worker') throw new HttpError(403, '原生连接管理需要用户身份。')
    return organizationIdForUser(user)
  }
  private agent(user: AuthUserRow, id: string) {
    const org = this.account(user)
    if (!identifier(id) || !this.db.prepare('SELECT 1 FROM agents WHERE id=? AND organization_id=? AND created_by=?').get(id, org, user.username)) throw new HttpError(404, '智能体不存在。')
    return org
  }
  private row(user: AuthUserRow, id: string) {
    const org = this.account(user)
    const row = this.db.prepare('SELECT * FROM native_runtime_connections WHERE id=? AND organization_id=? AND owner_user_id=?').get(id, org, user.id) as ConnectionRow | undefined
    if (!row) throw new HttpError(404, '原生连接不存在。')
    return row
  }
  private view(row: ConnectionRow): NativeRuntimeConnection {
    const node = this.db.prepare('SELECT name,heartbeat_at,revoked FROM desktop_execution_nodes WHERE id=? AND organization_id=? AND user_id=?')
      .get(row.node_id, row.organization_id, row.owner_user_id) as { name: string; heartbeat_at: string; revoked: number } | undefined
    const online = Boolean(node && !node.revoked && Date.parse(node.heartbeat_at) > this.now() - 45_000)
    return { id: row.id, organizationId: row.organization_id, ownerUserId: row.owner_user_id, harnessKind: row.harness_kind,
      host: { kind: 'device', nodeId: row.node_id, name: node?.name || '原设备不可用', online },
      status: row.revoked_at ? 'revoked' : online ? 'online' : 'offline',
      createdAt: row.created_at, revokedAt: row.revoked_at }
  }
  list(user: AuthUserRow) {
    const org = this.account(user)
    return (this.db.prepare('SELECT * FROM native_runtime_connections WHERE organization_id=? AND owner_user_id=? ORDER BY created_at,id').all(org, user.id) as ConnectionRow[]).map(row => this.view(row))
  }
  register(user: AuthUserRow, input: unknown) {
    const org = this.account(user)
    if (!record(input) || Object.keys(input).some(key => !['device_id', 'harness_kind'].includes(key))
      || typeof input.device_id !== 'string' || !/^desktop-[a-f0-9-]{36}$/.test(input.device_id) || (input.harness_kind !== 'codex' && input.harness_kind !== 'claude-code')) throw new HttpError(422, '请选择已登记的电脑和支持的原生工具。')
    return this.db.transaction(() => {
      const node = this.db.prepare('SELECT id FROM desktop_execution_nodes WHERE organization_id=? AND user_id=? AND device_id=? AND revoked=0')
        .get(org, user.id, input.device_id) as { id: string } | undefined
      if (!node) throw new HttpError(409, '请先让这台电脑连接 Team 执行服务，再保存原生连接。')
      const existing = this.db.prepare("SELECT * FROM native_runtime_connections WHERE organization_id=? AND owner_user_id=? AND node_id=? AND harness_kind=? AND revoked_at IS NULL")
        .get(org, user.id, node.id, input.harness_kind) as ConnectionRow | undefined
      if (existing) return this.view(existing)
      const id = randomUUID(), created = new Date(this.now()).toISOString()
      this.db.prepare("INSERT INTO native_runtime_connections(id,organization_id,owner_user_id,node_id,harness_kind,created_at) VALUES (?,?,?,?,?,?)").run(id, org, user.id, node.id, input.harness_kind, created)
      return this.view(this.row(user, id))
    }).immediate()
  }
  revoke(user: AuthUserRow, id: string) {
    return this.db.transaction(() => {
      const row = this.row(user, id)
      // Keep bindings intact: revocation must never reactivate a managed billing source.
      this.db.prepare('UPDATE native_runtime_connections SET revoked_at=COALESCE(revoked_at,?) WHERE id=?').run(new Date(this.now()).toISOString(), row.id)
      return this.view(this.row(user, id))
    }).immediate()
  }
  binding(user: AuthUserRow, agentId: string): AgentRuntimeBinding {
    const org = this.agent(user, agentId)
    const row = this.db.prepare('SELECT connection_id,revision FROM agent_runtime_bindings WHERE organization_id=? AND agent_id=?').get(org, agentId) as BindingRow | undefined
    const connectionRow = row?.connection_id ? this.db.prepare('SELECT * FROM native_runtime_connections WHERE id=? AND organization_id=? AND owner_user_id=?').get(row.connection_id, org, user.id) as ConnectionRow | undefined : undefined
    const connection = connectionRow ? this.view(connectionRow) : null
    return { agentId, revision: row?.revision ?? 0, access: row?.connection_id ? { mode: 'native_runtime', connectionId: row.connection_id } : null, connection }
  }
  private assertIdle(org: string, agentId: string) {
    const queries = [
      "SELECT 1 FROM native_runtime_tasks WHERE organization_id=? AND agent_id=? AND state IN ('queued','running','cancelling','unknown')",
      "SELECT 1 FROM runs r JOIN sessions s ON s.id=r.session_id AND s.organization_id=r.organization_id WHERE s.organization_id=? AND s.agent_id=? AND r.state IN ('running','cancel_requested','cancel_failed')",
      "SELECT 1 FROM desktop_execution_runs WHERE organization_id=? AND agent_id=? AND state IN ('queued','claimed','cancel_requested')",
      "SELECT 1 FROM private_execution_tasks WHERE organization_id=? AND agent_id=? AND state IN ('queued','running','cancelling')",
      "SELECT 1 FROM cloud_tool_tasks WHERE organization_id=? AND agent_id=? AND (state IN ('running','cancelling') OR state='interrupted' AND reviewed=0)",
      "SELECT 1 FROM remote_tool_runs WHERE organization_id=? AND agent_id=? AND state IN ('active','review')",
      "SELECT 1 FROM team_room_agent_jobs WHERE organization_id=? AND agent_id=? AND status IN ('queued','retry_wait','running','cancel_requested')",
    ]
    if (queries.some(sql => this.db.prepare(sql + ' LIMIT 1').get(org, agentId))) throw new HttpError(409, '智能体有在途任务或待确认的执行结果，请先处理后再切换执行来源。')
  }
  bind(user: AuthUserRow, agentId: string, input: unknown): AgentRuntimeBinding {
    const org = this.agent(user, agentId)
    if (!record(input) || Object.keys(input).some(key => !['connection_id', 'expected_revision'].includes(key))
      || !(input.connection_id === null || identifier(input.connection_id))
      || !Number.isSafeInteger(input.expected_revision) || Number(input.expected_revision) < 0) throw new HttpError(422, '请选择执行来源并提供当前绑定版本。')
    return this.db.transaction(() => {
      const old = this.binding(user, agentId)
      if (old.revision !== input.expected_revision) throw new HttpError(409, '执行来源已变化，请刷新后重试。')
      if ((old.access?.connectionId ?? null) === input.connection_id) return old
      if (input.connection_id) {
        const connection = this.row(user, input.connection_id as string)
        const node = this.db.prepare('SELECT 1 FROM desktop_execution_nodes WHERE id=? AND organization_id=? AND user_id=? AND revoked=0').get(connection.node_id, org, user.id)
        if (connection.revoked_at || !node) throw new HttpError(409, '此原生连接或设备已撤销。')
      }
      this.assertIdle(org, agentId)
      this.db.prepare('INSERT INTO agent_runtime_bindings(organization_id,agent_id,owner_user_id,connection_id,revision,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(organization_id,agent_id) DO UPDATE SET owner_user_id=excluded.owner_user_id,connection_id=excluded.connection_id,revision=excluded.revision,updated_at=excluded.updated_at')
        .run(org, agentId, user.id, input.connection_id, old.revision + 1, new Date(this.now()).toISOString())
      return this.binding(user, agentId)
    }).immediate()
  }
}
