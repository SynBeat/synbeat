import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { createPostgresPool, PostgresDatabase, TenantAccessError } from './client.js'
import { grantPostgresKnowledgeRole, migratePostgres, postgresMigrations, assertPostgresSchemaCurrent } from './migrations.js'
import { KnowledgeNotFoundError, PostgresKnowledgeStore } from './knowledge.js'

// Deliberately fail when invoked without a database: no mock/skip can turn
// this suite green. The normal unit suite excludes this integration file.
const adminUrl = process.env.SYNBEAT_PG_TEST_ADMIN_URL
if (!adminUrl) throw new Error('Run pnpm test:postgres (isolated local PostgreSQL), or set SYNBEAT_PG_TEST_ADMIN_URL for a local test server.')
if (!['127.0.0.1','localhost','[::1]'].includes(new URL(adminUrl).hostname)) throw new Error('PostgreSQL acceptance only connects to a local test server.')

const suffix = randomBytes(8).toString('hex')
const databaseName = `synbeat_test_${suffix}`, role = `synbeat_test_${suffix}`, password = randomBytes(24).toString('hex')
let control: Pool, owner: Pool, runtime: Pool, database: PostgresDatabase, runtimeUrl: string
let databaseCreated = false, roleCreated = false
const alice = { organizationId: 'org-a', userId: 1 }
const bob = { organizationId: 'org-a', userId: 2 }
const otherOrg = { organizationId: 'org-b', userId: 1 }
const store = (scope = alice) => new PostgresKnowledgeStore(database,scope)
const blobRef = 'knowledge/' + 'a'.repeat(64) + '.txt'

beforeAll(async () => {
  control = createPostgresPool(adminUrl!,{max:2})
  await control.query(`CREATE DATABASE "${databaseName}"`); databaseCreated = true
  await control.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`); roleCreated = true
  const target = new URL(adminUrl!); target.pathname = '/' + databaseName
  owner = createPostgresPool(target.toString(),{max:4})
  // Existing unrelated tables cannot be silently adopted or overwritten.
  await owner.query('CREATE TABLE public.users (unmanaged TEXT)')
  await expect(migratePostgres(owner)).rejects.toThrow('unmanaged')
  await owner.query('DROP TABLE public.users')
  const results = await Promise.all([migratePostgres(owner),migratePostgres(owner)])
  expect(results.flat()).toEqual(postgresMigrations.map(m => m.version))
  await assertPostgresSchemaCurrent(owner)
  const schemaUsage = async () => (await owner.query(
    "SELECT has_schema_privilege($1, 'public', 'USAGE') AS allowed", [role]
  )).rows[0].allowed
  expect(await schemaUsage()).toBe(false)
  await grantPostgresKnowledgeRole(owner,role)
  expect(await schemaUsage()).toBe(true)
  await owner.query(`INSERT INTO public.users(id,public_id,username,password_hash) VALUES
    (1,'alice','alice','test-only'),(2,'bob','bob','test-only'),(3,'charlie','charlie','test-only');
    INSERT INTO public.organizations(id,slug,name) VALUES ('org-a','a','A'),('org-b','b','B');
    INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES
      ('a-alice','org-a',1,'member'),('a-bob','org-a',2,'admin'),('b-alice','org-b',1,'owner'),('b-charlie','org-b',3,'member');`)
  target.username = role; target.password = password; runtimeUrl = target.toString()
  runtime = createPostgresPool(runtimeUrl,{max:4})
  database = await PostgresDatabase.connect(runtime)
},60_000)

afterAll(async () => {
  try {
    await runtime?.end(); await owner?.end()
    if (databaseCreated) await control.query(`DROP DATABASE "${databaseName}"`)
    if (roleCreated) await control.query(`DROP ROLE "${role}"`)
  } finally { await control?.end() }
},30_000)

describe('PostgreSQL migration and tenant storage', () => {
  it('uses real PostgreSQL and keeps an immutable migration ledger', async () => {
    expect(Number((await owner.query('SHOW server_version_num')).rows[0].server_version_num)).toBeGreaterThanOrEqual(180000)
    expect(await migratePostgres(owner)).toEqual([])
    await expect(migratePostgres(owner,[{...postgresMigrations[0],sql:postgresMigrations[0].sql+'\n-- edited'}])).rejects.toThrow('history mismatch')
    expect(await migratePostgres(owner)).toEqual([])
  })

  it('forces owner-only RLS on both presence tables even if a runtime role gets table grants', async () => {
    const tables = ['device_presence','device_presence_sweep']
    const flags = await owner.query(`SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class
      WHERE relnamespace='public'::regnamespace AND relname=ANY($1::text[]) ORDER BY relname`,[tables])
    expect(flags.rows).toEqual(tables.map(relname => ({relname,relrowsecurity:true,relforcerowsecurity:true})))
    expect((await owner.query('SELECT * FROM public.device_presence')).rows).toEqual([])
    expect((await owner.query('SELECT * FROM public.device_presence_sweep')).rows).toEqual([{single:true,swept:false}])

    // Simulate an accidental grant without leaving either data or privileges behind.
    const client = await owner.connect()
    try {
      await client.query('BEGIN')
      await client.query("INSERT INTO public.device_presence(node_id,organization_id,user_id) VALUES ('desktop','org-a',1)")
      await client.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON public.device_presence,public.device_presence_sweep TO "${role}"`)
      await client.query(`SET LOCAL ROLE "${role}"`)
      for (const table of tables) expect((await client.query('SELECT * FROM public.'+table)).rows).toEqual([])
      expect((await client.query('UPDATE public.device_presence_sweep SET swept=true')).rowCount).toBe(0)
      expect((await client.query('DELETE FROM public.device_presence')).rowCount).toBe(0)
      await expect(client.query("INSERT INTO public.device_presence VALUES ('new','org-a',1)")).rejects.toMatchObject({code:'42501'})
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('rolls back a failed migration including its DDL and version record', async () => {
    await expect(migratePostgres(owner,[...postgresMigrations,{version:postgresMigrations.at(-1)!.version+1,name:'failure_fixture',sql:
      'CREATE TABLE public.migration_failure_fixture(id INTEGER); SELECT * FROM public.nonexistent_migration_fixture;'}])).rejects.toThrow()
    expect((await owner.query("SELECT to_regclass('public.migration_failure_fixture') AS name")).rows[0].name).toBeNull()
    expect((await owner.query('SELECT count(*)::int AS n FROM public.synbeat_schema_migrations')).rows[0].n).toBe(postgresMigrations.length)
  })

  it('refuses migration-owner credentials for the request runtime', async () => {
    await expect(PostgresDatabase.connect(owner)).rejects.toThrow('separate non-owner role')
    await expect(runtime.query('ALTER TABLE public.knowledge_bases DISABLE ROW LEVEL SECURITY')).rejects.toMatchObject({code:'42501'})
    await expect(runtime.query('SELECT password_hash FROM public.users')).rejects.toMatchObject({code:'42501'})
    expect(() => createPostgresPool(runtimeUrl,{max:0})).toThrow('pool size')
  })

  it('creates, lists, reads and deletes private document metadata', async () => {
    const repo = store(), kb = await repo.create('产品资料','shared infrastructure, private resource')
    const doc = await repo.addDocument(kb.id,{name:'方案.txt',blobRef,size:7,type:'text/plain'})
    expect(doc).toMatchObject({kb_id:kb.id,organization_id:'org-a',status:'pending',file_size:7,blob_ref:blobRef})
    expect(doc).not.toHaveProperty('file_path')
    expect(await repo.document(kb.id,doc.id)).toEqual(doc)
    expect((await repo.list()).find(row => row.id===kb.id)?.document_count).toBe(1)
    await repo.removeDocument(kb.id,doc.id)
    expect(await repo.documents(kb.id)).toEqual([])
    expect((await repo.list()).find(row => row.id===kb.id)?.document_count).toBe(0)
    await repo.remove(kb.id)
    await expect(repo.documents(kb.id)).rejects.toBeInstanceOf(KnowledgeNotFoundError)
  })

  it('isolates both different organizations and different users including organization admins', async () => {
    const kb = await store().create('Alice private'), doc = await store().addDocument(kb.id,{name:'same.txt',blobRef,size:5})
    for (const scope of [bob,otherOrg]) {
      const stranger = store(scope)
      expect((await stranger.list()).some(row => row.id===kb.id)).toBe(false)
      await expect(stranger.document(kb.id,doc.id)).rejects.toBeInstanceOf(KnowledgeNotFoundError)
      await expect(stranger.removeDocument(kb.id,doc.id)).rejects.toBeInstanceOf(KnowledgeNotFoundError)
      await expect(stranger.addDocument(kb.id,{name:'injected.txt',blobRef,size:1})).rejects.toBeInstanceOf(KnowledgeNotFoundError)
      await expect(stranger.remove(kb.id)).rejects.toBeInstanceOf(KnowledgeNotFoundError)
    }
    await expect(store({organizationId:'org-a',userId:3}).list()).rejects.toBeInstanceOf(TenantAccessError)
    expect(await store().document(kb.id,doc.id)).toEqual(doc)
    await store().remove(kb.id)
  })

  it('enforces RLS even if a query accidentally omits its organization and owner predicates', async () => {
    const a = await store().create('A'), b = await store(otherOrg).create('B'), privateBob = await store(bob).create('Bob')
    expect(await database.withScope(alice,async client => (await client.query('SELECT id FROM public.knowledge_bases')).rows))
      .toEqual([{id:a.id}])
    expect((await runtime.query('SELECT * FROM public.knowledge_bases')).rows).toEqual([])
    await expect(database.withScope(alice,async client => client.query(`INSERT INTO public.knowledge_bases(id,organization_id,user_id,name)
      VALUES ('forged','org-b',1,'forged')`))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(alice,async client => client.query(`INSERT INTO public.knowledge_documents(id,organization_id,kb_id,file_name,blob_ref,file_size)
      VALUES ('forged-doc','org-a',$1,'x',$2,1)`,[b.id,blobRef]))).rejects.toMatchObject({code:'42501'})
    await store().remove(a.id); await store(otherOrg).remove(b.id); await store(bob).remove(privateBob.id)
  })

  it('does not leak scope on one reused connection after commit or rollback', async () => {
    const pool = createPostgresPool(runtimeUrl,{max:1})
    try {
      const db = await PostgresDatabase.connect(pool)
      const identities = [alice,bob,otherOrg,alice]
      for (const scope of identities) {
        await db.withScope(scope,async client => {
          expect((await client.query("SELECT current_setting('synbeat.organization_id') AS org,current_setting('synbeat.user_id') AS person")).rows[0])
            .toEqual({org:scope.organizationId,person:String(scope.userId)})
        })
        expect((await pool.query("SELECT nullif(current_setting('synbeat.organization_id',true),'') AS org")).rows[0].org).toBeNull()
      }
      await expect(db.withScope(alice,async client => {
        await client.query("INSERT INTO public.knowledge_bases(id,organization_id,user_id,name) VALUES ('rollback','org-a',1,'rollback')")
        throw new Error('rollback fixture')
      })).rejects.toThrow('rollback fixture')
      expect((await pool.query('SELECT * FROM public.knowledge_bases')).rows).toEqual([])
      expect((await store().list()).some(row => row.id==='rollback')).toBe(false)
    } finally { await pool.end() }
  })

  it('rejects removed memberships and suspended accounts and rechecks RLS on later statements', async () => {
    const kb = await store().create('revocation')
    try {
      await database.withScope(alice,async client => {
        await owner.query("UPDATE public.memberships SET status='removed' WHERE id='a-alice'")
        expect((await client.query('SELECT * FROM public.knowledge_bases')).rows).toEqual([])
      })
      await expect(store().list()).rejects.toBeInstanceOf(TenantAccessError)
      await owner.query("UPDATE public.memberships SET status='active' WHERE id='a-alice'")
      await owner.query("UPDATE public.users SET status='suspended' WHERE id=1")
      await expect(store().list()).rejects.toBeInstanceOf(TenantAccessError)
    } finally {
      await owner.query("UPDATE public.memberships SET status='active' WHERE id='a-alice'; UPDATE public.users SET status='active' WHERE id=1")
      await store().remove(kb.id)
    }
  })

  it('retains every concurrent document even when uploaded names are identical', async () => {
    const repo = store(), kb = await repo.create('concurrent')
    const documents = await Promise.all(Array.from({length:32},() => repo.addDocument(kb.id,{name:'same.txt',blobRef,size:12})))
    expect(new Set(documents.map(doc => doc.id)).size).toBe(32)
    expect(await repo.documents(kb.id)).toHaveLength(32)
    expect((await repo.list()).find(row => row.id===kb.id)?.document_count).toBe(32)
    await repo.remove(kb.id)
    expect((await owner.query('SELECT 1 FROM public.knowledge_documents WHERE kb_id=$1',[kb.id])).rows).toEqual([])
  })

  it('serializes document publication with parent deletion without creating orphan rows', async () => {
    const repo = store(), kb = await repo.create('delete-race')
    const results = await Promise.allSettled([repo.addDocument(kb.id,{name:'race.txt',blobRef,size:1}),repo.remove(kb.id)])
    expect(results[1].status).toBe('fulfilled')
    if (results[0].status==='rejected') expect(results[0].reason).toBeInstanceOf(KnowledgeNotFoundError)
    expect((await owner.query('SELECT 1 FROM public.knowledge_documents WHERE kb_id=$1',[kb.id])).rows).toEqual([])
  })

  it('rolls back a disconnected transaction and never replays its callback', async () => {
    let attempts = 0
    await expect(database.withScope(alice,async client => {
      attempts++
      await client.query("INSERT INTO public.knowledge_bases(id,organization_id,user_id,name) VALUES ('disconnect','org-a',1,'disconnect')")
      const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      await owner.query('SELECT pg_terminate_backend($1)',[pid])
      await client.query('SELECT 1')
    })).rejects.toThrow()
    expect(attempts).toBe(1)
    expect((await store().list()).some(row => row.id==='disconnect')).toBe(false)
  })

  it('does not return success when a callback catches a SQL error and leaves the transaction aborted', async () => {
    await expect(database.withScope(alice,async client => {
      await client.query("INSERT INTO public.knowledge_bases(id,organization_id,user_id,name) VALUES ('aborted','org-a',1,'aborted')")
      try { await client.query('SELECT 1 / 0') } catch { /* simulate a swallowed query failure */ }
      return 'must not be reported as saved'
    })).rejects.toThrow('did not commit')
    expect((await store().list()).some(row => row.id==='aborted')).toBe(false)
  })

  it('persists documents across a new connection pool', async () => {
    const kb = await store().create('reconnect'), doc = await store().addDocument(kb.id,{name:'persist.txt',blobRef,size:3})
    const pool = createPostgresPool(runtimeUrl,{max:1})
    try {
      const reconnected = new PostgresKnowledgeStore(await PostgresDatabase.connect(pool),alice)
      expect(await reconnected.document(kb.id,doc.id)).toEqual(doc)
      await reconnected.remove(kb.id)
    } finally { await pool.end() }
  })
})
