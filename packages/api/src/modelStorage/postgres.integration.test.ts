import { randomBytes } from 'node:crypto'
import { serve } from '@hono/node-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createAccessToken, getDatabase, getPasswordHashAsync, type AuthUserRow } from '@synbeat/core'
import { createPostgresPool, migratePostgres, grantPostgresKnowledgeRole, grantPostgresConversationRole, grantPostgresIdentityRole,
  grantPostgresModelRole, PostgresDatabase, PostgresIdentityStore, PostgresModelService, ModelCredentialCipher,
  withPostgresScope, type TenantScope } from '@synbeat/core/postgres'
import { createPostgresIdentityApp } from '../postgresApp.js'

const adminUrl=process.env.SYNBEAT_PG_TEST_ADMIN_URL
if (!adminUrl || !['127.0.0.1','localhost','[::1]'].includes(new URL(adminUrl).hostname)) throw new Error('Run pnpm test:postgres with an isolated local server.')
const databaseName='synbeat_models_'+randomBytes(8).toString('hex'), password=randomBytes(24).toString('hex')
const dataRole=databaseName+'_data',identityRole=databaseName+'_identity',modelRole=databaseName+'_models'
let control:ReturnType<typeof createPostgresPool>,owner:typeof control,data:typeof control,accounts:typeof control,vault:typeof control
let database:PostgresDatabase,identity:PostgresIdentityStore,service:PostgresModelService,server:ReturnType<typeof serve>,origin:string,modelUrl:string
let created=false,roles:string[]=[],alice:AuthUserRow,bob:AuthUserRow,eve:AuthUserRow,aliceToken:string,bobToken:string,eveToken:string,homeToken:string
let aliceScope:TenantScope,bobScope:TenantScope,eveScope:TenantScope,homeScope:TenantScope,otherScope:TenantScope
const key=randomBytes(32),cipher=new ModelCredentialCipher('key-1',new Map([['key-1',key]]))
const secret='synthetic-secret-'+randomBytes(24).toString('hex')
const config={name:'模型服务',baseUrl:'https://models.example.test/v1',models:['model-a','model-b'],apiKey:secret}
const repo=(scope=aliceScope)=>service.forScope(scope)
const request=(path='',body?:unknown,method=body===undefined?'GET':'POST',token=aliceToken)=>fetch(origin+'/api/llm/providers'+path,{
  method,headers:{Authorization:`Bearer ${token}`,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})})
const token=(user:AuthUserRow,organizationId:string)=>createAccessToken({sub:user.username,uid:user.publicId,org_id:organizationId,ver:0})
const credential=async(id:string)=>(await owner.query('SELECT credential FROM public.llm_providers WHERE id=$1',[id])).rows[0].credential
beforeAll(async()=> {
  control=createPostgresPool(adminUrl!,{max:2});await control.query(`CREATE DATABASE "${databaseName}"`);created=true
  for (const role of [dataRole,identityRole,modelRole]) {
    await control.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);roles.push(role)
  }
  const url=new URL(adminUrl!);url.pathname='/'+databaseName;owner=createPostgresPool(url.toString(),{max:4})
  await migratePostgres(owner);await grantPostgresKnowledgeRole(owner,dataRole);await grantPostgresConversationRole(owner,dataRole)
  await grantPostgresIdentityRole(owner,identityRole);await grantPostgresModelRole(owner,modelRole)
  url.username=dataRole;url.password=password;data=createPostgresPool(url.toString(),{max:3})
  url.username=identityRole;accounts=createPostgresPool(url.toString(),{max:3})
  url.username=modelRole;modelUrl=url.toString();vault=createPostgresPool(modelUrl,{max:8})
  database=await PostgresDatabase.connect(data);identity=await PostgresIdentityStore.connect(accounts);service=await PostgresModelService.connect(vault,cipher)
  const passwordHash=await getPasswordHashAsync('model-storage-fixture')
  alice=await identity.register({username:'model_alice',email:'alice@example.test',passwordHash})
  bob=await identity.register({username:'model_bob',email:'bob@example.test',passwordHash})
  eve=await identity.register({username:'model_eve',email:'eve@example.test',passwordHash})
  await owner.query("INSERT INTO public.organizations(id,slug,name) VALUES ('org-a','a','A'),('org-b','b','B'),('org-default','default','旧组织')")
  await owner.query(`INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES
    ('alice-a','org-a',$1,'owner'),('alice-b','org-b',$1,'owner'),('bob-a','org-a',$2,'member'),
    ('bob-default','org-default',$2,'member'),('eve-a','org-a',$3,'admin')`,[alice.id,bob.id,eve.id])
  await owner.query("UPDATE public.users SET role='admin' WHERE id=$1",[eve.id])
  aliceScope={organizationId:'org-a',userId:alice.id};bobScope={organizationId:'org-a',userId:bob.id};eveScope={organizationId:'org-a',userId:eve.id}
  homeScope={organizationId:'personal-'+bob.publicId,userId:bob.id};otherScope={organizationId:'org-b',userId:alice.id}
  aliceToken=await token(alice,'org-a');bobToken=await token(bob,'org-a');eveToken=await token(eve,'org-a');homeToken=await token(bob,homeScope.organizationId)
  const app=createPostgresIdentityApp(identity,database,{name:'local',put:async()=>{throw new Error('not used')},get:async()=>null},service)
  await new Promise<void>(resolve=>{server=serve({fetch:app.fetch,hostname:'127.0.0.1',port:0},info=>{origin=`http://127.0.0.1:${info.port}`;resolve()})})
},60_000)
beforeEach(async()=> {
  await owner.query('TRUNCATE public.llm_providers')
  await owner.query("UPDATE public.users SET status='active';UPDATE public.memberships SET status='active';UPDATE public.memberships SET role='owner' WHERE id='alice-a'")
})
afterAll(async()=> {
  if (server) await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))
  try {
    await vault?.end();await data?.end();await accounts?.end();await owner?.end()
    if (created) await control.query(`DROP DATABASE "${databaseName}"`)
    for (const role of roles) await control.query(`DROP ROLE "${role}"`)
  } finally {await control?.end()}
},30_000)

describe('PostgreSQL model configuration and credential authorization',()=> {
  it('creates through real HTTP without SQLite, stores ciphertext and returns only safe metadata',async()=> {
    expect(()=>getDatabase()).toThrow()
    const response=await request('',{name:config.name,base_url:config.baseUrl,models:config.models,api_key:secret,model_capabilities:{'model-a':{imageInput:true}}})
    expect(response.status).toBe(201);expect(response.headers.get('cache-control')).toBe('no-store')
    const row=await response.json();expect(row).toMatchObject({api_key_set:true,shared:false,can_manage:true,version:1,user_id:alice.id})
    for (const value of [row,await(await request('/'+row.id)).json(),await(await request()).json()]) {
      const serialized=JSON.stringify(value);expect(serialized).not.toContain(secret);expect(serialized).not.toContain('ciphertext');expect(serialized).not.toContain('key-1')
    }
    const stored=await credential(row.id);expect(stored).toMatchObject({v:1,keyId:'key-1'});expect(JSON.stringify(stored)).not.toContain(secret)
    expect(await service.resolveForUse(aliceScope,row.id,'model-a')).toMatchObject({apiKey:secret,fundingOrganizationId:'org-a',capabilities:{imageInput:true}})
    expect(await(await fetch(origin+'/health')).json()).toMatchObject({modelStorageReady:true,hubReady:false,executionReady:false})
    for (const path of ['/resolve','/secret','/credentials']) expect((await request('/'+row.id+path)).status).toBe(404)
  })

  it('hides private models from other users, organization admins and the same user in a different space',async()=> {
    const row=await repo().create(config)
    for (const [scope,userToken] of [[bobScope,bobToken],[eveScope,eveToken],[otherScope,await token(alice,'org-b')]] as const) {
      expect(await repo(scope).list()).toEqual([])
      expect((await request('/'+row.id,undefined,'GET',userToken)).status).toBe(404)
      expect((await request('/'+row.id,{version:1,api_key:'stolen'},'PATCH',userToken)).status).toBe(404)
      await expect(service.resolveForUse(scope,row.id,'model-a')).rejects.toMatchObject({statusCode:404})
    }
    await expect(service.resolveForUse({userId:alice.id,organizationId:'personal-'+alice.publicId},row.id,'model-a')).rejects.toMatchObject({statusCode:404})
  })

  it('allows shared use in the funding organization and personal home, but never lends across organizations',async()=> {
    expect((await request('',{name:'无权发布',shared:true},'POST',bobToken)).status).toBe(403)
    const row=await repo().create({...config,shared:true})
    for (const [scope,userToken] of [[bobScope,bobToken],[homeScope,homeToken]] as const) {
      expect((await repo(scope).get(row.id)).canManage).toBe(false)
      expect(await service.resolveForUse(scope,row.id,'model-a')).toMatchObject({apiKey:secret,fundingOrganizationId:'org-a',userId:bob.id})
      expect((await request('/'+row.id,{version:1,name:'冒领'},'PATCH',userToken)).status).toBe(404)
      expect((await request('/'+row.id+'?version=1',undefined,'DELETE',userToken)).status).toBe(404)
    }
    const borrowed=await(await request('/'+row.id,undefined,'GET',homeToken)).json();expect(borrowed).toMatchObject({name:'模型服务 · A',can_manage:false})
    await expect(service.resolveForUse(otherScope,row.id,'model-a')).rejects.toMatchObject({statusCode:404})
    await expect(service.resolveForUse({organizationId:'org-default',userId:bob.id},row.id,'model-a')).rejects.toMatchObject({statusCode:404})
    expect((await repo(eveScope).get(row.id)).canManage).toBe(true)
    await repo(eveScope).update(row.id,1,{name:'管理员修改'})
  })

  it('requires explicit allowed models and current enabled/credential configuration on every use',async()=> {
    const row=await repo().create({...config,shared:true})
    await expect(service.resolveForUse(homeScope,row.id,'unconfigured-model')).rejects.toMatchObject({statusCode:404})
    await repo().update(row.id,1,{enabled:false})
    expect((await repo(homeScope).get(row.id)).enabled).toBe(false)
    await expect(service.resolveForUse(homeScope,row.id,'model-a')).rejects.toMatchObject({statusCode:404})
    await repo().update(row.id,2,{enabled:true,models:['model-b']})
    await expect(service.resolveForUse(homeScope,row.id,'model-a')).rejects.toMatchObject({statusCode:404})
    expect((await service.resolveForUse(homeScope,row.id,'model-b')).apiKey).toBe(secret)
    await repo().remove(row.id,3)
    await expect(service.resolveForUse(homeScope,row.id,'model-b')).rejects.toMatchObject({statusCode:404})
  })

  it('invalidates personal borrowing after departure, revocation of the current space, or account suspension',async()=> {
    const row=await repo().create({...config,shared:true})
    await owner.query("UPDATE public.memberships SET status='removed' WHERE id='bob-a'")
    expect(await repo(homeScope).list()).toEqual([])
    await expect(service.resolveForUse(homeScope,row.id,'model-a')).rejects.toMatchObject({statusCode:404})
    expect((await request('/'+row.id,undefined,'GET',bobToken)).status).toBe(403)
    await owner.query("UPDATE public.memberships SET status='active' WHERE id='bob-a'")
    await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id=$1 AND user_id=$2",[homeScope.organizationId,bob.id])
    await expect(service.resolveForUse(homeScope,row.id,'model-a')).rejects.toMatchObject({statusCode:403})
    await owner.query("UPDATE public.memberships SET status='active'")
    await owner.query("UPDATE public.users SET status='suspended' WHERE id=$1",[bob.id])
    await expect(service.resolveForUse(homeScope,row.id,'model-a')).rejects.toMatchObject({statusCode:403})
    expect((await request('/'+row.id,undefined,'GET',homeToken)).status).toBe(403)
  })

  it('does not let stale JWT admin roles manage shared credentials after demotion',async()=> {
    const row=await repo().create({...config,shared:true})
    await owner.query("UPDATE public.memberships SET role='member' WHERE id='alice-a'")
    expect((await request('/'+row.id,{version:1,api_key:'replacement'},'PATCH')).status).toBe(404)
    expect((await request('',{name:'第二个共享模型',shared:true})).status).toBe(403)
    expect((await service.resolveForUse(aliceScope,row.id,'model-a')).apiKey).toBe(secret)
    expect((await repo().get(row.id)).canManage).toBe(false)
  })

  it('serializes credential edits with versions; blank preserves, explicit clear removes, replacement encrypts anew',async()=> {
    const row=await repo().create(config),before=await credential(row.id)
    const results=await Promise.all(Array.from({length:8},(_,i)=>request('/'+row.id,{version:1,name:'编辑'+i,api_key:''},'PATCH')))
    expect(results.map(r=>r.status).sort()).toEqual([200,409,409,409,409,409,409,409])
    expect(await credential(row.id)).toEqual(before)
    expect((await request('/'+row.id,{version:2,clear_api_key:true},'PATCH')).status).toBe(200)
    expect(await credential(row.id)).toBeNull()
    await expect(service.resolveForUse(aliceScope,row.id,'model-a')).rejects.toMatchObject({statusCode:404})
    const replacement=await repo().update(row.id,3,{apiKey:secret});expect(replacement.apiKeySet).toBe(true)
    expect(await credential(row.id)).not.toEqual(before)
    expect((await service.resolveForUse(aliceScope,row.id,'model-a')).apiKey).toBe(secret)
    expect((await request('/'+row.id+'?version=3',undefined,'DELETE')).status).toBe(409)
    expect((await request('/'+row.id+'?version=4',undefined,'DELETE')).status).toBe(200)
  })

  it('rejects forged owners, secret envelopes, unsupported configurations and unversioned mutations',async()=> {
    for (const body of [{id:'chosen'},{organizationId:'org-b'},{user_id:bob.id},{credential:{ciphertext:'fake'}},{kind:'unsupported'},
      {base_url:'https://user:secret@example.test/v1'},{base_url:'https://example.test/v1?api_key=secret'},
      {base_url:'file:///tmp/socket'},{api_key:'header\r\ninjection'},{api_key:'密'.repeat(3000)},{models:['bad\0model']},
      {model_capabilities:{'model-a':{unknown:true}}}]) expect((await request('',{name:'x',...body})).status).toBe(422)
    const row=await repo().create(config)
    for (const body of [{name:'no version'},{version:1,shared:true},{version:1,clear_api_key:true,api_key:'conflict'}]) expect((await request('/'+row.id,body,'PATCH')).status).toBe(422)
    expect((await request('/'+row.id,undefined,'DELETE')).status).toBe(422)
    expect((await request('?limit=201')).status).toBe(422)
    expect((await request('?offset=-1')).status).toBe(422)
    const oversized=await fetch(origin+'/api/llm/providers',{method:'POST',headers:{Authorization:`Bearer ${aliceToken}`,'Content-Type':'application/json',Connection:'close'},body:JSON.stringify({name:'x',api_key:'x'.repeat(129*1024)})})
    expect(oversized.status).toBe(413);await oversized.arrayBuffer()
    expect((await repo().list())).toHaveLength(1)
  })

  it('detects ciphertext tampering, swapping between providers and missing or wrong operator keys',async()=> {
    const first=await repo().create(config),second=await repo().create({...config,name:'第二个'})
    const original=await credential(first.id),other=await credential(second.id)
    await owner.query('UPDATE public.llm_providers SET credential=$2 WHERE id=$1',[first.id,other])
    await expect(service.resolveForUse(aliceScope,first.id,'model-a')).rejects.toMatchObject({statusCode:503})
    await owner.query('UPDATE public.llm_providers SET credential=$2 WHERE id=$1',[first.id,{...original,tag:Buffer.alloc(16).toString('base64')}])
    await expect(service.resolveForUse(aliceScope,first.id,'model-a')).rejects.toMatchObject({statusCode:503})
    await owner.query('UPDATE public.llm_providers SET credential=$2 WHERE id=$1',[first.id,original])
    for (const [id,value] of [['key-1',randomBytes(32)],['key-2',randomBytes(32)]] as const) {
      const misconfigured=await PostgresModelService.connect(vault,new ModelCredentialCipher(id,new Map([[id,value]])))
      await expect(misconfigured.resolveForUse(aliceScope,first.id,'model-a')).rejects.toMatchObject({statusCode:503})
    }
    // Metadata stays repairable without decrypting the broken envelope.
    expect((await request('/'+first.id)).status).toBe(200)
    expect(()=>new ModelCredentialCipher('bad',new Map([['bad',Buffer.alloc(31)]]))).toThrow('密钥配置')
  })

  it('supports operator key rotation without reading secrets into an API response',async()=> {
    const row=await repo().create(config),nextKey=randomBytes(32)
    const next=await PostgresModelService.connect(vault,new ModelCredentialCipher('key-2',new Map([['key-1',key],['key-2',nextKey]])))
    expect((await next.resolveForUse(aliceScope,row.id,'model-a')).apiKey).toBe(secret)
    await next.forScope(aliceScope).update(row.id,1,{apiKey:secret})
    expect((await credential(row.id)).keyId).toBe('key-2')
    await expect(service.resolveForUse(aliceScope,row.id,'model-a')).rejects.toMatchObject({statusCode:503})
    expect((await next.resolveForUse(aliceScope,row.id,'model-a')).apiKey).toBe(secret)
  })

  it('enforces RLS even without repository filters and rejects direct forged writes',async()=> {
    const privateRow=await repo().create(config),shared=await repo().create({...config,shared:true})
    expect((await vault.query('SELECT id FROM public.llm_providers')).rows).toEqual([])
    for (const [scope,ids] of [[bobScope,[shared.id]],[homeScope,[shared.id]],[otherScope,[]]] as const) {
      const result=await withPostgresScope(vault,scope,client=>client.query('SELECT id FROM public.llm_providers'))
      expect(result.rows.map(r=>r.id)).toEqual(ids)
    }
    await expect(withPostgresScope(vault,bobScope,client=>client.query(`INSERT INTO public.llm_providers(id,organization_id,user_id,kind,name) VALUES ('forged','org-a',NULL,'openai','forged')`))).rejects.toMatchObject({code:'42501'})
    const updated=await withPostgresScope(vault,bobScope,client=>client.query("UPDATE public.llm_providers SET name='forged' WHERE id=$1",[shared.id]))
    expect(updated.rowCount).toBe(0)
    expect((await repo().get(privateRow.id)).name).toBe(config.name)
    expect((await owner.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='public.llm_providers'::regclass")).rows[0]).toEqual({relrowsecurity:true,relforcerowsecurity:true})
  })

  it('keeps identity, tenant data and model roles separate, including the restricted locking helper',async()=> {
    for (const pool of [data,accounts]) {
      await expect(pool.query('SELECT credential FROM public.llm_providers')).rejects.toMatchObject({code:'42501'})
      await expect(pool.query('SELECT public.synbeat_lock_model_access(NULL)')).rejects.toMatchObject({code:'42501'})
      await expect(PostgresModelService.connect(pool,cipher)).rejects.toThrow('restricted credential role')
    }
    await expect(PostgresDatabase.connect(vault)).rejects.toThrow('credentials')
    await expect(PostgresIdentityStore.connect(vault)).rejects.toThrow('restricted account role')
    await expect(PostgresModelService.connect(owner,cipher)).rejects.toThrow('separate non-owner role')
    for (const sql of ['SELECT password_hash FROM public.users','SELECT * FROM public.agents',"UPDATE public.memberships SET role='owner'",'UPDATE public.users SET status=\'active\'',
      'ALTER TABLE public.llm_providers DISABLE ROW LEVEL SECURITY','TRUNCATE public.llm_providers']) await expect(vault.query(sql)).rejects.toMatchObject({code:'42501'})
  })

  it('fails after revocation commits while a use request is waiting on membership authorization',async()=> {
    const row=await repo().create({...config,shared:true}),held=await owner.connect()
    let pending:Promise<unknown>|undefined
    try {
      await held.query('BEGIN');await held.query("UPDATE public.memberships SET status='removed' WHERE id='bob-a'")
      pending=service.resolveForUse(homeScope,row.id,'model-a').then(value=>({value}),error=>({error}))
      // Poll pg's actual lock state, not a timing assumption about the request.
      let blocked=false
      for (let i=0;i<100;i++) {
        blocked=(await owner.query('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type=\'Lock\') AS blocked',[modelRole])).rows[0].blocked
        if (blocked) break
        await new Promise(resolve=>setTimeout(resolve,10))
      }
      expect(blocked).toBe(true);await held.query('COMMIT')
      expect(await pending).toMatchObject({error:{statusCode:403}})
      expect((await request('/'+row.id,undefined,'GET',homeToken)).status).toBe(404)
    } finally {await held.query('ROLLBACK');held.release();await pending}
  })

  it('survives pool reconnect and never leaks scope through a reused connection',async()=> {
    const row=await repo().create(config),fresh=createPostgresPool(modelUrl,{max:1})
    try {
      const reconnected=await PostgresModelService.connect(fresh,cipher)
      expect((await reconnected.resolveForUse(aliceScope,row.id,'model-a')).apiKey).toBe(secret)
      expect(await reconnected.forScope(bobScope).list()).toEqual([])
      await expect(reconnected.forScope(otherScope).get(row.id)).rejects.toMatchObject({statusCode:404})
      expect((await fresh.query('SELECT id FROM public.llm_providers')).rows).toEqual([])
      expect((await reconnected.forScope(aliceScope).list())).toHaveLength(1)
    } finally {await fresh.end()}
  })
})
