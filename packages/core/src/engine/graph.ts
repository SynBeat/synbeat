/**
 * Hub Flow Engine — Task graph and state transitions
 *
 * DAG graph snapshot + state machine + CAS claim + audit + form validation.
 *
 * This is a pure computation module. Data access is abstracted via the
 * HubDatabase interface, implemented by the Drizzle adapter.
 */

import { ConditionSyntaxError, evaluateEdgeCondition, validateEdgeCondition } from './conditions.js';

// ---------------------------------------------------------------------------
// HttpError — lightweight replacement for FastAPI HTTPException
// ---------------------------------------------------------------------------

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    detail: string,
  ) {
    super(detail);
    this.name = 'HttpError';
  }
}

// ---------------------------------------------------------------------------
// Status enums (string literal unions)
// ---------------------------------------------------------------------------

export type RunStatus = 'open' | 'running' | 'paused' | 'done' | 'cancelled';

export type TaskStatus =
  | 'pending'
  | 'retry_wait'
  | 'claimed'
  | 'running'
  | 'submitted'
  | 'acknowledged'
  | 'rejected'
  | 'failed'
  | 'timed_out';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PIPELINE_ALLOWED: Record<RunStatus, Set<string>> = {
  open: new Set(['running', 'cancelled']),
  running: new Set(['paused', 'done', 'cancelled']),
  paused: new Set(['running', 'cancelled', 'done']),
  done: new Set(),
  cancelled: new Set(),
};

export const NODE_TYPES_TASK = new Set(['human_task', 'agent_task', 'approval_task', 'wait_task']);
export const NODE_TYPES_STRUCTURAL = new Set([
  'start',
  'end',
  'parallel_gateway',
  'exclusive_gateway',
]);
export const NODE_TYPES_ALL = new Set([...NODE_TYPES_TASK, ...NODE_TYPES_STRUCTURAL]);

export const FORM_FIELD_TYPES = new Set(['text', 'textarea', 'number', 'select']);

// ---------------------------------------------------------------------------
// Interfaces — plain data objects
// ---------------------------------------------------------------------------

export interface Station {
  id: string;
  name?: string;
  type?: string; // defaults to 'human_task'
  hint?: string;
  actor_user?: string;
  actor_agent?: string;
  target_workstation_id?: string;
  target_agent_endpoint_id?: string;
  required_capabilities?: string[];
  form_schema?: FormField[];
  approval_policy?: ApprovalPolicy;
  wait_policy?: WaitPolicy;
  execution_policy?: ExecutionPolicy;
  working_files?: string[];
  [key: string]: unknown;
}

export interface ExecutionPolicy {
  timeout_seconds?: number;
  retry?: {
    /** Total attempts, including the first execution. */
    max_attempts: number;
    strategy?: 'fixed' | 'exponential';
    delay_seconds?: number;
    max_delay_seconds?: number;
  };
}

export interface ApprovalPolicy {
  mode: 'any' | 'all';
  approvers: string[];
}

export interface WaitPolicy {
  mode: 'manual' | 'timer';
  delay_seconds?: number;
}

export interface FormField {
  key: string;
  type?: string; // 'text' | 'textarea' | 'number' | 'select'
  label?: string;
  required?: boolean;
  options?: string[];
}

export interface Edge {
  from: string;
  to: string;
  condition?: string;
  default?: boolean;
  /** Undefined keeps backwards-compatible success-path behaviour. */
  outcome?: 'success' | 'failure' | 'timeout' | 'always';
}

export interface PipelineGraph {
  stations: Station[];
  edges: Edge[];
  variables?: Record<string, unknown>;
  loop_policy?: LoopPolicy;
}

/**
 * Explicit opt-in for cyclic workflows.
 * max_rounds is a per-task-node execution cap, including the first arrival.
 */
export interface LoopPolicy {
  max_rounds: number;
}

export interface PipelineRunRow {
  id: string;
  def_id: string;
  workspace_id?: string | null;
  def_version: number;
  name: string;
  creator: string;
  status: string;
  snapshot_json: string;
  run_version: number;
  runtime_sequence?: number;
  variables_json: string;
  archived_at: string | null;
  deleted_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  loop_blocked?: boolean;
  loop_blocked_station_id?: string;
  loop_blocked_round?: number;
  loop_limit_reached?: boolean;
  loop_limit_station_id?: string;
  loop_limit_round?: number;
}

export interface TaskRow {
  id: string;
  run_id: string;
  station_id: string;
  round: number;
  status: string;
  to_user: string;
  assigned_to_membership_id: string | null;
  to_agent: string;
  target_workstation_id: string;
  target_agent_endpoint_id: string;
  required_capabilities_json: string;
  claimed_by: string;
  claimed_by_membership_id: string | null;
  accepted_by: string;
  payload_ref: string;
  deliverable_ref: string;
  route: string;
  message: string;
  messages: string;
  form_values_json: string;
  hint: string;
  created_at: string | null;
  updated_at: string | null;
  wait_until?: string | null;
  attempt?: number;
  retry_at?: string | null;
  timeout_at?: string | null;
  failure_code?: string | null;
  failure_message?: string | null;
}

export interface PipelineDefRow {
  id: string;
  name: string;
  version: number;
  stations_graph_json: string;
  created_by: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface EventRow {
  actor_user: string;
  actor_workstation: string;
  action: string;
  object_type: string;
  object_id: string;
  payload_json: string;
}

export interface BlobRow {
  ref: string;
  path: string;
  size: number;
  sha256: string;
  kind: string;
}

export interface AgentEndpointRow {
  id: string;
  workstation_id: string;
  local_agent_id: string;
  enabled: boolean;
  [key: string]: unknown;
}

export interface HubUserRow {
  id: number;
  username: string;
  [key: string]: unknown;
}

export interface MembershipRow {
  id: string;
  user_id: number;
  status: string;
  [key: string]: unknown;
}

export interface NodeActivationRecord {
  run_id: string;
  station_id: string;
  node_type: string;
  round?: number | null;
  state: 'waiting' | 'active' | 'completed' | 'blocked';
  task_id?: string | null;
  arrival_from_station_id?: string | null;
  route?: string;
  details_json?: string;
}

export interface EdgeTraversalRecord {
  run_id: string;
  from_station_id: string;
  to_station_id: string;
  source_round?: number | null;
  route?: string;
  condition?: string;
  is_default?: boolean;
}

// ---------------------------------------------------------------------------
// HubDatabase — abstract data access interface
// ---------------------------------------------------------------------------

export interface HubDatabase {
  // Task operations
  getTask(id: string): TaskRow | null;
  updateTask(id: string, updates: Partial<TaskRow>): void;
  insertTask(row: TaskRow): void;
  queryTasks(filters: {
    runId?: string;
    stationId?: string;
    status?: string;
    round?: number;
  }): TaskRow[];
  distinctStationIds(runId: string): string[];

  // Run operations
  updateRun(id: string, updates: Partial<PipelineRunRow>): void;
  insertRun(row: PipelineRunRow): void;

  // Event operations
  /** `tx` joins the audit+outbox pair to the caller's open transaction. */
  insertEvent(row: EventRow, tx?: any): void;

  // Blob operations
  getBlobByRef(ref: string): BlobRow | null;
  insertBlob(row: BlobRow): void;

  // User/Membership lookups
  getUserByUsername(username: string): HubUserRow | null;
  getMembership(userId: number, status: string): MembershipRow | null;

  // Agent endpoint
  getAgentEndpoint(id: string): AgentEndpointRow | null;

  // Optional runtime observability hooks. Pure/fake adapters can omit them;
  // persistent adapters append these facts in the caller's transaction.
  recordNodeActivation?(row: NodeActivationRecord): void;
  recordEdgeTraversal?(row: EdgeTraversalRecord): void;
  claimGraphCommand?(input: { run_id: string; command_key: string; kind: 'start' | 'advance'; source_task_id?: string | null; route?: string }): boolean;
  completeGraphCommand?(runId: string, commandKey: string): void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function newId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function nodeType(s: Station): string {
  return String(s.type || 'human_task');
}

export function stationIsTask(s: Station): boolean {
  return NODE_TYPES_TASK.has(nodeType(s));
}

// ---------------------------------------------------------------------------
// Graph helpers
// ---------------------------------------------------------------------------

export function stationName(s: Station): string {
  return String(s.name || '未命名工位');
}

export function predecessors(graph: PipelineGraph): Record<string, Edge[]> {
  const preds: Record<string, Edge[]> = {};
  for (const s of graph.stations) {
    preds[String(s.id)] = [];
  }
  for (const e of graph.edges) {
    preds[String(e.to)].push(e);
  }
  return preds;
}

export function successors(graph: PipelineGraph, stationId: string): Edge[] {
  return graph.edges.filter((e) => String(e.from) === stationId);
}

export interface DeliveryReviewPlan {
  reviewers: string[];
  station_ids: string[];
  fallback: boolean;
}

/**
 * Resolve who consumes and therefore reviews a station's delivery. Structural
 * nodes are transparent: a delivery crossing a gateway is reviewed at the
 * first downstream task station(s). A terminal/system-only path falls back to
 * the run creator for final acceptance.
 */
export function deliveryReviewPlan(
  graph: PipelineGraph,
  stationId: string,
  creator: string,
  route = '',
  variables: Record<string, unknown> = {},
): DeliveryReviewPlan {
  const source = graph.stations.find((station) => String(station.id) === stationId);
  if (source && nodeType(source) === 'approval_task') {
    const configured = source.approval_policy?.approvers?.map((name) => String(name || '').trim()).filter(Boolean) ?? [];
    const actor = String(source.actor_user || '').trim();
    const reviewers = configured.length > 0 ? configured : actor ? [actor] : [];
    if (reviewers.length > 0) return { reviewers: [...new Set(reviewers)], station_ids: [stationId], fallback: false };
  }
  const reviewers = new Set<string>();
  const stationIds = new Set<string>();
  const visited = new Set<string>();

  const selectedEdges = (sourceId: string): Edge[] => {
    const source = graph.stations.find((station) => String(station.id) === sourceId);
    const edges = successors(graph, sourceId).filter((edge) => {
      const outcome = edge.outcome ?? 'success';
      return outcome === 'success' || outcome === 'always';
    });
    if (source && nodeType(source) === 'exclusive_gateway') {
      const chosen = pickExclusiveEdge(edges, route, variables);
      return chosen ? [chosen] : [];
    }
    return edges.filter((edge) => {
      const condition = String(edge.condition || '');
      return !condition || evaluateEdgeCondition(condition, { route, variables });
    });
  };

  const visit = (sourceId: string): void => {
    if (visited.has(sourceId)) return;
    visited.add(sourceId);
    for (const edge of selectedEdges(sourceId)) {
      const targetId = String(edge.to);
      const target = graph.stations.find((station) => String(station.id) === targetId);
      if (!target) continue;
      if (!stationIsTask(target)) {
        if (nodeType(target) !== 'end') visit(targetId);
        continue;
      }
      const approvalReviewers = nodeType(target) === 'approval_task'
        ? target.approval_policy?.approvers ?? []
        : [];
      const actor = String(target.actor_user || '').trim();
      const names = approvalReviewers.length > 0 ? approvalReviewers : actor ? [actor] : [];
      if (names.length === 0) continue;
      stationIds.add(targetId);
      for (const name of names) {
        const normalized = String(name || '').trim();
        if (normalized) reviewers.add(normalized);
      }
    }
  };

  visit(stationId);
  if (reviewers.size > 0) {
    return { reviewers: [...reviewers], station_ids: [...stationIds], fallback: false };
  }
  const fallbackReviewer = String(creator || '').trim();
  return { reviewers: fallbackReviewer ? [fallbackReviewer] : [], station_ids: [], fallback: true };
}

export function entryStations(graph: PipelineGraph): string[] {
  const preds = predecessors(graph);
  return Object.entries(preds)
    .filter(([, es]) => es.length === 0)
    .map(([sid]) => sid);
}

export function exitStations(graph: PipelineGraph): string[] {
  return graph.stations
    .filter((s) => successors(graph, s.id).length === 0)
    .map((s) => String(s.id));
}

export function stationById(graph: PipelineGraph, stationId: string): Station {
  const found = graph.stations.find((s) => String(s.id) === stationId);
  if (!found) throw new HttpError(404, `工位不存在: ${stationId}`);
  return found;
}

// ---------------------------------------------------------------------------
// Graph validation
// ---------------------------------------------------------------------------

export function validateGraph(graph: unknown, options: {validateJoins?: (graph: PipelineGraph) => void} = {}): void {
  if (typeof graph !== 'object' || graph === null || Array.isArray(graph)) {
    throw new HttpError(422, '图必须是对象。');
  }
  const g = graph as Record<string, unknown>;
  const stations = (g.stations ?? []) as Station[];
  const edges = (g.edges ?? []) as Edge[];

  if (!Array.isArray(stations) || stations.length === 0) {
    throw new HttpError(422, '至少需要一个工位。');
  }

  const ids: string[] = [];
  const types: Record<string, string> = {};

  for (const s of stations) {
    if (typeof s !== 'object' || s === null || !String(s.id || '')) {
      throw new HttpError(422, '工位缺少 id。');
    }
    const sid = String(s.id);
    if (ids.includes(sid)) {
      throw new HttpError(422, `工位 id 重复: ${sid}`);
    }
    ids.push(sid);
    if (!String(s.name || '').trim()) {
      throw new HttpError(422, `工位 ${sid} 缺少 name。`);
    }
    let stype = String(s.type || '');
    if (stype && !NODE_TYPES_ALL.has(stype)) {
      throw new HttpError(422, `工位 ${sid} 未知节点类型: ${stype}`);
    }
    if (!stype) stype = 'human_task';
    types[sid] = stype;

    if (stationIsTask(s) && !String(s.hint || '').trim()) {
      throw new HttpError(422, `工位 ${sid} 必须填写任务描述(hint)。`);
    }

    // T1/T2 task type annotation (only when type is explicitly declared)
    const hasAgent = Boolean(
      String(s.actor_agent || '') || String(s.target_agent_endpoint_id || ''),
    );
    if (stype === 'human_task' && 'type' in s && hasAgent) {
      throw new HttpError(
        422,
        `工位 ${sid} 是 human_task，不能配置 Agent 执行。`,
      );
    }
    if (stype === 'agent_task' && !hasAgent) {
      throw new HttpError(
        422,
        `工位 ${sid} 是 agent_task，必须指定 actor_agent 或目标 Agent Endpoint。`,
      );
    }
    if (stype === 'approval_task') {
      if (hasAgent) {
        throw new HttpError(422, `审批节点 ${sid} 不能配置 Agent 执行。`);
      }
      if (!String(s.actor_user || '').trim()) {
        throw new HttpError(422, `审批节点 ${sid} 必须指定审批人。`);
      }
      validateApprovalPolicy(sid, s);
    }
    if (stype === 'wait_task' && hasAgent) {
      throw new HttpError(422, `等待节点 ${sid} 不能配置 Agent 执行。`);
    }
    if (stype === 'wait_task') validateWaitPolicy(sid, s);
    if (stationIsTask(s)) validateExecutionPolicy(sid, s);

    // V4 structural nodes must not carry execution fields
    if (NODE_TYPES_STRUCTURAL.has(stype)) {
      for (const field of [
        'actor_user',
        'actor_agent',
        'target_workstation_id',
        'target_agent_endpoint_id',
      ]) {
        if (String((s as Record<string, unknown>)[field] || '')) {
          throw new HttpError(
            422,
            `结构节点 ${sid} 不能携带 ${field}。`,
          );
        }
      }
      if (s.required_capabilities) {
        throw new HttpError(
          422,
          `结构节点 ${sid} 不能配置 required_capabilities。`,
        );
      }
      if (s.form_schema) {
        throw new HttpError(
          422,
          `结构节点 ${sid} 不能配置 form_schema。`,
        );
      }
      if (s.execution_policy) {
        throw new HttpError(422, `结构节点 ${sid} 不能配置 execution_policy。`);
      }
    }

    const required = s.required_capabilities ?? [];
    if (
      !Array.isArray(required) ||
      required.some((cap: unknown) => typeof cap !== 'string')
    ) {
      throw new HttpError(
        422,
        `工位 ${sid} 的 required_capabilities 必须是字符串列表。`,
      );
    }
    if (required.length > 64) {
      throw new HttpError(422, `工位 ${sid} 的能力条件过多。`);
    }
    validateStationFormSchema(sid, s);
  }

  const idSet = new Set(ids);

  if (!Array.isArray(edges)) {
    throw new HttpError(422, 'edges 必须是列表。');
  }

  const seenEdges = new Set<string>();
  for (const e of edges) {
    if (typeof e !== 'object' || e === null) {
      throw new HttpError(422, '每条边必须是对象。');
    }
    const fromId = String(e.from || '');
    const toId = String(e.to || '');
    const condition = String(e.condition || '');
    const outcome = String(e.outcome || 'success');
    if (!idSet.has(fromId) || !idSet.has(toId)) {
      throw new HttpError(422, `边引用未知工位: ${JSON.stringify(e)}`);
    }
    if (fromId === toId) {
      throw new HttpError(422, '不允许自环。');
    }
    // U4 default edge marker only for exclusive gateway out-edges
    if (e.default && types[fromId] !== 'exclusive_gateway') {
      throw new HttpError(
        422,
        `默认边标记只能用于排他网关的出边: ${JSON.stringify(e)}`,
      );
    }
    if (!['success', 'failure', 'timeout', 'always'].includes(outcome)) {
      throw new HttpError(422, `边 ${fromId} -> ${toId} 的 outcome 无效。`);
    }
    if (e.outcome && !NODE_TYPES_TASK.has(types[fromId])) {
      throw new HttpError(422, `异常结果边只能从任务节点引出: ${fromId} -> ${toId}`);
    }
    if (e.default && outcome !== 'success') {
      throw new HttpError(422, `异常结果边不能标记为默认边: ${fromId} -> ${toId}`);
    }
    const edgeKey = `${fromId}\0${toId}\0${condition}\0${outcome}`;
    if (seenEdges.has(edgeKey)) {
      throw new HttpError(422, `边重复: ${JSON.stringify(e)}`);
    }
    seenEdges.add(edgeKey);
    if (condition) {
      try { validateEdgeCondition(condition); }
      catch (error) {
        const detail = error instanceof ConditionSyntaxError ? error.message : '条件格式错误';
        throw new HttpError(422, `边 ${fromId} -> ${toId} 的条件无效: ${detail}`);
      }
    }
  }

  // DAG check via topological sort. Cycles are only accepted when the graph
  // explicitly opts into bounded loops; arbitrary cycles remain invalid.
  const indegree: Record<string, number> = {};
  const succs: Record<string, string[]> = {};
  for (const sid of ids) {
    indegree[sid] = 0;
    succs[sid] = [];
  }
  for (const e of edges) {
    const fromId = String(e.from);
    const toId = String(e.to);
    succs[fromId].push(toId);
    indegree[toId]++;
  }
  const queue = ids.filter((sid) => indegree[sid] === 0);
  let visited = 0;
  while (queue.length > 0) {
    const sid = queue.pop()!;
    visited++;
    for (const target of succs[sid]) {
      indegree[target]--;
      if (indegree[target] === 0) queue.push(target);
    }
  }
  const loopPolicy = validateLoopPolicy(graph as PipelineGraph);
  if (visited !== ids.length) {
    const cyclicComponents = findCyclicComponents(ids, succs);
    if (loopPolicy == null) {
      throw new HttpError(422, '流程图包含循环；请配置受控循环上限 loop_policy.max_rounds。');
    }
    for (const component of cyclicComponents) {
      const hasExclusiveGateway = component.some(
        (sid) => types[sid] === 'exclusive_gateway',
      );
      if (!hasExclusiveGateway) {
        throw new HttpError(
          422,
          `循环 ${component.sort().join(', ')} 必须包含排他网关，用于选择继续循环或离开。`,
        );
      }
      const hasExit = component.some((sid) =>
        succs[sid].some((target) => !component.includes(target)),
      );
      if (!hasExit) {
        throw new HttpError(
          422,
          `循环 ${component.sort().join(', ')} 必须存在离开循环的出口。`,
        );
      }
    }
  }

  validateGraphVariables(graph as PipelineGraph);

  if (Object.values(types).some((t) => NODE_TYPES_STRUCTURAL.has(t))) {
    validateExplicitGraph(graph as PipelineGraph, types, options.validateJoins);
  }

  for (const s of stations) {
    stationName(s);
  }
}

function validateApprovalPolicy(sid: string, station: Station): void {
  const policy = station.approval_policy;
  if (policy == null) return;
  if (typeof policy !== 'object' || Array.isArray(policy)) {
    throw new HttpError(422, `审批节点 ${sid} 的 approval_policy 必须是对象。`);
  }
  if (policy.mode !== 'any' && policy.mode !== 'all') {
    throw new HttpError(422, `审批节点 ${sid} 的 approval_policy.mode 必须是 any 或 all。`);
  }
  if (!Array.isArray(policy.approvers) || policy.approvers.length === 0 || policy.approvers.length > 32) {
    throw new HttpError(422, `审批节点 ${sid} 的 approvers 必须是 1-32 人。`);
  }
  const approvers = policy.approvers.map((item) => String(item).trim());
  if (approvers.some((item) => !item) || new Set(approvers).size !== approvers.length) {
    throw new HttpError(422, `审批节点 ${sid} 的 approvers 必须是互异的非空用户名。`);
  }
  if (!approvers.includes(String(station.actor_user).trim())) {
    throw new HttpError(422, `审批节点 ${sid} 的 actor_user 必须包含在 approvers 中。`);
  }
}

function validateWaitPolicy(sid: string, station: Station): void {
  const policy = station.wait_policy;
  if (policy == null) return;
  if (typeof policy !== 'object' || Array.isArray(policy)) {
    throw new HttpError(422, `等待节点 ${sid} 的 wait_policy 必须是对象。`);
  }
  if (policy.mode !== 'manual' && policy.mode !== 'timer') {
    throw new HttpError(422, `等待节点 ${sid} 的 wait_policy.mode 必须是 manual 或 timer。`);
  }
  if (policy.mode === 'timer' && (!Number.isInteger(policy.delay_seconds) || Number(policy.delay_seconds) < 1 || Number(policy.delay_seconds) > 604800)) {
    throw new HttpError(422, `等待节点 ${sid} 的 delay_seconds 必须是 1 到 604800 之间的整数。`);
  }
}

function validateExecutionPolicy(sid: string, station: Station): void {
  const policy = station.execution_policy;
  if (policy == null) return;
  if (typeof policy !== 'object' || Array.isArray(policy)) {
    throw new HttpError(422, `节点 ${sid} 的 execution_policy 必须是对象。`);
  }
  if (policy.timeout_seconds != null && (!Number.isInteger(policy.timeout_seconds) || policy.timeout_seconds < 1 || policy.timeout_seconds > 604800)) {
    throw new HttpError(422, `节点 ${sid} 的 timeout_seconds 必须是 1 到 604800 之间的整数。`);
  }
  const retry = policy.retry;
  if (retry == null) return;
  if (typeof retry !== 'object' || Array.isArray(retry)) {
    throw new HttpError(422, `节点 ${sid} 的 retry 必须是对象。`);
  }
  if (!Number.isInteger(retry.max_attempts) || retry.max_attempts < 1 || retry.max_attempts > 10) {
    throw new HttpError(422, `节点 ${sid} 的 max_attempts 必须是 1 到 10 之间的整数（含首次执行）。`);
  }
  if (retry.strategy != null && retry.strategy !== 'fixed' && retry.strategy !== 'exponential') {
    throw new HttpError(422, `节点 ${sid} 的 retry.strategy 必须是 fixed 或 exponential。`);
  }
  for (const [key, value] of [['delay_seconds', retry.delay_seconds], ['max_delay_seconds', retry.max_delay_seconds]] as const) {
    if (value != null && (!Number.isInteger(value) || value < 0 || value > 86400)) {
      throw new HttpError(422, `节点 ${sid} 的 ${key} 必须是 0 到 86400 之间的整数。`);
    }
  }
}

function validateLoopPolicy(graph: PipelineGraph): LoopPolicy | null {
  if (graph.loop_policy == null) return null;
  if (
    typeof graph.loop_policy !== 'object' ||
    Array.isArray(graph.loop_policy)
  ) {
    throw new HttpError(422, 'loop_policy 必须是对象。');
  }
  const maxRounds = Number(graph.loop_policy.max_rounds);
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 100) {
    throw new HttpError(422, 'loop_policy.max_rounds 必须是 1 到 100 之间的整数。');
  }
  return { max_rounds: maxRounds };
}

function findCyclicComponents(
  ids: string[],
  succs: Record<string, string[]>,
): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];

  const visit = (sid: string) => {
    indices.set(sid, nextIndex);
    lowLinks.set(sid, nextIndex);
    nextIndex += 1;
    stack.push(sid);
    onStack.add(sid);

    for (const target of succs[sid]) {
      if (!indices.has(target)) {
        visit(target);
        lowLinks.set(
          sid,
          Math.min(lowLinks.get(sid)!, lowLinks.get(target)!),
        );
      } else if (onStack.has(target)) {
        lowLinks.set(
          sid,
          Math.min(lowLinks.get(sid)!, indices.get(target)!),
        );
      }
    }

    if (lowLinks.get(sid) !== indices.get(sid)) return;
    const component: string[] = [];
    let member = '';
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== sid);

    const isSelfLoop = component.length === 1 && succs[component[0]].includes(component[0]);
    if (component.length > 1 || isSelfLoop) components.push(component);
  };

  for (const sid of ids) {
    if (!indices.has(sid)) visit(sid);
  }
  return components;
}

function validateStationFormSchema(sid: string, s: Station): void {
  const schema = s.form_schema;
  if (schema == null) return;

  if (!Array.isArray(schema)) {
    throw new HttpError(422, `工位 ${sid} 的 form_schema 必须是字段列表。`);
  }
  if (schema.length > 20) {
    throw new HttpError(422, `工位 ${sid} 的表单字段过多（≤20）。`);
  }

  const keys = new Set<string>();
  for (const f of schema) {
    if (typeof f !== 'object' || f === null) {
      throw new HttpError(422, `工位 ${sid} 的表单字段必须是对象。`);
    }
    const key = String(f.key || '').trim();
    if (!key || key.length > 64) {
      throw new HttpError(
        422,
        `工位 ${sid} 的表单字段缺少合法 key。`,
      );
    }
    if (keys.has(key)) {
      throw new HttpError(
        422,
        `工位 ${sid} 的表单字段 key 重复: ${key}`,
      );
    }
    keys.add(key);

    const ftype = String(f.type || 'text');
    if (!FORM_FIELD_TYPES.has(ftype)) {
      throw new HttpError(
        422,
        `工位 ${sid} 字段 ${key} 的 type 非法: ${ftype}`,
      );
    }
    if (f.label != null && (typeof f.label !== 'string' || f.label.length > 200)) {
      throw new HttpError(
        422,
        `工位 ${sid} 字段 ${key} 的 label 必须是 ≤200 字符。`,
      );
    }
    if (f.required != null && typeof f.required !== 'boolean') {
      throw new HttpError(
        422,
        `工位 ${sid} 字段 ${key} 的 required 必须是布尔。`,
      );
    }
    if (f.options != null) {
      if (
        ftype !== 'select' ||
        !Array.isArray(f.options) ||
        f.options.length === 0
      ) {
        throw new HttpError(
          422,
          `工位 ${sid} 字段 ${key} 只有 select 才能配置非空 options。`,
        );
      }
      if (
        f.options.length > 32 ||
        f.options.some(
          (o) => typeof o !== 'string' || !o.trim() || o.length > 64,
        )
      ) {
        throw new HttpError(
          422,
          `工位 ${sid} 字段 ${key} 的 options 必须是非空字符串列表（≤32 项）。`,
        );
      }
      if (new Set(f.options).size !== f.options.length) {
        throw new HttpError(
          422,
          `工位 ${sid} 字段 ${key} 的 options 重复。`,
        );
      }
    }
  }
}

function validateGraphVariables(graph: PipelineGraph): void {
  const variables = graph.variables;
  if (variables == null) return;

  if (typeof variables !== 'object' || Object.keys(variables).length > 64) {
    throw new HttpError(422, 'variables 必须是不超过 64 个键的对象。');
  }
  for (const [key, value] of Object.entries(variables)) {
    if (!key.trim() || key.length > 64) {
      throw new HttpError(422, `variables 键非法: ${JSON.stringify(key)}`);
    }
    if (
      typeof value === 'boolean' ||
      typeof value === 'string' ||
      typeof value === 'number'
    ) {
      if (typeof value === 'string' && value.length > 2000) {
        throw new HttpError(
          422,
          `variables[${key}] 字符串值过长（≤2000）。`,
        );
      }
      continue;
    }
    throw new HttpError(
      422,
      `variables[${key}] 必须是标量（str/int/float/bool）。`,
    );
  }
}

function validateExplicitGraph(
  graph: PipelineGraph,
  types: Record<string, string>,
  validateJoins?: (graph: PipelineGraph) => void,
): void {
  const edges = graph.edges;

  const succs: Record<string, string[]> = {};
  const preds: Record<string, string[]> = {};
  for (const sid of Object.keys(types)) {
    succs[sid] = [];
    preds[sid] = [];
  }
  for (const e of edges) {
    succs[String(e.from)].push(String(e.to));
    preds[String(e.to)].push(String(e.from));
  }

  // V1 exactly one start and no in-edges
  const starts = Object.entries(types)
    .filter(([, t]) => t === 'start')
    .map(([sid]) => sid);
  if (starts.length !== 1) {
    throw new HttpError(422, '显式流程必须恰好一个 start 节点。');
  }
  if (preds[starts[0]].length > 0) {
    throw new HttpError(422, 'start 节点不能有入边。');
  }

  // V2 at least one end and no out-edges
  const ends = Object.entries(types)
    .filter(([, t]) => t === 'end')
    .map(([sid]) => sid);
  if (ends.length === 0) {
    throw new HttpError(422, '显式流程至少需要一个 end 节点。');
  }
  for (const sid of ends) {
    if (succs[sid].length > 0) {
      throw new HttpError(422, `end 节点 ${sid} 不能有出边。`);
    }
  }

  // V3 at least one task node
  if (!Object.values(types).some((t) => NODE_TYPES_TASK.has(t))) {
    throw new HttpError(422, '显式流程至少需要一个任务节点。');
  }

  // V5 reachability from start
  const reachable = new Set<string>([starts[0]]);
  const bfsQueue = [...succs[starts[0]]];
  while (bfsQueue.length > 0) {
    const nid = bfsQueue.pop()!;
    if (reachable.has(nid)) continue;
    reachable.add(nid);
    bfsQueue.push(...succs[nid]);
  }
  const unreachable = Object.keys(types)
    .filter((sid) => !reachable.has(sid))
    .sort();
  if (unreachable.length > 0) {
    throw new HttpError(
      422,
      `存在从 start 不可达的节点: ${unreachable}`,
    );
  }

  // All nodes can reach some end
  const canReachEnd = new Set<string>(ends);
  const revQueue = [...ends];
  while (revQueue.length > 0) {
    const nid = revQueue.pop()!;
    for (const src of preds[nid]) {
      if (!canReachEnd.has(src)) {
        canReachEnd.add(src);
        revQueue.push(src);
      }
    }
  }
  const dead = Object.keys(types)
    .filter((sid) => !canReachEnd.has(sid))
    .sort();
  if (dead.length > 0) {
    throw new HttpError(422, `存在无法到达 end 的节点: ${dead}`);
  }

  // V6/V8 conditional edges only from exclusive gateway
  for (const e of edges) {
    const cond = String(e.condition || '');
    if (cond && types[String(e.from)] !== 'exclusive_gateway') {
      throw new HttpError(
        422,
        `条件边只能出自排他网关: ${e.from} -> ${e.to}`,
      );
    }
  }

  // V7 each exclusive gateway: exactly one default out-edge, rest non-empty and distinct
  for (const [sid, t] of Object.entries(types)) {
    if (t !== 'exclusive_gateway') continue;
    const out = edges.filter((e) => String(e.from) === sid);
    if (out.length === 0) {
      throw new HttpError(422, `排他网关 ${sid} 没有出边。`);
    }
    const defaultish = out.filter(
      (e) => e.default || !String(e.condition || ''),
    );
    if (defaultish.length !== 1) {
      throw new HttpError(
        422,
        `排他网关 ${sid} 必须恰好一条默认出边（default 标记或唯一空条件边）。`,
      );
    }
    if (
      defaultish[0].default &&
      String(defaultish[0].condition || '')
    ) {
      throw new HttpError(
        422,
        `排他网关 ${sid} 的 default 边条件必须为空。`,
      );
    }
    const conds = out
      .filter((e) => e !== defaultish[0])
      .map((e) => String(e.condition || ''));
    if (new Set(conds).size !== conds.length) {
      throw new HttpError(
        422,
        `排他网关 ${sid} 的分支条件必须互异。`,
      );
    }
  }

  // Durable runtimes validate joins against their iteration boundaries. The
  // default SQLite engine retains its original reachability checks below.
  if (validateJoins) { validateJoins(graph); return; }

  // V9 exclusive branches must not merge at AND-join
  function isAndJoin(sid: string): boolean {
    if (
      !NODE_TYPES_TASK.has(types[sid]) &&
      types[sid] !== 'parallel_gateway'
    ) {
      return false;
    }
    return new Set(preds[sid]).size >= 2;
  }

  function reach(start: string): Set<string> {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length > 0) {
      const nid = stack.pop()!;
      if (seen.has(nid)) continue;
      seen.add(nid);
      stack.push(...succs[nid]);
    }
    return seen;
  }

  for (const [sid, t] of Object.entries(types)) {
    if (t !== 'exclusive_gateway') continue;
    const targets = new Set(
      edges.filter((e) => String(e.from) === sid).map((e) => String(e.to)),
    );
    const ordered = [...targets].sort();
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const reachI = reach(ordered[i]);
        const reachJ = reach(ordered[j]);
        const joined = [...reachI].filter((n) => reachJ.has(n));
        const bad = joined.filter((n) => isAndJoin(n)).sort();
        if (bad.length > 0) {
          throw new HttpError(
            422,
            `排他网关 ${sid} 的分支不能汇合到 AND-join 节点 ${bad[0]}（未走到的分支会造成永久等待）`,
          );
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

export function applyRunStatus(run: PipelineRunRow, newStatus: string): void {
  const old = run.status as RunStatus;
  const target = newStatus as RunStatus;
  if (!(target in PIPELINE_ALLOWED)) {
    throw new HttpError(400, `非法状态: ${newStatus}`);
  }
  if (target === old) return;
  if (!PIPELINE_ALLOWED[old]?.has(target)) {
    throw new HttpError(
      400,
      `不接受 ${old} -> ${target} 的状态迁移。`,
    );
  }
  run.status = target;
  run.updated_at = new Date().toISOString();
}

export function taskStatusValue(status: string): TaskStatus {
  const valid: TaskStatus[] = [
    'pending',
    'retry_wait',
    'claimed',
    'running',
    'submitted',
    'acknowledged',
    'rejected',
    'failed',
    'timed_out',
  ];
  if (!valid.includes(status as TaskStatus)) {
    throw new HttpError(400, `非法任务状态: ${status}`);
  }
  return status as TaskStatus;
}

// ---------------------------------------------------------------------------
// Station queries (require database)
// ---------------------------------------------------------------------------

export function latestRound(
  db: HubDatabase,
  runId: string,
  stationId: string,
): number {
  const rows = db.queryTasks({ runId, stationId });
  if (rows.length === 0) return 0;
  return Math.max(...rows.map((r) => r.round));
}

const ACTIVE_TASK_STATUSES = new Set<TaskStatus>([
  'pending',
  'retry_wait',
  'claimed',
  'running',
  'submitted',
]);

export function stationActive(
  db: HubDatabase,
  runId: string,
  stationId: string,
): boolean {
  for (const status of ACTIVE_TASK_STATUSES) {
    const rows = db.queryTasks({ runId, stationId, status });
    if (rows.length > 0) return true;
  }
  return false;
}

export function stationAcknowledged(
  db: HubDatabase,
  runId: string,
  stationId: string,
): boolean {
  return db.queryTasks({ runId, stationId, status: 'acknowledged' }).length > 0;
}

export function stationClean(
  db: HubDatabase,
  runId: string,
  stationId: string,
): boolean {
  if (!['acknowledged', 'failed', 'timed_out'].some((status) => db.queryTasks({ runId, stationId, status }).length > 0)) return false;
  return !stationActive(db, runId, stationId);
}

// ---------------------------------------------------------------------------
// Task creation
// ---------------------------------------------------------------------------

export function createTask(
  db: HubDatabase,
  run: PipelineRunRow,
  station: Station,
  roundNo: number,
  toAgent: string = '',
): TaskRow {
  const assignedUsername = String(station.actor_user || run.creator);
  const assignedUser = db.getUserByUsername(assignedUsername);
  let membership: MembershipRow | null = null;
  if (assignedUser != null) {
    membership = db.getMembership(assignedUser.id, 'active');
  }
  const requiredCapabilities = normalizedCapabilities(
    station.required_capabilities ?? [],
  );
  const targetEndpointId = String(station.target_agent_endpoint_id || '');
  let targetWorkstationId = String(station.target_workstation_id || '');
  let resolvedAgent = String(station.actor_agent || toAgent);

  if (targetEndpointId) {
    const endpoint = db.getAgentEndpoint(targetEndpointId);
    if (!endpoint || !endpoint.enabled) {
      throw new HttpError(422, '目标 Agent Endpoint 不存在或已停用。');
    }
    if (
      targetWorkstationId &&
      targetWorkstationId !== endpoint.workstation_id
    ) {
      throw new HttpError(422, '目标 Agent 与目标工位不匹配。');
    }
    targetWorkstationId = endpoint.workstation_id;
    resolvedAgent = endpoint.local_agent_id;
  }

  const task: TaskRow = {
    id: newId(),
    run_id: run.id,
    station_id: String(station.id),
    round: roundNo,
    status: 'pending',
    attempt: 1,
    retry_at: null,
    timeout_at: null,
    failure_code: null,
    failure_message: null,
    to_user: assignedUsername,
    assigned_to_membership_id: membership?.id ?? null,
    to_agent: resolvedAgent,
    target_workstation_id: targetWorkstationId,
    target_agent_endpoint_id: targetEndpointId,
    required_capabilities_json: JSON.stringify(requiredCapabilities),
    claimed_by: '',
    claimed_by_membership_id: null,
    accepted_by: '',
    payload_ref: '',
    deliverable_ref: '',
    route: '',
    message: '',
    messages: '[]',
    form_values_json: '{}',
    hint: String(station.hint || ''),
    wait_until: nodeType(station) === 'wait_task' && station.wait_policy?.mode === 'timer'
      ? new Date(Date.now() + Number(station.wait_policy.delay_seconds) * 1000).toISOString()
      : null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  db.insertTask(task);
  return task;
}

// ---------------------------------------------------------------------------
// Graph activation — delivered / try_activate / fire_edges
// ---------------------------------------------------------------------------

/**
 * Check whether `sourceId` has been "delivered" (cleared to proceed downstream):
 * - Task node: acknowledged and no active tasks (stationClean)
 * - parallel_gateway (AND-join): all inbound sources delivered
 * - exclusive_gateway (XOR-merge): any inbound source delivered
 * - start: always true
 */
export function delivered(
  db: HubDatabase,
  runId: string,
  graph: PipelineGraph,
  preds: Record<string, Edge[]>,
  sourceId: string,
  visiting: Set<string>,
): boolean {
  if (visiting.has(sourceId)) return false; // cycle defence for bad snapshots

  const station = graph.stations.find((s) => String(s.id) === sourceId);
  if (!station) return false;

  if (stationIsTask(station)) {
    return stationClean(db, runId, sourceId);
  }

  const stype = nodeType(station);
  if (stype === 'start') return true;

  visiting.add(sourceId);
  const sources = (preds[sourceId] ?? []).map((e) => String(e.from));

  let result: boolean;
  if (stype === 'exclusive_gateway') {
    result = sources.some((src) =>
      delivered(db, runId, graph, preds, src, visiting),
    );
  } else {
    // parallel_gateway / end
    result = sources.every((src) =>
      delivered(db, runId, graph, preds, src, visiting),
    );
  }

  visiting.delete(sourceId);
  return result;
}

/**
 * Target node arrival:
 * - exclusive_gateway (merge): any branch arrival proceeds (no join wait)
 * - other nodes (AND-join): all inbound sources delivered, else wait
 * - task node → create task; structural node → recurse to fire edges; end → terminal
 */
export function tryActivate(
  db: HubDatabase,
  run: PipelineRunRow,
  graph: PipelineGraph,
  nodeId: string,
  route: string,
  activated: TaskRow[],
  fired: Set<string>,
  arrivalFrom?: string,
): void {
  if (run.loop_blocked) return;
  const station = stationById(graph, nodeId);
  const stype = nodeType(station);

  const loopArrival =
    stationIsTask(station) &&
    arrivalFrom != null &&
    graph.loop_policy != null &&
    isCyclicNode(graph, nodeId);

  const preds = predecessors(graph);
  const sources = (preds[nodeId] ?? []).map((e) => String(e.from));

  if (stype !== 'exclusive_gateway' && !loopArrival) {
    const allDelivered = sources.every((src) =>
      delivered(db, run.id, graph, preds, src, new Set()),
    );
    if (!allDelivered) {
      db.recordNodeActivation?.({
        run_id: run.id,
        station_id: nodeId,
        node_type: stype,
        state: 'waiting',
        arrival_from_station_id: arrivalFrom ?? null,
        route,
        details_json: JSON.stringify({
          arrived_from: arrivalFrom ?? null,
          expected_sources: sources,
          delivered_sources: sources.filter((sourceId) =>
            delivered(db, run.id, graph, preds, sourceId, new Set()),
          ),
        }),
      });
      return; // AND-join not yet converged
    }
  }

  if (stationIsTask(station)) {
    const maxRounds = graph.loop_policy?.max_rounds;
    const currentRound = latestRound(db, run.id, String(station.id));
    if (
      Number.isInteger(maxRounds) &&
      currentRound >= Number(maxRounds) &&
      !stationActive(db, run.id, String(station.id))
    ) {
      // A bounded loop reaching its configured count is normal completion of
      // the repeated path, not an operational pause. Do not create another
      // task; the caller can now finish the run when no other branch is active.
      run.loop_limit_reached = true;
      run.loop_limit_station_id = String(station.id);
      run.loop_limit_round = currentRound;
      run.updated_at = new Date().toISOString();
      db.recordNodeActivation?.({
        run_id: run.id,
        station_id: nodeId,
        node_type: stype,
        round: currentRound,
        state: 'completed',
        arrival_from_station_id: arrivalFrom ?? null,
        route,
        details_json: JSON.stringify({ max_rounds: maxRounds, loop_limit_reached: true }),
      });
      return;
    }
    const created = activateStation(db, run, station);
    if (created != null) {
      activated.push(created);
      db.recordNodeActivation?.({
        run_id: run.id,
        station_id: nodeId,
        node_type: stype,
        round: created.round,
        state: 'active',
        task_id: created.id,
        arrival_from_station_id: arrivalFrom ?? null,
        route,
      });
    }
    return;
  }

  db.recordNodeActivation?.({
    run_id: run.id,
    station_id: nodeId,
    node_type: stype,
    state: 'completed',
    arrival_from_station_id: arrivalFrom ?? null,
    route,
    details_json: JSON.stringify({ expected_sources: sources }),
  });

  if (stype === 'end') return;

  fireEdges(db, run, graph, nodeId, route, activated, fired);
}

/**
 * Source has been cleared — process its outgoing edges.
 */
export function fireEdges(
  db: HubDatabase,
  run: PipelineRunRow,
  graph: PipelineGraph,
  sourceId: string,
  route: string,
  activated: TaskRow[],
  fired: Set<string>,
  outcome: 'success' | 'failure' | 'timeout' = 'success',
): void {
  if (run.loop_blocked) return;
  if (fired.has(sourceId)) return;
  fired.add(sourceId);

  const stype = nodeType(stationById(graph, sourceId));
  const edges = successors(graph, sourceId).filter((edge) => {
    const expected = edge.outcome ?? 'success';
    return expected === 'always' || expected === outcome;
  });

  if (stype === 'exclusive_gateway') {
    const chosen = pickExclusiveEdge(edges, route, parseVariablesJson(run.variables_json));
    if (chosen != null) {
      db.recordEdgeTraversal?.({
        run_id: run.id,
        from_station_id: sourceId,
        to_station_id: String(chosen.to),
        source_round: stationIsTask(stationById(graph, sourceId))
          ? latestRound(db, run.id, sourceId)
          : null,
        route,
        condition: String(chosen.condition || ''),
        is_default: Boolean(chosen.default || !String(chosen.condition || '')),
      });
      tryActivate(db, run, graph, String(chosen.to), route, activated, fired, sourceId);
    }
    return;
  }

  // Task nodes (legacy implicit exclusive), parallel_gateway, start:
  // fire all edges; conditional edges filtered by route (legacy behaviour).
  for (const edge of edges) {
    const cond = String(edge.condition || '');
    if (cond && !evaluateEdgeCondition(cond, { route, variables: parseVariablesJson(run.variables_json) })) continue;
    db.recordEdgeTraversal?.({
      run_id: run.id,
      from_station_id: sourceId,
      to_station_id: String(edge.to),
      source_round: stationIsTask(stationById(graph, sourceId))
        ? latestRound(db, run.id, sourceId)
        : null,
      route,
      condition: cond,
      is_default: Boolean(edge.default),
    });
    tryActivate(
      db,
      run,
      graph,
      String(edge.to),
      route,
      activated,
      fired,
      sourceId,
    );
  }
}

function isCyclicNode(graph: PipelineGraph, nodeId: string): boolean {
  const visited = new Set<string>();
  const visit = (current: string): boolean => {
    if (current === nodeId && visited.size > 0) return true;
    if (visited.has(current)) return false;
    visited.add(current);
    return successors(graph, current).some((edge) => visit(String(edge.to)));
  };
  return visit(nodeId);
}

// ---------------------------------------------------------------------------
// Activate a downstream station
// ---------------------------------------------------------------------------

export function activateStation(
  db: HubDatabase,
  run: PipelineRunRow,
  station: Station,
): TaskRow | null {
  if (stationActive(db, run.id, String(station.id))) return null;
  return createTask(
    db,
    run,
    station,
    latestRound(db, run.id, String(station.id)) + 1,
  );
}

// ---------------------------------------------------------------------------
// Exclusive gateway edge selection
// ---------------------------------------------------------------------------

export function pickExclusiveEdge(
  edges: Edge[],
  route: string,
  variables: Record<string, unknown> = {},
): Edge | null {
  let defaultEdge: Edge | null = null;
  for (const e of edges) {
    const cond = String(e.condition || '');
    if (!cond || e.default) {
      defaultEdge = e;
      continue;
    }
    if (evaluateEdgeCondition(cond, { route, variables })) return e;
  }
  return defaultEdge;
}

// ---------------------------------------------------------------------------
// Form validation
// ---------------------------------------------------------------------------

export function validateFormSubmission(
  schema: FormField[] | null | undefined,
  rawForm: string,
): Record<string, unknown> {
  const raw = (rawForm || '').trim();

  if (!schema) {
    if (raw) throw new HttpError(422, '该工位未定义表单。');
    return {};
  }

  let data: Record<string, unknown> = {};
  if (raw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new HttpError(422, 'form 必须是合法 JSON。');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new HttpError(422, 'form 必须是 JSON 对象。');
    }
    data = parsed as Record<string, unknown>;
  }

  const fields: Record<string, FormField> = {};
  for (const f of schema) {
    if (typeof f === 'object' && f?.key) {
      fields[f.key] = f;
    }
  }

  const unknown = Object.keys(data).filter((k) => !(k in fields)).sort();
  if (unknown.length > 0) {
    throw new HttpError(422, `表单未知字段: ${unknown}`);
  }

  const values: Record<string, unknown> = {};

  for (const f of schema) {
    if (typeof f !== 'object' || !f) continue;
    const key = String(f.key || '');
    if (!key || !(key in data)) continue;

    const ftype = String(f.type || 'text');
    const value = data[key];
    let cleaned: unknown = null;

    if (ftype === 'text' || ftype === 'textarea') {
      if (typeof value !== 'string') {
        throw new HttpError(422, `字段 ${key} 必须是字符串。`);
      }
      const v = value.trim();
      if (v.length > 2000) {
        throw new HttpError(422, `字段 ${key} 过长（≤2000）。`);
      }
      cleaned = v || null;
    } else if (ftype === 'number') {
      if (
        typeof value === 'boolean' ||
        (typeof value !== 'number' && typeof value !== 'string')
      ) {
        throw new HttpError(422, `字段 ${key} 必须是数字。`);
      }
      if (typeof value === 'string') {
        const v = value.trim();
        if (!v) {
          cleaned = null;
        } else {
          const intVal = parseInt(v, 10);
          const floatVal = parseFloat(v);
          if (!isNaN(intVal) && String(intVal) === v) {
            cleaned = intVal;
          } else if (!isNaN(floatVal)) {
            cleaned = floatVal;
          } else {
            throw new HttpError(422, `字段 ${key} 必须是数字。`);
          }
        }
      } else {
        cleaned = value;
      }
      if (
        cleaned != null &&
        typeof cleaned === 'number' &&
        !isFinite(cleaned)
      ) {
        throw new HttpError(422, `字段 ${key} 必须是有限数字。`);
      }
    } else {
      // select
      if (typeof value !== 'string') {
        throw new HttpError(422, `字段 ${key} 必须是字符串。`);
      }
      const v = value.trim();
      const options = (f.options ?? []).map((o) => String(o));
      if (v && !options.includes(v)) {
        throw new HttpError(
          422,
          `字段 ${key} 的值必须是选项之一: ${options}`,
        );
      }
      cleaned = v || null;
    }

    if (cleaned == null) continue;

    if (key === 'route') {
      cleaned = String(cleaned).trim();
      if ((cleaned as string).length > 64) {
        throw new HttpError(422, 'route 过长（≤64）。');
      }
    }
    values[key] = cleaned;
  }

  for (const f of schema) {
    if (typeof f !== 'object' || !f) continue;
    const key = String(f.key || '');
    if (f.required && !(key in values)) {
      throw new HttpError(
        422,
        `缺少必填字段: ${f.label || key}`,
      );
    }
  }

  return values;
}

// ---------------------------------------------------------------------------
// Run management
// ---------------------------------------------------------------------------

export function startRun(
  db: HubDatabase,
  run: PipelineRunRow,
): TaskRow[] {
  const commandKey = 'start';
  if (db.claimGraphCommand && !db.claimGraphCommand({ run_id: run.id, command_key: commandKey, kind: 'start' })) return [];
  const graph: PipelineGraph = JSON.parse(run.snapshot_json);
  const activated: TaskRow[] = [];
  for (const sid of entryStations(graph)) {
    tryActivate(db, run, graph, sid, '', activated, new Set());
  }
  run.status = 'running';
  run.updated_at = new Date().toISOString();
  db.completeGraphCommand?.(run.id, commandKey);
  return activated;
}

export function advanceGraph(
  db: HubDatabase,
  run: PipelineRunRow,
  task: TaskRow,
  route: string = '',
  outcome: 'success' | 'failure' | 'timeout' = 'success',
): TaskRow[] {
  const commandKey = `advance:${task.id}`;
  if (db.claimGraphCommand && !db.claimGraphCommand({ run_id: run.id, command_key: commandKey, kind: 'advance', source_task_id: task.id, route })) return [];
  const graph: PipelineGraph = JSON.parse(run.snapshot_json);
  const activated: TaskRow[] = [];
  fireEdges(db, run, graph, task.station_id, route, activated, new Set(), outcome);
  db.completeGraphCommand?.(run.id, commandKey);
  return activated;
}

export function runIsDone(
  db: HubDatabase,
  run: PipelineRunRow,
): boolean {
  // Check no active (pending/claimed/running/submitted) tasks
  for (const status of ACTIVE_TASK_STATUSES) {
    const rows = db.queryTasks({ runId: run.id, status });
    if (rows.length > 0) return false;
  }
  // Only require activated stations to be clean
  const stationIds = db.distinctStationIds(run.id);
  return stationIds.every((sid) => stationClean(db, run.id, sid));
}

export function createRunFromDef(
  db: HubDatabase,
  definition: PipelineDefRow,
  creator: string,
  workspaceId?: string | null,
): PipelineRunRow {
  let initialVariables: Record<string, unknown> | null = null;
  try {
    const graph: PipelineGraph = JSON.parse(definition.stations_graph_json);
    initialVariables = graph.variables ?? null;
  } catch {
    initialVariables = null;
  }

  const run: PipelineRunRow = {
    id: newId(),
    def_id: definition.id,
    workspace_id: workspaceId ?? null,
    def_version: definition.version,
    name: definition.name,
    creator,
    status: 'open',
    snapshot_json: definition.stations_graph_json,
    run_version: 1,
    variables_json: JSON.stringify(
      initialVariables && typeof initialVariables === 'object'
        ? initialVariables
        : {},
    ),
    archived_at: null,
    deleted_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  db.insertRun(run);
  return run;
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

export function runToDict(
  run: PipelineRunRow,
  includeSnapshot: boolean = false,
): Record<string, unknown> {
  const d: Record<string, unknown> = {
    id: run.id,
    def_id: run.def_id,
    workspace_id: run.workspace_id ?? null,
    def_version: run.def_version,
    name: run.name,
    creator: run.creator,
    status: run.status,
    run_version: run.run_version,
    archived_at: run.archived_at
      ? new Date(run.archived_at).toISOString()
      : null,
    deleted_at: run.deleted_at
      ? new Date(run.deleted_at).toISOString()
      : null,
    created_at: run.created_at
      ? new Date(run.created_at).toISOString()
      : null,
    updated_at: run.updated_at
      ? new Date(run.updated_at).toISOString()
      : null,
  };
  if (includeSnapshot) {
    try {
      d.snapshot = JSON.parse(run.snapshot_json);
    } catch {
      d.snapshot = null;
    }
    d.variables = parseVariablesJson(run.variables_json);
  }
  return d;
}

export function taskToDict(task: TaskRow): Record<string, unknown> {
  return {
    id: task.id,
    run_id: task.run_id,
    station_id: task.station_id,
    round: task.round,
    status: task.status,
    to_user: task.to_user,
    assigned_to_membership_id: task.assigned_to_membership_id,
    to_agent: task.to_agent,
    target_workstation_id: task.target_workstation_id || '',
    target_agent_endpoint_id: task.target_agent_endpoint_id || '',
    required_capabilities: normalizedCapabilities(
      loadsList(task.required_capabilities_json),
    ),
    claimed_by: task.claimed_by,
    claimed_by_membership_id: task.claimed_by_membership_id,
    accepted_by: task.accepted_by || '',
    payload_ref: task.payload_ref,
    deliverable_ref: task.deliverable_ref,
    route: task.route,
    message: task.message,
    hint: task.hint || '',
    messages: parseMessagesJson(task.messages),
    form_values: loadsDict(task.form_values_json),
    created_at: task.created_at
      ? new Date(task.created_at).toISOString()
      : null,
    updated_at: task.updated_at
      ? new Date(task.updated_at).toISOString()
      : null,
    wait_until: task.wait_until ?? null,
    attempt: task.attempt ?? 1,
    retry_at: task.retry_at ?? null,
    timeout_at: task.timeout_at ?? null,
    failure_code: task.failure_code ?? null,
    failure_message: task.failure_message ?? null,
  };
}

// ---------------------------------------------------------------------------
// JSON parse helpers
// ---------------------------------------------------------------------------

export function loadsList(raw: string | null | undefined): unknown[] {
  try {
    const data = JSON.parse(raw || '[]');
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export function loadsDict(
  raw: string | null | undefined,
): Record<string, unknown> {
  try {
    const data = JSON.parse(raw || '{}');
    return typeof data === 'object' && data !== null && !Array.isArray(data)
      ? data
      : {};
  } catch {
    return {};
  }
}

export function parseVariablesJson(
  raw: string | null | undefined,
): Record<string, unknown> {
  return loadsDict(raw);
}

export function parseFormValuesJson(
  raw: string | null | undefined,
): Record<string, unknown> {
  return loadsDict(raw);
}

export function normalizedCapabilities(values: unknown[]): string[] {
  const result: string[] = [];
  for (const raw of values) {
    const value = String(raw).trim().toLowerCase();
    if (value && value.length <= 64 && !result.includes(value)) {
      result.push(value);
    }
  }
  return result.slice(0, 64);
}

export function parseMessagesJson(
  raw: string | null | undefined,
): Record<string, unknown>[] {
  if (!raw) return [];
  try {
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export function recordEvent(
  db: HubDatabase,
  actorUser: string,
  actorWorkstation: string,
  action: string,
  objectType: string,
  objectId: string,
  payload: unknown = null,
  tx?: any,
): EventRow {
  const ev: EventRow = {
    actor_user: actorUser || '',
    actor_workstation: actorWorkstation || '',
    action,
    object_type: objectType,
    object_id: objectId,
    payload_json:
      payload != null ? JSON.stringify(payload) : '',
  };
  db.insertEvent(ev, tx);
  return ev;
}

export function ensureBlob(
  db: HubDatabase,
  blob: BlobRow,
): void {
  if (db.getBlobByRef(blob.ref) == null) {
    db.insertBlob(blob);
  }
}
