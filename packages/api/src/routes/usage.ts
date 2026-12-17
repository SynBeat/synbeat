import { Hono } from 'hono'
import { and, asc, eq, gte, lt, sql } from 'drizzle-orm'
import { agents, getDatabase, modelUsage, users } from '@synbeat/core'
import { organizationIdForUser, requireRoomPermission, requireRuntimeRunPermission, requireUser } from '../middleware/auth.js'
import { summarizeUsage } from '../services/modelUsageService.js'

const canonical = sql`(${modelUsage.source} = 'request' OR NOT EXISTS (SELECT 1 FROM model_usage preferred WHERE preferred.organization_id = ${modelUsage.organizationId} AND preferred.run_id = ${modelUsage.runId} AND preferred.source = 'request'))`
export function createUsageRoutes() {
  const router = new Hono()
  router.get('/', c => {
    const user = requireUser(c), organizationId = organizationIdForUser(user)
    if (user.token_use === 'worker') return c.json({ detail: '需要用户账号。' }, 403)
    const scope = c.req.query('scope') || 'me'
    if (!['me', 'organization'].includes(scope)) return c.json({ detail: '无效的统计范围。' }, 422)
    const role = (user as any).__membership?.role
    if (scope === 'organization' && !['owner', 'admin'].includes(role)) return c.json({ detail: '只有组织管理员可以查看组织用量。' }, 403)
    const from = new Date(c.req.query('from') || ''), to = new Date(c.req.query('to') || '')
    if (!Number.isFinite(+from) || !Number.isFinite(+to) || +to <= +from || +to - +from > 93 * 86_400_000) return c.json({ detail: '请选择不超过 93 天的有效时间范围。' }, 422)
    const timezone = c.req.query('timezone') || 'Asia/Shanghai'
    let formatter: Intl.DateTimeFormat
    try { formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }) } catch { return c.json({ detail: '无效的时区。' }, 422) }
    const agentId = c.req.query('agent_id'), funding = c.req.query('funding')
    if (scope === 'organization' && agentId) return c.json({ detail: '组织用量按成员和模型汇总。' }, 422)
    if (funding && !['shared', 'personal'].includes(funding)) return c.json({ detail: '无效的模型服务范围。' }, 422)
    const personalView = scope === 'me' && organizationId === 'personal-' + user.publicId
    const domain = personalView ? sql`(${modelUsage.organizationId} = ${organizationId} OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = ${user.id} AND m.status = 'active' AND m.organization_id = ${modelUsage.organizationId}))` : eq(modelUsage.organizationId, organizationId)
    const ownership = and(domain, scope === 'me' ? eq(modelUsage.userId, user.id) : undefined, agentId ? eq(modelUsage.agentId, agentId) : undefined, funding ? eq(modelUsage.funding, funding as 'shared' | 'personal') : undefined)
    const rows = getDatabase().select().from(modelUsage).where(and(ownership, canonical, gte(modelUsage.createdAt, from.toISOString()), lt(modelUsage.createdAt, to.toISOString()))).orderBy(asc(modelUsage.createdAt)).limit(100_001).all()
    if (rows.length > 100_000) return c.json({ detail: '记录较多，请缩短统计时间范围。' }, 422)
    const day = (value: string) => formatter.format(new Date(value))
    const group = (key: (row: typeof rows[number]) => string) => {
      const groups = new Map<string, typeof rows>()
      for (const row of rows) { const id = key(row); const list = groups.get(id) || []; list.push(row); groups.set(id, list) }
      return [...groups].map(([id, values]) => ({ id, ...summarizeUsage(values) })).sort((a, b) => b.total - a.total || a.id.localeCompare(b.id))
    }
    const knownAgents = new Map(getDatabase().select({ id: agents.id, name: agents.name }).from(agents).where(eq(agents.organizationId, organizationId)).all().map(agent => [agent.id, agent.name]))
    const knownUsers = scope === 'organization' ? new Map(getDatabase().select({ id: users.id, name: users.username }).from(users).all().map(user => [String(user.id), user.name])) : new Map<string, string>()
    const first = getDatabase().select({ at: modelUsage.createdAt }).from(modelUsage).where(ownership).orderBy(asc(modelUsage.createdAt)).limit(1).get()
    const daily = new Map(group(row => day(row.createdAt)).map(row => [row.id, row]))
    // Half-day steps cover calendar boundaries even when DST changes the day's length.
    for (let cursor = +from; cursor < +to; cursor += 12 * 60 * 60 * 1000) {
      const id = day(new Date(cursor).toISOString())
      if (!daily.has(id)) daily.set(id, { id, ...summarizeUsage([]) })
    }
    const lastDay = day(new Date(+to - 1).toISOString())
    if (!daily.has(lastDay)) daily.set(lastDay, { id: lastDay, ...summarizeUsage([]) })
    const today = day(new Date().toISOString())
    return c.json({ scope, from: from.toISOString(), to: to.toISOString(), timezone, summary: summarizeUsage(rows), today: summarizeUsage(rows.filter(row => day(row.createdAt) === today)), first_record_at: first?.at || null,
      daily: [...daily.values()].sort((a, b) => a.id.localeCompare(b.id)),
      agents: scope === 'me' ? group(row => row.agentId || '').map(row => ({ ...row, name: knownAgents.get(row.id) || '' })) : [],
      models: group(row => `${row.model || '未标记模型'}\u001f${row.funding}`).map(row => { const [model, funding] = row.id.split('\u001f'); return { ...row, model, funding } }),
      members: scope === 'organization' ? group(row => String(row.userId)).map(row => ({ ...row, name: knownUsers.get(row.id) || '已移除的成员' })) : [],
    })
  })
  router.get('/runs/:id', c => {
    const user = requireUser(c), organizationId = organizationIdForUser(user), runId = c.req.param('id')
    if (user.token_use === 'worker') return c.json({ detail: '需要用户账号。' }, 403)
    const local = runId.startsWith('local-')
    if (!local) requireRuntimeRunPermission(user, runId)
    const rows = getDatabase().select().from(modelUsage).where(and(eq(modelUsage.organizationId, organizationId), eq(modelUsage.runId, runId), local ? and(eq(modelUsage.userId, user.id), sql`${modelUsage.roomId} IS NULL`) : undefined, canonical)).all()
    const roomId = rows.find(row => row.roomId)?.roomId, chainId = rows.find(row => row.chainId)?.chainId
    if (roomId) requireRoomPermission(user, roomId)
    const chainRows = roomId && chainId ? getDatabase().select().from(modelUsage).where(and(eq(modelUsage.organizationId, organizationId), eq(modelUsage.roomId, roomId), eq(modelUsage.chainId, chainId), canonical)).all() : []
    return c.json({ run_id: runId, ...summarizeUsage(rows), models: [...new Set(rows.map(row => row.model).filter(Boolean))], sources: [...new Set(rows.map(row => row.source))], chain: chainRows.length ? summarizeUsage(chainRows) : null })
  })
  return router
}
