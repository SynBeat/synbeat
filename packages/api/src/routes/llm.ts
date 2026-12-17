/**
 * @synbeat/api — LLM Provider CRUD Routes
 *
 * GET    /api/llm/providers          - List my providers + organization-shared ones
 * POST   /api/llm/providers          - Create a provider (mine, or shared with admin rights)
 * GET    /api/llm/providers/:id      - Get provider by ID (owner/shared only)
 * PATCH  /api/llm/providers/:id      - Update provider (owner; shared: admin only)
 * DELETE /api/llm/providers/:id      - Delete provider (owner; shared: admin only)
 *
 * API keys are write-only: no response ever returns the secret. The Hub
 * resolves shared credentials server-side when building an Agent run.
 */

import { Hono, type Context } from "hono";
import {modelCapabilities} from '@synbeat/types'
import { officialModelSettings, officialProviderModels } from "../services/officialModelService.js";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { requireUser, organizationIdForUser } from "../middleware/auth.js";
import type { AuthUserRow } from "@synbeat/core";

function jsonError(c: Context, status: ContentfulStatusCode, detail: string) {
  return c.json({ detail }, status);
}

function isOrganizationAdmin(user: AuthUserRow): boolean {
  const membership = (user as any).__membership as { organizationId?: string; role?: string } | undefined;
  return membership ? ["owner", "admin"].includes(membership.role || "") : user.role === "admin";
}

export interface LlmProviderDb {
  listLlmProviders(): any[];
  getLlmProvider(id: string): any | null;
  createLlmProvider(row: {
    id: string;
    kind: string;
    name: string;
    userId?: number | null;
    apiKey?: string;
    baseUrl?: string;
    modelsJson?: string;
    modelCapabilitiesJson?: string;
    enabled?: boolean;
  }): any;
  updateLlmProvider(id: string, patch: Record<string, unknown>): any | null;
  deleteLlmProvider(id: string): boolean;
}

export function canUseLlmProvider(row: any, user: AuthUserRow): boolean {
  if (!row) return false;
  const shared = row.userId === null || row.userId === undefined;
  return shared || row.userId === user.id;
}

export function createLlmProviderRoutes(db: LlmProviderDb): Hono {
  const router = new Hono();

  function scoped(c: Context): { db: LlmProviderDb; user: AuthUserRow } {
    const user = requireUser(c);
    const scopedDb = (db as any).forOrganization?.(organizationIdForUser(user), user.id) || db;
    return { db: scopedDb, user };
  }

  /** Shared shape for any response row — never exposes the API key. */
  function providerView(row: any, viewer: AuthUserRow) {
    const shared = row.userId === null || row.userId === undefined;
    let models: string[] = [];
    try {
      const parsed = JSON.parse(row.modelsJson || "[]");
      if (Array.isArray(parsed)) models = parsed.filter((model): model is string => typeof model === "string");
    } catch {
      // Keep malformed legacy rows visible and repairable from the management UI.
    }
    let officialPool = false
    let officialModels: string[] | undefined
    let officialDefaultModel: string | null | undefined
    if (shared && row.organizationId) {
      try {
        const registered = officialProviderModels(row.organizationId, row.id)
        if (registered.length > 0) {
          officialPool = true
          officialModels = models.filter(model => registered.includes(model))
          const currentOfficial = officialModelSettings(row.organizationId)
          officialDefaultModel = currentOfficial && currentOfficial.provider_id === row.id ? currentOfficial.model : null
        }
      } catch { /* Unit test fixtures without official_model_models table keep providers readable. */ }
    }
    return {
      id: row.id,
      organizationId: row.organizationId,
      kind: row.kind,
      name: row.organizationName ? `${row.name} · ${row.organizationName}` : row.name,
      baseUrl: row.baseUrl || "",
      models,
      modelCapabilities:modelCapabilities(row.modelCapabilitiesJson),
      enabled: row.enabled,
      shared,
      can_manage: canManage(row, viewer),
      user_id: shared ? null : row.userId,
      owner: shared ? "organization" : String(row.userId === viewer.id ? viewer.username : ""),
      api_key_set: Boolean(row.apiKey),
      created_at: row.createdAt,
      ...(officialPool ? { official_pool: true, official_models: officialModels, official_default_model: officialDefaultModel } : {}),
    };
  }

  /** Private rows belong only to their owner; organization admins manage shared rows. */
  function canManage(row: any, user: AuthUserRow): boolean {
    const shared = row.userId === null || row.userId === undefined;
    if (row.organizationName) return false;
    return shared ? isOrganizationAdmin(user) : row.userId === user.id;
  }

  function canSee(row: any, user: AuthUserRow): boolean {
    return canUseLlmProvider(row, user);
  }

  // ── GET / ──────────────────────────────────────────────────────────────
  router.get("/", (c) => {
    const { db: scopedDb, user } = scoped(c);
    const items = scopedDb
      .listLlmProviders()
      .filter((row) => canSee(row, user))
      .map((row) => providerView(row, user));
    return c.json({ items });
  });

  // ── POST / ─────────────────────────────────────────────────────────────
  router.post("/", async (c) => {
    const { db: scopedDb, user } = scoped(c);
    const body = (await c.req.json()) as any;
    const name = (body.name || "").trim();
    if (!name) return jsonError(c, 400, "name is required");

    const kind = body.kind || "openai";
    if (!["openai", "anthropic", "deepseek", "dashscope", "ollama", "vllm", "custom"].includes(kind)) {
      return jsonError(c, 400, `Invalid kind: ${kind}`);
    }

    const shared = body.shared === true;
    if (shared && !isOrganizationAdmin(user)) {
      return jsonError(c, 403, "只有组织管理员可以发布组织共享的模型凭证。");
    }

    const id = body.id || `llm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const provider = scopedDb.createLlmProvider({
      id,
      kind,
      name,
      userId: shared ? null : user.id,
      apiKey: body.api_key || body.apiKey || "",
      baseUrl: body.base_url || body.baseUrl || "",
      modelsJson: JSON.stringify(body.models || []),
      modelCapabilitiesJson:JSON.stringify(modelCapabilities(body.model_capabilities)),
      enabled: body.enabled !== false,
    });

    return c.json(providerView(provider, user), 201);
  });

  // ── GET /:id ───────────────────────────────────────────────────────────
  router.get("/:id", (c) => {
    const { db: scopedDb, user } = scoped(c);
    const provider = scopedDb.getLlmProvider(c.req.param("id"));
    if (!provider || !canSee(provider, user)) return jsonError(c, 404, "LLM provider not found");
    return c.json(providerView(provider, user));
  });

  // ── PATCH /:id ─────────────────────────────────────────────────────────
  router.patch("/:id", async (c) => {
    const { db: scopedDb, user } = scoped(c);
    const existing = scopedDb.getLlmProvider(c.req.param("id"));
    if (!existing || !canManage(existing, user)) return jsonError(c, 404, "LLM provider not found");

    const body = (await c.req.json()) as any;
    const patch: Record<string, unknown> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.kind !== undefined) patch.kind = body.kind;
    if (body.base_url !== undefined || body.baseUrl !== undefined) {
      patch.baseUrl = body.base_url || body.baseUrl;
    }
    if (body.models !== undefined) {
      patch.modelsJson = JSON.stringify(body.models);
    }
    if(body.model_capabilities!==undefined)patch.modelCapabilitiesJson=JSON.stringify(modelCapabilities(body.model_capabilities))
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    // api_key is write-only: an empty value keeps the stored secret.
    const apiKey = body.api_key ?? body.apiKey;
    if (typeof apiKey === "string" && apiKey.trim() !== "") {
      patch.apiKey = apiKey.trim();
    }

    const updated = scopedDb.updateLlmProvider(c.req.param("id"), patch);
    if (!updated) return jsonError(c, 404, "LLM provider not found");
    return c.json(providerView(updated, user));
  });

  // ── DELETE /:id ────────────────────────────────────────────────────────
  router.delete("/:id", (c) => {
    const { db: scopedDb, user } = scoped(c);
    const existing = scopedDb.getLlmProvider(c.req.param("id"));
    if (!existing || !canManage(existing, user)) return jsonError(c, 404, "LLM provider not found");
    const ok = scopedDb.deleteLlmProvider(c.req.param("id"));
    if (!ok) return jsonError(c, 404, "LLM provider not found");
    return c.json({ status: "deleted" });
  });

  return router;
}
