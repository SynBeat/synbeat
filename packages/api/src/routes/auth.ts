/**
 * @synbeat/api — Auth Routes
 *
 * Hono router with all auth endpoints + middleware.
 */

import { Hono, type Context, type Next } from "hono";
import { cloudPermissionModesAvailable, readRuntimeSecurityConfig } from "../config.js";
import { hubOpenCodeExecutable } from '@synbeat/harness'
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  createAccessToken,
  decodeToken,
  getPasswordHashAsync as getPasswordHash,
  verifyPasswordAsync as verifyPassword,
  AuthError,
  type AuthDatabase,
  type AuthUserRow,
  type TokenPayload,
  type IdentityStore,
} from "@synbeat/core";
import { identityStore } from '../db/identityStore.js';
import { validateAvatarDataUrl } from '../avatar.js';
import { wsHub } from '../ws/hub.js';

// ---------------------------------------------------------------------------
// Body types (lightweight validation — no pydantic in TS)
// ---------------------------------------------------------------------------

interface RegisterBody {
  username: string;
  email?: string;
  password: string;
  registration_code?: string;
}

interface LoginBody {
  username: string;
  password: string;
}

interface ChangePasswordBody {
  old_password: string;
  new_password: string;
}

interface AdoptLocalAccountBody {
  password: string;
  email?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonError(c: Context, status: ContentfulStatusCode, detail: string) {
  return c.json({ detail }, status);
}

// ---------------------------------------------------------------------------
// Auth middleware — extracts token from Authorization header or ?token= query
// ---------------------------------------------------------------------------

/**
 * Hono middleware: resolves the current user from the JWT.
 * Sets `c.set("user", user)` and `c.set("membership", membership)`.
 */
export function requireAuth(
  db: AuthDatabase | IdentityStore,
  opts: { allowWorker?: boolean } = {},
) {
  return async (c: Context, next: Next) => {
    const user = await resolveUser(c, db, { allowWorker: opts.allowWorker ?? false });
    c.set("user", user);
    await next();
  };
}

/**
 * Hono middleware: requires admin role.
 */
export function requireAdmin(db: AuthDatabase | IdentityStore) {
  return async (c: Context, next: Next) => {
    const user = await resolveUser(c, db, { allowWorker: false });
    if (user.role !== "admin") {
      return jsonError(c, 403, "Admin privileges required");
    }
    c.set("user", user);
    await next();
  };
}

async function resolveUser(
  c: Context,
  db: AuthDatabase | IdentityStore,
  opts: { allowWorker?: boolean },
): Promise<AuthUserRow> {
  const authHeader = c.req.header("Authorization") || "";
  const tokenQuery = c.req.query("token") || "";

  const payload = await extractPayload(authHeader, tokenQuery);
  if (!payload) {
    throw new AuthError(401, "Authentication required.");
  }

  if (payload.token_use === "worker" && !opts.allowWorker) {
    throw new AuthError(403, "Worker token cannot access user APIs.");
  }

  const { user, membership: scopedMembership } = await identityStore(db).resolveIdentity(payload, c.req.query('organization_context'));
  // Keep the verified token context available to lightweight route helpers
  // (for example, worker scope and organization-aware event publishing).
  Object.defineProperty(user, "__jwtPayload", {
    value: { ...payload, org_id: scopedMembership.organizationId },
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(user, "__membership", {
    value: scopedMembership,
    enumerable: false,
    configurable: true,
  });
  // Keep the existing route guards compatible while the token policy is
  // progressively centralized in middleware/auth.ts.
  for (const key of ["token_use", "workstation_id", "scopes"] as const) {
    Object.defineProperty(user, key, {
      value: payload[key],
      enumerable: false,
      configurable: true,
    });
  }
  return user;
}

async function extractPayload(
  authHeader: string,
  tokenQuery: string,
): Promise<TokenPayload | null> {
  let bearerToken: string | null = null;

  if (authHeader.toLowerCase().startsWith("bearer ")) {
    bearerToken = authHeader.slice(7);
  } else if (tokenQuery) {
    bearerToken = tokenQuery;
  }

  if (!bearerToken) return null;

  return decodeToken(bearerToken);
}

// ---------------------------------------------------------------------------
// Route builder
// ---------------------------------------------------------------------------

export const defaultHubCapabilities = (() => ({ unsafe_bypass_allowed: readRuntimeSecurityConfig().unsafeBypassAllowed, cloud_permission_modes: cloudPermissionModesAvailable(), hub_private_conversations: true, hub_device_conversations: true, hub_opencode_conversations: Boolean(hubOpenCodeExecutable()), shared_private_conversations: true, private_execution_control: true, remote_tool_execution: true, device_file_access: true }));

export function createAuthRoutes(db: AuthDatabase | IdentityStore, options: {
  capabilities?: () => Record<string, unknown>;
  avatarChanged?: (organizationId: string) => Promise<unknown>;
  registration?: {
    mode: 'open' | 'invite-only';
    authorize(code: string): (input: Parameters<IdentityStore['register']>[0]) => Promise<{ user: Awaited<ReturnType<IdentityStore['register']>>; organizationId?: string }>;
  };
} = {}): Hono {
  const router = new Hono();
  const store = identityStore(db);
  const capabilities = options.capabilities ?? defaultHubCapabilities;
  const avatarChanged = options.avatarChanged ?? (organizationId => wsHub.broadcastGlobal(organizationId, { type: 'team.avatar.updated' }));

  const registration = options.registration;
  if (registration) router.get('/registration', c => c.json({ mode: registration.mode }, 200, { 'Cache-Control': 'no-store' }));

  // ── POST /register ──────────────────────────────────────────────────
  router.post("/register", async (c) => {
    const body = (await c.req.json()) as RegisterBody;
    if (!body || typeof body.username !== 'string' || typeof body.password !== 'string' || body.email !== undefined && typeof body.email !== 'string') return jsonError(c, 422, '请输入有效的注册信息。');
    if (body.registration_code !== undefined && (typeof body.registration_code !== 'string' || body.registration_code.length > 128))
      return jsonError(c, 422, '注册凭据格式无效。');
    const register = registration?.authorize(body.registration_code?.trim() ?? '') ??
      (async input => ({ user: await store.register(input), organizationId: undefined }));
    const username = (body.username || "").trim().toLowerCase();
    if (!username) {
      return jsonError(c, 400, "用户名不能为空");
    }

    if (await store.findByUsername(username)) {
      return jsonError(c, 400, "用户名已被注册");
    }

    const email =
      (body.email || "").trim().toLowerCase() ||
      `${username}@local.synbeat`;
    if (await store.findByEmail(email)) {
      return jsonError(c, 400, "邮箱已被使用");
    }

    if (!body.password || body.password.length < 6) {
      return jsonError(c, 400, "密码长度至少6位");
    }

    if (username.length > 80 || !/^[a-z0-9_.-]+$/.test(username) || body.password.length > 128) return jsonError(c, 422, '用户名请使用 1–80 位字母、数字、点、横线或下划线，密码最多 128 位。');
    const { user, organizationId } = await register({
      username,
      email,
      passwordHash: await getPasswordHash(body.password),
    });

    const identity = await store.identity(user.id, organizationId);
    const token = await createAccessToken({ sub: user.username, uid: user.publicId, org_id: identity.organization_id, role: user.role, token_use: 'user', ver: user.tokenVersion ?? 0 });

    return c.json(
      { ...identity, access_token: token, token_type: 'bearer' },
      201,
    );
  });

  // ── POST /login ─────────────────────────────────────────────────────
  router.post("/login", async (c) => {
    const body = (await c.req.json()) as LoginBody;
    if (!body || typeof body.username !== 'string' || typeof body.password !== 'string' || body.username.length > 80 || body.password.length > 128) return jsonError(c, 422, '请输入有效的登录信息。');
    const username = (body.username || "").trim().toLowerCase();

    const user = await store.findByUsername(username);
    if (!user || !await verifyPassword(body.password, user.passwordHash)) {
      return jsonError(c, 401, "Incorrect username or password");
    }

    const identity = await store.identity(user.id);
    if (user.status !== "active" || identity.membership_status !== "active") {
      return jsonError(c, 403, "账号已停用");
    }

    const token = await createAccessToken({
      sub: user.username,
      uid: user.publicId,
      org_id: identity.organization_id,
      role: identity.role,
      token_use: "user",
      ver: user.tokenVersion ?? 0,
    });

    return c.json({ access_token: token, token_type: "bearer", ...identity, hub_capabilities: capabilities() });
  });

  // ── GET /me ─────────────────────────────────────────────────────────
  router.get("/me", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    // Reflect the organization context carried by the token, not just the default.
    return c.json({ ...await store.identity(user.id, (user as any).__jwtPayload?.org_id), hub_capabilities: capabilities() });
  });

  router.patch('/me/avatar', requireAuth(db), async (c) => {
    const user = c.get('user') as AuthUserRow;
    const body: { avatar_data_url?: unknown } = await c.req.json<{ avatar_data_url?: unknown }>().catch(() => ({}));
    if (!Object.hasOwn(body, 'avatar_data_url')) return jsonError(c, 422, '请选择头像。');
    const avatarDataUrl = validateAvatarDataUrl(body.avatar_data_url);
    await store.updateAvatar(user.id, avatarDataUrl);
    const identity = await store.identity(user.id, (user as any).__jwtPayload?.org_id);
    await avatarChanged(identity.organization_id);
    return c.json(identity);
  });

  // ── GET /users ──────────────────────────────────────────────────────
  router.get("/users", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const rows = await store.listMembers(user.id, (user as any).__membership.organizationId);

    return c.json({
      items: rows
        .filter((r) => r.membership.status === "active")
        .sort((a, b) => a.user.username.localeCompare(b.user.username))
        .map((r) => ({
          user_id: r.user.publicId,
          membership_id: r.membership.id,
          username: r.user.username,
          role: r.user.role,
          membership_role: r.membership.role,
          status: r.membership.status,
        })),
    });
  });

  // ── POST /change-password ───────────────────────────────────────────
  router.post("/change-password", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const body = (await c.req.json()) as ChangePasswordBody;

    if (!body || typeof body.old_password !== 'string' || typeof body.new_password !== 'string' || !body.old_password || !body.new_password || body.old_password.length > 128 || body.new_password.length > 128) {
      return jsonError(c, 400, "old_password and new_password are required");
    }
    if (body.new_password.length < 6) {
      return jsonError(c, 400, "新密码长度至少6位");
    }

    if (!await verifyPassword(body.old_password, user.passwordHash)) {
      return jsonError(c, 400, "原密码不正确");
    }

    await store.updatePassword(user.id, user.passwordHash, await getPasswordHash(body.new_password));
    return c.json({ status: "ok", message: "密码已修改" });
  });

  // ── POST /adopt-local-account ───────────────────────────────────────
  router.post("/adopt-local-account", requireAuth(db), async (c) => {
    const user = c.get("user") as AuthUserRow;
    const body = (await c.req.json()) as AdoptLocalAccountBody;

    if (!body || typeof body.password !== 'string' || body.password.length < 6 || body.password.length > 128 || body.email !== undefined && typeof body.email !== 'string') {
      return jsonError(c, 400, "密码长度至少6位");
    }

    // Decode the raw bearer token to check if it already has a uid
    const authHeader = c.req.header("Authorization") || "";
    const tokenQuery = c.req.query("token") || "";
    const payload = await extractPayload(authHeader, tokenQuery);

    if (!payload || payload.uid) {
      return jsonError(c, 409, "该账号已经由 Hub 管理。");
    }

    const email = (body.email || "").trim().toLowerCase();
    if (email && email !== (user.email || "")) {
      const exists = await store.findByEmail(email);
      if (exists && exists.id !== user.id) {
        return jsonError(c, 400, "邮箱已被使用");
      }
    }

    await store.adoptLocalAccount(user.id, email, await getPasswordHash(body.password));
    return c.json(await store.identity(user.id));
  });

  return router;
}
