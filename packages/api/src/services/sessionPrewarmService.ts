/** Bounded local-session preparation. Sandbox runtimes are initialized only inside a verified execution grant. */
import { and, desc, eq, inArray, isNull, max } from 'drizzle-orm'
import { agents, agentMemories, getDatabase, runs, sessions } from '@synbeat/core'
import { BUILTIN_RUNTIME_CATALOG } from '@synbeat/types'
import type { RuntimeSessionRef } from '@synbeat/types'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { acquireSessionRuntimeGateway, buildAgentConfig, contextCheckpointFrom, directSystemPrompt, appendAgentMemory, loadSessionHistory, prepareCatalogResources } from './sessionRuntimeService.js'
import { CatalogService } from './catalogService.js'
import { workspaceDir } from '../workspacePaths.js'
import { readRuntimeSecurityConfig } from '../config.js'

const pending = new Map<string, Promise<void>>()
const numberOption = (value: string | undefined, fallback: number, ceiling: number) => {
  const parsed = value === undefined ? fallback : Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? Math.min(parsed, ceiling) : fallback
}

async function prepare(row: { id: string; organizationId: string; agentId: string; workspaceId: string | null; runtimeSessionJson: string | null }, deadlineAt: number): Promise<void> {
  if (!row.workspaceId) return
  const db = getDatabase()
  const scoped = new HubDatabaseAdapter(db, row.organizationId)
  if (scoped.listRunsBySession(row.id).some(run => ['running', 'cancel_requested', 'cancel_failed'].includes(run.state))) return
  const agent = scoped.getAgent(row.agentId)
  if (!agent) return
  const provider = agent.llmProvider ? scoped.getLlmProvider(agent.llmProvider) : undefined
  if (provider && (!provider.enabled || provider.organizationId !== row.organizationId)) return
  const workspace = workspaceDir(row.workspaceId)
  const agentConfig = buildAgentConfig(agent, scoped as any, workspace, {}, row.organizationId)
  if (agentConfig.harnessConfig.permissionMode === 'bypass' && !readRuntimeSecurityConfig().unsafeBypassAllowed) return
  const bindings = new CatalogService(db).resolveAgentBindings(row.organizationId, row.workspaceId, row.agentId)
  const { catalogSkillSet, catalogMcps } = await prepareCatalogResources(row.organizationId, bindings.valid, agent.harnessKind)
  if (catalogSkillSet) agentConfig.catalogSkills = catalogSkillSet.skills
  if (catalogMcps.length) agentConfig.catalogMcps = catalogMcps
  if (Date.now() >= deadlineAt) return
  let previous: RuntimeSessionRef | undefined
  try { previous = JSON.parse(row.runtimeSessionJson || 'null') ?? undefined } catch { /* rebuild from durable history */ }
  const gateway = acquireSessionRuntimeGateway()
  const ref = await gateway.createSession({ runtimeSession: previous, workspace, agentConfig, systemSessionId: row.id, deadlineAt })
  // Compare-and-swap: never overwrite a reference advanced by a foreground turn.
  db.update(sessions).set({ runtimeSessionJson: JSON.stringify(ref) }).where(and(
    eq(sessions.id, row.id), eq(sessions.organizationId, row.organizationId), isNull(sessions.closedAt),
    row.runtimeSessionJson === null ? isNull(sessions.runtimeSessionJson) : eq(sessions.runtimeSessionJson, row.runtimeSessionJson),
  )).run()
  const current = scoped.getSession(row.id)
  if (!current || current.closedAt) { await gateway.closeSession(ref); return }
  const checkpoint = contextCheckpointFrom(previous)
  const memory = db.select().from(agentMemories).where(and(eq(agentMemories.organizationId, row.organizationId), eq(agentMemories.agentId, row.agentId))).get()
  const systemPrompt = appendAgentMemory(directSystemPrompt(agentConfig), memory?.content || '')
  await gateway.prewarm(ref, { systemPrompt, history: loadSessionHistory(scoped as any, row.id, checkpoint), contextCheckpoint: checkpoint, deadlineAt })
}

export async function prewarmRecentSessions(): Promise<void> {
  if (String(process.env.SYNBEAT_SESSION_PREWARM ?? '').trim() === 'false') return
  const security = readRuntimeSecurityConfig()
  // A Hub-local worker cannot warm a gVisor executor; do not initialize extensions
  // or expose provider credentials on the host when sandbox execution is selected.
  if (security.executionMode !== 'local' || !security.unsafeLocalRuntimeAllowed) return
  const limit = numberOption(process.env.SYNBEAT_SESSION_PREWARM_MAX, 5, 20)
  if (!limit) return
  const timeoutMs = numberOption(process.env.SYNBEAT_SESSION_PREWARM_TIMEOUT_SECONDS, 30, 120) * 1000
  if (!timeoutMs) return
  const rows = getDatabase().select({ id: sessions.id, organizationId: sessions.organizationId, agentId: sessions.agentId,
    workspaceId: sessions.workspaceId, runtimeSessionJson: sessions.runtimeSessionJson })
    .from(sessions).innerJoin(agents, and(eq(agents.id, sessions.agentId), eq(agents.organizationId, sessions.organizationId)))
    .leftJoin(runs, eq(runs.sessionId, sessions.id))
    .where(and(inArray(agents.harnessKind, BUILTIN_RUNTIME_CATALOG.map(item => item.id)), eq(sessions.scope, 'private'),
      isNull(sessions.roomId), isNull(sessions.taskId), isNull(sessions.closedAt)))
    .groupBy(sessions.id).orderBy(desc(max(runs.startedAt)), desc(sessions.createdAt)).limit(50).all()
  const seen = new Set<string>()
  for (const row of rows.filter(row => seen.has(row.agentId) ? false : seen.add(row.agentId)).slice(0, limit)) {
    const key = `${row.organizationId}:${row.id}`
    const existing = pending.get(key)
    if (existing) { await existing; continue }
    const task = prepare(row, Date.now() + timeoutMs).catch(error => {
      console.warn(`[prewarm] session=${row.id.slice(0, 8)} skipped: ${error instanceof Error ? error.message : String(error)}`)
    })
    pending.set(key, task)
    try { await task } finally { if (pending.get(key) === task) pending.delete(key) }
  }
}
