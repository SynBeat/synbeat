/**
 * @synbeat/core — Drizzle ORM Schema (SQLite)
 *
 * Uses drizzle-orm/sqlite-core.
 */

import {
  sqliteTable,
  text,
  integer,
  unique,
  index,
} from "drizzle-orm/sqlite-core";
import type { InferSelectModel } from "drizzle-orm";

// ---------------------------------------------------------------------------
// users (was hub_users)
// ---------------------------------------------------------------------------
export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  publicId: text("public_id").notNull().unique(),
  username: text("username").notNull().unique(),
  email: text("email").unique(),
  role: text("role", { enum: ["user", "admin"] })
    .notNull()
    .default("user"),
  status: text("status", { enum: ["active", "suspended", "deleted"] })
    .notNull()
    .default("active"),
  passwordHash: text("password_hash").notNull(),
  avatarDataUrl: text("avatar_data_url"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type User = InferSelectModel<typeof users>;

// ---------------------------------------------------------------------------
// organizations
// ---------------------------------------------------------------------------
export const organizations = sqliteTable("organizations", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type Organization = InferSelectModel<typeof organizations>;

export const roomWorkflowRuns = sqliteTable('room_workflow_runs', {
  runId: text('run_id').primaryKey(),
  organizationId: text('organization_id').notNull(),
  roomId: text('room_id').notNull(),
  requesterUserId: integer('requester_user_id').notNull(),
  requestId: text('request_id').notNull().unique(),
  sourceMessageId: text('source_message_id'),
  createdAt: text('created_at').notNull(),
});

export const roomInvitations = sqliteTable('room_invitations', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id').notNull(),
  roomId: text('room_id').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  joinOrganization: integer('join_organization', { mode: 'boolean' }).notNull().default(false),
  invitedBy: integer('invited_by').notNull(),
  status: text('status', { enum: ['pending', 'accepted', 'revoked'] }).notNull().default('pending'),
  acceptedBy: integer('accepted_by'),
  createdAt: text('created_at').notNull(),
  expiresAt: text('expires_at').notNull(),
});

export const organizationInvitations = sqliteTable('organization_invitations', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  username: text('username'),
  role: text('role', { enum: ['member', 'admin'] }).notNull(),
  invitedBy: integer('invited_by').notNull(),
  status: text('status', { enum: ['pending', 'accepted', 'declined', 'revoked'] }).notNull().default('pending'),
  acceptedBy: integer('accepted_by'),
  createdAt: text('created_at').notNull(),
  expiresAt: text('expires_at').notNull(),
});

// ---------------------------------------------------------------------------
// organizationPolicies — tenant-level execution guardrails
// ---------------------------------------------------------------------------
export const organizationPolicies = sqliteTable("organization_policies", {
  organizationId: text("organization_id").primaryKey(),
  allowedCapabilitiesJson: text("allowed_capabilities_json").notNull().default("[]"),
  allowedHarnessesJson: text("allowed_harnesses_json").notNull().default("[]"),
  maxConcurrentRuns: integer("max_concurrent_runs").notNull().default(0),
  maxRunSeconds: integer("max_run_seconds").notNull().default(86400),
  maxRunStartsPerMinute: integer("max_run_starts_per_minute").notNull().default(0),
  updatedBy: text("updated_by").notNull().default(""),
  updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
});

export type OrganizationPolicy = InferSelectModel<typeof organizationPolicies>;

// ---------------------------------------------------------------------------
// workspaces — managed collaboration scopes inside an organization
// ---------------------------------------------------------------------------
export const workspaces = sqliteTable(
  "workspaces",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    kind: text("kind", { enum: ["personal", "project", "company", "room"] }).notNull().default("project"),
    visibility: text("visibility", { enum: ["personal", "members", "organization"] }).notNull().default("members"),
    storageKind: text("storage_kind", { enum: ["hub_local", "local_device", "nas", "s3"] }).notNull().default("hub_local"),
    storageConfigJson: text("storage_config_json").notNull().default("{}"),
    status: text("status", { enum: ["active", "archived"] }).notNull().default("active"),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("workspaces_org_slug").on(t.organizationId, t.slug)],
);

export type Workspace = InferSelectModel<typeof workspaces>;

// ---------------------------------------------------------------------------
// workspacePolicies — workspace guardrails can only tighten org policy
// ---------------------------------------------------------------------------
export const workspacePolicies = sqliteTable(
  "workspace_policies",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    allowedCapabilitiesJson: text("allowed_capabilities_json").notNull().default("[]"),
    allowedHarnessesJson: text("allowed_harnesses_json").notNull().default("[]"),
    maxConcurrentRuns: integer("max_concurrent_runs").notNull().default(0),
    maxRunSeconds: integer("max_run_seconds").notNull().default(86400),
    maxRunStartsPerMinute: integer("max_run_starts_per_minute").notNull().default(0),
    updatedBy: text("updated_by").notNull().default(""),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("workspace_policies_org_workspace").on(t.organizationId, t.workspaceId)],
);

export type WorkspacePolicy = InferSelectModel<typeof workspacePolicies>;

// ---------------------------------------------------------------------------
// workspaceMembers — explicit access boundary inside an organization
// ---------------------------------------------------------------------------
export const workspaceMembers = sqliteTable(
  "workspace_members",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    userId: integer("user_id").notNull(),
    role: text("role", { enum: ["owner", "manager", "member", "viewer"] }).notNull().default("member"),
    status: text("status", { enum: ["active", "removed"] }).notNull().default("active"),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("workspace_members_org_workspace_user").on(t.organizationId, t.workspaceId, t.userId)],
);

export type WorkspaceMember = InferSelectModel<typeof workspaceMembers>;

// ---------------------------------------------------------------------------
// workspaceInvitations — explicit, auditable project sharing workflow
// ---------------------------------------------------------------------------
export const workspaceInvitations = sqliteTable(
  "workspace_invitations",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    inviteeUserId: integer("invitee_user_id").notNull(),
    role: text("role", { enum: ["manager", "member", "viewer"] }).notNull().default("member"),
    status: text("status", { enum: ["pending", "accepted", "declined", "revoked", "expired"] }).notNull().default("pending"),
    invitedBy: text("invited_by").notNull(),
    expiresAt: text("expires_at"),
    respondedAt: text("responded_at"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("workspace_invitations_org_workspace_user").on(t.organizationId, t.workspaceId, t.inviteeUserId)],
);

export type WorkspaceInvitation = InferSelectModel<typeof workspaceInvitations>;

// ---------------------------------------------------------------------------
// memberships
// ---------------------------------------------------------------------------
export const memberships = sqliteTable(
  "memberships",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    userId: integer("user_id").notNull(),
    role: text("role", { enum: ["owner", "admin", "member"] })
      .notNull()
      .default("member"),
    status: text("status", { enum: ["active", "invited", "removed"] })
      .notNull()
      .default("active"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("memberships_org_user").on(t.organizationId, t.userId)],
);

export type Membership = InferSelectModel<typeof memberships>;

// ---------------------------------------------------------------------------
// workstations
// ---------------------------------------------------------------------------
export const workstations = sqliteTable("workstations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  publicId: text("public_id").notNull().unique(),
  workstationId: text("workstation_id").notNull().unique(),
  ownerUser: text("owner_user").notNull(),
  ownerMembershipId: text("owner_membership_id"),
  organizationId: text("organization_id"),
  name: text("name").default(""),
  hostname: text("hostname").default(""),
  platform: text("platform").default(""),
  deviceType: text("device_type").default("desktop").notNull(),
  appVersion: text("app_version").default(""),
  capabilitiesJson: text("capabilities_json").default("[]").notNull(),
  remoteDispatchEnabled: integer("remote_dispatch_enabled", { mode: "boolean" })
    .default(true)
    .notNull(),
  tokenVersion: integer("token_version").default(1).notNull(),
  approved: integer("approved", { mode: "boolean" }).default(true).notNull(),
  online: integer("online", { mode: "boolean" }).default(false).notNull(),
  lastHeartbeat: text("last_heartbeat"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type Workstation = InferSelectModel<typeof workstations>;

// ---------------------------------------------------------------------------
// agentEndpoints
// ---------------------------------------------------------------------------
export const agentEndpoints = sqliteTable(
  "agent_endpoints",
  {
    id: text("id").primaryKey(),
    workstationId: text("workstation_id").notNull(),
    ownerMembershipId: text("owner_membership_id").notNull(),
    organizationId: text("organization_id").notNull(),
    localAgentId: text("local_agent_id").notNull(),
    name: text("name").default(""),
    kind: text("kind", { enum: ["local", "remote", "embedded"] })
      .default("local")
      .notNull(),
    capabilitiesJson: text("capabilities_json").default("[]").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).default(true).notNull(),
    lastSeen: text("last_seen"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    unique("agent_endpoints_ws_agent").on(t.workstationId, t.localAgentId),
  ],
);

export type AgentEndpoint = InferSelectModel<typeof agentEndpoints>;

// ---------------------------------------------------------------------------
// workspaceMounts — opaque local/managed Workspace bindings on Runtime Hosts
// ---------------------------------------------------------------------------
export const workspaceMounts = sqliteTable(
  "workspace_mounts",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    workstationId: text("workstation_id").notNull(),
    ownerMembershipId: text("owner_membership_id").notNull(),
    mountKey: text("mount_key").notNull(),
    label: text("label").notNull().default("Workspace"),
    kind: text("kind", { enum: ["local", "managed", "cache"] }).notNull().default("local"),
    accessMode: text("access_mode", { enum: ["read", "write"] }).notNull().default("write"),
    capabilitiesJson: text("capabilities_json").notNull().default("[]"),
    rootFingerprint: text("root_fingerprint"),
    status: text("status", { enum: ["active", "offline", "revoked"] }).notNull().default("active"),
    lastSeen: text("last_seen"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("workspace_mounts_org_host_key").on(t.organizationId, t.workstationId, t.mountKey)],
);

export type WorkspaceMount = InferSelectModel<typeof workspaceMounts>;

// ---------------------------------------------------------------------------
// pipelineDefs
// ---------------------------------------------------------------------------
export const pipelineDefs = sqliteTable("pipeline_defs", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  name: text("name").notNull(),
  version: integer("version").default(1).notNull(),
  stationsGraphJson: text("stations_graph_json").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type PipelineDef = InferSelectModel<typeof pipelineDefs>;

// ---------------------------------------------------------------------------
// pipelineRuns
// ---------------------------------------------------------------------------
export const pipelineRuns = sqliteTable("pipeline_runs", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  workspaceId: text("workspace_id"),
  defId: text("def_id").notNull(),
  defVersion: integer("def_version").notNull(),
  name: text("name").notNull(),
  creator: text("creator").notNull(),
  status: text("status", {
    enum: ["open", "running", "paused", "done", "cancelled"],
  })
    .default("open")
    .notNull(),
  snapshotJson: text("snapshot_json").notNull(),
  runVersion: integer("run_version").default(1).notNull(),
  runtimeSequence: integer("runtime_sequence").default(0).notNull(),
  variablesJson: text("variables_json").default("{}").notNull(),
  archivedAt: text("archived_at"),
  deletedAt: text("deleted_at"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type PipelineRun = InferSelectModel<typeof pipelineRuns>;

// ---------------------------------------------------------------------------
// workItems - the user-facing collaboration aggregate for one process run
// ---------------------------------------------------------------------------
export const workItems = sqliteTable(
  "work_items",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    workspaceId: text("workspace_id").notNull(),
    processRunId: text("process_run_id").notNull(),
    source: text("source", { enum: ["process", "self_created"] }).notNull().default("process"),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    state: text("state", { enum: ["open", "offered", "active", "waiting", "review", "completed", "cancelled"] }).notNull().default("open"),
    creatorUserId: integer("creator_user_id"),
    creator: text("creator").notNull(),
    archivedAt: text("archived_at"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("work_items_process_run").on(t.processRunId)],
);

export type WorkItem = InferSelectModel<typeof workItems>;

/** Owner-only bridge to a private conversation; never grants group membership. */
export const workAssistantDelegations = sqliteTable('work_assistant_delegations', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id').notNull(),
  workItemId: text('work_item_id').notNull(),
  taskId: text('task_id').notNull(),
  roomId: text('room_id').notNull(),
  ownerUserId: integer('owner_user_id').notNull(),
  agentId: text('agent_id').notNull(),
  executionKind: text('execution_kind', { enum: ['hub-private', 'hub-team'] }).notNull(),
  targetTeamId: text('target_team_id'),
  initialMessageId: text('initial_message_id'),
  sessionId: text('session_id'),
  inputJson: text('input_json').notNull(),
  inputDigest: text('input_digest').notNull(),
  deliveryDigest: text('delivery_digest'),
  submittedAt: text('submitted_at'),
  createdAt: text('created_at').notNull(),
}, t => [
  unique('work_assistant_input').on(t.organizationId, t.taskId, t.ownerUserId, t.agentId, t.executionKind, t.inputDigest),
  index('work_assistant_session').on(t.organizationId, t.sessionId),
  index('work_assistant_owner_work').on(t.organizationId, t.ownerUserId, t.workItemId),
  index('work_assistant_target_team').on(t.organizationId, t.targetTeamId),
]);

// ---------------------------------------------------------------------------
// teamRooms - long-lived human/Agent conversations, independent from work
// ---------------------------------------------------------------------------
export const teamRooms = sqliteTable(
  "team_rooms",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    workspaceId: text("workspace_id").notNull(),
    spaceMode: text("space_mode", { enum: ["dedicated", "legacy_shared"] }).notNull().default("legacy_shared"),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    announcement: text("announcement"),
    announcedByUserId: integer("announced_by_user_id"),
    announcedAt: text("announced_at"),
    conversationKind: text("conversation_kind", { enum: ["collaboration", "agent_team"] }).notNull().default("collaboration"),
    stewardAgentId: text("steward_agent_id"),
    agentRelayEnabled: integer("agent_relay_enabled").notNull().default(0),
    permissionMode: text("permission_mode").notNull().default("default"),
    status: text("status", { enum: ["active", "archived"] }).notNull().default("active"),
    createdByUserId: integer("created_by_user_id"),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("team_rooms_org_id").on(t.organizationId, t.id)],
);

export type TeamRoom = InferSelectModel<typeof teamRooms>;

export const teamRoomMembers = sqliteTable(
  "team_room_members",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    roomId: text("room_id").notNull(),
    subjectType: text("subject_type", { enum: ["user", "agent"] }).notNull(),
    subjectId: text("subject_id").notNull(),
    role: text("role", { enum: ["owner", "admin", "member"] }).notNull().default("member"),
    status: text("status", { enum: ["active", "removed"] }).notNull().default("active"),
    addedByUserId: integer("added_by_user_id"),
    addedBy: text("added_by").notNull().default(""),
    skillGrantsJson: text("skill_grants_json").notNull().default("[]"),
    memoryGrantsJson: text("memory_grants_json").notNull().default("[]"),
    joinedAt: text("joined_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [unique("team_room_members_org_room_subject").on(t.organizationId, t.roomId, t.subjectType, t.subjectId)],
);

export type TeamRoomMember = InferSelectModel<typeof teamRoomMembers>;

export const teamRoomMessages = sqliteTable(
  "team_room_messages",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    roomId: text("room_id").notNull(),
    sequence: integer("sequence").notNull(),
    senderType: text("sender_type", { enum: ["human", "agent", "system"] }).notNull(),
    senderId: text("sender_id").notNull().default(""),
    body: text("body").notNull(),
    threadKey: text("thread_key").notNull().default("general"),
    replyToMessageId: text("reply_to_message_id"),
    pinnedAt: text("pinned_at"),
    pinnedByUserId: integer("pinned_by_user_id"),
    metadataJson: text("metadata_json").notNull().default("{}"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("team_room_messages_org_room_sequence").on(t.organizationId, t.roomId, t.sequence)],
);

export type TeamRoomMessage = InferSelectModel<typeof teamRoomMessages>;

export const teamRoomWorkItems = sqliteTable(
  "team_room_work_items",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    roomId: text("room_id").notNull(),
    workItemId: text("work_item_id").notNull(),
    linkedByUserId: integer("linked_by_user_id"),
    linkedBy: text("linked_by").notNull().default(""),
    linkedAt: text("linked_at").notNull(),
  },
  (t) => [unique("team_room_work_items_org_room_item").on(t.organizationId, t.roomId, t.workItemId)],
);

export type TeamRoomWorkItem = InferSelectModel<typeof teamRoomWorkItems>;

export const teamRoomReadCursors = sqliteTable(
  "team_room_read_cursors",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    roomId: text("room_id").notNull(),
    userId: integer("user_id").notNull(),
    lastReadSequence: integer("last_read_sequence").notNull().default(0),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [unique("team_room_read_cursors_org_room_user").on(t.organizationId, t.roomId, t.userId)],
);

export type TeamRoomReadCursor = InferSelectModel<typeof teamRoomReadCursors>;

export const teamDirectMessages = sqliteTable("team_direct_messages", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  senderUserId: integer("sender_user_id").notNull(),
  recipientUserId: integer("recipient_user_id").notNull(),
  body: text("body").notNull(),
  metadataJson: text("metadata_json").notNull().default("{}"),
  createdAt: text("created_at").notNull(),
});

export type TeamDirectMessage = InferSelectModel<typeof teamDirectMessages>;

export const teamContacts = sqliteTable(
  "team_contacts",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    ownerUserId: integer("owner_user_id").notNull(),
    contactUserId: integer("contact_user_id").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [unique("team_contacts_org_owner_contact").on(t.organizationId, t.ownerUserId, t.contactUserId)],
);

export type TeamContact = InferSelectModel<typeof teamContacts>;

export const teamRoomAgentJobs = sqliteTable("team_room_agent_jobs", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  roomId: text("room_id").notNull(),
  workspaceId: text('workspace_id'),
  workDelegationId: text('work_delegation_id'),
  taskId: text('task_id'),
  messageId: text("message_id").notNull(),
  agentId: text("agent_id").notNull(),
  requestedByUserId: integer("requested_by_user_id").notNull(),
  /** Relay chain: the id of the human message that started this chain. */
  chainId: text("chain_id"),
  /** 0 for human-initiated runs, +1 for each agent-to-agent hop in the chain. */
  hop: integer("hop"),
  status: text("status", { enum: ["queued", "retry_wait", "running", "cancel_requested", "cancelled", "interrupted", "completed", "failed"] }).notNull().default("queued"),
  error: text("error"),
  progressJson: text("progress_json").notNull().default("{}"),
  sessionId: text("session_id"),
  runId: text("run_id"),
  attempt: integer("attempt").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(3),
  nextAttemptAt: text("next_attempt_at"),
  leaseOwner: text("lease_owner"),
  leaseExpiresAt: text("lease_expires_at"),
  lastHeartbeatAt: text("last_heartbeat_at"),
  createdAt: text("created_at").notNull(),
  startedAt: text("started_at"),
  completedAt: text("completed_at"),
}, (t) => [unique("team_room_agent_jobs_message_agent").on(t.organizationId, t.messageId, t.agentId)]);

export type TeamRoomAgentJob = InferSelectModel<typeof teamRoomAgentJobs>;

/** A reviewable proposal for changing the Workspace-root AGENTS.md of a room.
 * Keeping both sides of the change makes every accepted memory revision
 * inspectable and gives us the material needed for a later rollback flow. */
export const teamRoomMemoryProposals = sqliteTable("team_room_memory_proposals", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  roomId: text("room_id").notNull(),
  workspaceId: text("workspace_id").notNull(),
  status: text("status", { enum: ["draft", "applied", "rejected", "superseded"] }).notNull().default("draft"),
  generationMode: text("generation_mode", { enum: ["extractive", "manual", "rollback", "model_summarized"] }).notNull().default("extractive"),
  sourceFromSequence: integer("source_from_sequence").notNull().default(0),
  sourceToSequence: integer("source_to_sequence").notNull().default(0),
  sourceMessageIdsJson: text("source_message_ids_json").notNull().default("[]"),
  sourceProposalId: text("source_proposal_id"),
  generatorLabel: text("generator_label"),
  baseContent: text("base_content").notNull(),
  baseSha256: text("base_sha256").notNull(),
  proposedContent: text("proposed_content").notNull(),
  createdByUserId: integer("created_by_user_id").notNull(),
  createdBy: text("created_by").notNull(),
  reviewedByUserId: integer("reviewed_by_user_id"),
  reviewedBy: text("reviewed_by"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  reviewedAt: text("reviewed_at"),
  appliedAt: text("applied_at"),
});

export type TeamRoomMemoryProposal = InferSelectModel<typeof teamRoomMemoryProposals>;

export const teamRoomHandoffs = sqliteTable("team_room_handoffs", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  roomId: text("room_id").notNull(),
  messageId: text("message_id").notNull(),
  agentId: text("agent_id").notNull(),
  assigneeUserId: integer("assignee_user_id").notNull(),
  requestedByUserId: integer("requested_by_user_id").notNull(),
  request: text("request").notNull(),
  status: text("status", { enum: ["pending", "accepted", "completed", "declined"] }).notNull().default("pending"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [unique("team_room_handoffs_message").on(t.organizationId, t.messageId)]);

export type TeamRoomHandoff = InferSelectModel<typeof teamRoomHandoffs>;

// ---------------------------------------------------------------------------
// tasks
// ---------------------------------------------------------------------------
export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    runId: text("run_id").notNull(),
    stationId: text("station_id").notNull(),
    round: integer("round").default(1).notNull(),
    status: text("status", {
      enum: [
        "pending",
        "retry_wait",
        "claimed",
        "running",
        "submitted",
        "acknowledged",
        "rejected",
        "failed",
        "timed_out",
      ],
    })
      .default("pending")
      .notNull(),
    toUser: text("to_user").notNull(),
    assignedToMembershipId: text("assigned_to_membership_id"),
    toAgent: text("to_agent").default(""),
    targetWorkstationId: text("target_workstation_id").default(""),
    targetAgentEndpointId: text("target_agent_endpoint_id").default(""),
    requiredCapabilitiesJson: text("required_capabilities_json")
      .default("[]")
      .notNull(),
    claimedBy: text("claimed_by").default(""),
    claimedByMembershipId: text("claimed_by_membership_id"),
    acceptedBy: text("accepted_by").default(""),
    payloadRef: text("payload_ref").default(""),
    deliverableRef: text("deliverable_ref").default(""),
    route: text("route").default(""),
    message: text("message").default(""),
    messages: text("messages").default("[]"),
    formValuesJson: text("form_values_json").default("{}").notNull(),
    hint: text("hint").default(""),
    waitUntil: text("wait_until"),
    attempt: integer("attempt").default(1).notNull(),
    retryAt: text("retry_at"),
    timeoutAt: text("timeout_at"),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    leaseExpiresAt: text("lease_expires_at"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("tasks_run_station_round").on(t.runId, t.stationId, t.round)],
);

export type Task = InferSelectModel<typeof tasks>;

// ---------------------------------------------------------------------------
// taskMessages (collaboration channel, independent from task snapshot)
// ---------------------------------------------------------------------------
export const taskMessages = sqliteTable(
  "task_messages",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    taskId: text("task_id").notNull(),
    senderType: text("sender_type", { enum: ["human", "agent", "system"] }).notNull(),
    senderId: text("sender_id").notNull().default(""),
    body: text("body").notNull(),
    threadKey: text("thread_key").notNull().default("general"),
    replyToMessageId: text("reply_to_message_id"),
    metadataJson: text("metadata_json").notNull().default("{}"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("task_messages_task_id").on(t.taskId, t.id)],
);

export type TaskMessage = InferSelectModel<typeof taskMessages>;

// workItemMessages — cross-node collaboration channel for one process instance
export const workItemMessages = sqliteTable(
  "work_item_messages",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    runId: text("run_id").notNull(),
    senderType: text("sender_type", { enum: ["human", "agent", "system"] }).notNull(),
    senderId: text("sender_id").notNull().default(""),
    body: text("body").notNull(),
    threadKey: text("thread_key").notNull().default("general"),
    replyToMessageId: text("reply_to_message_id"),
    metadataJson: text("metadata_json").notNull().default("{}"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
);

export type WorkItemMessage = InferSelectModel<typeof workItemMessages>;

// workItemAgentMembers — Agents that persistently participate in a Team room.
// Runtime sessions stay separate: membership expresses who is in the room,
// while a session is created lazily when that Agent is first addressed.
export const workItemAgentMembers = sqliteTable(
  "work_item_agent_members",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    workItemId: text("work_item_id").notNull(),
    runId: text("run_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    agentId: text("agent_id").notNull(),
    status: text("status", { enum: ["active", "removed"] }).notNull().default("active"),
    addedByUserId: integer("added_by_user_id"),
    addedBy: text("added_by").notNull().default(""),
    joinedAt: text("joined_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [unique("work_item_agent_members_org_item_agent").on(table.organizationId, table.workItemId, table.agentId)],
);

export type WorkItemAgentMember = InferSelectModel<typeof workItemAgentMembers>;

// workItemReadCursors — per-user read position for a Work Item channel
export const workItemReadCursors = sqliteTable(
  "work_item_read_cursors",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    runId: text("run_id").notNull(),
    userId: integer("user_id").notNull(),
    lastReadMessageId: text("last_read_message_id"),
    lastReadAt: text("last_read_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [unique("work_item_read_cursors_org_run_user").on(table.organizationId, table.runId, table.userId)],
);

export type WorkItemReadCursor = InferSelectModel<typeof workItemReadCursors>;

// changeSets — a reviewable, immutable snapshot of one Agent Working Copy's
// full-tree diff. Collect stores changed bytes in the blob store so review
// survives later mutation; merge applies additions, updates and deletions to
// their original Team Workspace paths with base-sha checks and rollback.
export const changeSets = sqliteTable(
  "change_sets",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    workspaceId: text("workspace_id").notNull(),
    workItemId: text("work_item_id").notNull(),
    agentId: text("agent_id").notNull(),
    sessionId: text("session_id"),
    runId: text("run_id"),
    status: text("status", { enum: ["pending_review", "merged", "rejected", "superseded", "rolled_back"] }).notNull().default("pending_review"),
    summary: text("summary").notNull().default(""),
    manifestJson: text("manifest_json").notNull().default("[]"),
    sourceChangeSetId: text("source_change_set_id"),
    collectedBy: text("collected_by").notNull().default(""),
    reviewedByUserId: integer("reviewed_by_user_id"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: text("reviewed_at"),
    reviewReason: text("review_reason").notNull().default(""),
    mergedByUserId: integer("merged_by_user_id"),
    mergedBy: text("merged_by"),
    mergedAt: text("merged_at"),
    mergeResultJson: text("merge_result_json").notNull().default("[]"),
    rolledBackByUserId: integer("rolled_back_by_user_id"),
    rolledBackBy: text("rolled_back_by"),
    rolledBackAt: text("rolled_back_at"),
    rollbackReason: text("rollback_reason").notNull().default(""),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
);

export type ChangeSet = InferSelectModel<typeof changeSets>;

// agentCatalogUsages — immutable capability snapshot granted to one Agent Run
export const agentCatalogUsages = sqliteTable(
  "agent_catalog_usages",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    runId: text("run_id").notNull(),
    sessionId: text("session_id").notNull(),
    agentId: text("agent_id").notNull(),
    workspaceId: text("workspace_id"),
    itemId: text("item_id").notNull(),
    version: text("version").notNull(),
    usageType: text("usage_type").notNull().default("binding_snapshot"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (table) => [unique("agent_catalog_usages_org_run_item").on(table.organizationId, table.runId, table.itemId)],
);

export type AgentCatalogUsage = InferSelectModel<typeof agentCatalogUsages>;

// ---------------------------------------------------------------------------
// taskApprovals — idempotent decisions for multi-person approval activities
// ---------------------------------------------------------------------------
export const taskApprovals = sqliteTable(
  "task_approvals",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    taskId: text("task_id").notNull(),
    approver: text("approver").notNull(),
    decision: text("decision", { enum: ["approved", "rejected"] }).notNull(),
    comment: text("comment").default(""),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("task_approvals_task_approver").on(t.taskId, t.approver)],
);

export type TaskApproval = InferSelectModel<typeof taskApprovals>;

// ---------------------------------------------------------------------------
// blobs
// ---------------------------------------------------------------------------
export const blobs = sqliteTable("blobs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  organizationId: text("organization_id").notNull().default("org-default"),
  ref: text("ref").notNull().unique(),
  path: text("path").notNull().unique(),
  size: integer("size").notNull(),
  sha256: text("sha256").notNull(),
  kind: text("kind", { enum: ["deliverable", "skill", "material"] }).notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type Blob = InferSelectModel<typeof blobs>;

// ---------------------------------------------------------------------------
// artifacts / evidence
// ---------------------------------------------------------------------------
export const artifacts = sqliteTable("artifacts", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  blobRef: text("blob_ref").notNull(),
  name: text("name").notNull(),
  kind: text("kind", { enum: ["deliverable", "material", "evidence"] }).notNull(),
  sourceType: text("source_type", { enum: ["upload", "task", "agent_run", "system"] }).notNull(),
  sourceId: text("source_id").notNull(),
  runId: text("run_id"),
  taskId: text("task_id"),
  agentRunId: text("agent_run_id"),
  createdBy: text("created_by").default(""),
  metadataJson: text("metadata_json").default("{}").notNull(),
  createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
});

export type Artifact = InferSelectModel<typeof artifacts>;

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------
export const events = sqliteTable("events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  organizationId: text("organization_id").notNull().default("org-default"),
  ts: text("ts")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  actorUser: text("actor_user").default(""),
  actorWorkstation: text("actor_workstation").default(""),
  action: text("action").notNull(),
  objectType: text("object_type").notNull(),
  objectId: text("object_id").notNull(),
  payloadJson: text("payload_json").default(""),
});

export type Event = InferSelectModel<typeof events>;

// ---------------------------------------------------------------------------
// runtimeAlerts — durable operational signals for acknowledgement and audit
// ---------------------------------------------------------------------------
export const runtimeAlerts = sqliteTable(
  "runtime_alerts",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    code: text("code").notNull(),
    severity: text("severity", { enum: ["warning", "critical"] }).notNull(),
    message: text("message").notNull(),
    status: text("status", { enum: ["open", "acknowledged", "resolved"] }).notNull().default("open"),
    fingerprint: text("fingerprint").notNull(),
    firstSeenAt: text("first_seen_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
    acknowledgedBy: text("acknowledged_by"),
    acknowledgedAt: text("acknowledged_at"),
  },
  (t) => [unique("runtime_alerts_org_fingerprint").on(t.organizationId, t.fingerprint)],
);

export type RuntimeAlert = InferSelectModel<typeof runtimeAlerts>;

// ---------------------------------------------------------------------------
// notifications — tenant-scoped user inbox records
// ---------------------------------------------------------------------------
export const notifications = sqliteTable("notifications", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  userId: integer("user_id").notNull(),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  sourceType: text("source_type").notNull(),
  sourceId: text("source_id").notNull(),
  metadataJson: text("metadata_json").notNull().default("{}"),
  readAt: text("read_at"),
  dismissedAt: text("dismissed_at"),
  createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
});

export type Notification = InferSelectModel<typeof notifications>;

// ---------------------------------------------------------------------------
// policyDecisions — explainable authorization result for Agent execution
// ---------------------------------------------------------------------------
export const policyDecisions = sqliteTable("policy_decisions", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  workspaceId: text("workspace_id"),
  agentId: text("agent_id").notNull(),
  sessionId: text("session_id"),
  runId: text("run_id"),
  taskId: text("task_id"),
  decision: text("decision", { enum: ["allow", "deny"] }).notNull(),
  reason: text("reason").notNull(),
  policySource: text("policy_source").notNull(),
  checksJson: text("checks_json").notNull().default("{}"),
  actorUser: text("actor_user").notNull().default(""),
  createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
});

export type PolicyDecision = InferSelectModel<typeof policyDecisions>;

// ---------------------------------------------------------------------------
// eventOutbox — durable handoff from Hub state changes to external delivery
// ---------------------------------------------------------------------------
export const runGrants = sqliteTable("run_grants", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  workspaceId: text("workspace_id").notNull(),
  runId: text("run_id").notNull().unique(),
  agentId: text("agent_id").notNull(),
  attempt: integer("attempt").notNull().default(1),
  payloadJson: text("payload_json").notNull(),
  payloadDigest: text("payload_digest").notNull(),
  signature: text("signature").notNull(),
  status: text("status", { enum: ["issued", "revoked", "expired"] }).notNull().default("issued"),
  issuedAt: text("issued_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
});
export type RunGrant = InferSelectModel<typeof runGrants>;

export const sandboxInstances = sqliteTable(
  "sandbox_instances",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    runId: text("run_id").notNull(),
    attempt: integer("attempt").notNull().default(1),
    workerId: text("worker_id"),
    provider: text("provider").notNull(),
    backendRef: text("backend_ref"),
    imageDigest: text("image_digest").notNull().default(""),
    state: text("state", { enum: ["provisioning", "starting", "running", "idle", "awaiting_approval", "stopping", "destroyed", "failed", "orphaned"] }).notNull().default("provisioning"),
    policyDigest: text("policy_digest").notNull(),
    createdAt: text("created_at").notNull(),
    startedAt: text("started_at"),
    heartbeatAt: text("heartbeat_at"),
    expiresAt: text("expires_at").notNull(),
    destroyedAt: text("destroyed_at"),
    failureCode: text("failure_code"),
  },
  (t) => [unique("sandbox_instances_org_run_attempt").on(t.organizationId, t.runId, t.attempt)],
);
export type SandboxInstance = InferSelectModel<typeof sandboxInstances>;

/** Append-only mapping: a warm instance can serve multiple independently authorized Runs. */
export const sandboxRunBindings = sqliteTable("sandbox_run_bindings", {
  runId: text("run_id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  instanceId: text("instance_id").notNull(),
  sessionId: text("session_id").notNull(),
  agentId: text("agent_id").notNull(),
  policyDigest: text("policy_digest").notNull(),
  reused: integer("reused", { mode: "boolean" }).notNull(),
  createdAt: text("created_at").notNull(),
});

export const workspaceRunLeases = sqliteTable("workspace_run_leases", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  workspaceId: text("workspace_id").notNull(),
  runId: text("run_id").notNull(),
  leaseType: text("lease_type", { enum: ["read", "write"] }).notNull(),
  workerId: text("worker_id"),
  leaseTokenHash: text("lease_token_hash").notNull().unique(),
  expiresAt: text("expires_at").notNull(),
  heartbeatAt: text("heartbeat_at").notNull(),
  createdAt: text("created_at").notNull(),
  releasedAt: text("released_at"),
});
export type WorkspaceRunLease = InferSelectModel<typeof workspaceRunLeases>;

export const approvalRequests = sqliteTable("approval_requests", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  workspaceId: text("workspace_id"),
  sessionId: text("session_id").notNull(),
  runId: text("run_id"),
  agentId: text("agent_id"),
  actionDigest: text("action_digest").notNull().unique(),
  toolName: text("tool_name").notNull(),
  toolInputJson: text("tool_input_json").notNull().default("{}"),
  severity: text("severity", { enum: ["low", "medium", "high"] }).notNull(),
  summary: text("summary").notNull(),
  status: text("status", { enum: ["pending", "approved", "rejected", "timed_out", "cancelled"] }).notNull().default("pending"),
  timeoutMs: integer("timeout_ms").notNull(),
  requestedBy: text("requested_by").notNull().default(""),
  decidedBy: text("decided_by"),
  decisionReason: text("decision_reason"),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  decidedAt: integer("decided_at"),
});
export type ApprovalRequestRow = InferSelectModel<typeof approvalRequests>;

export const eventOutbox = sqliteTable("event_outbox", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  action: text("action").notNull(),
  objectType: text("object_type").notNull(),
  objectId: text("object_id").notNull(),
  actorUser: text("actor_user").notNull().default(""),
  actorWorkstation: text("actor_workstation").notNull().default(""),
  payloadJson: text("payload_json").notNull().default(""),
  status: text("status", { enum: ["pending", "processing", "delivered", "failed", "dead_letter"] }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  availableAt: text("available_at").notNull(),
  leaseOwner: text("lease_owner"),
  leaseUntil: text("lease_until"),
  deliveredAt: text("delivered_at"),
  deadLetteredAt: text("dead_lettered_at"),
  lastError: text("last_error"),
  createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
});

export type EventOutbox = InferSelectModel<typeof eventOutbox>;

// ---------------------------------------------------------------------------
// catalogItems
// ---------------------------------------------------------------------------
export const catalogItems = sqliteTable("catalog_items", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  scope: text("scope", { enum: ["public", "organization", "workspace"] }).notNull().default("organization"),
  kind: text("kind", { enum: ["skill", "mcp", "template", "workflow"] }).notNull(),
  name: text("name").notNull(),
  description: text("description").default(""),
  author: text("author").default(""),
  version: text("version").default("1.0.0"),
  dependenciesJson: text("dependencies_json").notNull().default("[]"),
  capabilitiesJson: text("capabilities_json").default("[]"),
  blobRef: text("blob_ref"),
  metadataJson: text("metadata_json").default("{}"),
  publishedBy: text("published_by"),
  reviewStatus: text("review_status", { enum: ["draft", "pending", "approved", "rejected", "revoked"] }).notNull().default("approved"),
  lifecycleStatus: text("lifecycle_status", { enum: ["active", "unlisted", "suspended"] }).notNull().default("active"),
  currentVersionId: text("current_version_id"),
  source: text("source").notNull().default("database"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type CatalogItem = InferSelectModel<typeof catalogItems>;

// catalogVersions — immutable published versions of one Catalog item.
// catalog_items.version is only a pointer to the current version; the
// artifact and metadata of every published version are frozen here.
export const catalogVersions = sqliteTable(
  "catalog_versions",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull().default("org-default"),
    itemId: text("item_id").notNull(),
    kind: text("kind", { enum: ["skill", "mcp", "template", "workflow"] }).notNull(),
    version: text("version").notNull(),
    blobRef: text("blob_ref"),
    sha256: text("sha256").notNull().default(""),
    size: integer("size").notNull().default(0),
    metadataJson: text("metadata_json").notNull().default("{}"),
    publishedBy: text("published_by").notNull().default(""),
    reviewStatus: text("review_status", { enum: ["pending", "approved", "rejected", "revoked"] }).notNull().default("approved"),
    submittedAt: text("submitted_at"),
    reviewedAt: text("reviewed_at"),
    reviewedBy: text("reviewed_by").notNull().default(""),
    reviewReason: text("review_reason").notNull().default(""),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [unique("catalog_versions_item_version").on(t.itemId, t.version)],
);

export type CatalogVersion = InferSelectModel<typeof catalogVersions>;

// ---------------------------------------------------------------------------
// catalogInstalls — organization/workspace binding for catalog capabilities
// ---------------------------------------------------------------------------
export const catalogInstalls = sqliteTable("catalog_installs", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  workspaceId: text("workspace_id").notNull(),
  itemId: text("item_id").notNull(),
  version: text("version").notNull(),
  installedBy: text("installed_by").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  installedAt: text("installed_at").notNull(),
  revokedAt: text("revoked_at"),
  updatedAt: text("updated_at").notNull(),
}, (table) => ({
  organizationWorkspaceItem: unique("catalog_installs_org_workspace_item").on(table.organizationId, table.workspaceId, table.itemId),
}));

export type CatalogInstall = InferSelectModel<typeof catalogInstalls>;

// agentCatalogBindings — explicit capability grants from a Workspace install to an Agent
export const agentCatalogBindings = sqliteTable("agent_catalog_bindings", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  workspaceId: text("workspace_id").notNull(),
  agentId: text("agent_id").notNull(),
  itemId: text("item_id").notNull(),
  version: text("version").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  boundBy: text("bound_by").notNull(),
  boundAt: text("bound_at").notNull(),
  revokedAt: text("revoked_at"),
  updatedAt: text("updated_at").notNull(),
}, (table) => ({
  organizationWorkspaceAgentItem: unique("agent_catalog_bindings_org_workspace_agent_item").on(table.organizationId, table.workspaceId, table.agentId, table.itemId),
}));

export type AgentCatalogBinding = InferSelectModel<typeof agentCatalogBindings>;

// Portable Skills belong to an Agent rather than to one Workspace. They are
// resolved for every run and therefore follow the Agent into a group room.
export const agentPortableSkillBindings = sqliteTable("agent_portable_skill_bindings", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  agentId: text("agent_id").notNull(),
  itemId: text("item_id").notNull(),
  version: text("version").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  boundBy: text("bound_by").notNull(),
  boundAt: text("bound_at").notNull(),
  revokedAt: text("revoked_at"),
  updatedAt: text("updated_at").notNull(),
}, (table) => ({
  organizationAgentItem: unique("agent_portable_skills_org_agent_item").on(table.organizationId, table.agentId, table.itemId),
}));

export type AgentPortableSkillBinding = InferSelectModel<typeof agentPortableSkillBindings>;

// One owner-managed professional memory document per Agent. Group sharing is
// opt-in and the content is injected only into that Agent's runtime context.
export const agentMemories = sqliteTable("agent_memories", {
  agentId: text("agent_id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  content: text("content").notNull().default(""),
  version: integer("version").notNull().default(1),
  updatedBy: text("updated_by").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export type AgentMemory = InferSelectModel<typeof agentMemories>;

// Immutable history for the owner-managed professional memory document. The
// current document above remains a compact read model; every accepted edit or
// restore appends one row here so runtime context can be reproduced exactly.
export const agentMemoryVersions = sqliteTable("agent_memory_versions", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  agentId: text("agent_id").notNull(),
  version: integer("version").notNull(),
  content: text("content").notNull().default(""),
  changeSummary: text("change_summary").notNull().default(""),
  createdBy: text("created_by").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => ({
  organizationAgentVersion: unique("agent_memory_versions_org_agent_version").on(table.organizationId, table.agentId, table.version),
}));

export type AgentMemoryVersion = InferSelectModel<typeof agentMemoryVersions>;

// Agent Home is the durable identity state carried across rooms, tasks and
// runtime sessions. It intentionally stores small structured state rather
// than task files; task and Team Workspace file boundaries remain unchanged.
export const agentHomes = sqliteTable("agent_homes", {
  agentId: text("agent_id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  lifecycleState: text("lifecycle_state", { enum: ["awake", "sleeping"] }).notNull().default("awake"),
  stateJson: text("state_json").notNull().default("{}"),
  version: integer("version").notNull().default(1),
  sleepReason: text("sleep_reason").notNull().default(""),
  sleptAt: text("slept_at"),
  wokeAt: text("woke_at"),
  lastWakeReason: text("last_wake_reason").notNull().default(""),
  updatedBy: text("updated_by").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export type AgentHome = InferSelectModel<typeof agentHomes>;

// An Agent-owned Routine is either a cron trigger or a subscription to Hub
// domain-event actions. Event patterns support exact actions and one trailing
// wildcard (for example task.*).
export const agentRoutines = sqliteTable("agent_routines", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  agentId: text("agent_id").notNull(),
  ownerUserId: integer("owner_user_id").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  prompt: text("prompt").notNull().default(""),
  triggerType: text("trigger_type", { enum: ["cron", "event"] }).notNull(),
  cronExpression: text("cron_expression"),
  timezone: text("timezone").notNull().default("UTC"),
  eventPattern: text("event_pattern"),
  workspaceId: text("workspace_id"),
  roomId: text("room_id"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  wakeOnTrigger: integer("wake_on_trigger", { mode: "boolean" }).notNull().default(true),
  lastEventId: integer("last_event_id").notNull().default(0),
  lastRunAt: text("last_run_at"),
  nextRunAt: text("next_run_at"),
  createdBy: text("created_by").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export type AgentRoutine = InferSelectModel<typeof agentRoutines>;

// Idempotency and recovery ledger for Routine firings. A trigger key is the
// scheduled timestamp or source event id, making multi-Hub claims safe.
export const agentRoutineRuns = sqliteTable("agent_routine_runs", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  routineId: text("routine_id").notNull(),
  agentId: text("agent_id").notNull(),
  triggerKey: text("trigger_key").notNull(),
  sourceEventId: integer("source_event_id"),
  status: text("status", { enum: ["queued", "running", "completed", "failed"] }).notNull().default("queued"),
  error: text("error"),
  queuedAt: text("queued_at").notNull(),
  startedAt: text("started_at"),
  completedAt: text("completed_at"),
}, (table) => ({
  routineTrigger: unique("agent_routine_runs_routine_trigger").on(table.routineId, table.triggerKey),
}));

export type AgentRoutineRun = InferSelectModel<typeof agentRoutineRuns>;

// ---------------------------------------------------------------------------
// taskTransitions — explicit workflow edges between activity instances
// ---------------------------------------------------------------------------
export const taskTransitions = sqliteTable("task_transitions", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  runId: text("run_id").notNull(),
  fromTaskId: text("from_task_id"),
  toTaskId: text("to_task_id"),
  kind: text("kind").notNull(),
  reason: text("reason").default(""),
  actorUser: text("actor_user").default(""),
  actorWorkstation: text("actor_workstation").default(""),
  round: integer("round"),
  metadataJson: text("metadata_json").default("{}"),
  createdAt: text("created_at").notNull(),
});

export type TaskTransition = InferSelectModel<typeof taskTransitions>;

// ---------------------------------------------------------------------------
// nodeActivations — append-only runtime facts for every graph-node arrival
// ---------------------------------------------------------------------------
export const nodeActivations = sqliteTable("node_activations", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  runId: text("run_id").notNull(),
  sequence: integer("sequence").notNull(),
  stationId: text("station_id").notNull(),
  nodeType: text("node_type").notNull(),
  round: integer("round"),
  state: text("state", {
    enum: ["waiting", "active", "completed", "blocked"],
  }).notNull(),
  taskId: text("task_id"),
  arrivalFromStationId: text("arrival_from_station_id"),
  route: text("route").notNull().default(""),
  detailsJson: text("details_json").notNull().default("{}"),
  createdAt: text("created_at").notNull(),
});

export type NodeActivation = InferSelectModel<typeof nodeActivations>;

// ---------------------------------------------------------------------------
// edgeTraversals — the concrete path taken by a pipeline run
// ---------------------------------------------------------------------------
export const edgeTraversals = sqliteTable("edge_traversals", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  runId: text("run_id").notNull(),
  sequence: integer("sequence").notNull(),
  fromStationId: text("from_station_id").notNull(),
  toStationId: text("to_station_id").notNull(),
  sourceRound: integer("source_round"),
  route: text("route").notNull().default(""),
  condition: text("condition").notNull().default(""),
  isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull(),
});

export type EdgeTraversal = InferSelectModel<typeof edgeTraversals>;

// ---------------------------------------------------------------------------
// graphCommands — idempotency ledger for start/advance graph mutations
// ---------------------------------------------------------------------------
export const graphCommands = sqliteTable("graph_commands", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  runId: text("run_id").notNull(),
  commandKey: text("command_key").notNull(),
  kind: text("kind", { enum: ["start", "advance"] }).notNull(),
  sourceTaskId: text("source_task_id"),
  route: text("route").notNull().default(""),
  status: text("status", { enum: ["processing", "applied"] }).notNull().default("processing"),
  createdAt: text("created_at").notNull(),
  appliedAt: text("applied_at"),
}, (table) => ({
  organizationRunCommand: unique("graph_commands_org_run_command").on(table.organizationId, table.runId, table.commandKey),
}));

export type GraphCommand = InferSelectModel<typeof graphCommands>;

// ---------------------------------------------------------------------------
// agents (platform-level agent registry)
// ---------------------------------------------------------------------------
export const agents = sqliteTable("agents", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  name: text("name").notNull(),
  // Runtime admission is validated by the driver catalog; storage is framework-neutral.
  harnessKind: text("harness_kind").notNull(),
  avatarDataUrl: text("avatar_data_url"),
  harnessConfigJson: text("harness_config_json").default("{}"),
  llmProvider: text("llm_provider"),
  llmModel: text("llm_model"),
  capabilitiesJson: text("capabilities_json").default("[]"),
  createdBy: text("created_by"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updated_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type Agent = InferSelectModel<typeof agents>;

// ---------------------------------------------------------------------------
// llmProviders
// ---------------------------------------------------------------------------
export const llmProviders = sqliteTable("llm_providers", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  /** NULL = organization-shared credential published by an admin. */
  userId: integer("user_id"),
  kind: text("kind", {
    enum: ["openai", "anthropic", "deepseek", "dashscope", "ollama", "vllm", "custom"],
  }).notNull(),
  name: text("name").notNull(),
  apiKey: text("api_key"),
  baseUrl: text("base_url"),
  modelsJson: text("models_json").default("[]"),
  modelCapabilitiesJson: text("model_capabilities_json").default("{}"),
  enabled: integer("enabled", { mode: "boolean" }).default(true).notNull(),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type LlmProvider = InferSelectModel<typeof llmProviders>;

// ---------------------------------------------------------------------------
// sessions
// ---------------------------------------------------------------------------
export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  agentId: text("agent_id").notNull(),
  title: text("title"),
  userId: integer("user_id"),
  workspaceId: text("workspace_id"),
  roomId: text("room_id"),
  workItemId: text("work_item_id"),
  taskId: text("task_id"),
  scope: text("scope", { enum: ["private", "group"] }).notNull().default("private"),
  runtimeSessionJson: text("runtime_session_json"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  closedAt: text("closed_at"),
});

export type Session = InferSelectModel<typeof sessions>;

// ---------------------------------------------------------------------------
// runs
// ---------------------------------------------------------------------------
export const runs = sqliteTable("runs", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  sessionId: text("session_id").notNull(),
  workspaceId: text("workspace_id"),
  state: text("state", {
    enum: ["running", "completed", "failed", "cancel_requested", "cancel_failed", "cancelled", "dead_letter"],
  }).notNull().default("running"),
  attempt: integer("attempt").notNull().default(1),
  parentRunId: text("parent_run_id"),
  taskId: text("task_id"),
  failureCode: text("failure_code"),
  failureMessage: text("failure_message"),
  timeoutAt: text("timeout_at"),
  startedAt: text("started_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  endedAt: text("ended_at"),
});

export type Run = InferSelectModel<typeof runs>;

// ---------------------------------------------------------------------------
// messages (per-run conversation history)
// ---------------------------------------------------------------------------
export const messages = sqliteTable("messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  organizationId: text("organization_id").notNull().default("org-default"),
  runId: text("run_id").notNull(),
  role: text("role", {
    enum: ["user", "assistant", "toolCall", "toolResult", "reasoning"],
  }).notNull(),
  content: text("content").notNull(),
  toolName: text("tool_name"),
  toolCallId: text("tool_call_id"),
  isError: integer("is_error", { mode: "boolean" }).default(false),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type MessageRow = InferSelectModel<typeof messages>;

// Durable projection of native subagent/background-job lifecycle events.
export const runtimeSubagents = sqliteTable("runtime_subagents", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  sessionId: text("session_id").notNull(),
  runId: text("run_id").notNull(),
  subagentId: text("subagent_id").notNull(),
  parentSessionId: text("parent_session_id"),
  label: text("label").notNull().default(""),
  task: text("task").notNull().default(""),
  mode: text("mode", { enum: ["foreground", "background"] }).notNull().default("foreground"),
  harness: text("harness").notNull().default(""),
  status: text("status", { enum: ["queued", "running", "idle", "completed", "failed", "cancelled"] }).notNull().default("queued"),
  summary: text("summary").notNull().default(""),
  output: text("output").notNull().default(""),
  eventCount: integer("event_count").notNull().default(0),
  lastEventJson: text("last_event_json").notNull().default("{}"),
  startedAt: text("started_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  endedAt: text("ended_at"),
}, (table) => [unique("runtime_subagents_org_run_native").on(table.organizationId, table.runId, table.subagentId)]);

export type RuntimeSubagent = InferSelectModel<typeof runtimeSubagents>;

// ---------------------------------------------------------------------------
// knowledge_bases
// ---------------------------------------------------------------------------
export const knowledgeBases = sqliteTable("knowledge_bases", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  userId: integer("user_id").notNull(),
  name: text("name").notNull(),
  description: text("description").default(""),
  documentCount: integer("document_count").notNull().default(0),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type KnowledgeBase = InferSelectModel<typeof knowledgeBases>;

// ---------------------------------------------------------------------------
// knowledge_documents
// ---------------------------------------------------------------------------
export const knowledgeDocuments = sqliteTable("knowledge_documents", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  kbId: text("kb_id").notNull(),
  fileName: text("file_name").notNull(),
  filePath: text("file_path").notNull(),
  fileType: text("file_type").default(""),
  fileSize: integer("file_size").notNull().default(0),
  status: text("status", {
    enum: ["pending", "indexed", "failed"],
  }).notNull().default("pending"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type KnowledgeDocument = InferSelectModel<typeof knowledgeDocuments>;

// ---------------------------------------------------------------------------
// schedules
// ---------------------------------------------------------------------------
export const schedules = sqliteTable("schedules", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().default("org-default"),
  userId: integer("user_id").notNull(),
  name: text("name").notNull(),
  description: text("description").default(""),
  cronExpression: text("cron_expression").notNull(),
  timezone: text("timezone").default("UTC"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  agentId: text("agent_id"),
  roomId: text("room_id"),
  sessionId: text("session_id"),
  workspaceId: text('workspace_id'),
  consentId: text('consent_id'),
  executionMode: text('execution_mode'),
  sourceRunId: text('source_run_id'),
  sourceMessageId: text('source_message_id'),
  createdByAgentId: text('created_by_agent_id'),
  expiresAt: text('expires_at'),
  cancelledAt: text('cancelled_at'),
  notificationMode: text('notification_mode').notNull().default('always'),
  prompt: text("prompt").default(""),
  lastRunAt: text("last_run_at"),
  nextRunAt: text("next_run_at"),
  createdAt: text("created_at")
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export type Schedule = InferSelectModel<typeof schedules>;

export const scheduleRuns = sqliteTable('schedule_runs', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id').notNull(),
  scheduleId: text('schedule_id').notNull(),
  triggerKey: text('trigger_key').notNull(),
  status: text('status', { enum: ['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted', 'skipped'] }).notNull(),
  sessionId: text('session_id'),
  runtimeRunId: text('runtime_run_id'),
  roomJobId: text('room_job_id'),
  notificationMode: text('notification_mode'),
  promptSnapshot: text('prompt_snapshot'),
  resultText: text('result_text').notNull().default(''),
  error: text('error'),
  queuedAt: text('queued_at').notNull(),
  startedAt: text('started_at'),
  completedAt: text('completed_at'),
}, table => ({ trigger: unique('schedule_runs_trigger').on(table.scheduleId, table.triggerKey) }));

export type ScheduleRun = InferSelectModel<typeof scheduleRuns>;

/** Token counts only. Never stores prompts, responses, credentials or local paths. */
export const modelUsage = sqliteTable('model_usage', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id').notNull(), userId: integer('user_id').notNull(),
  agentId: text('agent_id'), runId: text('run_id'), roomId: text('room_id'), chainId: text('chain_id'),
  providerId: text('provider_id').notNull(), model: text('model').notNull(),
  funding: text('funding', { enum: ['shared', 'personal'] }).notNull(),
  source: text('source', { enum: ['request', 'runtime'] }).notNull(),
  status: text('status').notNull(),
  inputTokens: integer('input_tokens'), outputTokens: integer('output_tokens'),
  cacheReadTokens: integer('cache_read_tokens'), cacheWriteTokens: integer('cache_write_tokens'),
  createdAt: text('created_at').notNull(), completedAt: text('completed_at'),
});
export type ModelUsage = InferSelectModel<typeof modelUsage>;

/** A room keeps its original Workspace as its membership boundary. */
export const roomWorkspaceResources = sqliteTable('room_workspace_resources', {
  workspaceId: text('workspace_id').primaryKey(), organizationId: text('organization_id').notNull(),
  roomId: text('room_id').notNull(), createdAt: text('created_at').notNull(),
});
export const conversationWorkspaceSelections = sqliteTable('conversation_workspace_selections', {
  id: text('id').primaryKey(), organizationId: text('organization_id').notNull(),
  workspaceId: text('workspace_id').notNull(), updatedAt: text('updated_at').notNull(),
});
