import { getRawDatabase as sharedHistoryRawDatabase } from '@synbeat/core'
import { ensureSessionTitle, sessionDisplayTitle } from '../services/sessionTitle.js'
import { nativeRuntimeConnectionId } from '../services/runtimeBindingGuard.js'
/**
 * @synbeat/api — HubDatabaseAdapter
 *
 * Bridges the Drizzle DB (from @synbeat/core) to the engine's HubDatabase and
 * the auth layer's AuthDatabase interfaces. Single source of data access for
 * both hub routes and auth routes.
 */

import {
  users,
  organizations,
  memberships,
  tasks,
  pipelineRuns,
  events,
  blobs,
  agentEndpoints,
  agents as agentsTable,
  llmProviders as llmProvidersTable,
  nowIso,
  eventOutbox,
  nodeActivations,
  edgeTraversals,
  graphCommands,
} from "@synbeat/core";
import { eq, and, asc, desc, sql, isNull, ne } from "drizzle-orm";
import type {
  HubDatabase,
  HubUserRow,
  MembershipRow,
  TaskRow,
  PipelineRunRow,
  EventRow,
  BlobRow,
  AgentEndpointRow,
  NodeActivationRecord,
  EdgeTraversalRecord,
  AuthDatabase,
  AuthUserRow,
  AuthMembershipRow,
  OrganizationRow,
} from "@synbeat/core";

type DB = ReturnType<typeof import("@synbeat/core").getDatabase>;

// ---------------------------------------------------------------------------
// Snake_case (engine interface) <-> camelCase (drizzle schema) mappers
// ---------------------------------------------------------------------------

const taskCols: Record<string, string> = {
  run_id: "runId",
  station_id: "stationId",
  to_user: "toUser",
  assigned_to_membership_id: "assignedToMembershipId",
  to_agent: "toAgent",
  target_workstation_id: "targetWorkstationId",
  target_agent_endpoint_id: "targetAgentEndpointId",
  required_capabilities_json: "requiredCapabilitiesJson",
  claimed_by: "claimedBy",
  claimed_by_membership_id: "claimedByMembershipId",
  accepted_by: "acceptedBy",
  payload_ref: "payloadRef",
  deliverable_ref: "deliverableRef",
  form_values_json: "formValuesJson",
  wait_until: "waitUntil",
  retry_at: "retryAt",
  timeout_at: "timeoutAt",
  failure_code: "failureCode",
  failure_message: "failureMessage",
  created_at: "createdAt",
  updated_at: "updatedAt",
};

const runCols: Record<string, string> = {
  def_id: "defId",
  workspace_id: "workspaceId",
  def_version: "defVersion",
  snapshot_json: "snapshotJson",
  run_version: "runVersion",
  runtime_sequence: "runtimeSequence",
  variables_json: "variablesJson",
  archived_at: "archivedAt",
  deleted_at: "deletedAt",
  created_at: "createdAt",
  updated_at: "updatedAt",
};

function snakeToCamel(row: any, map: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row ?? {})) {
    if (map[k] !== undefined) out[map[k]] = v;
    else out[k] = v;
  }
  return out;
}

function camelToSnake(row: any, map: Record<string, string>): Record<string, unknown> {
  const reverse: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) reverse[v] = k;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row ?? {})) {
    if (reverse[k] !== undefined) out[reverse[k]] = v;
    else out[k] = v;
  }
  return out;
}

/**
 * Map a raw Drizzle users row to AuthUserRow (satisfies both HubUserRow and AuthUserRow).
 * NOTE: Drizzle returns camelCase column keys (passwordHash, publicId, createdAt).
 */
function mapUserRow(raw: any): AuthUserRow | null {
  if (!raw) return null;
  return {
    id: raw.id,
    publicId: raw.publicId,
    username: raw.username,
    email: raw.email ?? null,
    role: raw.role ?? "user",
    status: raw.status ?? "active",
    passwordHash: raw.passwordHash,
    avatarDataUrl: raw.avatarDataUrl ?? null,
    createdAt: raw.createdAt ?? new Date().toISOString(),
  };
}

/**
 * Map a raw Drizzle membership row to AuthMembershipRow.
 * Drizzle returns camelCase keys (organizationId, userId, createdAt).
 */
function mapMembershipRow(raw: any): any {
  if (!raw) return null;
  return {
    id: raw.id,
    organizationId: raw.organizationId,
    user_id: raw.userId,
    role: raw.role ?? "member",
    status: raw.status ?? "active",
    createdAt: raw.createdAt,
  };
}

/**
 * Map a raw Drizzle organization row to OrganizationRow.
 * Drizzle returns camelCase keys (createdAt).
 */
function mapOrganizationRow(raw: any): OrganizationRow {
  if (!raw) return null as any;
  return {
    id: raw.id,
    slug: raw.slug,
    name: raw.name,
    createdAt: raw.createdAt ?? new Date().toISOString(),
  };
}

export class HubDatabaseAdapter implements HubDatabase, AuthDatabase {
  constructor(protected db: DB, readonly organizationId: string | null = null, private readonly viewerId?: number) {}

  /** Create a request-scoped adapter without duplicating the database handle. */
  forOrganization(organizationId: string, viewerId?: number): HubDatabaseAdapter {
    return new HubDatabaseAdapter(this.db, organizationId, viewerId)
  }

  personalStorageOrigin(userId: number): string | undefined {
    const row = sharedHistoryRawDatabase().prepare('SELECT organization_id FROM legacy_personal_origins WHERE user_id=?').get(userId) as {organization_id:string}|undefined
    return row?.organization_id
  }

  private tenantWhere(column: any, value: unknown): any {
    const identity = eq(column, value as any)
    return this.organizationId ? and(identity, eq(column.table.organizationId, this.organizationId)) : identity
  }

  private tenantOnly(column: any): any {
    return this.organizationId ? eq(column, this.organizationId) : undefined
  }

  // -------------------------------------------------------------------------
  // Task operations (HubDatabase)
  // -------------------------------------------------------------------------
  getTask(id: string): TaskRow | null {
    const raw = this.db
      .select()
      .from(tasks)
      .where(this.tenantWhere(tasks.id, id))
      .get() as any;
    if (!raw) return null;
    return camelToSnake(raw, taskCols) as unknown as TaskRow;
  }

  updateTask(id: string, updates: Partial<TaskRow>): void {
    this.db
      .update(tasks)
      .set(snakeToCamel(updates, taskCols) as any)
      .where(this.tenantWhere(tasks.id, id))
      .run();
  }

  insertTask(row: TaskRow): void {
    this.db.insert(tasks).values({
      ...snakeToCamel(row, taskCols),
      ...(this.organizationId ? { organizationId: this.organizationId } : {}),
    } as any).run();
  }

  queryTasks(filters: {
    runId?: string;
    stationId?: string;
    status?: string;
    round?: number;
  }): TaskRow[] {
    const conditions: any[] = [];
    if (filters.runId) conditions.push(eq(tasks.runId, filters.runId));
    if (filters.stationId) conditions.push(eq(tasks.stationId, filters.stationId));
    if (filters.status) conditions.push(eq(tasks.status, filters.status as any));
    if (filters.round != null) conditions.push(eq(tasks.round, filters.round));
    if (this.organizationId) conditions.push(eq(tasks.organizationId, this.organizationId));
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const rows = this.db.select().from(tasks).where(where).all() as any[];
    return rows.map((r) => camelToSnake(r, taskCols)) as unknown as TaskRow[];
  }

  distinctStationIds(runId: string): string[] {
    const rows = this.db
      .select({ stationId: tasks.stationId })
      .from(tasks)
      .where(this.organizationId
        ? and(eq(tasks.runId, runId), eq(tasks.organizationId, this.organizationId))
        : eq(tasks.runId, runId))
      .all();
    return [...new Set(rows.map((r: any) => r.stationId))];
  }

  // -------------------------------------------------------------------------
  // Run operations (HubDatabase)
  // -------------------------------------------------------------------------
  updateRun(id: string, updates: Partial<PipelineRunRow>): void {
    this.db
      .update(pipelineRuns)
      .set(snakeToCamel(updates, runCols) as any)
      .where(this.tenantWhere(pipelineRuns.id, id))
      .run();
  }

  insertRun(row: PipelineRunRow): void {
    this.db.insert(pipelineRuns).values({
      ...snakeToCamel(row, runCols),
      ...(this.organizationId ? { organizationId: this.organizationId } : {}),
    } as any).run();
  }

  /** API-layer helper: read a run as engine snake_case PipelineRunRow. */
  getRun(id: string): PipelineRunRow | null {
    const raw = this.db
      .select()
      .from(pipelineRuns)
      .where(this.tenantWhere(pipelineRuns.id, id))
      .get() as any;
    if (!raw) return null;
    return camelToSnake(raw, runCols) as unknown as PipelineRunRow;
  }

  // -------------------------------------------------------------------------
  // Event operations (HubDatabase)
  // -------------------------------------------------------------------------
  /**
   * Write the audit event and its outbox row atomically. When `tx` is
   * provided the pair joins the caller's transaction so Hub state changes,
   * audit, and outbox commit or roll back together.
   */
  insertEvent(row: EventRow, tx?: any): void {
    const now = nowIso();
    const organizationId = this.organizationId || "org-default";
    const write = (runner: any) => {
      runner.insert(events).values({
        ts: now,
        actorUser: row.actor_user || "",
        actorWorkstation: row.actor_workstation || "",
        action: row.action,
        objectType: row.object_type,
        objectId: row.object_id,
        payloadJson: row.payload_json || "",
        organizationId,
      } as any).run();
      runner.insert(eventOutbox).values({
        id: crypto.randomUUID(),
        organizationId,
        action: row.action,
        objectType: row.object_type,
        objectId: row.object_id,
        actorUser: row.actor_user || "",
        actorWorkstation: row.actor_workstation || "",
        payloadJson: row.payload_json || "",
        status: "pending",
        attempts: 0,
        availableAt: now,
        deliveredAt: null,
        lastError: null,
        createdAt: now,
      }).run();
    };
    if (tx) write(tx);
    else this.db.transaction((inner: any) => write(inner));
  }

  recordNodeActivation(row: NodeActivationRecord): void {
    this.db.transaction((tx: any) => {
      const sequence = this.nextGraphRuntimeSequence(tx, row.run_id)
      tx.insert(nodeActivations).values({
        id: crypto.randomUUID(),
        organizationId: this.organizationId || "org-default",
        runId: row.run_id,
        sequence,
        stationId: row.station_id,
        nodeType: row.node_type,
        round: row.round ?? null,
        state: row.state,
        taskId: row.task_id ?? null,
        arrivalFromStationId: row.arrival_from_station_id ?? null,
        route: row.route || "",
        detailsJson: row.details_json || "{}",
        createdAt: nowIso(),
      }).run();
    });
  }

  recordEdgeTraversal(row: EdgeTraversalRecord): void {
    this.db.transaction((tx: any) => {
      const sequence = this.nextGraphRuntimeSequence(tx, row.run_id)
      tx.insert(edgeTraversals).values({
        id: crypto.randomUUID(),
        organizationId: this.organizationId || "org-default",
        runId: row.run_id,
        sequence,
        fromStationId: row.from_station_id,
        toStationId: row.to_station_id,
        sourceRound: row.source_round ?? null,
        route: row.route || "",
        condition: row.condition || "",
        isDefault: Boolean(row.is_default),
        createdAt: nowIso(),
      }).run();
    });
  }

  private nextGraphRuntimeSequence(runner: any, runId: string): number {
    const updated = runner.update(pipelineRuns)
      .set({ runtimeSequence: sql`${pipelineRuns.runtimeSequence} + 1` })
      .where(this.tenantWhere(pipelineRuns.id, runId))
      .returning({ sequence: pipelineRuns.runtimeSequence })
      .get() as { sequence: number } | undefined
    if (!updated) throw new Error(`Pipeline run not found while recording runtime state: ${runId}`)
    return updated.sequence
  }

  claimGraphCommand(input: { run_id: string; command_key: string; kind: 'start' | 'advance'; source_task_id?: string | null; route?: string }): boolean {
    const result = this.db.insert(graphCommands).values({
      id: crypto.randomUUID(),
      organizationId: this.organizationId || "org-default",
      runId: input.run_id,
      commandKey: input.command_key,
      kind: input.kind,
      sourceTaskId: input.source_task_id ?? null,
      route: input.route || "",
      status: "processing",
      createdAt: nowIso(),
      appliedAt: null,
    }).onConflictDoNothing().run();
    return Number(result.changes) === 1;
  }

  completeGraphCommand(runId: string, commandKey: string): void {
    this.db.update(graphCommands).set({ status: "applied", appliedAt: nowIso() }).where(and(
      eq(graphCommands.organizationId, this.organizationId || "org-default"),
      eq(graphCommands.runId, runId),
      eq(graphCommands.commandKey, commandKey),
    )).run();
  }

  // -------------------------------------------------------------------------
  // Blob operations (HubDatabase)
  // -------------------------------------------------------------------------
  getBlobByRef(ref: string): BlobRow | null {
    const raw = this.db
      .select()
      .from(blobs)
      .where(this.tenantWhere(blobs.ref, ref))
      .get() as any;
    return raw as BlobRow | null;
  }

  insertBlob(row: BlobRow): void {
    this.db.insert(blobs).values({
      ...row,
      ...(this.organizationId ? { organizationId: this.organizationId } : {}),
    } as any).run();
  }

  // -------------------------------------------------------------------------
  // User lookups (HubDatabase & AuthDatabase)
  // -------------------------------------------------------------------------
  // Returning AuthUserRow | null satisfies both:
  //   HubDatabase.getUserByUsername → HubUserRow | null (AuthUserRow extends HubUserRow)
  //   AuthDatabase.getUserByUsername → AuthUserRow | null
  getUserByUsername(username: string): AuthUserRow | null {
    const raw = this.db
      .select()
      .from(users)
      .where(eq(users.username, username))
      .get() as any;
    return mapUserRow(raw) ?? null;
  }

  getUserById(id: number): AuthUserRow | null {
    const raw = this.db.select().from(users).where(eq(users.id, id)).get() as any;
    return mapUserRow(raw) ?? null;
  }

  getUserByPublicId(publicId: string): AuthUserRow | null {
    const raw = this.db
      .select()
      .from(users)
      .where(eq(users.publicId, publicId))
      .get() as any;
    return mapUserRow(raw) ?? null;
  }

  getUserByEmail(email: string): AuthUserRow | null {
    const raw = this.db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .get() as any;
    return mapUserRow(raw) ?? null;
  }

  createUser(data: {
    username: string;
    email: string;
    role: string;
    passwordHash: string;
  }): AuthUserRow {
    const now = new Date().toISOString();
    const row = {
      publicId: crypto.randomUUID(),
      username: data.username,
      email: data.email,
      role: data.role,
      status: "active",
      passwordHash: data.passwordHash,
      createdAt: now,
    };
    const inserted = this.db
      .insert(users)
      .values(row as any)
      .returning()
      .get() as AuthUserRow;
    return inserted;
  }

  updateUserPassword(userId: number, passwordHash: string): void {
    this.db
      .update(users)
      .set({ passwordHash } as any)
      .where(eq(users.id, userId))
      .run();
  }

  updateUserEmail(userId: number, email: string): void {
    this.db.update(users).set({ email } as any).where(eq(users.id, userId)).run();
  }

  updateUserRole(userId: number, role: string): void {
    this.db.update(users).set({ role } as any).where(eq(users.id, userId)).run();
  }

  // -------------------------------------------------------------------------
  // Organization (AuthDatabase)
  // -------------------------------------------------------------------------
  getOrganization(id: string): OrganizationRow | null {
    const raw = this.db
      .select()
      .from(organizations)
      .where(eq(organizations.id, id))
      .get() as any;
    return mapOrganizationRow(raw) ?? null;
  }

  createOrganization(data: { id: string; slug: string; name: string }): OrganizationRow {
    const row = {
      id: data.id,
      slug: data.slug,
      name: data.name,
    };
    return this.db
      .insert(organizations)
      .values(row as any)
      .returning()
      .get() as OrganizationRow;
  }

  // -------------------------------------------------------------------------
  // Membership (AuthDatabase & HubDatabase)
  // -------------------------------------------------------------------------
  // AuthDatabase.getMembershipByOrg → AuthMembershipRow | null
  // HubDatabase.getMembership → MembershipRow | null
  // AuthMembershipRow extends EngineMembershipRow, and MembershipRow in HubDatabase
  // is also EngineMembershipRow, so AuthMembershipRow | null is assignable to both.
  getMembershipByOrg(orgId: string, userId: number): AuthMembershipRow | null {
    const raw = this.db
      .select()
      .from(memberships)
      .where(and(eq(memberships.organizationId, orgId), eq(memberships.userId, userId)))
      .get() as any;
    return mapMembershipRow(raw) ?? null;
  }

  createMembership(data: {
    organizationId: string;
    userId: number;
    role: string;
    status: string;
  }): AuthMembershipRow {
    const row = {
      id: crypto.randomUUID(),
      organizationId: data.organizationId,
      userId: data.userId,
      role: data.role,
      status: data.status,
    };
    // $FlowFixMe — DB row shape vs AuthMembershipRow interface discrepancy
    // $FlowFixMe — DB row shape vs AuthMembershipRow interface discrepancy
    // $FlowFixMe — DB row shape vs AuthMembershipRow interface discrepancy
    return this.db
      .insert(memberships)
      .values(row as any)
      .returning()
      .get() as any as AuthMembershipRow;
  }

  updateMembershipRole(membershipId: string, role: string): void {
    this.db.update(memberships).set({ role } as any).where(eq(memberships.id, membershipId)).run();
  }

  updateMembershipStatus(membershipId: string, status: string): void {
    this.db.update(memberships).set({ status } as any).where(eq(memberships.id, membershipId)).run();
  }

  // $FlowFixMe — SQL query type narrowing issue
  listMembershipsByOrg(
    orgId: string,
  ): Array<{ user: AuthUserRow; membership: AuthMembershipRow }> {
    // $FlowFixMe — SQL query type narrowing issue
    const rows = this.db
      .select()
      .from(memberships)
      .innerJoin(users, eq(memberships.userId, users.id))
      .where(eq(memberships.organizationId, orgId))
      .all() as any[];
    return rows.map((r) => ({
      user: {
        id: r.users.id,
        publicId: r.users.publicId,
        username: r.users.username,
        email: r.users.email ?? null,
        role: r.users.role ?? "user",
        status: r.users.status ?? "active",
        passwordHash: r.users.passwordHash ?? "",
        avatarDataUrl: r.users.avatarDataUrl ?? null,
        createdAt: r.users.createdAt ?? new Date().toISOString(),
      } as AuthUserRow,
      membership: {
        id: r.memberships.id,
        organizationId: r.memberships.organizationId,
        user_id: r.memberships.userId,
        role: r.memberships.role,
        status: r.memberships.status,
        createdAt: r.memberships.createdAt ?? new Date().toISOString(),
      } as AuthMembershipRow,
    }));
  }

  // HubDatabase.getMembership(userId, status) → MembershipRow | null
  // Since AuthMembershipRow extends EngineMembershipRow and MembershipRow in HubDatabase
  // is EngineMembershipRow, returning AuthMembershipRow | null satisfies both.
  getMembership(userId: number, status: string): AuthMembershipRow | null {
    const raw = this.db
      .select()
      .from(memberships)
      .where(and(eq(memberships.userId, userId), eq(memberships.status, status as any)))
      .get() as any;
    return mapMembershipRow(raw) ?? null;
  }

  getAgentEndpoint(id: string): AgentEndpointRow | null {
    const raw = this.db
      .select()
      .from(agentEndpoints)
      .where(this.tenantWhere(agentEndpoints.id, id))
      .get() as any;
    // AgentEndpointRow expects: workstation_id, local_agent_id
    // agent_endpoints has: workstationId, localAgentId
    return {
      id: raw.id,
      workstation_id: raw.workstationId,
      local_agent_id: raw.localAgentId,
      name: raw.name,
      kind: raw.kind,
      capabilitiesJson: raw.capabilitiesJson,
      enabled: raw.enabled,
      lastSeen: raw.lastSeen,
    } as AgentEndpointRow | null;
  }

  // ── Agents CRUD ──────────────────────────────────────────────────────────

  listAgents(): any[] {
    const where = this.tenantOnly(agentsTable.organizationId);
    return this.db.select().from(agentsTable).where(where).all().map(agent => ({ ...agent, nativeRuntimeConnectionId: nativeRuntimeConnectionId(agent.organizationId, agent.id) }));
  }

  getAgent(id: string): any | null {
    const agent = this.db.select().from(agentsTable).where(this.tenantWhere(agentsTable.id, id)).get();
    return agent ? { ...agent, nativeRuntimeConnectionId: nativeRuntimeConnectionId(agent.organizationId, agent.id) } : null;
  }

  createAgent(row: {
    id: string;
    name: string;
    harnessKind: string;
    harnessConfigJson?: string;
    llmProvider?: string;
    llmModel?: string;
    capabilitiesJson?: string;
    avatarDataUrl?: string | null;
    createdBy?: string;
  }): any {
    const now = nowIso();
    return (this.db as any)
      .insert(agentsTable)
      .values({ ...row, organizationId: this.organizationId || "org-default", harnessKind: row.harnessKind as any, createdAt: now, updatedAt: now })
      .returning()
      .get();
  }

  updateAgent(id: string, patch: Record<string, unknown>): any | null {
    const existing = this.getAgent(id);
    if (!existing) return null;
    const now = nowIso();
    return (this.db as any)
      .update(agentsTable)
      .set({ ...patch, updatedAt: now })
      .where(this.tenantWhere(agentsTable.id, id))
      .returning()
      .get();
  }

  deleteAgent(id: string): boolean {
    const result = (this.db as any).delete(agentsTable).where(this.tenantWhere(agentsTable.id, id)).run();
    return result.changes > 0;
  }

  // ── LLM Providers CRUD ──────────────────────────────────────────────────

  private memberProviders(id?: string) {
    if (!this.organizationId) return []
    const personalOwner = this.organizationId.startsWith('personal-') ? this.getUserByPublicId(this.organizationId.slice(9)) : null
    if (!personalOwner && this.organizationId !== (process.env.HUB_ORGANIZATION_ID || 'org-default')) return []
    const viewer = personalOwner?.id ?? this.viewerId
    if (!viewer) return []
    // A shared credential stays in its funding organization. Resolve each use
    // against live membership, including after a role change or departure.
    return this.db.select({ provider: llmProvidersTable, organizationName: organizations.name }).from(llmProvidersTable)
      .innerJoin(memberships, eq(memberships.organizationId, llmProvidersTable.organizationId))
      .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
      .where(and(eq(memberships.userId, viewer), eq(memberships.status, 'active'), isNull(llmProvidersTable.userId),
        ne(llmProvidersTable.organizationId, this.organizationId), id ? eq(llmProvidersTable.id, id) : undefined)).all()
      .map(row => ({ ...row.provider, organizationName: row.organizationName }))
  }

  listLlmProviders(): any[] {
    const local = this.db.select().from(llmProvidersTable).where(this.tenantOnly(llmProvidersTable.organizationId)).all()
    return [...local, ...this.memberProviders()]
  }

  getLlmProvider(id: string): any | null {
    return this.db.select().from(llmProvidersTable).where(this.tenantWhere(llmProvidersTable.id, id)).get() ?? this.memberProviders(id)[0] ?? null;
  }

  createLlmProvider(row: {
    id: string;
    kind: string;
    name: string;
    /** NULL = organization-shared credential (created by an admin). */
    userId?: number | null;
    apiKey?: string;
    baseUrl?: string;
    modelsJson?: string;
    modelCapabilitiesJson?: string;
    enabled?: boolean;
  }): any {
    const now = nowIso();
    return (this.db as any)
      .insert(llmProvidersTable)
      .values({ ...row, organizationId: this.organizationId || "org-default", kind: row.kind as any, createdAt: now })
      .returning()
      .get();
  }

  updateLlmProvider(id: string, patch: Record<string, unknown>): any | null {
    const existing = this.getLlmProvider(id);
    if (!existing) return null;
    return (this.db as any)
      .update(llmProvidersTable)
      .set(patch)
      .where(this.tenantWhere(llmProvidersTable.id, id))
      .returning()
      .get();
  }

  deleteLlmProvider(id: string): boolean {
    const result = (this.db as any).delete(llmProvidersTable).where(this.tenantWhere(llmProvidersTable.id, id)).run();
    return result.changes > 0;
  }
}
// ── Session / Run / Message persistence ──

import {
  sessions as sessionsTable,
  runs as runsTable,
  messages as messagesTable,
} from "@synbeat/core";

export interface SessionDb {
  getAgent(id: string): any | null;
  getLlmProvider(id: string): any | null;
  // Sessions
  createSession(id: string, agentId: string, userId?: number, runtimeSessionJson?: string, binding?: { workspaceId: string; roomId?: string; workItemId?: string; taskId?: string; scope?: 'private' | 'group' }): void;
  getSession(id: string): any | null;
  updateSessionRuntime(id: string, runtimeSessionJson: string): void;
  closeSession(id: string): void;
  renameSession(id: string, title: string): void;
  deleteSession(id: string): void;
  listSessionsByAgent(agentId: string): any[];
  // Runs
  createRun(id: string, sessionId: string): void;
  getSessionRun(id: string): any | null;
  updateSessionRun(id: string, patch: { state?: string; endedAt?: string; attempt?: number; parentRunId?: string | null; taskId?: string | null; workspaceId?: string | null; failureCode?: string | null; failureMessage?: string | null; timeoutAt?: string | null }): void;
  listRunsBySession(sessionId: string): any[];
  // Messages
  addMessage(runId: string, role: string, content: string, opts?: { toolName?: string; toolCallId?: string; isError?: boolean }): void;
  listMessagesByRun(runId: string): any[];
  listMessagesBySession(sessionId: string): any[];
}

// Extend HubDatabaseAdapter with session methods
declare module "./adapter" {
  interface HubDatabaseAdapter extends SessionDb {}
}

(HubDatabaseAdapter.prototype as any).createSession = function (
  this: HubDatabaseAdapter, id: string, agentId: string, userId?: number, runtimeSessionJson?: string,
  binding?: { workspaceId: string; roomId?: string; workItemId?: string; taskId?: string; scope?: 'private' | 'group' }
) {
  (this.db as any).insert(sessionsTable).values({
    id,
    organizationId: this.organizationId || "org-default",
    agentId,
    userId: userId ?? null,
    workspaceId: binding?.workspaceId ?? null,
    roomId: binding?.roomId ?? null,
    workItemId: binding?.workItemId ?? null,
    taskId: binding?.taskId ?? null,
    scope: binding?.scope ?? 'private',
    runtimeSessionJson: runtimeSessionJson ?? null,
  }).run();
};

(HubDatabaseAdapter.prototype as any).getSession = function (
  this: HubDatabaseAdapter, id: string
) {
  const where = this.organizationId
    ? and(eq(sessionsTable.id, id), eq(sessionsTable.organizationId, this.organizationId))
    : eq(sessionsTable.id, id);
  return (this.db as any).select().from(sessionsTable).where(where).get() ?? null;
};

(HubDatabaseAdapter.prototype as any).updateSessionRuntime = function (
  this: HubDatabaseAdapter, id: string, runtimeSessionJson: string
) {
  const where = this.organizationId
    ? and(eq(sessionsTable.id, id), eq(sessionsTable.organizationId, this.organizationId))
    : eq(sessionsTable.id, id);
  (this.db as any).update(sessionsTable).set({ runtimeSessionJson }).where(where).run();
};

(HubDatabaseAdapter.prototype as any).closeSession = function (
  this: HubDatabaseAdapter, id: string
) {
  const where = this.organizationId
    ? and(eq(sessionsTable.id, id), eq(sessionsTable.organizationId, this.organizationId))
    : eq(sessionsTable.id, id);
  (this.db as any).update(sessionsTable).set({ closedAt: new Date().toISOString() }).where(where).run();
};

(HubDatabaseAdapter.prototype as any).renameSession = function (
  this: HubDatabaseAdapter, id: string, title: string
) {
  const where = this.organizationId
    ? and(eq(sessionsTable.id, id), eq(sessionsTable.organizationId, this.organizationId))
    : eq(sessionsTable.id, id);
  (this.db as any).update(sessionsTable).set({ title }).where(where).run();
};

(HubDatabaseAdapter.prototype as any).listSessionsByAgent = function (
  this: HubDatabaseAdapter, agentId: string
) {
  const where = this.organizationId
    ? and(eq(sessionsTable.agentId, agentId), eq(sessionsTable.organizationId, this.organizationId))
    : eq(sessionsTable.agentId, agentId);
  return (this.db as any).select().from(sessionsTable).where(where).orderBy(desc(sessionsTable.createdAt)).all().map((row: any) => ({ ...row, title: sessionDisplayTitle(row) }));
};

(HubDatabaseAdapter.prototype as any).createRun = function (
  this: HubDatabaseAdapter, id: string, sessionId: string
) {
  (this.db as any).insert(runsTable).values({
    id,
    sessionId,
    organizationId: this.organizationId || "org-default",
  }).run();
};

(HubDatabaseAdapter.prototype as any).getSessionRun = function (
  this: HubDatabaseAdapter, id: string
) {
  const where = this.organizationId
    ? and(eq(runsTable.id, id), eq(runsTable.organizationId, this.organizationId))
    : eq(runsTable.id, id);
  return (this.db as any).select().from(runsTable).where(where).get() ?? null;
};

(HubDatabaseAdapter.prototype as any).updateSessionRun = function (
  this: HubDatabaseAdapter, id: string, patch: { state?: string; endedAt?: string; attempt?: number; parentRunId?: string | null; taskId?: string | null; workspaceId?: string | null; failureCode?: string | null; failureMessage?: string | null; timeoutAt?: string | null }
) {
  const where = this.organizationId
    ? and(eq(runsTable.id, id), eq(runsTable.organizationId, this.organizationId))
    : eq(runsTable.id, id);
  (this.db as any).update(runsTable).set(patch).where(where).run();
};

(HubDatabaseAdapter.prototype as any).listRunsBySession = function (
  this: HubDatabaseAdapter, sessionId: string
) {
  const where = this.organizationId
    ? and(eq(runsTable.sessionId, sessionId), eq(runsTable.organizationId, this.organizationId))
    : eq(runsTable.sessionId, sessionId);
  const rows=(this.db as any).select().from(runsTable).where(where).all();
  if(rows.some((r:any)=>r.failureCode==='device-history'||r.failureCode==='cloud-tools')){
    const order=new Map((sharedHistoryRawDatabase().prepare('SELECT run_id,ordinal FROM shared_conversation_turns WHERE session_id=?').all(sessionId) as Array<{run_id:string;ordinal:number}>).map(r=>[r.run_id,r.ordinal]));
    rows.sort((a:any,b:any)=>(order.get(a.id)||0)-(order.get(b.id)||0));
    for(const r of rows)r.historyOrder=order.get(r.id);
  }
  return rows;
};

(HubDatabaseAdapter.prototype as any).addMessage = function (
  this: HubDatabaseAdapter, runId: string, role: string, content: string,
  opts?: { toolName?: string; toolCallId?: string; isError?: boolean }
) {
  (this.db as any).insert(messagesTable).values({
    runId,
    organizationId: this.organizationId || "org-default",
    role,
    content,
    toolName: opts?.toolName ?? null,
    toolCallId: opts?.toolCallId ?? null,
    isError: opts?.isError ?? false,
  }).run();
  if (role === 'user') {
    const run = this.getSessionRun(runId)
    if (run) ensureSessionTitle(run.organizationId, run.sessionId, content)
  }
};

(HubDatabaseAdapter.prototype as any).listMessagesByRun = function (
  this: HubDatabaseAdapter, runId: string
) {
  const where = this.organizationId
    ? and(eq(messagesTable.runId, runId), eq(messagesTable.organizationId, this.organizationId))
    : eq(messagesTable.runId, runId);
  return (this.db as any).select().from(messagesTable).where(where).all();
};

// Read all rows in one query, preserving the shared-device turn order.
(HubDatabaseAdapter.prototype as any).listMessagesBySession = function (
  this: HubDatabaseAdapter, sessionId: string
) {
  const runs = this.listRunsBySession(sessionId)
  if (!runs.length) return []
  const order = new Map(runs.map((run: any, index: number) => [run.id, index]))
  const where = and(eq(runsTable.sessionId, sessionId),
    eq(messagesTable.organizationId, runsTable.organizationId),
    ...(this.organizationId ? [eq(runsTable.organizationId, this.organizationId)] : []))
  const rows = this.db.select({ message: messagesTable, startedAt: runsTable.startedAt, endedAt: runsTable.endedAt, workspaceId: runsTable.workspaceId })
    .from(messagesTable).innerJoin(runsTable, eq(messagesTable.runId, runsTable.id))
    .where(where).orderBy(asc(messagesTable.id)).all()
  rows.sort((a, b) => (order.get(a.message.runId) ?? 0) - (order.get(b.message.runId) ?? 0))
  return rows.map(({ message: m, startedAt, endedAt, workspaceId }) => ({
    id: m.id, run_id: m.runId, role: m.role, content: m.content,
    tool_name: m.toolName, tool_call_id: m.toolCallId, is_error: m.isError,
    created_at: m.createdAt, run_started_at: startedAt, run_ended_at: endedAt, workspace_id: workspaceId,
  }))
};

(HubDatabaseAdapter.prototype as any).deleteSession = function (
  this: HubDatabaseAdapter, id: string
) {
  sharedHistoryRawDatabase().prepare('UPDATE shared_conversation_sessions SET deleted_at=? WHERE session_id=? AND organization_id=?').run(new Date().toISOString(), id, this.organizationId || 'org-default');
  sharedHistoryRawDatabase().prepare('DELETE FROM cloud_tool_contexts WHERE session_id=? AND organization_id=?').run(id, this.organizationId || 'org-default');
  // Delete messages for all runs in this session
  const sessionWhere = this.organizationId
    ? and(eq(sessionsTable.id, id), eq(sessionsTable.organizationId, this.organizationId))
    : eq(sessionsTable.id, id);
  const runWhere = this.organizationId
    ? and(eq(runsTable.sessionId, id), eq(runsTable.organizationId, this.organizationId))
    : eq(runsTable.sessionId, id);
  const runs = (this.db as any).select().from(runsTable).where(runWhere).all();
  for (const r of runs) {
    const messageWhere = this.organizationId
      ? and(eq(messagesTable.runId, r.id), eq(messagesTable.organizationId, this.organizationId))
      : eq(messagesTable.runId, r.id);
    (this.db as any).delete(messagesTable).where(messageWhere).run();
  }
  // Delete runs
  (this.db as any).delete(runsTable).where(runWhere).run();
  // Delete session
  (this.db as any).delete(sessionsTable).where(sessionWhere).run();
};
