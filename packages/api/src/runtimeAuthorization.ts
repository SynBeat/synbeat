import {
  getDatabase,
  organizationPolicies,
  policyDecisions,
  runs as runtimeRuns,
  workspacePolicies,
  workspaces,
} from '@synbeat/core'
import { and, eq, gte, inArray } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { CatalogService } from './services/catalogService.js'
import { nativeRuntimeConnectionId } from './services/runtimeBindingGuard.js'
import { NATIVE_RUNTIME_UNSUPPORTED } from '@synbeat/types'

export interface RuntimeAuthorizationInput {
  organizationId: string
  workspaceId: string
  agent: { id: string; harnessKind?: string; harness_kind?: string; capabilitiesJson?: string; capabilities_json?: string }
  workspaceAccess: boolean
  actorUser: string
  sessionId?: string | null
  runId?: string | null
  taskId?: string | null
  portableSkillIds?: readonly string[]
}

export interface RuntimeAuthorizationResult {
  allowed: boolean
  reason: string
  policySource: 'organization' | 'organization+workspace'
  checks: Record<string, unknown>
  catalogBindings: Array<{ item_id: string; version: string; kind: 'skill' | 'mcp'; source?: 'workspace_pool' | 'agent_binding' | 'agent_portable' }>
  maxRunSeconds: number
}

function policyList(raw: string | null | undefined): string[] {
  try {
    const value = JSON.parse(raw || '[]')
    return Array.isArray(value) ? value.map((item) => String(item).trim().toLowerCase()).filter(Boolean) : []
  } catch { return [] }
}

function intersectPolicyList(organizationValues: string[], workspaceValues: string[]): string[] {
  if (organizationValues.length === 0) return workspaceValues
  if (workspaceValues.length === 0) return organizationValues
  return organizationValues.filter((value) => workspaceValues.includes(value))
}

function stricterLimit(organizationValue: number, workspaceValue: number): number {
  if (organizationValue <= 0) return workspaceValue
  if (workspaceValue <= 0) return organizationValue
  return Math.min(organizationValue, workspaceValue)
}

/** One policy evaluator shared by interactive Task Rooms and autonomous workers. */
export function evaluateRuntimeAuthorization(input: RuntimeAuthorizationInput): RuntimeAuthorizationResult {
  const db = getDatabase()
  const nativeConnection = nativeRuntimeConnectionId(input.organizationId, input.agent.id)
  const policy = db.select().from(organizationPolicies).where(eq(organizationPolicies.organizationId, input.organizationId)).get()
  const workspace = db.select().from(workspaces).where(and(eq(workspaces.id, input.workspaceId), eq(workspaces.organizationId, input.organizationId))).get()
  const workspacePolicy = db.select().from(workspacePolicies).where(and(eq(workspacePolicies.workspaceId, input.workspaceId), eq(workspacePolicies.organizationId, input.organizationId))).get()
  const allowedHarnesses = intersectPolicyList(policyList(policy?.allowedHarnessesJson), policyList(workspacePolicy?.allowedHarnessesJson))
  const allowedCapabilities = intersectPolicyList(policyList(policy?.allowedCapabilitiesJson), policyList(workspacePolicy?.allowedCapabilitiesJson))
  const harnessKind = String(input.agent.harnessKind ?? input.agent.harness_kind ?? '').toLowerCase()
  const agentCapabilities = policyList(input.agent.capabilitiesJson ?? input.agent.capabilities_json)
  const deniedCapabilities = agentCapabilities.filter((capability) => allowedCapabilities.length > 0 && !allowedCapabilities.includes(capability))

  const bindingResolution = new CatalogService(db).resolveAgentBindings(input.organizationId, input.workspaceId, input.agent.id, input.portableSkillIds)
  const catalogBindings = bindingResolution.valid
  const invalidCatalogBindings = bindingResolution.invalid

  const organizationMaxConcurrentRuns = policy?.maxConcurrentRuns ?? 0
  const workspaceMaxConcurrentRuns = workspacePolicy?.maxConcurrentRuns ?? 0
  const maxRunSeconds = stricterLimit(policy?.maxRunSeconds ?? 86400, workspacePolicy ? workspacePolicy.maxRunSeconds : 0)
  const organizationMaxRunStartsPerMinute = policy?.maxRunStartsPerMinute ?? 0
  const workspaceMaxRunStartsPerMinute = workspacePolicy?.maxRunStartsPerMinute ?? 0
  const activeRuntimeStates: Array<'running' | 'cancel_requested' | 'cancel_failed'> = ['running', 'cancel_requested', 'cancel_failed']
  const organizationRunning = db.select().from(runtimeRuns).where(and(
    eq(runtimeRuns.organizationId, input.organizationId),
    inArray(runtimeRuns.state, activeRuntimeStates),
  )).all().length
  const workspaceRunning = db.select().from(runtimeRuns).where(and(
    eq(runtimeRuns.organizationId, input.organizationId),
    eq(runtimeRuns.workspaceId, input.workspaceId),
    inArray(runtimeRuns.state, activeRuntimeStates),
  )).all().length
  const organizationRecentStarts = db.select().from(runtimeRuns).where(and(
    eq(runtimeRuns.organizationId, input.organizationId),
    gte(runtimeRuns.startedAt, new Date(Date.now() - 60_000).toISOString()),
  )).all().length
  const workspaceRecentStarts = db.select().from(runtimeRuns).where(and(
    eq(runtimeRuns.organizationId, input.organizationId),
    eq(runtimeRuns.workspaceId, input.workspaceId),
    gte(runtimeRuns.startedAt, new Date(Date.now() - 60_000).toISOString()),
  )).all().length

  const checks: Record<string, unknown> = {
    native_runtime_unsupported: nativeConnection !== null,
    workspace_exists: Boolean(workspace && workspace.status === 'active'),
    workspace_access: input.workspaceAccess,
    harness_allowed: allowedHarnesses.length === 0 || allowedHarnesses.includes(harnessKind),
    capabilities_denied: deniedCapabilities,
    invalid_catalog_bindings: invalidCatalogBindings,
    catalog_bindings: catalogBindings,
    workspace_pool_skills: catalogBindings.filter((binding) => binding.source === 'workspace_pool').length,
    agent_portable_skills: catalogBindings.filter((binding) => binding.source === 'agent_portable').length,
    skipped_workspace_installs: bindingResolution.skipped,
    organization_max_concurrent_runs: organizationMaxConcurrentRuns,
    organization_running_runs: organizationRunning,
    workspace_max_concurrent_runs: workspaceMaxConcurrentRuns,
    workspace_running_runs: workspaceRunning,
    organization_max_run_starts_per_minute: organizationMaxRunStartsPerMinute,
    organization_recent_starts: organizationRecentStarts,
    workspace_max_run_starts_per_minute: workspaceMaxRunStartsPerMinute,
    workspace_recent_starts: workspaceRecentStarts,
  }
  let reason = 'Agent Runtime 启动策略检查通过'
  if (!workspace || workspace.status !== 'active') reason = 'Workspace 不存在或已归档'
  else if (!input.workspaceAccess) reason = '无权访问该 Workspace'
  else if (nativeConnection !== null) reason = NATIVE_RUNTIME_UNSUPPORTED
  else if (allowedHarnesses.length > 0 && !allowedHarnesses.includes(harnessKind)) reason = `组织策略不允许使用 ${harnessKind} Harness`
  else if (deniedCapabilities.length > 0) reason = `组织策略不允许 Agent 能力: ${deniedCapabilities[0]}`
  else if (invalidCatalogBindings.length > 0) reason = `Catalog 绑定已失效: ${invalidCatalogBindings.join('、')}`
  else if (organizationMaxConcurrentRuns > 0 && organizationRunning >= organizationMaxConcurrentRuns) reason = '已达到组织级 Agent 并发运行上限'
  else if (workspaceMaxConcurrentRuns > 0 && workspaceRunning >= workspaceMaxConcurrentRuns) reason = '已达到 Workspace 级 Agent 并发运行上限'
  else if (organizationMaxRunStartsPerMinute > 0 && organizationRecentStarts >= organizationMaxRunStartsPerMinute) reason = '已达到组织级 Agent 启动频率上限'
  else if (workspaceMaxRunStartsPerMinute > 0 && workspaceRecentStarts >= workspaceMaxRunStartsPerMinute) reason = '已达到 Workspace 级 Agent 启动频率上限'

  return {
    allowed: reason === 'Agent Runtime 启动策略检查通过',
    reason,
    policySource: workspacePolicy ? 'organization+workspace' : 'organization',
    checks,
    catalogBindings,
    maxRunSeconds,
  }
}

export function persistRuntimeAuthorizationDecision(input: RuntimeAuthorizationInput, result: RuntimeAuthorizationResult, runner: any = getDatabase()): string {
  const id = randomUUID()
  runner.insert(policyDecisions).values({
    id,
    organizationId: input.organizationId,
    workspaceId: input.workspaceId,
    agentId: input.agent.id,
    sessionId: input.sessionId ?? null,
    runId: input.runId ?? null,
    taskId: input.taskId ?? null,
    decision: result.allowed ? 'allow' : 'deny',
    reason: result.reason,
    policySource: result.policySource,
    checksJson: JSON.stringify(result.checks),
    actorUser: input.actorUser,
    createdAt: new Date().toISOString(),
  }).run()
  return id
}
