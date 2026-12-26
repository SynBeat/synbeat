import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { AuthError, type AuthMembershipRow, type AuthUserRow, type IdentityDict, type TokenPayload } from '../../auth/index.js'
import type { IdentityStore } from '../../auth/store.js'
import { assertPostgresRuntimeRole, postgresTransaction } from './client.js'
import { postgresTenantTables } from './tables.js'

const userColumns = `u.id,u.public_id AS "publicId",u.username,u.email,u.role,u.status,
  u.avatar_data_url AS "avatarDataUrl",u.created_at AS "createdAt",u.token_version AS "tokenVersion"`
const membershipColumns = `m.id,m.organization_id AS "organizationId",m.user_id,m.role,m.status,m.created_at AS "createdAt"`
type UserRow = Pick<AuthUserRow, 'id' | 'publicId' | 'username' | 'email' | 'role' | 'status' | 'avatarDataUrl' | 'tokenVersion' | 'passwordHash'> & { createdAt: Date }
type MembershipRow = Pick<AuthMembershipRow, 'id' | 'organizationId' | 'user_id' | 'role' | 'status'> & { createdAt: Date }
const userRecord = (row: UserRow): AuthUserRow => ({ ...row, createdAt: row.createdAt.toISOString() })
const memberRecord = (row: MembershipRow): AuthMembershipRow => ({ ...row, createdAt: row.createdAt.toISOString() })
const conflict = (error: unknown): never => {
  if ((error as { code?: string })?.code === '23505') throw new AuthError(409, '账号、邮箱或组织标识已存在。')
  throw error
}
const hashCode = (code: string) => createHash('sha256').update(code.trim()).digest('hex')
type RegistrationInput = { username: string; email: string; passwordHash: string }
type RegistrationAdmission = { invitationCode: string } | { firstAccount: true }
type InvitationInput = { code?: string; id?: string }
type Invitation = { id: string; organization_id: string; username: string | null; role: string; invited_by: number;
  status: string; expires_at: Date; expired: boolean }

/** Global account service: a dedicated credential, never the knowledge pool. */
export class PostgresIdentityStore implements IdentityStore {
  private constructor(private readonly pool: Pool) {}

  static async connect(pool: Pool): Promise<PostgresIdentityStore> {
    await assertPostgresRuntimeRole(pool)
    const result = await pool.query(`SELECT has_column_privilege(current_user,'public.users','password_hash','SELECT') AS credentials,
      EXISTS (SELECT 1 FROM unnest($1::text[]) AS t(name) WHERE has_any_column_privilege(current_user,'public.'||t.name,'SELECT')) AS tenant_data`,[postgresTenantTables])
    if (!result.rows[0].credentials || result.rows[0].tenant_data) throw new Error('Identity service requires its own restricted account role.')
    return new PostgresIdentityStore(pool)
  }

  async findByUsername(username: string): Promise<AuthUserRow | null> {
    const result = await this.pool.query<UserRow>(`SELECT ${userColumns},u.password_hash AS "passwordHash" FROM public.users u WHERE u.username=$1`, [username])
    return result.rows[0] ? userRecord(result.rows[0]) : null
  }
  async findByEmail(email: string): Promise<AuthUserRow | null> {
    const result = await this.pool.query<UserRow>(`SELECT ${userColumns},'' AS "passwordHash" FROM public.users u WHERE u.email=$1`, [email])
    return result.rows[0] ? userRecord(result.rows[0]) : null
  }

  async register(input: RegistrationInput): Promise<AuthUserRow> {
    return (await this.registerWithAdmission(input)).user
  }

  async registerWithAdmission(input: RegistrationInput, admission?: RegistrationAdmission) {
    if (!/^[a-z0-9_.-]{1,80}$/.test(input.username) || input.email.length > 254 || !input.passwordHash) throw new AuthError(422, '注册信息无效。')
    return postgresTransaction(this.pool, async client => {
      if (admission && 'firstAccount' in admission) {
        await client.query('SELECT pg_advisory_xact_lock(1937337954,2)')
        const existing = await client.query('SELECT 1 FROM public.users LIMIT 1')
        if (existing.rowCount) throw new AuthError(403, '初始化凭据已失效。')
      }
      const invitation = admission && 'invitationCode' in admission
        ? await this.lockInvitation(client, { code: admission.invitationCode }, input.username)
        : undefined
      const id = randomUUID()
      const inserted = await client.query<{ id: number }>(`INSERT INTO public.users(public_id,username,email,password_hash) VALUES ($1,$2,$3,$4) RETURNING id`,
        [id,input.username,input.email,input.passwordHash])
      const userId = inserted.rows[0].id, organizationId = `personal-${id}`
      await client.query("INSERT INTO public.organizations(id,slug,name) VALUES ($1,$1,'个人空间')", [organizationId])
      await client.query("INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES ($1,$2,$3,'member')", [randomUUID(),organizationId,userId])
      if (invitation) await this.consumeInvitation(client, invitation, userId)
      return { user: await this.activeUser(client,userId), organizationId: invitation?.organization_id }
    }).catch(conflict)
  }

  async resolveIdentity(payload: TokenPayload, requestedOrganization?: string) {
    if (typeof payload.uid !== 'string' || !payload.uid || typeof payload.sub !== 'string') throw new AuthError(401, 'Stable user identity is required.')
    const baseOrg = payload.org_id || `personal-${payload.uid}`
    // The account and its base membership come from one row on every request.
    // Token and account checks still precede any organization decision. Only
    // a different organization needs a second membership read.
    const result = await this.pool.query<UserRow & { memberId?:string;memberOrganizationId?:string;memberUserId?:number;memberRole?:string;memberStatus?:string;memberCreatedAt?:Date }>(`SELECT ${userColumns},u.password_hash AS "passwordHash",
      m.id AS "memberId",m.organization_id AS "memberOrganizationId",m.user_id AS "memberUserId",m.role AS "memberRole",m.status AS "memberStatus",m.created_at AS "memberCreatedAt"
      FROM public.users u LEFT JOIN public.memberships m ON m.user_id=u.id AND m.organization_id=$2 AND m.status='active' WHERE u.public_id=$1`, [payload.uid, baseOrg])
    const { memberId,memberOrganizationId,memberUserId,memberRole,memberStatus,memberCreatedAt,...account } = result.rows[0] ?? {} as UserRow & Record<string,undefined>
    const user = result.rows[0] && userRecord(account as UserRow)
    if (!user || user.username !== payload.sub || (payload.ver ?? 0) !== user.tokenVersion) throw new AuthError(401, '登录已失效，请重新登录。')
    if (user.status !== 'active') throw new AuthError(403, '账号已停用。')
    if (!memberId) throw new AuthError(403, '无权访问该组织。')
    const base = memberRecord({ id:memberId,organizationId:memberOrganizationId!,user_id:memberUserId!,role:memberRole!,status:memberStatus!,createdAt:memberCreatedAt! })
    if (payload.token_use === 'worker' && requestedOrganization && requestedOrganization !== baseOrg) throw new AuthError(403, 'Worker token cannot switch organizations.')
    if (!requestedOrganization || requestedOrganization === baseOrg) return { user, membership: base }
    const other = (await this.pool.query<MembershipRow>(`SELECT ${membershipColumns} FROM public.memberships m
      WHERE m.user_id=$1 AND m.organization_id=$2 AND m.status='active'`, [user.id,requestedOrganization])).rows[0]
    if (!other) throw new AuthError(403, '无权访问该组织。')
    return { user, membership: memberRecord(other) }
  }

  async identity(userId: number, organizationId?: string): Promise<IdentityDict> {
    return this.withAccount(userId, async (client,user) => {
      const member = organizationId
        ? await this.member(client,userId,organizationId)
        : await this.defaultMember(client,userId,`personal-${user.publicId}`)
      return { id: user.id, user_id: user.publicId, username: user.username, email: user.email || '', role: user.role,
        membership_role: member.role, organization_id: member.organizationId, membership_id: member.id,
        membership_status: member.status, status: user.status, avatar_data_url: user.avatarDataUrl || null }
    })
  }

  async updatePassword(userId: number, expectedHash: string, passwordHash: string): Promise<void> {
    const result = await this.pool.query(`UPDATE public.users SET password_hash=$3,token_version=token_version+1
      WHERE id=$1 AND password_hash=$2 AND status='active' RETURNING id`, [userId,expectedHash,passwordHash])
    if (!result.rowCount) throw new AuthError(409, '账号凭据已变化，请重新登录。')
  }
  async updateAvatar(userId: number, avatarDataUrl: string | null): Promise<void> {
    const result = await this.pool.query("UPDATE public.users SET avatar_data_url=$2 WHERE id=$1 AND status='active' RETURNING id", [userId,avatarDataUrl])
    if (!result.rowCount) throw new AuthError(403, '账号已停用。')
  }
  async adoptLocalAccount(): Promise<void> { throw new AuthError(409, 'PostgreSQL accounts require stable Hub identity; import legacy accounts offline.') }

  async listOrganizations(userId: number) {
    return this.withAccount(userId, async client => (await client.query(`SELECT o.id,o.slug,o.name,o.created_at,m.id AS membership_id,m.role
      FROM public.organizations o JOIN public.memberships m ON m.organization_id=o.id
      WHERE m.user_id=$1 AND m.status='active' AND o.id NOT LIKE 'personal-%' ORDER BY o.created_at,o.id`, [userId])).rows)
  }
  async organization(userId: number, organizationId: string) {
    return this.withAccount(userId, async (client,user) => {
      const member = await this.member(client,userId,organizationId)
      const result = await client.query('SELECT id,slug,name FROM public.organizations WHERE id=$1', [organizationId])
      return { ...result.rows[0], membership_id: member.id, role: user.role, membership_role: member.role }
    })
  }
  async createOrganization(userId: number, input: { name: string; slug?: string }) {
    const name = input.name.trim(), slug = (input.slug || randomUUID()).trim().toLowerCase()
    if (!name || name.length > 120 || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(slug) || slug.startsWith('personal-')) throw new AuthError(422, '组织名称或标识无效。')
    return this.withAccount(userId, async client => {
      const result = await client.query('INSERT INTO public.organizations(id,slug,name) VALUES ($1,$2,$3) RETURNING id,slug,name,created_at', [randomUUID(),slug,name])
      await client.query("INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES ($1,$2,$3,'owner')", [randomUUID(),result.rows[0].id,userId])
      return { ...result.rows[0], role: 'owner' }
    }).catch(conflict)
  }

  async listMembers(userId: number, organizationId: string, status?: string) {
    return this.readAccount(userId, async client => {
      await this.member(client,userId,organizationId)
      const result = await client.query<UserRow & { membership: MembershipRow }>(`SELECT ${userColumns},'' AS "passwordHash",
        json_build_object('id',m.id,'organizationId',m.organization_id,'user_id',m.user_id,'role',m.role,'status',m.status,'createdAt',m.created_at) AS membership
        FROM public.memberships m JOIN public.users u ON u.id=m.user_id WHERE m.organization_id=$1 AND ($2::text IS NULL OR m.status=$2) ORDER BY u.username`, [organizationId, status ?? null])
      return result.rows.map(({ membership, ...row }) => ({ user: { ...userRecord(row), email: row.id === userId ? row.email : null },
        membership: { ...membership, createdAt: new Date(membership.createdAt).toISOString() } }))
    })
  }

  async changeMemberRole(userId: number, organizationId: string, targetPublicId: string, role: string) {
    if (!['member','admin','owner'].includes(role)) throw new AuthError(422, '无效的组织角色。')
    return this.withOrganization(userId,organizationId, async (client,caller) => {
      this.manager(caller)
      const target = await this.targetMember(client,organizationId,targetPublicId)
      if (caller.role !== 'owner' && (target.role !== 'member' || role !== 'member')) throw new AuthError(403, '只有所有者可以管理管理员和所有者。')
      if (target.role === 'owner' && role !== 'owner') await this.otherOwner(client,organizationId,target.user_id)
      await client.query('UPDATE public.memberships SET role=$2 WHERE id=$1', [target.id,role])
      const user = (await client.query('SELECT id,username,email,role FROM public.users WHERE id=$1', [target.user_id])).rows[0]
      return { user_id: targetPublicId, membership_id: target.id, username: user.username, email: user.id === userId ? user.email : null,
        role: user.role, membership_role: role, status: target.status }
    })
  }
  async removeMember(userId: number, organizationId: string, targetPublicId: string): Promise<void> {
    return this.withOrganization(userId,organizationId, async (client,caller) => {
      this.manager(caller)
      const target = await this.targetMember(client,organizationId,targetPublicId)
      if (target.user_id === userId || target.role === 'owner' || caller.role !== 'owner' && target.role !== 'member') throw new AuthError(403, '请由所有者调整成员角色后再移除。')
      await client.query("UPDATE public.memberships SET status='removed' WHERE id=$1", [target.id])
    })
  }
  async leave(userId: number, organizationId: string): Promise<void> {
    return this.withOrganization(userId,organizationId, async (client,caller) => {
      if (caller.role === 'owner') await this.otherOwner(client,organizationId,userId)
      await client.query("UPDATE public.memberships SET status='removed' WHERE id=$1", [caller.id])
    })
  }

  async createInvitation(userId: number, organizationId: string, input: { username?: string; role?: string }) {
    const username = (input.username || '').trim().toLowerCase(), role = input.role || 'member'
    if (username && !/^[a-z0-9_.-]{1,80}$/.test(username) || !['member','admin'].includes(role)) throw new AuthError(422, '邀请信息无效。')
    return this.withOrganization(userId,organizationId, async (client,caller) => {
      this.manager(caller)
      if (!username && role !== 'member' || role === 'admin' && caller.role !== 'owner') throw new AuthError(403, '只有所有者可定向邀请管理员。')
      const existing = await client.query(`SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
        WHERE m.organization_id=$1 AND u.username=$2 AND m.status='active'`, [organizationId,username])
      if (existing.rowCount) throw new AuthError(409, '此账号已经是组织成员。')
      const code = randomBytes(24).toString('base64url')
      const result = await client.query(`INSERT INTO public.organization_invitations(id,organization_id,token_hash,username,role,invited_by,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,now()+interval '7 days') RETURNING id,organization_id,username,role,status,expires_at`,
      [randomUUID(),organizationId,hashCode(code),username || null,role,userId])
      return { ...result.rows[0], code }
    })
  }
  async previewInvitation(userId: number, input: InvitationInput) {
    return this.withAccount(userId, async (client,user) => {
      const row = await this.invitation(client,input,user.username)
      const org = await client.query('SELECT name FROM public.organizations WHERE id=$1', [row.organization_id])
      const inviter = await client.query('SELECT username FROM public.users WHERE id=$1', [row.invited_by])
      return { id: row.id, organization_id: row.organization_id, organization_name: org.rows[0].name,
        invited_by: inviter.rows[0].username, role: row.role, expires_at: row.expires_at }
    })
  }
  async acceptInvitation(userId: number, input: InvitationInput) {
    return this.withAccount(userId, async (client,user) => {
      const row = await this.lockInvitation(client,input,user.username)
      await this.consumeInvitation(client,row,userId)
      return { organization_id: row.organization_id }
    })
  }
  async revokeInvitation(userId: number, organizationId: string, id: string) {
    return this.withOrganization(userId,organizationId, async (client,caller) => {
      this.manager(caller)
      await client.query("UPDATE public.organization_invitations SET status='revoked' WHERE id=$1 AND organization_id=$2 AND status='pending'", [id,organizationId])
    })
  }
  async listInvitations(userId: number, organizationId?: string) {
    return this.withAccount(userId, async (client,user) => {
      if (organizationId) this.manager(await this.member(client,userId,organizationId))
      return (await client.query(`SELECT i.id,i.organization_id,o.name AS organization_name,i.username,i.role,
        CASE WHEN i.status='pending' AND i.expires_at<=now() THEN 'expired' ELSE i.status END AS status,i.expires_at
        FROM public.organization_invitations i JOIN public.organizations o ON o.id=i.organization_id
        WHERE ${organizationId ? 'i.organization_id=$1' : "i.username=$1 AND i.status='pending' AND i.expires_at>now()"}
        ORDER BY i.created_at DESC,i.id LIMIT 200`, [organizationId || user.username])).rows
    })
  }
  async declineInvitation(userId: number, id: string) {
    return this.withAccount(userId, async (client,user) => {
      const first = await this.invitation(client,{ id },user.username)
      await client.query('SELECT id FROM public.organizations WHERE id=$1 FOR UPDATE', [first.organization_id])
      const row = await this.invitation(client,{ id },user.username)
      await client.query("UPDATE public.organization_invitations SET status='declined' WHERE id=$1", [row.id])
    })
  }

  private async activeUser(client: PoolClient, userId: number, lock = true): Promise<AuthUserRow> {
    const result = await client.query<UserRow>(`SELECT ${userColumns},u.password_hash AS "passwordHash" FROM public.users u WHERE u.id=$1 ${lock ? 'FOR SHARE' : ''}`, [userId])
    if (!result.rows[0] || result.rows[0].status !== 'active') throw new AuthError(403, '账号已停用。')
    return userRecord(result.rows[0])
  }
  private withAccount<T>(userId: number, work: (client: PoolClient, user: AuthUserRow) => Promise<T>): Promise<T> {
    return postgresTransaction(this.pool, async client => work(client,await this.activeUser(client,userId)))
  }
  /** A read takes no row lock on the account: the request already proved it active, and a shared lock here only held up writes to it. */
  private readAccount<T>(userId: number, work: (client: PoolClient, user: AuthUserRow) => Promise<T>): Promise<T> {
    return postgresTransaction(this.pool, async client => work(client,await this.activeUser(client,userId,false)))
  }
  private async defaultMember(client: PoolClient, userId: number, personalOrganization: string): Promise<AuthMembershipRow> {
    const result = await client.query<MembershipRow>(`SELECT ${membershipColumns} FROM public.memberships m
      JOIN public.users u ON u.id=m.user_id
      WHERE m.user_id=$1 AND m.status='active' AND (m.organization_id=u.default_organization_id OR m.organization_id=$2)
      ORDER BY (m.organization_id=u.default_organization_id) DESC NULLS LAST LIMIT 1`, [userId,personalOrganization])
    if (!result.rows[0]) throw new AuthError(403, '无权访问该组织。')
    return memberRecord(result.rows[0])
  }
  private async member(client: PoolClient, userId: number, organizationId: string): Promise<AuthMembershipRow> {
    const result = await client.query<MembershipRow>(`SELECT ${membershipColumns} FROM public.memberships m
      WHERE m.user_id=$1 AND m.organization_id=$2 AND m.status='active'`, [userId,organizationId])
    if (!result.rows[0]) throw new AuthError(403, '无权访问该组织。')
    return memberRecord(result.rows[0])
  }
  private withOrganization<T>(userId: number, organizationId: string, work: (client: PoolClient, member: AuthMembershipRow) => Promise<T>) {
    if (organizationId.startsWith('personal-')) throw new AuthError(403, '个人空间不能管理组织成员。')
    return this.withAccount(userId, async client => {
      await client.query('SELECT id FROM public.organizations WHERE id=$1 FOR UPDATE', [organizationId])
      return work(client,await this.member(client,userId,organizationId))
    })
  }
  private manager(member: AuthMembershipRow) {
    if (!['owner','admin'].includes(member.role)) throw new AuthError(403, '只有本组织的所有者或管理员可执行此操作。')
  }
  private async targetMember(client: PoolClient, organizationId: string, publicId: string) {
    const result = await client.query<MembershipRow>(`SELECT ${membershipColumns} FROM public.memberships m JOIN public.users u ON u.id=m.user_id
      WHERE m.organization_id=$1 AND u.public_id=$2 AND m.status='active'`, [organizationId,publicId])
    if (!result.rows[0]) throw new AuthError(404, 'Member not found.')
    return memberRecord(result.rows[0])
  }
  private async otherOwner(client: PoolClient, organizationId: string, userId: number) {
    const result = await client.query(`SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
      WHERE m.organization_id=$1 AND m.user_id<>$2 AND m.role='owner' AND m.status='active' AND u.status='active' LIMIT 1`, [organizationId,userId])
    if (!result.rowCount) throw new AuthError(409, '请先指定另一位所有者。')
  }
  private async lockInvitation(client: PoolClient, input: InvitationInput, username: string) {
    const initial = await this.invitation(client,input,username,false)
    await client.query('SELECT id FROM public.organizations WHERE id=$1 FOR UPDATE', [initial.organization_id])
    // Recheck after taking the lock shared by invite revocation and role changes.
    return this.invitation(client,input,username)
  }

  private async consumeInvitation(client: PoolClient, row: Invitation, userId: number) {
    await client.query(`INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES ($1,$2,$3,$4)
      ON CONFLICT (organization_id,user_id) DO UPDATE SET role=EXCLUDED.role,status='active' WHERE memberships.status<>'active'`,
    [randomUUID(),row.organization_id,userId,row.role])
    await client.query("UPDATE public.organization_invitations SET status='accepted',accepted_by=$2 WHERE id=$1", [row.id,userId])
  }

  private async invitation(client: PoolClient, input: InvitationInput, username: string, checkAuthority = true): Promise<Invitation> {
    if ((!input.code && !input.id) || (input.code?.length ?? 0) > 128 || (input.id?.length ?? 0) > 128) throw new AuthError(422, '邀请格式无效。')
    const result = await client.query<Invitation>(`SELECT *,expires_at<=clock_timestamp() AS expired FROM public.organization_invitations
      WHERE ${input.code ? 'token_hash' : 'id'}=$1`, [input.code ? hashCode(input.code) : input.id])
    const row = result.rows[0]
    if (!row || !input.code && row.username !== username || row.username && row.username !== username) throw new AuthError(404, '邀请不存在，或不属于当前账号。')
    if (row.status !== 'pending' || row.expired) throw new AuthError(409, '邀请已处理或已过期。')
    if (!checkAuthority) return row
    const authority = await client.query(`SELECT m.role FROM public.memberships m JOIN public.users u ON u.id=m.user_id
      WHERE m.organization_id=$1 AND m.user_id=$2 AND m.status='active' AND u.status='active' FOR SHARE OF u`, [row.organization_id,row.invited_by])
    if (!['owner','admin'].includes(authority.rows[0]?.role) || row.role === 'admin' && authority.rows[0]?.role !== 'owner') throw new AuthError(409, '邀请人的管理权限已失效。')
    return row
  }
}
