import { AgentMemoryService } from '../services/agentMemoryService.js'
// SQLite routes only. PostgreSQL uses privateConversationsStored.ts.
import { officialAvatarAsset } from '../assets/officialAvatars.js'
import { runtimeCatalogEntry } from '@synbeat/types'
import { prepareAgentCreation } from '../services/agentCreationService.js';
import { assertOfficialModelSelection } from '../services/officialModelService.js';
/**
 * @synbeat/api — Agent CRUD Routes
 *
 * GET    /api/agents          - List all agents
 * POST   /api/agents          - Create an agent
 * GET    /api/agents/:id      - Get agent by ID
 * PATCH  /api/agents/:id      - Update agent
 * DELETE /api/agents/:id      - Delete agent
 */

import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { requireUser, requireWorkspacePermission, organizationIdForUser } from "../middleware/auth.js";
import type { AuthUserRow } from "@synbeat/core";
import { HttpError, agentCatalogBindings, agentMemories, agentMemoryVersions, agentPortableSkillBindings, catalogInstalls, catalogItems, catalogVersions, getDatabase, recordEvent, workspaces } from "@synbeat/core";
import { and, eq } from "drizzle-orm";
import { canUseLlmProvider } from "./llm.js";
import { ensureAgentProject } from "../services/agentProjectService.js";
import { validateAvatarDataUrl } from '../avatar.js';
import { wsHub } from '../ws/hub.js';

function jsonError(c: Context, status: ContentfulStatusCode, detail: string) {
  return c.json({ detail }, status);
}

function isOrganizationAdmin(user: any): boolean {
  const membership = user.__membership as { organizationId?: string; role?: string } | undefined;
  return membership ? ["owner", "admin"].includes(membership.role || "") : user.role === "admin";
}

/**
 * Agents are strictly private: only the creator can see or use one. Legacy
 * ownerless rows (created before per-user isolation) remain manageable by
 * organization admins. Worker tokens execute dispatched tasks and read the
 * agent registry directly, bypassing this ownership boundary.
 */
export function canUseAgent(agent: any, user: any): boolean {
  if (user.token_use === "worker") return true;
  if (!agent) return false;
  const owner = String(agent.createdBy || "");
  if (owner) return owner === user.username;
  return isOrganizationAdmin(user);
}

export interface AgentDb {
  listAgents(): any[];
  getAgent(id: string): any | null;
  getLlmProvider(id: string): any | null;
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
  }): any;
  updateAgent(id: string, patch: Record<string, unknown>): any | null;
  deleteAgent(id: string): boolean;
}

export function createAgentRoutes(db: AgentDb, createProject: typeof ensureAgentProject = ensureAgentProject): Hono {
  const router = new Hono();

  function scoped(c: Context): { db: AgentDb; user: AuthUserRow } {
    const user = requireUser(c);
    const scopedDb = (db as any).forOrganization?.(organizationIdForUser(user), user.id) || db;
    return { db: scopedDb, user };
  }

  // ── GET / ──────────────────────────────────────────────────────────────
  router.get("/", (c) => {
    const { db: scopedDb, user } = scoped(c);
    const items = scopedDb.listAgents().filter((agent: any) => canUseAgent(agent, user));
    // Project creation belongs to Agent creation/execution, never a list read.
    if (c.req.query('view') === 'summary') {
      return c.json({ items: items.map(({ harnessConfigJson, ...agent }: any) => {
        let config: Record<string, any> = {}
        try { config = JSON.parse(harnessConfigJson || '{}') || {} } catch {}
        const avatarAsset = officialAvatarAsset(agent.avatarDataUrl)
        return { ...agent, avatarAsset, ...(avatarAsset ? { avatarDataUrl: null } : {}), summary: true, harnessConfigJson: JSON.stringify({
          permissionMode: config.permissionMode,
          officialTemplate: config.officialTemplate?.id ? { id: config.officialTemplate.id } : undefined,
        }) }
      }) });
    }
    return c.json({ items });
  });

  // ── POST / ──────────────────────────────────────────────────────────────
  router.post("/", async (c) => {
    const { db: scopedDb, user } = scoped(c);
    const body = (await c.req.json()) as any;
    let agent;
    try { agent = scopedDb.createAgent(prepareAgentCreation(scopedDb, user, body)); }
    catch (error) {
      if (error instanceof HttpError) return jsonError(c, error.statusCode as ContentfulStatusCode, error.message);
      throw error;
    }

    createProject(organizationIdForUser(user), user, agent);
    return c.json(agent, 201);
  });

  // ── GET /:id ────────────────────────────────────────────────────────────
  router.get("/:id", (c) => {
    const { db: scopedDb, user } = scoped(c);
    const agent = scopedDb.getAgent(c.req.param("id"));
    if (!agent || !canUseAgent(agent, user)) return jsonError(c, 404, "Agent not found");
    return c.json(agent);
  });

  // ── PATCH /:id ──────────────────────────────────────────────────────────
  router.patch("/:id", async (c) => {
    const { db: scopedDb, user } = scoped(c);
    const body = (await c.req.json()) as any;
    const patch: Record<string, unknown> = {};

    const existing = scopedDb.getAgent(c.req.param("id"));
    if (!existing || !canUseAgent(existing, user)) return jsonError(c, 404, "Agent not found");
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return jsonError(c, 422, "名称不能为空");
      const duplicate = (scopedDb.listAgents() as any[]).find((agent) => agent.name === name && agent.id !== existing.id);
      if (duplicate) {
        return jsonError(c, 422, `已存在名为「${name}」的智能体（${duplicate.harnessKind}），组织内智能体名称不能重复，请换一个名字。`);
      }
      patch.name = name;
    }
    if (body.harness_kind !== undefined || body.harnessKind !== undefined) {
      const kind = body.harness_kind || body.harnessKind;
      if (!runtimeCatalogEntry(kind) && kind !== 'custom') return jsonError(c, 400, `Invalid harness_kind: ${kind}`);
      patch.harnessKind = kind;
    }
    if (body.harness_config !== undefined || body.harnessConfig !== undefined) {
      patch.harnessConfigJson = JSON.stringify(body.harness_config || body.harnessConfig || {});
    }
    if (body.llm_provider !== undefined || body.llmProvider !== undefined) {
      patch.llmProvider = body.llm_provider !== undefined ? body.llm_provider : body.llmProvider;
    }
    if (body.llm_model !== undefined || body.llmModel !== undefined) {
      patch.llmModel = body.llm_model !== undefined ? body.llm_model : body.llmModel;
    }
    if (body.capabilities !== undefined) {
      patch.capabilitiesJson = JSON.stringify(body.capabilities);
    }
    if (body.avatar_data_url !== undefined || body.avatarDataUrl !== undefined) {
      try { patch.avatarDataUrl = validateAvatarDataUrl(body.avatar_data_url !== undefined ? body.avatar_data_url : body.avatarDataUrl); }
      catch (error) {
        if (error instanceof HttpError) return jsonError(c, error.statusCode as ContentfulStatusCode, error.message);
        throw error;
      }
    }

    const effectiveProvider = patch.llmProvider !== undefined ? String(patch.llmProvider || '') : String(existing.llmProvider || '');
    const effectiveModel = patch.llmModel !== undefined ? String(patch.llmModel || '') : String(existing.llmModel || '');
    if (patch.llmProvider) {
      const provider = scopedDb.getLlmProvider(String(patch.llmProvider));
      if (!canUseLlmProvider(provider, user)) return jsonError(c, 403, "无权使用该模型凭证。");
    }
    if ((patch.llmProvider !== undefined || patch.llmModel !== undefined) && effectiveProvider && effectiveModel) {
      const provider = scopedDb.getLlmProvider(effectiveProvider);
      if (provider?.organizationId) {
        try { assertOfficialModelSelection(provider.organizationId, provider.id, effectiveModel); }
        catch (error) {
          if (error instanceof HttpError) return jsonError(c, error.statusCode as ContentfulStatusCode, error.message);
        }
      }
    }
    const updated = scopedDb.updateAgent(c.req.param("id"), patch);
    if (!updated) return jsonError(c, 404, "Agent not found");
    if (Object.hasOwn(patch, 'avatarDataUrl')) await wsHub.broadcastGlobal(organizationIdForUser(user), { type: 'team.avatar.updated' });
    return c.json(updated);
  });

  // ── DELETE /:id ─────────────────────────────────────────────────────────
  router.delete("/:id", (c) => {
    const { db: scopedDb, user } = scoped(c);
    const existing = scopedDb.getAgent(c.req.param("id"));
    if (!existing || !canUseAgent(existing, user)) return jsonError(c, 404, "Agent not found");
    const ok = scopedDb.deleteAgent(c.req.param("id"));
    if (!ok) return jsonError(c, 404, "Agent not found");
    return c.json({ status: "deleted" });
  });

  // ── Catalog capability bindings ─────────────────────────────────────────
  router.get("/:id/catalog-bindings", (c) => {
    const { user } = scoped(c);
    const organizationId = organizationIdForUser(user);
    const agent = ((db as any).forOrganization?.(organizationId) || db).getAgent(c.req.param("id"));
    if (!agent || !canUseAgent(agent, user)) return jsonError(c, 404, "Agent not found");
    const workspaceId = String(c.req.query("workspace_id") || "").trim();
    if (workspaceId) requireWorkspacePermission(user, workspaceId, 'read');
    const conditions = [eq(agentCatalogBindings.organizationId, organizationId), eq(agentCatalogBindings.agentId, agent.id), eq(agentCatalogBindings.enabled, true)];
    if (workspaceId) conditions.push(eq(agentCatalogBindings.workspaceId, workspaceId));
    const rows = getDatabase().select().from(agentCatalogBindings).where(and(...conditions)).all();
    return c.json({ items: rows.map((binding: any) => {
      const item = getDatabase().select().from(catalogItems).where(eq(catalogItems.id, binding.itemId)).get();
      return { ...binding, catalog_item: item ? { id: item.id, name: item.name, kind: item.kind, version: item.version, capabilities: JSON.parse(item.capabilitiesJson || "[]") } : null };
    }) });
  });

  router.post("/:id/catalog-bindings", async (c) => {
    const { user } = scoped(c);
    const organizationId = organizationIdForUser(user);
    const body = await c.req.json<{ workspace_id?: string; catalog_item_id?: string }>();
    const workspaceId = String(body.workspace_id || "").trim();
    const itemId = String(body.catalog_item_id || "").trim();
    if (!workspaceId || !itemId) return jsonError(c, 422, "workspace_id 和 catalog_item_id 不能为空");
    const scopedDb = (db as any).forOrganization?.(organizationId) || db;
    const agent = scopedDb.getAgent(c.req.param("id"));
    if (!agent || !canUseAgent(agent, user)) return jsonError(c, 404, "Agent not found");
    const database = getDatabase();
    const workspace = database.select().from(workspaces).where(and(eq(workspaces.id, workspaceId), eq(workspaces.organizationId, organizationId))).get();
    if (!workspace || workspace.status !== "active") return jsonError(c, 404, "Workspace 不存在或已归档。");
    requireWorkspacePermission(user, workspaceId, 'manage');
    const item = database.select().from(catalogItems).where(eq(catalogItems.id, itemId)).get();
    if (!item || (item.scope !== "public" && item.organizationId !== organizationId)) return jsonError(c, 404, "Catalog 资源不存在。");
    if (item.reviewStatus !== "approved") return jsonError(c, 409, `资源当前状态为 ${item.reviewStatus}，不能绑定。`);
    const install = database.select().from(catalogInstalls).where(and(eq(catalogInstalls.organizationId, organizationId), eq(catalogInstalls.workspaceId, workspaceId), eq(catalogInstalls.itemId, itemId), eq(catalogInstalls.enabled, true))).get();
    if (!install || install.version !== item.version) return jsonError(c, 409, "请先安装与当前版本一致的 Catalog 资源，再绑定到 Agent。");
    const now = new Date().toISOString();
    const existing = database.select().from(agentCatalogBindings).where(and(eq(agentCatalogBindings.organizationId, organizationId), eq(agentCatalogBindings.workspaceId, workspaceId), eq(agentCatalogBindings.agentId, agent.id), eq(agentCatalogBindings.itemId, itemId))).get();
    if (existing) {
      database.update(agentCatalogBindings).set({ version: install.version, enabled: true, revokedAt: null, updatedAt: now }).where(eq(agentCatalogBindings.id, existing.id)).run();
    } else {
      database.insert(agentCatalogBindings).values({ id: crypto.randomUUID(), organizationId, workspaceId, agentId: agent.id, itemId, version: install.version, enabled: true, boundBy: user.username, boundAt: now, revokedAt: null, updatedAt: now }).run();
    }
    recordEvent(scopedDb, user.username, "", "catalog.agent_bound", "agent", agent.id, { workspace_id: workspaceId, catalog_item_id: itemId, version: install.version });
    const binding = database.select().from(agentCatalogBindings).where(and(eq(agentCatalogBindings.organizationId, organizationId), eq(agentCatalogBindings.workspaceId, workspaceId), eq(agentCatalogBindings.agentId, agent.id), eq(agentCatalogBindings.itemId, itemId))).get();
    return c.json(binding, 201);
  });

  router.delete("/:id/catalog-bindings/:bindingId", (c) => {
    const { user } = scoped(c);
    const organizationId = organizationIdForUser(user);
    const scopedDb = (db as any).forOrganization?.(organizationId) || db;
    const agent = scopedDb.getAgent(c.req.param("id"));
    if (!agent || !canUseAgent(agent, user)) return jsonError(c, 404, "Agent not found");
    const database = getDatabase();
    const binding = database.select().from(agentCatalogBindings).where(and(eq(agentCatalogBindings.id, c.req.param("bindingId")), eq(agentCatalogBindings.organizationId, organizationId), eq(agentCatalogBindings.agentId, agent.id))).get();
    if (!binding) return jsonError(c, 404, "绑定关系不存在。");
    requireWorkspacePermission(user, binding.workspaceId, 'manage');
    const now = new Date().toISOString();
    database.update(agentCatalogBindings).set({ enabled: false, revokedAt: now, updatedAt: now }).where(eq(agentCatalogBindings.id, binding.id)).run();
    recordEvent(scopedDb, user.username, "", "catalog.agent_unbound", "agent", agent.id, { workspace_id: binding.workspaceId, catalog_item_id: binding.itemId, version: binding.version });
    return c.json({ ...binding, enabled: false, revokedAt: now, updatedAt: now });
  });

  // Agent-owned memory. It is private by default; a room member
  // grant decides whether it is injected into that Agent's group runtime.
  router.get("/:id/memory", (c) => {
    const { db: scopedDb, user } = scoped(c);
    const organizationId = organizationIdForUser(user);
    const agent = scopedDb.getAgent(c.req.param("id"));
    if (!agent || !canUseAgent(agent, user)) return jsonError(c, 404, "Agent not found");
    return c.json(new AgentMemoryService().view(user, agent.id));
  });

  router.put("/:id/memory", async (c) => {
    const { db: scopedDb, user } = scoped(c);
    const organizationId = organizationIdForUser(user);
    const agent = scopedDb.getAgent(c.req.param("id"));
    if (!agent || !canUseAgent(agent, user)) return jsonError(c, 404, "Agent not found");
    const body = await c.req.json<{ content?: string; expected_version?: number; change_summary?: string }>().catch(() => ({}) as { content?: string; expected_version?: number; change_summary?: string });
    return c.json(new AgentMemoryService().update(user, agent.id, body));
  });

  // Portable Skills are Agent assets. A room still has to explicitly grant a
  // subset of these bindings when the Agent joins that room.
  router.get("/:id/portable-skills", (c) => {
    const { db: scopedDb, user } = scoped(c);
    const organizationId = organizationIdForUser(user);
    const agent = scopedDb.getAgent(c.req.param("id"));
    if (!agent || !canUseAgent(agent, user)) return jsonError(c, 404, "Agent not found");
    const database = getDatabase();
    const rows = database.select().from(agentPortableSkillBindings).where(and(
      eq(agentPortableSkillBindings.organizationId, organizationId), eq(agentPortableSkillBindings.agentId, agent.id), eq(agentPortableSkillBindings.enabled, true),
    )).all();
    return c.json({ items: rows.map((binding) => {
      const item = database.select().from(catalogItems).where(eq(catalogItems.id, binding.itemId)).get();
      return { ...binding, catalog_item: item ? { id: item.id, name: item.name, description: item.description, kind: item.kind, version: item.version, lifecycle_status: item.lifecycleStatus } : null };
    }) });
  });

  router.post("/:id/portable-skills", async (c) => {
    const { db: scopedDb, user } = scoped(c);
    const organizationId = organizationIdForUser(user);
    const agent = scopedDb.getAgent(c.req.param("id"));
    if (!agent || !canUseAgent(agent, user)) return jsonError(c, 404, "Agent not found");
    const body = await c.req.json<{ catalog_item_id?: string }>().catch(() => ({}) as { catalog_item_id?: string });
    const itemId = String(body.catalog_item_id || "").trim();
    if (!itemId) return jsonError(c, 422, "catalog_item_id is required");
    const database = getDatabase();
    const item = database.select().from(catalogItems).where(eq(catalogItems.id, itemId)).get();
    if (!item || item.kind !== "skill" || (item.scope !== "public" && item.organizationId !== organizationId)) return jsonError(c, 404, "Skill not found");
    if (item.reviewStatus !== "approved" || item.lifecycleStatus !== "active") return jsonError(c, 409, "Only active, approved Skills can be attached to an Agent");
    const version = database.select().from(catalogVersions).where(and(eq(catalogVersions.itemId, item.id), eq(catalogVersions.version, String(item.version || "")), eq(catalogVersions.reviewStatus, "approved"))).get();
    if (!version) return jsonError(c, 409, "The current Skill version is not approved or materializable");
    const now = new Date().toISOString();
    const existing = database.select().from(agentPortableSkillBindings).where(and(
      eq(agentPortableSkillBindings.organizationId, organizationId), eq(agentPortableSkillBindings.agentId, agent.id), eq(agentPortableSkillBindings.itemId, item.id),
    )).get();
    if (existing) database.update(agentPortableSkillBindings).set({ version: version.version, enabled: true, revokedAt: null, updatedAt: now }).where(eq(agentPortableSkillBindings.id, existing.id)).run();
    else database.insert(agentPortableSkillBindings).values({ id: crypto.randomUUID(), organizationId, agentId: agent.id, itemId: item.id, version: version.version, enabled: true, boundBy: user.username, boundAt: now, revokedAt: null, updatedAt: now }).run();
    const binding = database.select().from(agentPortableSkillBindings).where(and(eq(agentPortableSkillBindings.organizationId, organizationId), eq(agentPortableSkillBindings.agentId, agent.id), eq(agentPortableSkillBindings.itemId, item.id))).get();
    recordEvent(scopedDb as any, user.username, "", "agent.portable_skill.attached", "agent", agent.id, { catalog_item_id: item.id, version: version.version });
    return c.json({ ...binding, catalog_item: { id: item.id, name: item.name, description: item.description, kind: item.kind, version: item.version, lifecycle_status: item.lifecycleStatus } }, 201);
  });

  router.delete("/:id/portable-skills/:bindingId", (c) => {
    const { db: scopedDb, user } = scoped(c);
    const organizationId = organizationIdForUser(user);
    const agent = scopedDb.getAgent(c.req.param("id"));
    if (!agent || !canUseAgent(agent, user)) return jsonError(c, 404, "Agent not found");
    const database = getDatabase();
    const binding = database.select().from(agentPortableSkillBindings).where(and(
      eq(agentPortableSkillBindings.id, c.req.param("bindingId")), eq(agentPortableSkillBindings.organizationId, organizationId), eq(agentPortableSkillBindings.agentId, agent.id), eq(agentPortableSkillBindings.enabled, true),
    )).get();
    if (!binding) return jsonError(c, 404, "Portable Skill binding not found");
    const now = new Date().toISOString();
    database.update(agentPortableSkillBindings).set({ enabled: false, revokedAt: now, updatedAt: now }).where(eq(agentPortableSkillBindings.id, binding.id)).run();
    recordEvent(scopedDb as any, user.username, "", "agent.portable_skill.detached", "agent", agent.id, { catalog_item_id: binding.itemId, version: binding.version });
    return c.json({ ...binding, enabled: false, revokedAt: now, updatedAt: now });
  });

  return router;
}
