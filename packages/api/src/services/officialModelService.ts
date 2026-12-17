import { getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import { organizationIdForUser } from '../middleware/auth.js'

export type OfficialModelSettings = {
  provider_id: string; model: string; user_daily_requests: number; org_daily_requests: number
  concurrent_requests: number; task_requests: number
}
export function officialModelSettings(org: string): OfficialModelSettings | undefined {
  return getRawDatabase().prepare('SELECT * FROM official_model_settings WHERE organization_id=?').get(org) as OfficialModelSettings | undefined
}
export function isOfficialModelProvider(org: string, providerId: string): boolean {
  return Boolean(getRawDatabase().prepare('SELECT 1 FROM official_model_models WHERE organization_id=? AND provider_id=? LIMIT 1').get(org, providerId))
}
export function officialProviderModels(org: string, providerId: string): string[] {
  return (getRawDatabase().prepare('SELECT model FROM official_model_models WHERE organization_id=? AND provider_id=? ORDER BY model').all(org, providerId) as { model: string }[]).map(row => row.model)
}
export function assertOfficialModelSelection(org: string, providerId: string, model: string): void {
  const registered = officialProviderModels(org, providerId)
  if (registered.length && !registered.includes(model)) {
    throw new HttpError(422, `该模型服务为内测额度池，仅允许选择已登记的内测模型（${registered.join('、')}）。`)
  }
}
const funded = "provider_id IN (SELECT provider_id FROM official_model_models WHERE organization_id=?)"
/** Bound the beta request size and output; never allow a different model or batch count. */
export function limitOfficialModelRequest(org: string, providerId: string, body: Uint8Array | ArrayBuffer, family: string): ArrayBuffer {
  if (!isOfficialModelProvider(org, providerId)) return body instanceof ArrayBuffer ? body : new Uint8Array(body).buffer
  if (body.byteLength > 128 * 1024) throw new HttpError(413, '内测模型单次请求不能超过 128 KiB，请缩小资料范围。')
  let value: Record<string, any>
  try { value = JSON.parse(new TextDecoder().decode(body)) } catch { throw new HttpError(422, '内测模型请求格式无效。') }
  if (!value || typeof value.model !== 'string' || !getRawDatabase().prepare('SELECT 1 FROM official_model_models WHERE organization_id=? AND provider_id=? AND model=?').get(org, providerId, value.model || '')) throw new HttpError(403, '内测额度仅支持指定的内测模型。')
  if (value.n != null && value.n !== 1) throw new HttpError(422, '内测模型每次仅支持一个结果。')
  const field = family === 'responses' ? 'max_output_tokens' : value.max_completion_tokens != null ? 'max_completion_tokens' : 'max_tokens'
  for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    if (value[key] != null && (!Number.isSafeInteger(value[key]) || value[key] < 1)) throw new HttpError(422, '模型输出长度无效。')
    if (value[key] != null) value[key] = Math.min(value[key], 4096)
  }
  value[field] = Math.min(value[field] ?? 4096, 4096)
  return new TextEncoder().encode(JSON.stringify(value)).buffer
}
export function officialModelView(user: AuthUserRow) {
  const org = organizationIdForUser(user), settings = officialModelSettings(org), db = getRawDatabase()
  const provider = settings && db.prepare('SELECT enabled,api_key,user_id,models_json FROM llm_providers WHERE id=? AND organization_id=?').get(settings.provider_id, org) as any
  let models: string[] = []
  try { const parsed = JSON.parse(provider?.models_json || '[]'); if (Array.isArray(parsed)) models = parsed } catch { /* invalid providers stay unavailable */ }
  const configured = Boolean(provider?.enabled && provider.api_key && provider.user_id == null && models.includes(settings!.model))
  const registered = settings ? officialProviderModels(org, settings.provider_id) : []
  const used = settings ? (db.prepare(`SELECT count(*) AS count FROM model_usage WHERE organization_id=? AND user_id=? AND ${funded} AND source='request' AND created_at>=?`).get(org, user.id, org, new Date().toISOString().slice(0, 10)) as { count: number }).count : 0
  return { configured, name: 'SynBeat 内测模型', ...(settings || {}), registered_models: registered, used_requests: used,
    remaining_requests: Math.max(0, (settings?.user_daily_requests || 0) - used), reset_timezone: 'UTC',
    ...(!configured ? { reason: '管理员尚未配置可用的内测模型，可在设置中使用自己的模型服务。' } : {}) }
}
export function configureOfficialModel(user: AuthUserRow, value: unknown) {
  const membership = (user as any).__membership
  if (!(membership ? ['owner', 'admin'].includes(membership.role) : user.role === 'admin')) throw new HttpError(403, '只有组织管理员可以配置内测模型。')
  const v = value as OfficialModelSettings, org = organizationIdForUser(user), db = getRawDatabase()
  if (!v || typeof v.provider_id !== 'string' || typeof v.model !== 'string') throw new HttpError(422, '请选择共享模型服务与模型。')
  return db.transaction(() => {
    const provider = db.prepare('SELECT * FROM llm_providers WHERE id=? AND organization_id=? AND user_id IS NULL AND enabled=1').get(v.provider_id, org) as any
    let models: string[] = []
    try { const parsed = JSON.parse(provider?.models_json || '[]'); if (Array.isArray(parsed)) models = parsed } catch { /* reject below */ }
    if (!provider?.api_key || !models.includes(v.model)) throw new HttpError(422, '内测模型必须使用已配置凭据、已启用的组织共享模型。')
    // Do not turn an existing general-purpose provider into a restricted beta pool.
    // The administrator first creates a dedicated shared credential in model settings.
    if (!isOfficialModelProvider(org, v.provider_id)) {
      const inUse = db.prepare('SELECT 1 FROM agents WHERE organization_id=? AND llm_provider=? LIMIT 1').get(org, v.provider_id)
        || db.prepare('SELECT 1 FROM model_usage WHERE organization_id=? AND provider_id=? LIMIT 1').get(org, v.provider_id)
        || db.prepare('SELECT 1 FROM cloud_tool_settings s JOIN sessions c ON c.id=s.session_id WHERE c.organization_id=? AND s.provider_id=? LIMIT 1').get(org, v.provider_id)
      if (inUse) throw new HttpError(409, '该共享服务已被使用。请新建专用内测共享服务，避免改变已有智能体的模型使用规则。')
    }
    for (const key of ['user_daily_requests', 'org_daily_requests', 'concurrent_requests', 'task_requests'] as const) {
      if (!Number.isSafeInteger(v[key]) || v[key] < 1 || v[key] > (key === 'concurrent_requests' ? 32 : 100000)) throw new HttpError(422, '请填写有效的请求额度与并发限制。')
    }
    // Keep previous defaults available to existing assistants. All registered beta
    // models share the same user/org budget; changing defaults cannot reset usage.
    db.prepare('INSERT OR IGNORE INTO official_model_models VALUES (?,?,?)').run(org, v.provider_id, v.model)
    db.prepare(`INSERT INTO official_model_settings VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(organization_id) DO UPDATE SET
      provider_id=excluded.provider_id,model=excluded.model,user_daily_requests=excluded.user_daily_requests,
      org_daily_requests=excluded.org_daily_requests,concurrent_requests=excluded.concurrent_requests,
      task_requests=excluded.task_requests,updated_at=excluded.updated_at`).run(org, v.provider_id, v.model, v.user_daily_requests, v.org_daily_requests, v.concurrent_requests, v.task_requests, new Date().toISOString())
    return officialModelView(user)
  }).immediate()
}

/** Called inside the usage insertion transaction, before any upstream request. */
export function assertOfficialModelBudget(context: { organizationId: string; userId: number; runId?: string | null; chainId?: string | null }, providerId: string, model: string) {
  const s = officialModelSettings(context.organizationId)
  if (!s || !isOfficialModelProvider(context.organizationId, providerId)) return
  if (!getRawDatabase().prepare('SELECT 1 FROM official_model_models WHERE organization_id=? AND provider_id=? AND model=?').get(context.organizationId, providerId, model)) throw new HttpError(403, '内测额度仅支持指定的内测模型。')
  const rows = getRawDatabase().prepare(`SELECT user_id,run_id,chain_id,status,created_at FROM model_usage WHERE organization_id=? AND ${funded} AND source='request' AND created_at>=?`).all(context.organizationId, context.organizationId, new Date().toISOString().slice(0, 10)) as any[]
  const own = rows.filter(r => r.user_id === context.userId)
  if (rows.length >= s.org_daily_requests || own.length >= s.user_daily_requests) throw new HttpError(429, '今日内测模型额度已用完，请稍后再试或明确选择自己的模型。')
  const active = getRawDatabase().prepare(`SELECT count(*) AS n FROM model_usage WHERE organization_id=? AND user_id=? AND ${funded} AND source='request' AND status='active'`).get(context.organizationId, context.userId, context.organizationId) as { n: number }
  if (active.n >= s.concurrent_requests) throw new HttpError(429, '内测模型并发已达上限，请等待当前请求结束。')
  const task = context.chainId || context.runId
  const taskCount = task ? (getRawDatabase().prepare(`SELECT count(*) AS n FROM model_usage WHERE organization_id=? AND user_id=? AND ${funded} AND source='request' AND coalesce(nullif(chain_id,''),run_id)=?`).get(context.organizationId, context.userId, context.organizationId, task) as { n: number }).n : 0
  if (taskCount >= s.task_requests) throw new HttpError(429, '本次任务的内测模型请求数已达上限，请检查已有结果。')
}
