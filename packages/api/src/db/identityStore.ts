import { AuthError, ensureMembership, getDatabase, identityDict, userFromPayload, users,
  type AuthDatabase, type IdentityStore } from '@synbeat/core'
import { eq } from 'drizzle-orm'

/** Temporary adapter for the current SQLite Hub. No PostgreSQL dual writes. */
export function identityStore(db: AuthDatabase | IdentityStore): IdentityStore {
  if ('resolveIdentity' in db) return db
  return {
    async findByUsername(name) { return db.getUserByUsername(name) },
    async findByEmail(email) { return db.getUserByEmail(email) },
    async register(input) {
      try {
        return getDatabase().transaction(() => {
          const user = db.createUser({ ...input, role: 'user' })
          ensureMembership(db, user)
          return user
        })
      } catch (error) {
        if ((error as { code?: string })?.code === 'SQLITE_CONSTRAINT_UNIQUE') throw new AuthError(409, '用户名或邮箱已被使用。')
        throw error
      }
    },
    async resolveIdentity(payload, requestedOrganization) {
      const user = userFromPayload(db, payload, { allowLegacyProvision: true })
      const base = payload.org_id ? db.getMembershipByOrg(payload.org_id, user.id) : ensureMembership(db, user)
      if (base?.status !== 'active') throw new AuthError(403, 'No active membership for this organization.')
      const membership = requestedOrganization && requestedOrganization !== base.organizationId
        ? db.getMembershipByOrg(requestedOrganization, user.id) : base
      if (membership?.status !== 'active' || payload.token_use === 'worker' && requestedOrganization && requestedOrganization !== base.organizationId) {
        throw new AuthError(403, '无权访问该组织。')
      }
      return { user, membership }
    },
    async identity(userId, organizationId) {
      const user = db.getUserById(userId)
      if (!user || user.status !== 'active') throw new AuthError(403, '账号已停用')
      if (organizationId && db.getMembershipByOrg(organizationId, userId)?.status !== 'active') throw new AuthError(403, '无权访问该组织。')
      return identityDict(db, user, organizationId)
    },
    async listMembers(userId, organizationId) {
      if (db.getMembershipByOrg(organizationId, userId)?.status !== 'active') throw new AuthError(403, '无权访问该组织。')
      return db.listMembershipsByOrg(organizationId)
    },
    async updatePassword(userId, expectedHash, passwordHash) {
      const user = db.getUserById(userId)
      if (!user || user.status !== 'active' || user.passwordHash !== expectedHash) throw new AuthError(409, '账号凭据已变化，请重新登录。')
      db.updateUserPassword(userId, passwordHash)
    },
    async updateAvatar(userId, avatarDataUrl) {
      getDatabase().update(users).set({ avatarDataUrl }).where(eq(users.id, userId)).run()
    },
    async adoptLocalAccount(userId, email, passwordHash) {
      getDatabase().transaction(() => {
        if (email) db.updateUserEmail(userId, email)
        db.updateUserPassword(userId, passwordHash)
      })
    },
  }
}
