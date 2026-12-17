import { runtimeCatalogEntry } from '@synbeat/types'
/**
 * @synbeat/api — Worker Main Loop
 *
 * Polls hub for pending tasks, claims them, executes via the runtime gateway,
 * and submits results back.
 *
 * Usage: SYNBEAT_HUB_URL=http://localhost:8000 SYNBEAT_WORKER_TOKEN=xxx node worker/index.js
 */

import { agents, getDatabase, initDatabase, llmProviders, pipelineRuns } from '@synbeat/core'
import { and, eq } from 'drizzle-orm'
import { buildAgentConfig, executeTask } from './executor.js'
import { stationNameFromSnapshot, taskSpaceDir, taskSpaceDirAtRoot } from '../workspacePaths.js'
import { normalizeWorkerHubUrl, parseWorkerWorkspaceMounts, requireWorkerToken } from './config.js'
import { composeCatalogSkillSet, materializeCatalogSkillArchive, type MaterializedCatalogMcp, type MaterializedCatalogSkillSet } from '../services/catalogRuntimeService.js'

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const HUB_URL = normalizeWorkerHubUrl(process.env.SYNBEAT_HUB_URL)
let workerToken = requireWorkerToken(process.env.SYNBEAT_WORKER_TOKEN)
const WORKSTATION_ID = process.env.SYNBEAT_WORKER_ID || `worker-${hostname()}`
const POLL_INTERVAL_MS = 5_000
const DB_PATH = process.env.SYNBEAT_DB_PATH || './data/synbeat.db'
const WORKER_TOKEN_REFRESH_MS = 12 * 60 * 60 * 1000
const WORKSPACE_MOUNTS = parseWorkerWorkspaceMounts(process.env.SYNBEAT_WORKSPACE_MOUNTS_JSON)
const registeredMountKeys = new Set<string>()

function hostname(): string {
  try {
    return require('os').hostname?.() ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

// ---------------------------------------------------------------------------
// Hub API client (minimal)
// ---------------------------------------------------------------------------

async function hubRequest<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const { method = 'GET', body } = options
  const url = `${HUB_URL}${path}`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  headers['Authorization'] = `Bearer ${workerToken}`

  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Hub API error ${res.status}: ${text}`)
  }

  if (res.status === 204) return undefined as T
  return res.json() as Promise<T>
}

// ---------------------------------------------------------------------------
// Task polling + execution loop
// ---------------------------------------------------------------------------

interface PendingTask {
  id: string
  run_id: string
  station_id: string
  to_agent: string
  message: string
  form_values_json: string
  status: string
  workspace_id?: string | null
  station_name?: string
  station_space_id?: string
}

interface HubAgent {
  id: string
  name: string
  harnessKind: string
  harnessConfigJson: string | null
  llmProvider: string | null
  llmModel: string | null
}

let dbReady = false

// A short claim lease plus periodic heartbeats: if this process dies, the
// hub returns the task to the pending pool once the lease lapses.
const CLAIM_LEASE_SECONDS = 300
const HEARTBEAT_INTERVAL_MS = 60_000
const leasedTasks = new Set<string>()

async function pollPendingTasks(): Promise<PendingTask[]> {
  try {
    const result = await hubRequest<{ items: PendingTask[] }>(
      `/api/hub/tasks?workstation_id=${WORKSTATION_ID}`
    )
    return (result.items ?? []).filter((t) => t.status === 'pending')
  } catch (error) {
    console.error('[worker] Failed to poll tasks:', error)
    return []
  }
}

async function claimTask(taskId: string): Promise<boolean> {
  try {
    await hubRequest(`/api/hub/tasks/${taskId}/claim`, {
      method: 'POST',
      body: { workstation_id: WORKSTATION_ID, lease_seconds: CLAIM_LEASE_SECONDS },
    })
    leasedTasks.add(taskId)
    return true
  } catch (error) {
    console.error(`[worker] Failed to claim task ${taskId}:`, error)
    return false
  }
}

function startLeaseHeartbeat(): ReturnType<typeof setInterval> {
  return setInterval(() => {
    for (const taskId of leasedTasks) {
      hubRequest(`/api/hub/tasks/${taskId}/heartbeat`, {
        method: 'POST',
        body: { workstation_id: WORKSTATION_ID, lease_seconds: CLAIM_LEASE_SECONDS },
      }).catch((error) => console.error(`[worker] Lease heartbeat failed for ${taskId}:`, error))
    }
  }, HEARTBEAT_INTERVAL_MS)
}

interface WorkerRuntimeEvidence {
  runtime_run_id: string
  system_session_id: string
  organization_id: string
  catalog_bindings: Array<{ item_id: string; version: string; kind: 'skill' | 'mcp' }>
}

async function materializeWorkerCatalogSkills(bindings: WorkerRuntimeEvidence['catalog_bindings']): Promise<MaterializedCatalogSkillSet | null> {
  const versions = []
  for (const binding of bindings.filter((item) => item.kind === 'skill')) {
    const response = await fetch(`${HUB_URL}/api/hub/catalog/skills/${encodeURIComponent(binding.item_id)}/download?version=${encodeURIComponent(binding.version)}`, {
      headers: { Authorization: `Bearer ${workerToken}` },
    })
    if (!response.ok) throw new Error(`Skill ${binding.item_id}@${binding.version} 下载失败（${response.status}）`)
    versions.push(materializeCatalogSkillArchive({
      id: binding.item_id,
      version: binding.version,
      data: Buffer.from(await response.arrayBuffer()),
      expectedSha256: response.headers.get('x-synbeat-sha256') || undefined,
    }))
  }
  return composeCatalogSkillSet(versions)
}

async function materializeWorkerCatalogMcps(bindings: WorkerRuntimeEvidence['catalog_bindings']): Promise<MaterializedCatalogMcp[]> {
  const mcps: MaterializedCatalogMcp[] = []
  for (const binding of bindings.filter((item) => item.kind === 'mcp')) {
    const response = await fetch(`${HUB_URL}/api/hub/catalog/mcps/${encodeURIComponent(binding.item_id)}/runtime?version=${encodeURIComponent(binding.version)}`, {
      headers: { Authorization: `Bearer ${workerToken}` },
    })
    if (!response.ok) throw new Error(`MCP ${binding.item_id}@${binding.version} projection failed (${response.status})`)
    mcps.push(await response.json() as MaterializedCatalogMcp)
  }
  return mcps
}

async function startTask(taskId: string): Promise<WorkerRuntimeEvidence | null> {
  try {
    const started = await hubRequest<WorkerRuntimeEvidence>(`/api/hub/tasks/${taskId}/start`, {
      method: 'POST',
      body: { workstation_id: WORKSTATION_ID, lease_seconds: CLAIM_LEASE_SECONDS },
    })
    if (!started.runtime_run_id || !started.system_session_id) throw new Error('Hub did not create Worker Runtime evidence')
    return started
  } catch (error) {
    console.error(`[worker] Failed to start task ${taskId}:`, error)
    return null
  }
}

async function completeRuntimeEvidence(runtimeRunId: string, result: { success: boolean; text: string; error?: string; events: unknown[] }): Promise<boolean> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await hubRequest(`/api/hub/runtime/worker-runs/${runtimeRunId}/complete`, {
        method: 'POST',
        body: { success: result.success, text: result.text, error: result.error, events: result.events },
      })
      return true
    } catch (error) {
      console.error(`[worker] Failed to persist Runtime evidence ${runtimeRunId} (attempt ${attempt}/3):`, error)
    }
  }
  return false
}

async function submitTask(
  taskId: string,
  message: string,
  deliverable?: { filename: string; content: string },
): Promise<boolean> {
  try {
    const formData = new FormData()
    formData.append('workstation_id', WORKSTATION_ID)
    formData.append('message', message)
    if (deliverable && deliverable.content.trim()) {
      formData.append('file', new File([deliverable.content], deliverable.filename, { type: 'text/markdown' }))
    }

    const headers: Record<string, string> = {}
    headers['Authorization'] = `Bearer ${workerToken}`

    const res = await fetch(`${HUB_URL}/api/hub/tasks/${taskId}/submit`, {
      method: 'POST',
      headers,
      body: formData,
    })

    if (!res.ok) {
      const text = await res.text()
      throw new Error(`Submit failed ${res.status}: ${text}`)
    }

    leasedTasks.delete(taskId)
    return true
  } catch (error) {
    console.error(`[worker] Failed to submit task ${taskId}:`, error)
    return false
  }
}

/**
 * Resolve the agent definition. The local database is authoritative when the
 * worker shares the hub deployment; registered agent endpoints serve remote
 * workstations, using the endpoint's real harness kind.
 */
async function fetchAgent(agentId: string): Promise<HubAgent | null> {
  if (dbReady) {
    try {
      const row = getDatabase().select().from(agents).where(eq(agents.id, agentId)).get()
      if (row) return row
    } catch (error) {
      console.warn('[worker] Local agent lookup failed:', error)
    }
  }
  try {
    const result = await hubRequest<{ items: any[] }>('/api/hub/runtime/agent-endpoints')
    const endpoint = result.items?.find(
      (e) => e.local_agent_id === agentId || e.agent_endpoint_id === agentId
    )
    if (!endpoint) return null
    return {
      id: agentId,
      name: endpoint.name || agentId,
      harnessKind: endpoint.kind || 'pi',
      harnessConfigJson: '{}',
      llmProvider: '',
      llmModel: '',
    }
  } catch {
    return null
  }
}

function resolveProviderRow(agent: HubAgent): any | null {
  if (!dbReady || !agent.llmProvider) return null
  try {
    return getDatabase().select().from(llmProviders).where(eq(llmProviders.id, agent.llmProvider)).get() ?? null
  } catch {
    return null
  }
}

function resolveWorkspaceRoot(task: PendingTask): string | undefined {
  const configuredMount = task.workspace_id ? WORKSPACE_MOUNTS.find((mount) => mount.workspaceId === task.workspace_id) : undefined
  if (configuredMount) {
    const stationName = String(task.station_name || '').trim() || `工位-${task.station_id.slice(0, 8)}`
    // Remote mounts already point at the project Workspace, so create the same
    // user-facing station layout directly below that mount.
    return taskSpaceDirAtRoot(configuredMount.localPath, task.station_space_id || `${task.run_id}:${task.station_id}`, stationName).stationRoot
  }
  if (!dbReady) return undefined
  try {
    const run = getDatabase().select({ workspaceId: pipelineRuns.workspaceId, defId: pipelineRuns.defId, snapshotJson: pipelineRuns.snapshotJson })
      .from(pipelineRuns)
      .where(and(eq(pipelineRuns.id, task.run_id)))
      .get()
    return run?.workspaceId
      ? taskSpaceDir(run.workspaceId, `${run.defId}:${task.station_id}`, stationNameFromSnapshot(run.snapshotJson, task.station_id)).stationRoot
      : undefined
  } catch {
    return undefined
  }
}

async function registerWorkspaceMounts(): Promise<void> {
  for (const mount of WORKSPACE_MOUNTS) {
    try {
      await hubRequest(`/api/hub/runtime/hosts/${encodeURIComponent(WORKSTATION_ID)}/mounts`, {
        method: 'POST',
        body: {
          workspace_id: mount.workspaceId,
          mount_key: mount.mountKey,
          label: mount.label,
          kind: mount.kind,
          access_mode: mount.accessMode,
          capabilities: mount.capabilities,
        },
      })
      registeredMountKeys.add(mount.mountKey)
    } catch (error) {
      registeredMountKeys.delete(mount.mountKey)
      console.warn(`[worker] Failed to register Workspace mount ${mount.mountKey}:`, error)
    }
  }
}

async function registerWorkstation(): Promise<boolean> {
  try {
    const registered = await hubRequest<{ worker_access_token?: string }>('/api/hub/roster/workstations', {
      method: 'POST',
      body: {
        workstation_id: WORKSTATION_ID,
        name: `Worker ${WORKSTATION_ID}`,
        hostname: hostname(),
        platform: 'node',
        device_type: 'worker',
        app_version: '3.0.0',
        capabilities: ['agent.execute'],
        remote_dispatch_enabled: true,
      },
    })
    if (registered.worker_access_token) workerToken = registered.worker_access_token
    await registerWorkspaceMounts()
    console.log(`[worker] Registered workstation: ${WORKSTATION_ID}`)
    return true
  } catch (error) {
    console.warn(`[worker] Failed to register workstation: ${WORKSTATION_ID}.`, error)
    return false
  }
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

async function processTask(task: PendingTask): Promise<void> {
  console.log(`[worker] Processing task ${task.id} (station: ${task.station_id})`)

  // Step 1: Claim
  const claimed = await claimTask(task.id)
  if (!claimed) {
    console.log(`[worker] Failed to claim task ${task.id}, skipping`)
    return
  }

  // Step 2: Start
  const evidence = await startTask(task.id)
  if (!evidence) {
    console.log(`[worker] Failed to start task ${task.id}, skipping`)
    return
  }

  // Step 3: Resolve agent
  const agent = await fetchAgent(task.to_agent)
  if (!agent) {
    console.log(`[worker] Agent "${task.to_agent}" not found, submitting error`)
    await completeRuntimeEvidence(evidence.runtime_run_id, { success: false, text: '', error: `Agent "${task.to_agent}" not found`, events: [] })
    await submitTask(task.id, `Error: Agent "${task.to_agent}" not found`)
    return
  }

  // Step 4: Build agent config with tenant credentials and Workspace binding
  const workspaceRoot = resolveWorkspaceRoot(task)
  const agentConfig = buildAgentConfig(agent, resolveProviderRow(agent), workspaceRoot)
  try {
    const catalogSkillSet = await materializeWorkerCatalogSkills(evidence.catalog_bindings || [])
    if (catalogSkillSet?.skills.length && !runtimeCatalogEntry(agentConfig.harnessKind)?.capabilities.skillsProjection) throw new Error(`${agentConfig.harnessKind} runtime does not support Catalog Skill projection.`)
    if (catalogSkillSet) agentConfig.catalogSkills = catalogSkillSet.skills
    const catalogMcps = await materializeWorkerCatalogMcps(evidence.catalog_bindings || [])
    if (catalogMcps.length && !runtimeCatalogEntry(agentConfig.harnessKind)?.capabilities.mcpProjection) throw new Error(`${agentConfig.harnessKind} runtime does not support Catalog MCP projection.`)
    if (catalogMcps.length) agentConfig.catalogMcps = catalogMcps
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await completeRuntimeEvidence(evidence.runtime_run_id, { success: false, text: '', error: message, events: [] })
    await submitTask(task.id, `Error: ${message}`)
    return
  }

  // Step 5: Execute through the runtime gateway
  console.log(`[worker] Executing with harness: ${agentConfig.harnessKind}`)
  const result = await executeTask({
    task: {
      id: task.id,
      runId: task.run_id,
      stationId: task.station_id,
      toAgent: task.to_agent,
      message: task.message,
      formValues: JSON.parse(task.form_values_json ?? '{}'),
    },
    agentConfig,
    workspaceRoot,
  })

  // Step 6: Submit result (full output becomes both the review message and a
  // durable deliverable artifact so the approval flow has a reviewable file)
  const output = result.success
    ? (result.text || 'Task completed (no text output)')
    : `Error: ${result.error || 'Unknown error'}`

  console.log(`[worker] Task ${task.id} ${result.success ? 'completed' : 'failed'}: ${output.slice(0, 100)}...`)
  await completeRuntimeEvidence(evidence.runtime_run_id, result)
  await submitTask(task.id, output, result.success
    ? { filename: `deliverable-${task.id}.md`, content: result.text }
    : undefined)
}

async function runWorker(): Promise<void> {
  console.log(`[worker] Starting worker: ${WORKSTATION_ID}`)
  console.log(`[worker] Hub URL: ${HUB_URL}`)
  console.log(`[worker] Poll interval: ${POLL_INTERVAL_MS}ms`)

  // Initialize DB (agent/provider/workspace lookups for shared deployments)
  try {
    await initDatabase(DB_PATH)
    dbReady = true
    console.log(`[worker] Database initialized: ${DB_PATH}`)
  } catch (error) {
    console.warn(`[worker] Failed to init DB: ${error}. Falling back to hub endpoints only.`)
  }

  // Register with the Hub and refresh the short-lived worker credential before
  // it expires. An offline device still needs a fresh enrollment token after
  // the full expiry window; no Hub signing secret is ever stored on the worker.
  await registerWorkstation()
  const tokenRefresh = setInterval(() => { void registerWorkstation() }, WORKER_TOKEN_REFRESH_MS)
  tokenRefresh.unref?.()

  // Poll loop
  console.log(`[worker] Entering poll loop...`)
  const workstationHeartbeat = setInterval(() => {
    hubRequest(`/api/hub/runtime/hosts/${encodeURIComponent(WORKSTATION_ID)}/heartbeat`, {
      method: 'POST',
      body: { mount_keys: [...registeredMountKeys] },
    }).catch((error) => console.error('[worker] Workstation heartbeat failed:', error))
  }, 15_000)
  workstationHeartbeat.unref?.()
  startLeaseHeartbeat()
  while (true) {
    try {
      const tasks = await pollPendingTasks()
      if (tasks.length > 0) {
        console.log(`[worker] Found ${tasks.length} pending task(s)`)
        for (const task of tasks) {
          await processTask(task)
        }
      }
    } catch (error) {
      console.error('[worker] Error in poll loop:', error)
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

runWorker().catch((error) => {
  console.error('[worker] Fatal error:', error)
  process.exit(1)
})
