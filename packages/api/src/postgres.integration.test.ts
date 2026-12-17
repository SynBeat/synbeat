import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createAccessToken, getDatabase } from '@synbeat/core'
import { createPostgresPool, migratePostgres, grantPostgresKnowledgeRole, grantPostgresIdentityRole, PostgresDatabase, PostgresIdentityStore } from '@synbeat/core/postgres'
import { createPostgresIdentityApp } from './postgresApp.js'
import { LocalBlobBackend, type BlobBackend } from './storage/blobStore.js'

const adminUrl = process.env.SYNBEAT_PG_TEST_ADMIN_URL
if (!adminUrl || !['127.0.0.1','localhost','[::1]'].includes(new URL(adminUrl).hostname)) throw new Error('Run pnpm test:postgres with an isolated local PostgreSQL server.')
const suffix = randomBytes(8).toString('hex'), databaseName = `synbeat_http_${suffix}`
const accountRole = `${databaseName}_account`, dataRole = `${databaseName}_data`, password = randomBytes(24).toString('hex')
let control: ReturnType<typeof createPostgresPool>, owner: typeof control, accounts: typeof control, data: typeof control
let identity: PostgresIdentityStore, server: ReturnType<typeof serve>, origin: string
let databaseCreated = false
const rolesCreated: string[] = []
const previousBlobDir = process.env.HUB_STORAGE_DIR
let beforePut: (() => Promise<void>) | undefined, afterPut: (() => Promise<void>) | undefined, afterGet: (() => Promise<void>) | undefined
const localBlobs = new LocalBlobBackend()
const blobs: BlobBackend = {
  name: 'local',
  async put(...args) {
    const hook = beforePut; beforePut = undefined; await hook?.()
    const blob = await localBlobs.put(...args), after = afterPut; afterPut = undefined; await after?.()
    return blob
  },
  async get(ref) { const bytes = await localBlobs.get(ref); const hook = afterGet; afterGet = undefined; await hook?.(); return bytes },
}
beforeAll(async () => {
  control = createPostgresPool(adminUrl!,{ max: 2 })
  await control.query(`CREATE DATABASE "${databaseName}"`); databaseCreated = true
  for (const role of [accountRole,dataRole]) {
    await control.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`)
    rolesCreated.push(role)
  }
  const url = new URL(adminUrl!); url.pathname = '/' + databaseName
  owner = createPostgresPool(url.toString(),{ max: 4 })
  await migratePostgres(owner)
  await grantPostgresIdentityRole(owner,accountRole); await grantPostgresKnowledgeRole(owner,dataRole)
  url.username = accountRole; url.password = password; accounts = createPostgresPool(url.toString(),{ max: 4 })
  url.username = dataRole; data = createPostgresPool(url.toString(),{ max: 4 })
  identity = await PostgresIdentityStore.connect(accounts)
  const database = await PostgresDatabase.connect(data)
  const parent = join(process.cwd(),'test-results','postgres'); await mkdir(parent,{ recursive: true })
  process.env.HUB_STORAGE_DIR = await mkdtemp(join(parent,'http-blobs-'))
  const app = createPostgresIdentityApp(identity,database,blobs)
  await new Promise<void>(resolve => {
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, info => { origin = `http://127.0.0.1:${info.port}`; resolve() })
  })
},60_000)
afterAll(async () => {
  if (server) await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()))
  if (previousBlobDir === undefined) delete process.env.HUB_STORAGE_DIR; else process.env.HUB_STORAGE_DIR = previousBlobDir
  try {
    await accounts?.end(); await data?.end(); await owner?.end()
    if (databaseCreated) await control.query(`DROP DATABASE "${databaseName}"`)
    for (const role of rolesCreated) await control.query(`DROP ROLE "${role}"`)
  } finally { await control?.end() }
},30_000)

type Account = { id: number; user_id: string; username: string; access_token: string; organization_id: string }
let sequence = 0
const auth = '/api/hub/auth', orgs = '/api/hub/organizations', kbPath = '/api/knowledge'
const request = (path: string, token = '', body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(origin+path, {
  method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
async function register(): Promise<Account> {
  const response = await request(auth+'/register','',{ username: `pg_person_${++sequence}`, password: 'testing-secret', role: 'admin' })
  expect(response.status).toBe(201)
  const account = await response.json()
  expect(account.role).toBe('user')
  return account
}
async function organization(account: Account) {
  const response = await request(orgs,account.access_token,{ name: 'Team '+(++sequence) })
  expect(response.status).toBe(201)
  const org = await response.json()
  const switched = await request(`${orgs}/${org.id}/switch`,account.access_token,{})
  expect(switched.status).toBe(200)
  return { id: org.id as string, token: (await switched.json()).access_token as string }
}
async function joinOrg(ownerToken: string, orgId: string, account: Account, role = 'member') {
  const invitation = await request(`${orgs}/${orgId}/members`,ownerToken,{ username: account.username, role })
  expect(invitation.status).toBe(201)
  const { code } = await invitation.json()
  expect((await request(orgs+'/invitations/accept',account.access_token,{ code })).status).toBe(200)
  const switched = await request(`${orgs}/${orgId}/switch`,account.access_token,{})
  expect(switched.status).toBe(200)
  return (await switched.json()).access_token as string
}
async function createKb(token: string) {
  const response = await request(kbPath,token,{ name: '资料库' })
  expect(response.status).toBe(201)
  return await response.json() as { id: string }
}
function upload(token: string, id: string, text = 'document bytes', name = '同名方案.txt') {
  const form = new FormData(); form.set('file',new File([text],name,{ type: 'text/plain' }))
  return fetch(`${origin}${kbPath}/${id}/documents`,{ method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form })
}

describe('PostgreSQL invitation registration', () => {
  it('bootstraps exactly one first account and consumes an organization invite atomically', async () => {
    const setupCode = randomBytes(32).toString('base64url')
    const app = createPostgresIdentityApp(identity, await PostgresDatabase.connect(data), blobs,
      undefined, undefined, undefined, undefined, {
        SYNBEAT_REGISTRATION_MODE: 'invite-only',
        SYNBEAT_REGISTRATION_SETUP_CODE: setupCode,
      })
    const signup = (username: string, code?: string) => app.request(auth + '/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'testing-secret', registration_code: code }),
    })
    expect(await (await app.request(auth + '/registration')).json()).toEqual({ mode: 'invite-only' })
    expect((await signup('missing_invitation')).status).toBe(403)
    const bootstraps = await Promise.all(['setup_alice', 'setup_bob'].map(name => signup(name, setupCode)))
    expect(bootstraps.map(response => response.status).sort()).toEqual([201, 403])
    const first = await bootstraps.find(response => response.ok)!.json() as Account
    const org = await organization(first)

    const invalid = await (await request(`${orgs}/${org.id}/members`, org.token, { username: 'named_recipient' })).json()
    expect((await signup('wrong_recipient', invalid.code)).status).toBe(404)
    expect(await identity.findByUsername('wrong_recipient')).toBeNull()
    await request(`${orgs}/${org.id}/invitations/${invalid.id}`, org.token, undefined, 'DELETE')
    expect((await signup('named_recipient', invalid.code)).status).toBe(409)

    const invitation = await (await request(`${orgs}/${org.id}/members`, org.token, {})).json()
    const registrations = await Promise.all(['invite_alice', 'invite_bob'].map(name => signup(name, invitation.code)))
    expect(registrations.map(response => response.status).sort()).toEqual([201, 409])
    const joined = await registrations.find(response => response.ok)!.json() as Account
    expect(joined.organization_id).toBe(org.id)
    expect(await identity.findByUsername(joined.username === 'invite_alice' ? 'invite_bob' : 'invite_alice')).toBeNull()
    const login = await app.request(auth + '/login', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: joined.username, password: 'testing-secret' }),
    })
    expect(login.status).toBe(200)
  }, 30_000)
})

describe('PostgreSQL accounts, organizations and knowledge over real HTTP', () => {
  it('uses no initialized SQLite database and keeps credential and tenant roles separate', async () => {
    expect(() => getDatabase()).toThrow()
    await expect(PostgresIdentityStore.connect(owner)).rejects.toThrow('non-owner')
    await expect(PostgresIdentityStore.connect(data)).rejects.toThrow('account role')
    await expect(PostgresDatabase.connect(accounts)).rejects.toThrow('credentials')
    await expect(data.query('SELECT password_hash FROM public.users')).rejects.toMatchObject({ code: '42501' })
    await expect(accounts.query('SELECT * FROM public.knowledge_bases')).rejects.toMatchObject({ code: '42501' })
    await expect(accounts.query("UPDATE public.users SET role='admin'")).rejects.toMatchObject({ code: '42501' })
  })
  it('atomically registers one account and personal membership under simultaneous signup', async () => {
    const username = 'same_signup'
    const responses = await Promise.all(Array.from({ length: 6 },() => request(auth+'/register','',{ username,password:'testing-secret',role:'admin' })))
    expect(responses.filter(row => row.status===201)).toHaveLength(1)
    expect(responses.every(row => [201,400,409].includes(row.status))).toBe(true)
    const rows = await owner.query(`SELECT u.role,count(m.id)::int AS members FROM public.users u LEFT JOIN public.memberships m ON m.user_id=u.id
      WHERE u.username=$1 GROUP BY u.id`, [username])
    expect(rows.rows).toEqual([{ role:'user', members:1 }])
  })
  it('rejects invalid login bodies, worker tokens and legacy provisioning tokens', async () => {
    const user = await register()
    expect((await request(auth+'/login','',{ username: {},password:'x' })).status).toBe(422)
    expect((await request(auth+'/login','',{ username:user.username,password:'incorrect' })).status).toBe(401)
    expect((await request(auth+'/login','',{ username:user.username,password:'testing-secret' })).status).toBe(200)
    const legacy = await createAccessToken({ sub:'never_provisioned' })
    expect((await request(auth+'/me',legacy)).status).toBe(401)
    expect(await identity.findByUsername('never_provisioned')).toBeNull()
    const worker = await createAccessToken({ sub:user.username,uid:user.user_id,org_id:user.organization_id,token_use:'worker' })
    expect((await request(kbPath,worker)).status).toBe(403)
    expect((await request(kbPath+'?organization_context=unrelated',user.access_token)).status).toBe(403)
  })
  it('requires recipient acceptance, hides account secrets, and limits admin powers to their organization', async () => {
    const a = await register(), b = await register(), outsider = await register(), org = await organization(a)
    const adminToken = await joinOrg(org.token,org.id,b,'admin')
    expect((await request(`${orgs}/${org.id}/switch`,outsider.access_token,{})).status).toBe(403)
    const roster = await (await request(orgs+'/current/members',adminToken)).json()
    expect(roster.items).toHaveLength(2)
    expect(roster.items.find((row: any) => row.user_id===a.user_id)).not.toHaveProperty('email')
    expect(JSON.stringify(roster)).not.toMatch(/password|token_version|token_hash/)
    expect((await request(orgs+'/current/members/'+a.user_id,adminToken,{ role:'member' },'PATCH')).status).toBe(403)
    expect((await request(orgs+'/current/members/'+a.user_id+'/reset-password',adminToken,{})).status).toBe(403)
    expect((await request(`${orgs}/${org.id}/members`,adminToken,{ username:outsider.username,role:'admin' })).status).toBe(403)
    expect((await request(`${orgs}/${a.organization_id}/members`,a.access_token,{ username:b.username })).status).toBe(403)
  })
  it('consumes a generic invitation once and refuses use by ID or after expiry/revocation', async () => {
    const a = await register(), b = await register(), c = await register(), org = await organization(a)
    const invite = await (await request(`${orgs}/${org.id}/members`,org.token,{})).json()
    expect((await request(orgs+'/invitations/accept',b.access_token,{ id:invite.id })).status).toBe(404)
    const results = await Promise.all([b,c].map(user => request(orgs+'/invitations/accept',user.access_token,{ code:invite.code })))
    expect(results.map(row => row.status).sort()).toEqual([200,409])
    const expired = await (await request(`${orgs}/${org.id}/members`,org.token,{})).json()
    await owner.query("UPDATE public.organization_invitations SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.id])
    expect((await request(orgs+'/invitations/accept',b.access_token,{ code:expired.code })).status).toBe(409)
    const revoked = await (await request(`${orgs}/${org.id}/members`,org.token,{})).json()
    expect((await request(`${orgs}/${org.id}/invitations/${revoked.id}`,org.token,undefined,'DELETE')).status).toBe(200)
    expect((await request(orgs+'/invitations/preview',b.access_token,{ code:revoked.code })).status).toBe(409)
  })
  it('rechecks inviter authority and never lets a stale invitation downgrade an active owner', async () => {
    const a = await register(), b = await register(), c = await register(), org = await organization(a)
    const bToken = await joinOrg(org.token,org.id,b,'admin')
    const invite = await (await request(`${orgs}/${org.id}/members`,bToken,{ username:c.username })).json()
    expect((await request(`${orgs}/current/members/${b.user_id}`,org.token,{ role:'member' },'PATCH')).status).toBe(200)
    expect((await request(orgs+'/invitations/accept',c.access_token,{ code:invite.code })).status).toBe(409)
    const old = await (await request(`${orgs}/${org.id}/members`,org.token,{ username:c.username })).json()
    await joinOrg(org.token,org.id,c)
    expect((await request(`${orgs}/current/members/${c.user_id}`,org.token,{ role:'owner' },'PATCH')).status).toBe(200)
    expect((await request(orgs+'/invitations/accept',c.access_token,{ code:old.code })).status).toBe(200)
    expect((await identity.identity(c.id,org.id)).membership_role).toBe('owner')
  })
  it('serializes concurrent owner demotions so an organization always retains an active owner', async () => {
    const a = await register(), b = await register(), org = await organization(a), bToken = await joinOrg(org.token,org.id,b)
    expect((await request(`${orgs}/current/members/${b.user_id}`,org.token,{ role:'owner' },'PATCH')).status).toBe(200)
    const results = await Promise.all([[a,org.token],[b,bToken]].map(([user,token]) => request(`${orgs}/current/members/${(user as Account).user_id}`,token as string,{ role:'member' },'PATCH')))
    expect(results.map(row => row.status).sort()).toEqual([200,409])
    const owners = await owner.query("SELECT user_id FROM public.memberships WHERE organization_id=$1 AND role='owner' AND status='active'", [org.id])
    expect(owners.rows).toHaveLength(1)
    const lastToken = owners.rows[0].user_id===a.id ? org.token : bToken
    expect((await request(`${orgs}/${org.id}/leave`,lastToken,{})).status).toBe(409)
  })
  it('uploads real bytes without exposing host paths and isolates both organization and private owner', async () => {
    const a = await register(), b = await register(), org = await organization(a), bToken = await joinOrg(org.token,org.id,b,'admin'), kb = await createKb(org.token)
    const firstResponse = await upload(org.token,kb.id,'first'), secondResponse = await upload(org.token,kb.id,'second')
    expect(firstResponse.status).toBe(201); expect(secondResponse.status).toBe(201)
    const first = await firstResponse.json(), second = await secondResponse.json()
    expect(first.id).not.toBe(second.id); expect(first.status).toBe('pending')
    expect(first).not.toHaveProperty('file_path'); expect(first).not.toHaveProperty('blob_ref')
    const path = `${kbPath}/${kb.id}/documents/${first.id}/download`
    const bytes = await request(path,org.token)
    expect(bytes.status).toBe(200); expect(await bytes.text()).toBe('first')
    expect(bytes.headers.get('content-disposition')).toContain("filename*=UTF-8''")
    expect(bytes.headers.get('x-content-type-options')).toBe('nosniff')
    expect((await request(path,bToken)).status).toBe(404)
    expect((await request(path,a.access_token)).status).toBe(404)
    expect((await request(path+`?organization_context=${org.id}`,a.access_token)).status).toBe(200)
    expect((await request(`${kbPath}/${kb.id}`,bToken,undefined,'DELETE')).status).toBe(404)
    const forged = await (await request(kbPath,bToken,{ name:'Own data',user_id:a.id,organization_id:a.organization_id })).json()
    expect(forged.user_id).toBe(b.id); expect(forged.organization_id).toBe(org.id)
    const privateB = await createKb(bToken)
    expect((await request(`${orgs}/current/members/${b.user_id}`,org.token,undefined,'DELETE')).status).toBe(200)
    expect((await request(`${kbPath}/${privateB.id}/documents`,bToken)).status).toBe(403)
    expect((await request(auth+'/me',b.access_token)).status).toBe(200)
  })
  it('retains concurrent same-name uploads and keeps shared bytes after one document is removed', async () => {
    const user = await register(), kb = await createKb(user.access_token)
    const responses = await Promise.all(Array.from({ length:12 },() => upload(user.access_token,kb.id)))
    expect(responses.every(response => response.status===201)).toBe(true)
    const docs = await Promise.all(responses.map(response => response.json()))
    expect(new Set(docs.map(doc => doc.id)).size).toBe(12)
    const list = await (await request(kbPath,user.access_token)).json()
    expect(list.items.find((row: any) => row.id===kb.id).document_count).toBe(12)
    expect((await request(`${kbPath}/${kb.id}/documents/${docs[0].id}`,user.access_token,undefined,'DELETE')).status).toBe(200)
    expect(await (await request(`${kbPath}/${kb.id}/documents/${docs[1].id}/download`,user.access_token)).text()).toBe('document bytes')
    const race = await createKb(user.access_token)
    const [add,remove] = await Promise.all([upload(user.access_token,race.id),request(`${kbPath}/${race.id}`,user.access_token,undefined,'DELETE')])
    expect([201,404]).toContain(add.status); expect(remove.status).toBe(200)
    expect((await owner.query('SELECT 1 FROM public.knowledge_documents WHERE kb_id=$1', [race.id])).rowCount).toBe(0)
  })
  it('does not publish metadata after a blob failure and rechecks revocation after a slow download', async () => {
    const a = await register(), b = await register(), org = await organization(a), bToken = await joinOrg(org.token,org.id,b), kb = await createKb(bToken)
    beforePut = async () => { throw new Error('injected blob failure') }
    expect((await upload(bToken,kb.id)).status).toBe(500)
    expect((await (await request(`${kbPath}/${kb.id}/documents`,bToken)).json()).items).toEqual([])
    const doc = await (await upload(bToken,kb.id)).json()
    afterGet = async () => { await identity.removeMember(a.id,org.id,b.user_id) }
    expect((await request(`${kbPath}/${kb.id}/documents/${doc.id}/download`,bToken)).status).toBe(403)
  })
  it('validates file inputs and pagination before creating metadata', async () => {
    const user = await register(), kb = await createKb(user.access_token)
    expect((await request(kbPath+'?limit=-1',user.access_token)).status).toBe(422)
    const form = new FormData(); form.set('file','not a file')
    expect((await fetch(`${origin}${kbPath}/${kb.id}/documents`,{ method:'POST',headers:{ Authorization:`Bearer ${user.access_token}` },body:form })).status).toBe(422)
    const oversized = new FormData(); oversized.set('file',new File([new Uint8Array(20*1024*1024+1)],'large.bin'))
    expect((await fetch(`${origin}${kbPath}/${kb.id}/documents`,{ method:'POST',headers:{ Authorization:`Bearer ${user.access_token}` },body:oversized })).status).toBe(413)
    expect((await (await request(`${kbPath}/${kb.id}/documents`,user.access_token)).json()).items).toEqual([])
  })
  it('refuses metadata publication when membership is revoked during blob upload', async () => {
    const a = await register(), b = await register(), org = await organization(a), token = await joinOrg(org.token,org.id,b), kb = await createKb(token)
    afterPut = async () => { await identity.removeMember(a.id,org.id,b.user_id) }
    expect((await upload(token,kb.id)).status).toBe(403)
    expect((await owner.query('SELECT 1 FROM public.knowledge_documents WHERE kb_id=$1',[kb.id])).rowCount).toBe(0)
  })
  it('stores an avatar in PostgreSQL and preserves the existing validation status codes', async () => {
    const user = await register(), avatar = 'data:image/png;base64,iVBORw0KGgo='
    const response = await request(auth+'/me/avatar',user.access_token,{ avatar_data_url:avatar },'PATCH')
    expect(response.status).toBe(200)
    expect((await response.json()).avatar_data_url).toBe(avatar)
    expect((await (await request(auth+'/me',user.access_token)).json()).avatar_data_url).toBe(avatar)
    expect((await request(auth+'/me/avatar',user.access_token,{ avatar_data_url:'data:image/svg+xml;base64,PHN2Zz4=' },'PATCH')).status).toBe(422)
  })
  it('invalidates old tokens after password change and rejects suspended accounts', async () => {
    const user = await register()
    const response = await request(auth+'/change-password',user.access_token,{ old_password:'testing-secret',new_password:'replacement-secret' })
    expect(response.status).toBe(200)
    expect((await request(auth+'/me',user.access_token)).status).toBe(401)
    expect((await request(auth+'/login','',{ username:user.username,password:'testing-secret' })).status).toBe(401)
    const login = await request(auth+'/login','',{ username:user.username,password:'replacement-secret' })
    expect(login.status).toBe(200)
    const token = (await login.json()).access_token
    await owner.query("UPDATE public.users SET status='suspended' WHERE id=$1", [user.id])
    expect((await request(auth+'/me',token)).status).toBe(403)
    expect((await request(auth+'/login','',{ username:user.username,password:'replacement-secret' })).status).toBe(403)
  })
})
