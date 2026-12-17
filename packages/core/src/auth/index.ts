/**
 * @synbeat/core — 认证模块
 *
 * JWT sign/verify via `jose`, password hashing via `bcryptjs`.
 *
 * Extends the engine's `HubDatabase` with auth-specific methods
 * via `AuthDatabase`. The Drizzle adapter implements this interface.
 */

import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import bcrypt from "bcryptjs";
import {
  type HubDatabase,
  type HubUserRow,
  type MembershipRow as EngineMembershipRow,
} from "../engine/graph";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const SECRET_KEY = process.env.HUB_SECRET_KEY || process.env.SYNBEAT_SECRET_KEY ||
  (process.env.NODE_ENV === "production" ? "" : "synbeat-hub-dev-secret-change-me");
const TRUST_SECRET = process.env.HUB_TRUST_SECRET || "";
const ALGORITHM = "HS256";
const ACCESS_TOKEN_EXPIRE_MINUTES = 60 * 24;

const DEFAULT_ORG_ID = process.env.HUB_ORGANIZATION_ID || "org-default";
const DEFAULT_ORG_SLUG = process.env.HUB_ORGANIZATION_SLUG || "default";
const DEFAULT_ORG_NAME = process.env.HUB_ORGANIZATION_NAME || "SynBeat";

// ---------------------------------------------------------------------------
// Row types — auth needs richer user/membership rows than the engine uses
// ---------------------------------------------------------------------------

export interface AuthUserRow extends HubUserRow {
  publicId: string;
  email: string | null;
  role: string;
  status: string;
  passwordHash: string;
  tokenVersion?: number;
  avatarDataUrl?: string | null;
  createdAt: string;
}

export interface OrganizationRow {
  id: string;
  slug: string;
  name: string;
  createdAt: string;
}

export interface AuthMembershipRow extends EngineMembershipRow {
  organizationId: string;
  role: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// AuthDatabase — HubDatabase + auth-specific methods
// ---------------------------------------------------------------------------

export interface AuthDatabase extends HubDatabase {
  personalStorageOrigin?(userId: number): string | undefined;
  // User lookups
  getUserByUsername(username: string): AuthUserRow | null;
  getUserByPublicId(publicId: string): AuthUserRow | null;
  getUserById(id: number): AuthUserRow | null;
  getUserByEmail(email: string): AuthUserRow | null;
  createUser(data: {
    username: string;
    email: string;
    role: string;
    passwordHash: string;
  }): AuthUserRow;
  updateUserPassword(userId: number, passwordHash: string): void;
  updateUserEmail(userId: number, email: string): void;
  updateUserRole(userId: number, role: string): void;

  // Organization
  getOrganization(id: string): OrganizationRow | null;
  createOrganization(data: {
    id: string;
    slug: string;
    name: string;
  }): OrganizationRow;

  // Membership (auth variant with organizationId)
  getMembershipByOrg(
    orgId: string,
    userId: number,
  ): AuthMembershipRow | null;
  createMembership(data: {
    organizationId: string;
    userId: number;
    role: string;
    status: string;
  }): AuthMembershipRow;
  updateMembershipRole(membershipId: string, role: string): void;
  updateMembershipStatus(membershipId: string, status: string): void;

  // Bulk membership query for /users endpoint
  listMembershipsByOrg(
    orgId: string,
  ): Array<{ user: AuthUserRow; membership: AuthMembershipRow }>;
}

// ---------------------------------------------------------------------------
// Password hashing
// ---------------------------------------------------------------------------

const BCRYPT_ROUNDS = 10;

export function getPasswordHash(password: string): string {
  return bcrypt.hashSync(password, BCRYPT_ROUNDS);
}

export function verifyPassword(plain: string, hashed: string): boolean {
  return bcrypt.compareSync(plain, hashed);
}

// HTTP handlers use the yielding variants; synchronous engine callers retain
// their existing contract until their own storage migration.
export const getPasswordHashAsync = (password: string): Promise<string> => bcrypt.hash(password, BCRYPT_ROUNDS);
export const verifyPasswordAsync = (plain: string, hashed: string): Promise<boolean> => bcrypt.compare(plain, hashed);

// ---------------------------------------------------------------------------
// JWT sign / verify
// ---------------------------------------------------------------------------

function secretBytes(): Uint8Array {
  if (!SECRET_KEY) throw new Error("HUB_SECRET_KEY is required in production.");
  return new TextEncoder().encode(SECRET_KEY);
}

function trustSecretBytes(): Uint8Array | null {
  if (!TRUST_SECRET || TRUST_SECRET === SECRET_KEY) return null;
  return new TextEncoder().encode(TRUST_SECRET);
}

export interface TokenPayload extends JWTPayload {
  sub: string;
  uid?: string;
  org_id?: string;
  role?: string;
  token_use?: "user" | "worker";
  workstation_id?: string;
  scopes?: string[];
  ver?: number;
}

export async function createAccessToken(
  data: Record<string, unknown>,
  expiresMinutes?: number,
): Promise<string> {
  const exp = expiresMinutes ?? ACCESS_TOKEN_EXPIRE_MINUTES;
  const jwt = new SignJWT(data)
    .setProtectedHeader({ alg: ALGORITHM })
    .setIssuedAt()
    .setExpirationTime(`${exp}m`)
    .setSubject(String(data.sub ?? ""));
  return jwt.sign(secretBytes());
}

export async function decodeToken(
  token: string,
): Promise<TokenPayload | null> {
  const keys = [secretBytes()];
  const trust = trustSecretBytes();
  if (trust) keys.push(trust);

  for (const key of keys) {
    try {
      const { payload } = await jwtVerify(token, key, {
        algorithms: [ALGORITHM],
      });
      return payload as TokenPayload;
    } catch {
      continue;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// User provisioning (trust-token scenario)
// ---------------------------------------------------------------------------

function provisionRole(username: string): string {
  const admin = (process.env.HUB_ADMIN_USERNAME || "admin")
    .trim()
    .toLowerCase();
  return username.trim().toLowerCase() === admin ? "admin" : "user";
}

export function ensureMembership(
  db: AuthDatabase,
  user: AuthUserRow,
): AuthMembershipRow {
  const id = `personal-${user.publicId}`;
  const existing = db.getMembershipByOrg(id, user.id);
  if (existing) return existing;
  const legacy = db.getMembershipByOrg(DEFAULT_ORG_ID, user.id);
  if (legacy && legacy.status !== 'removed') return legacy;
  if (!db.getOrganization(id)) db.createOrganization({ id, slug: id, name: '个人空间' });
  return db.createMembership({ organizationId: id, userId: user.id, role: 'member', status: 'active' });
}

function ensureAdminOrganization(db: AuthDatabase, user: AuthUserRow): void {
  if (user.role !== 'admin') return;
  let org = db.getOrganization(DEFAULT_ORG_ID);
  if (!org) {
    org = db.createOrganization({
      id: DEFAULT_ORG_ID,
      slug: DEFAULT_ORG_SLUG,
      name: DEFAULT_ORG_NAME,
    });
  }

  let membership = db.getMembershipByOrg(org.id, user.id);
  if (!membership) {
    membership = db.createMembership({
      organizationId: org.id,
      userId: user.id,
      role: "owner",
      status: "active",
    });
  }
  if (membership.status === 'active' && membership.role === 'admin' &&
    !db.listMembershipsByOrg(org.id).some(row => row.membership.role === 'owner' && row.membership.status === 'active')) {
    db.updateMembershipRole(membership.id, 'owner');
  }

}

export function provisionUser(
  db: AuthDatabase,
  username: string,
): AuthUserRow {
  const existing = db.getUserByUsername(username);
  if (existing) {
    ensureMembership(db, existing);
    return existing;
  }

  const randomPassword = bcrypt.genSaltSync(BCRYPT_ROUNDS);
  try {
    const user = db.createUser({
      username,
      email: `${username}@local.synbeat`,
      role: provisionRole(username),
      passwordHash: getPasswordHash(randomPassword),
    });
    ensureMembership(db, user);
    return user;
  } catch {
    const user = db.getUserByUsername(username);
    if (!user) throw new Error("Failed to provision user");
    ensureMembership(db, user);
    return user;
  }
}

// ---------------------------------------------------------------------------
// Identity dict
// ---------------------------------------------------------------------------

export interface IdentityDict {
  id: number;
  user_id: string;
  username: string;
  email: string;
  role: string;
  membership_role: string;
  organization_id: string;
  membership_id: string;
  membership_status: string;
  personal_storage_origin?: string;
  status: string;
  avatar_data_url?: string | null;
}

export function identityDict(
  db: AuthDatabase,
  user: AuthUserRow,
  organizationId?: string,
): IdentityDict {
  const membership = organizationId
    ? db.getMembershipByOrg(organizationId, user.id) ?? ensureMembership(db, user)
    : ensureMembership(db, user);
  return {
    id: user.id,
    user_id: user.publicId,
    username: user.username,
    email: user.email || "",
    role: user.role,
    membership_role: membership.role,
    organization_id: membership.organizationId,
    membership_id: membership.id,
    membership_status: membership.status,
    personal_storage_origin: db.personalStorageOrigin?.(user.id),
    status: user.status,
    avatar_data_url: user.avatarDataUrl || null,
  };
}

// ---------------------------------------------------------------------------
// Token verification → user resolution
// ---------------------------------------------------------------------------

function guardActiveIdentity(
  db: AuthDatabase,
  user: AuthUserRow,
): void {
  const membership = ensureMembership(db, user);
  if (user.status !== "active" || membership.status !== "active") {
    throw new AuthError(403, "User or membership is disabled.");
  }
}

export function userFromPayload(
  db: AuthDatabase,
  payload: TokenPayload,
  opts: { allowLegacyProvision?: boolean } = {},
): AuthUserRow {
  const { allowLegacyProvision = false } = opts;
  const username = payload.sub || "";
  const publicId = payload.uid;

  let user: AuthUserRow | null = null;

  if (publicId) {
    user = db.getUserByPublicId(publicId);
    if (!user || user.username !== username) {
      throw new AuthError(401, "Token identity no longer exists.");
    }
  } else if (allowLegacyProvision) {
    user = provisionUser(db, username);
  } else {
    throw new AuthError(401, "Stable user identity is required.");
  }

  guardActiveIdentity(db, user);
  return user;
}

// ---------------------------------------------------------------------------
// Init admin (idempotent)
// ---------------------------------------------------------------------------

export function initAdmin(db: AuthDatabase): void {
  const username = (process.env.HUB_ADMIN_USERNAME || "admin")
    .trim()
    .toLowerCase();
  const configuredPassword = process.env.HUB_ADMIN_PASSWORD?.trim();
  if (!configuredPassword && process.env.NODE_ENV === "production") {
    throw new Error("HUB_ADMIN_PASSWORD is required in production.");
  }
  const password = configuredPassword || "admin123";

  const existing = db.getUserByUsername(username);
  if (existing) {
    ensureAdminOrganization(db, existing);
    return;
  }

  const user = db.createUser({
    username,
    email: `${username}@local.synbeat`,
    role: "admin",
    passwordHash: getPasswordHash(password),
  });
  ensureAdminOrganization(db, user);
}

// ---------------------------------------------------------------------------
// AuthError — typed HTTP error for middleware
// ---------------------------------------------------------------------------

export class AuthError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "AuthError";
  }
}
