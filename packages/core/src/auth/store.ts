import type { AuthMembershipRow, AuthUserRow, IdentityDict, TokenPayload } from './index.js'

/** Async account boundary, independent of the synchronous task-engine adapter. */
export interface IdentityStore {
  findByUsername(username: string): Promise<AuthUserRow | null>
  findByEmail(email: string): Promise<AuthUserRow | null>
  register(input: { username: string; email: string; passwordHash: string }): Promise<AuthUserRow>
  resolveIdentity(payload: TokenPayload, requestedOrganization?: string): Promise<{ user: AuthUserRow; membership: AuthMembershipRow }>
  identity(userId: number, organizationId?: string): Promise<IdentityDict>
  listMembers(userId: number, organizationId: string): Promise<Array<{ user: AuthUserRow; membership: AuthMembershipRow }>>
  updatePassword(userId: number, expectedHash: string, passwordHash: string): Promise<void>
  updateAvatar(userId: number, avatarDataUrl: string | null): Promise<void>
  adoptLocalAccount(userId: number, email: string, passwordHash: string): Promise<void>
}
