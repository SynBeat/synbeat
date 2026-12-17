import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {afterAll,beforeAll,beforeEach,describe,expect,it} from 'vitest'
import {createAccessToken,getDatabase} from '@synbeat/core'
import {zipSync} from 'fflate'
import {createPostgresPool,PostgresDatabase,PostgresCatalogStore,PostgresConversationStore,PostgresCollaborationStore,
  PostgresIdentityStore,grantPostgresIdentityRole,migratePostgres,grantPostgresKnowledgeRole,grantPostgresConversationRole,grantPostgresCollaborationRole,grantPostgresCatalogRole,
  postgresTenantTables,postgresCatalogTables,type TenantScope,type CatalogPublishInput,type CatalogGrantRevision} from '@synbeat/core/postgres'
import {createPostgresIdentityApp} from '../postgresApp.js'
import type {BlobBackend} from '../storage/blobStore.js'

const adminUrl=process.env.SYNBEAT_PG_TEST_ADMIN_URL
if(!adminUrl||!['127.0.0.1','localhost','[::1]'].includes(new URL(adminUrl).hostname))throw new Error('Run pnpm test:postgres against a disposable local PostgreSQL server.')
const suffix=randomBytes(8).toString('hex'),name='synbeat_catalog_'+suffix,role=name,password=randomBytes(24).toString('hex')
type Pool=ReturnType<typeof createPostgresPool>
let control:Pool,owner:Pool,runtime:Pool,database:PostgresDatabase,created=false,roleCreated=false
let accounts:Pool,identityCreated=false,app:ReturnType<typeof createPostgresIdentityApp>
const accountRole=name+'_accounts',tokens=new Map<number,string>(),bytesByRef=new Map<string,Buffer>()
let onGet:(()=>Promise<void>)|undefined,onPut:(()=>Promise<void>)|undefined,putCount=0
const blobs:BlobBackend={name:'local',put:async(kind,_filename,bytes)=>{
  putCount++;const sha256=createHash('sha256').update(bytes).digest('hex'),ref=kind+'/'+sha256+'.zip'
  bytesByRef.set(ref,Buffer.from(bytes));await onPut?.();return {ref,path:ref,sha256,size:bytes.length,kind}
},get:async ref=>{await onGet?.();return bytesByRef.get(ref)??null}}
const alice:TenantScope={organizationId:'org-a',userId:1},bob:TenantScope={organizationId:'org-a',userId:2},
  other:TenantScope={organizationId:'org-b',userId:3},moderator:TenantScope={organizationId:'org-b',userId:4}
const store=(scope=alice)=>new PostgresCatalogStore(database,scope)
const privateStore=(scope=alice)=>new PostgresConversationStore(database,scope)
const digest='a'.repeat(64),blob={ref:'catalog/'+digest+'.zip',sha256:digest,size:100}
const input=(overrides:Partial<CatalogPublishInput>={}):CatalogPublishInput=>({id:randomUUID(),kind:'skill',version:'1.0.0',name:'Research skill',description:'Research with citations',blob,...overrides})
const rev=(row:Record<string,any>):CatalogGrantRevision=>({revision:row.revision,grant_id:row.grant_id})
const agent=(scope=alice)=>privateStore(scope).createAgent({name:'Researcher',harnessKind:'pi'})

beforeAll(async()=>{
  control=createPostgresPool(adminUrl!,{max:2});await control.query(`CREATE DATABASE "${name}"`);created=true
  await control.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);roleCreated=true
  await control.query(`CREATE ROLE "${accountRole}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);identityCreated=true
  const target=new URL(adminUrl!);target.pathname='/'+name;owner=createPostgresPool(target.toString(),{max:3});await migratePostgres(owner)
  await grantPostgresKnowledgeRole(owner,role);await grantPostgresConversationRole(owner,role);await grantPostgresCollaborationRole(owner,role);await grantPostgresCatalogRole(owner,role)
  await grantPostgresIdentityRole(owner,accountRole)
  await owner.query(`INSERT INTO public.users(id,public_id,username,password_hash,role) VALUES
    (1,'alice','alice','fixture','user'),(2,'bob','bob','fixture','user'),(3,'other','other','fixture','user'),(4,'moderator','moderator','fixture','admin');
    INSERT INTO public.organizations(id,slug,name) VALUES('org-a','a','A'),('org-b','b','B');
    INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES('alice-a','org-a',1,'owner'),('bob-a','org-a',2,'member'),
    ('other-b','org-b',3,'owner'),('mod-b','org-b',4,'member')`)
  target.username=role;target.password=password;runtime=createPostgresPool(target.toString(),{max:6});database=await PostgresDatabase.connect(runtime)
  target.username=accountRole;accounts=createPostgresPool(target.toString(),{max:2})
  app=createPostgresIdentityApp(await PostgresIdentityStore.connect(accounts),database,blobs)
  for(const [userId,username,org] of [[1,'alice','org-a'],[2,'bob','org-a'],[3,'other','org-b'],[4,'moderator','org-b']] as const)tokens.set(userId,await createAccessToken({sub:username,uid:username,org_id:org,ver:0}))
},60_000)
beforeEach(async()=>{
  await owner.query(`TRUNCATE ${postgresTenantTables.map(t=>'public.'+t).join(',')} RESTART IDENTITY`)
  await owner.query("UPDATE public.users SET status='active';UPDATE public.memberships SET status='active'")
  bytesByRef.clear();onGet=undefined;onPut=undefined;putCount=0
})
afterAll(async()=>{
  try{await runtime?.end();await accounts?.end();await owner?.end();if(created)await control.query(`DROP DATABASE "${name}"`);if(roleCreated)await control.query(`DROP ROLE "${role}"`);if(identityCreated)await control.query(`DROP ROLE "${accountRole}"`)}
  finally{await control?.end()}
},30_000)

describe('PostgreSQL catalog governance and pinned skill grants',()=>{
  it('publishes immutable private versions and hides pending metadata from unrelated members',async()=>{
    const draft=await store(bob).publish(input())
    expect(draft.version.review_status).toBe('pending')
    expect((await store(bob).list({mode:'mine'})).items).toHaveLength(1)
    expect((await store().list()).items).toHaveLength(0)
    await expect(store(other).get(draft.item.id)).rejects.toMatchObject({statusCode:404})
    const approved=await store().review(draft.item.id,draft.version.id,'approved',draft.item.revision,1)
    expect(approved.review_revision).toBe(2)
    expect((await store(bob).list()).items[0]).toMatchObject({name:'Research skill',version:'1.0.0'})
    await expect(database.withScope(alice,c=>c.query("UPDATE public.catalog_versions SET metadata='{}' WHERE id=$1",[draft.version.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(alice,c=>c.query('DELETE FROM public.catalog_versions WHERE id=$1',[draft.version.id]))).rejects.toMatchObject({code:'42501'})
  })
  it('requires platform review for public publication and prevents another organization from taking ownership',async()=>{
    const draft=await store(bob).publish(input({scope:'public'}))
    await expect(store().review(draft.item.id,draft.version.id,'approved',draft.item.revision,1)).rejects.toMatchObject({statusCode:403})
    await expect(store(other).get(draft.item.id)).rejects.toMatchObject({statusCode:404})
    await store(moderator).review(draft.item.id,draft.version.id,'approved',draft.item.revision,1)
    const visible=await store(other).get(draft.item.id)
    expect(visible).toMatchObject({scope:'public',organization_id:'org-a',name:'Research skill'})
    await expect(store(other).publish(input({id:draft.item.id,version:'2.0',scope:'public',expectedRevision:visible.revision}))).rejects.toMatchObject({statusCode:403})
    await expect(store(other).lifecycle(draft.item.id,'suspended',visible.revision)).rejects.toMatchObject({statusCode:403})
    const privateItem=await store().publish(input())
    await expect(store(moderator).get(privateItem.item.id)).rejects.toMatchObject({statusCode:404})
  })
  it('serializes concurrent reviews and preserves the winner without a second audit decision',async()=>{
    const draft=await store(bob).publish(input())
    const outcomes=await Promise.allSettled(['approved','rejected'].map(status=>store().review(draft.item.id,draft.version.id,status as 'approved'|'rejected',draft.item.revision,1,'Review decision')))
    expect(outcomes.filter(o=>o.status==='fulfilled')).toHaveLength(1)
    expect(outcomes.filter(o=>o.status==='rejected')).toHaveLength(1)
    expect((await owner.query("SELECT action FROM public.catalog_events WHERE action='reviewed'")).rows).toHaveLength(1)
  })
  it('paginates catalog and grant history explicitly instead of returning a truncated library',async()=>{
    const a=await agent()
    for(let i=0;i<3;i++){
      const v=await store().publish(input());await store().install(a.workspaceId,v.item.id);await store().attach(a.id,v.item.id);await store().bind(a.id,a.workspaceId,v.item.id)
    }
    const first=await store().list({limit:2}),second=await store().list({limit:2,offset:2})
    expect(first.items).toHaveLength(2);expect(first.next_offset).toBe(2);expect(second.items).toHaveLength(1);expect(second.next_offset).toBeNull()
    expect(new Set([...first.items,...second.items].map(v=>v.id)).size).toBe(3)
    expect((await store().installs(a.workspaceId,2)).next_offset).toBe(2)
    expect((await store().portableSkills(a.id,2)).next_offset).toBe(2)
    expect((await store().bindings(a.id,a.workspaceId,2)).next_offset).toBe(2)
    await expect(store(bob).list({mode:'organization'})).rejects.toMatchObject({statusCode:403})
    await expect(store().list({mode:'public_review'})).rejects.toMatchObject({statusCode:403})
  })
  it('pins workspace and portable grants to the chosen artifact instead of silently following publication',async()=>{
    const a=await agent(),v1=await store().publish(input({metadata:{edition:1}}))
    const install=await store().install(a.workspaceId,v1.item.id),portable=await store().attach(a.id,v1.item.id)
    const v2=await store().publish(input({id:v1.item.id,version:'2.0.0',metadata:{edition:2},expectedRevision:v1.item.revision}))
    expect((await store().resolvePrivate(a.id,a.workspaceId)).valid).toMatchObject([{version_id:v1.version.id,metadata:{edition:1},source:'workspace_pool'}])
    await expect(store().install(a.workspaceId,v1.item.id,v2.version.id)).rejects.toMatchObject({statusCode:409})
    const upgraded=await store().install(a.workspaceId,v1.item.id,v2.version.id,rev(install))
    expect(upgraded.grant_id).not.toBe(install.grant_id)
    expect((await store().resolvePrivate(a.id,a.workspaceId)).valid[0].version_id).toBe(v2.version.id)
    await store().uninstall(a.workspaceId,v1.item.id,rev(upgraded))
    expect((await store().resolvePrivate(a.id,a.workspaceId)).valid).toMatchObject([{version_id:v1.version.id,grant_id:portable.grant_id,source:'agent_portable'}])
  })
  it('does not revive old skill grants after a version is revoked and approved again',async()=>{
    const a=await agent(),v=await store().publish(input()),binding=await store().attach(a.id,v.item.id)
    await store().review(v.item.id,v.version.id,'revoked',v.item.revision,1,'Unsafe release')
    expect((await store().resolvePrivate(a.id,a.workspaceId)).invalid).toHaveLength(1)
    const current=await store().get(v.item.id)
    await store().review(v.item.id,v.version.id,'approved',current.revision,2,'Reviewed again')
    expect((await store().resolvePrivate(a.id,a.workspaceId)).invalid).toHaveLength(1)
    const fresh=await store().attach(a.id,v.item.id,v.version.id,rev(binding))
    expect(fresh.grant_id).not.toBe(binding.grant_id)
    expect((await store().resolvePrivate(a.id,a.workspaceId)).valid).toHaveLength(1)
  })
  it('rotates the catalog authorization epoch on suspension so restore cannot reactivate old grants',async()=>{
    const a=await agent(),v=await store().publish(input()),binding=await store().attach(a.id,v.item.id)
    const suspended=await store().lifecycle(v.item.id,'suspended',v.item.revision,'Review required')
    const restored=await store().lifecycle(v.item.id,'active',suspended.revision)
    expect(restored.grant_epoch).toBe(2)
    expect((await store().resolvePrivate(a.id,a.workspaceId)).invalid).toHaveLength(1)
    await store().attach(a.id,v.item.id,undefined,rev(binding))
    expect((await store().resolvePrivate(a.id,a.workspaceId)).valid).toHaveLength(1)
  })
  it('protects private bindings from other members and rejects stale detach after reattachment',async()=>{
    const a=await agent(bob),v=await store().publish(input()),bound=await store(bob).attach(a.id,v.item.id)
    await expect(store().portableSkills(a.id)).rejects.toMatchObject({statusCode:404})
    expect((await database.withScope(alice,c=>c.query('SELECT id FROM public.agent_portable_skill_bindings'))).rows).toHaveLength(0)
    const removed=await store(bob).detach(a.id,bound.id,rev(bound)),fresh=await store(bob).attach(a.id,v.item.id,undefined,rev(removed))
    await expect(store(bob).detach(a.id,bound.id,rev(bound))).rejects.toMatchObject({statusCode:409})
    expect(fresh.grant_id).not.toBe(bound.grant_id)
  })
  it('deduplicates concurrent attach and prevents bypassing grant rotation with raw SQL',async()=>{
    const a=await agent(),v=await store().publish(input())
    const bindings=await Promise.all(Array.from({length:6},()=>store().attach(a.id,v.item.id)))
    expect(new Set(bindings.map(b=>b.id)).size).toBe(1)
    expect((await owner.query("SELECT id FROM public.catalog_events WHERE action='attached'")).rowCount).toBe(1)
    await expect(database.withScope(alice,c=>c.query('UPDATE public.agent_portable_skill_bindings SET enabled=false WHERE id=$1',[bindings[0].id]))).rejects.toMatchObject({code:'23514'})
  })
  it('uses dependencies of the installed version and invalidates dependants when a dependency disappears',async()=>{
    const a=await agent(),dep=await store().publish(input()),v1=await store().publish(input({dependencies:[{id:dep.item.id,version:'1.0.0'}]}))
    await store().publish(input({id:v1.item.id,version:'2.0',expectedRevision:v1.item.revision,dependencies:[]}))
    await expect(store().install(a.workspaceId,v1.item.id,v1.version.id)).rejects.toMatchObject({statusCode:409})
    const depInstall=await store().install(a.workspaceId,dep.item.id)
    await store().install(a.workspaceId,v1.item.id,v1.version.id)
    expect((await store().resolvePrivate(a.id,a.workspaceId)).valid).toHaveLength(2)
    await store().uninstall(a.workspaceId,dep.item.id,rev(depInstall))
    const resolved=await store().resolvePrivate(a.id,a.workspaceId)
    expect(resolved.valid).toHaveLength(0);expect(resolved.skipped).toHaveLength(1)
  })
  it('invalidates explicit workspace bindings when their installation grant is removed',async()=>{
    const a=await agent(),v=await store().publish(input()),install=await store().install(a.workspaceId,v.item.id)
    const binding=await store().bind(a.id,a.workspaceId,v.item.id)
    expect((await store().bindings(a.id,a.workspaceId)).items).toHaveLength(1)
    await store().uninstall(a.workspaceId,v.item.id,rev(install))
    expect((await store().resolvePrivate(a.id,a.workspaceId)).invalid).toHaveLength(1)
    await store().unbind(a.id,a.workspaceId,v.item.id,rev(binding))
    expect((await store().resolvePrivate(a.id,a.workspaceId)).invalid).toHaveLength(0)
  })
  it('keeps workspace skills in their shared workspace and forbids using private resolution for a group',async()=>{
    const room=await new PostgresCollaborationStore(database,alice).createRoom({name:'Shared skills',userIds:[2]})
    const a=await agent(),v=await store().publish(input({scope:'workspace',workspaceId:room.workspace_id}))
    await expect(store().attach(a.id,v.item.id)).rejects.toMatchObject({statusCode:403})
    await expect(store().install(a.workspaceId,v.item.id)).rejects.toMatchObject({statusCode:403})
    await store().install(room.workspace_id,v.item.id)
    await expect(store().resolvePrivate(a.id,room.workspace_id)).rejects.toMatchObject({statusCode:403})
    await expect(store(other).get(v.item.id)).rejects.toMatchObject({statusCode:404})
  })
  it('rolls back publication and installation when immutable audit insertion fails',async()=>{
    const a=await agent(),v=await store().publish(input())
    await owner.query(`CREATE FUNCTION public.catalog_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'audit fixture';END $f$;
      CREATE TRIGGER catalog_audit_failure BEFORE INSERT ON public.catalog_events FOR EACH ROW EXECUTE FUNCTION public.catalog_audit_failure()`)
    const draft=input()
    try{
      await expect(store().publish(draft)).rejects.toThrow()
      await expect(store().install(a.workspaceId,v.item.id)).rejects.toThrow()
      expect((await owner.query('SELECT id FROM public.catalog_items WHERE id=$1',[draft.id])).rowCount).toBe(0)
      expect((await owner.query('SELECT id FROM public.catalog_installs')).rowCount).toBe(0)
    }finally{await owner.query('DROP TRIGGER catalog_audit_failure ON public.catalog_events;DROP FUNCTION public.catalog_audit_failure()')}
  })
  it('enforces RLS after account revocation and retains tombstones without exposing deleted artifacts',async()=>{
    const v=await store().publish(input())
    const deleted=await store().lifecycle(v.item.id,'deleted',v.item.revision)
    expect(deleted.lifecycle_status).toBe('deleted')
    await expect(store().artifact(v.item.id)).rejects.toMatchObject({statusCode:409})
    await expect(store().publish(input({id:v.item.id,version:'2.0',expectedRevision:deleted.revision}))).rejects.toMatchObject({statusCode:409})
    await store().publish(input())
    await database.withScope(bob,async c=>{
      expect((await c.query('SELECT id FROM public.catalog_items')).rows).toHaveLength(1)
      await owner.query("UPDATE public.users SET status='suspended' WHERE id=2")
      expect((await c.query('SELECT id FROM public.catalog_items')).rows).toHaveLength(0)
    })
    const policies=(await owner.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY($1::text[])",[postgresCatalogTables])).rows
    expect(policies).toHaveLength(postgresCatalogTables.length)
    expect(policies.every(p=>p.relrowsecurity&&p.relforcerowsecurity)).toBe(true)
  })
  it('rechecks workspace governance after waiting for a concurrent permission downgrade',async()=>{
    const collab=new PostgresCollaborationStore(database,alice),space=await collab.createWorkspace('Catalog review')
    await collab.addMember(space.id,2,'manager')
    await owner.query("UPDATE public.memberships SET role='admin' WHERE id='bob-a'")
    const draft=await store().publish(input({scope:'workspace',workspaceId:space.id})),connection=await owner.connect()
    let pending:Promise<unknown>|undefined
    try{
      await connection.query('BEGIN');await connection.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337955))',['org-a:'+space.id])
      pending=store(bob).lifecycle(draft.item.id,'suspended',draft.item.revision).then(value=>({value}),error=>({error}))
      const deadline=Date.now()+5000;let waiting=false
      while(Date.now()<deadline){
        waiting=Boolean((await owner.query("SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event='advisory' AND query LIKE '%1937337955%'",[role])).rowCount)
        if(waiting)break;await new Promise(resolve=>setTimeout(resolve,20))
      }
      expect(waiting).toBe(true)
      await connection.query("UPDATE public.workspace_members SET role='viewer',version=version+1 WHERE workspace_id=$1 AND user_id=2",[space.id]);await connection.query('COMMIT')
      expect(await pending).toMatchObject({error:{statusCode:403}})
      expect((await store().get(draft.item.id)).lifecycle_status).toBe('active')
    }finally{await connection.query('ROLLBACK');connection.release();await pending;await owner.query("UPDATE public.memberships SET role='member' WHERE id='bob-a'")}
  })
})

const request=(path:string,value?:unknown,method=value===undefined?'GET':'POST',user=1)=>app.request('http://localhost/api'+path,{method,
  headers:{Authorization:'Bearer '+tokens.get(user),...(value===undefined?{}:{'Content-Type':'application/json'})},...(value===undefined?{}:{body:JSON.stringify(value)})})
const catalog='/hub/catalog'
const packageBytes=(id:string,version='1.0.0')=>Buffer.from(zipSync({'SKILL.md':Buffer.from(`---\nname: Research\ndescription: Research with citations\nid: ${id}\nversion: ${version}\n---\nInstructions\n`),'references/说明.md':Buffer.from('Reference content')},{mtime:new Date('2020-01-01T00:00:00Z')}))
const upload=(id:string,options:{user?:number;version?:string;scope?:string;expected?:number;bytes?:Buffer}={})=>{
  const form=new FormData();form.set('mode','zip');form.set('archive',new File([new Uint8Array(options.bytes??packageBytes(id,options.version))],'research.zip'))
  if(options.scope)form.set('scope',options.scope);if(options.expected)form.set('expected_revision',String(options.expected))
  return app.request('http://localhost/api'+catalog+'/skills/publish',{method:'POST',headers:{Authorization:'Bearer '+tokens.get(options.user??1)},body:form})
}

describe('PostgreSQL catalog HTTP publication, downloads and grants',()=>{
  it('publishes MCP versions with review isolation and reads only the explicitly pinned approved configuration',async()=>{
    const body={id:'docs-mcp',name:'Docs',version:'1',url:'https://mcp.example.com/v1',transport:'sse'}
    const published=await request(catalog+'/mcps/publish',body,'POST',2)
    expect(published.status).toBe(201)
    const draft=await published.json(),path=catalog+'/mcps/docs-mcp/runtime?version_id='+draft.version.id
    expect(draft.version.review_status).toBe('pending')
    expect((await request(path,undefined,'GET',2)).status).toBe(409)
    expect((await request(path,undefined,'GET',3)).status).toBe(404)
    await store().review(body.id,draft.version.id,'approved',draft.item.revision,1)
    const first=await(await request(path)).json()
    expect(first).toMatchObject({id:body.id,version:'1',url:body.url,transport:'sse',review_revision:2})
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect((await request(catalog+'/mcps/docs-mcp/runtime')).status).toBe(422)
    expect((await request(catalog+'/mcps/docs-mcp/runtime?version=1')).status).toBe(422)
    const current=await store().get(body.id)
    const second=await request(catalog+'/mcps/publish',{...body,version:'2',url:'https://mcp.example.com/v2',expected_revision:current.revision},'POST',2)
    expect(second.status).toBe(201)
    expect(await(await request(path)).json()).toEqual(first)
    expect((await request(catalog+'/mcps/publish',{...body,version:'3',expected_revision:current.revision},'POST',2)).status).toBe(409)
    await store().review(body.id,draft.version.id,'revoked',(await store().get(body.id)).revision,2,'Withdraw endpoint')
    expect((await request(path)).status).toBe(409)
  })
  it('rejects credential-bearing MCP endpoints and invalid publication targets without inserting records',async()=>{
    for(const url of ['file:///etc/passwd','https://user:pass@example.com','https://example.com/?token=secret','https://example.com/#secret','not-a-url']){
      expect((await request(catalog+'/mcps/publish',{id:'bad-mcp',name:'Bad',version:'1',url})).status).toBe(422)
    }
    expect((await request(catalog+'/mcps/publish',{id:'bad-mcp',item_id:'different',name:'Bad',version:'1',url:'https://example.com'})).status).toBe(422)
    expect((await store().list({mode:'mine'})).items).toEqual([])
  })
  it('pins MCP installations and bindings and requires renewed grants after suspension',async()=>{
    const a=await agent(),v1=await store().publish(input({kind:'mcp',blob:undefined,metadata:{url:'https://example.com/v1'}}))
    const installed=await store().install(a.workspaceId,v1.item.id,v1.version.id)
    const bound=await store().bind(a.id,a.workspaceId,v1.item.id)
    await store().publish(input({id:v1.item.id,kind:'mcp',blob:undefined,version:'2',expectedRevision:v1.item.revision,metadata:{url:'https://example.com/v2'}}))
    expect((await store().resolvePrivate(a.id,a.workspaceId)).valid).toMatchObject([{kind:'mcp',version_id:v1.version.id,metadata:{url:'https://example.com/v1'}}])
    const suspended=await store().lifecycle(v1.item.id,'suspended',(await store().get(v1.item.id)).revision)
    await expect(store().mcpConfiguration(v1.item.id,v1.version.id)).rejects.toMatchObject({statusCode:409})
    await store().lifecycle(v1.item.id,'active',suspended.revision)
    expect((await store().resolvePrivate(a.id,a.workspaceId)).valid).toEqual([])
    expect((await store().bindings(a.id,a.workspaceId)).items[0].usable).toBe(false)
    await store().install(a.workspaceId,v1.item.id,v1.version.id,rev(installed))
    expect((await store().bindings(a.id,a.workspaceId)).items[0].usable).toBe(false)
    await store().bind(a.id,a.workspaceId,v1.item.id,rev(bound))
    expect((await store().bindings(a.id,a.workspaceId)).items[0].usable).toBe(true)
    await expect(store().attach(a.id,v1.item.id)).rejects.toMatchObject({statusCode:403})
  })
  it('keeps binding receipts across removal and reports invalidated workspace grants without reviving them',async()=>{
    const a=await agent(),published=await(await upload('binding-cycle')).json(),item=published.item.id
    const path='/agents/'+a.id+'/portable-skills',workspace='/agents/'+a.id+'/catalog-bindings'
    const attached=await(await request(path,{catalog_item_id:item,version_id:published.version.id})).json()
    expect((await request(path+'/'+attached.id,{expected:rev(attached)},'DELETE')).status).toBe(200)
    expect((await(await request(path)).json()).items).toEqual([])
    const removed=(await(await request(path+'?include_disabled=true')).json()).items[0]
    expect(removed).toMatchObject({enabled:false,usable:false,revision:attached.revision+1})
    expect((await request(path+'?include_disabled=true',undefined,'GET',2)).status).toBe(404)
    const reattached=await request(path,{catalog_item_id:item,version_id:published.version.id,expected:rev(removed)})
    expect(reattached.status).toBe(201)
    expect((await request(path+'/'+attached.id,{expected:rev(removed)},'DELETE')).status).toBe(409)
    const install=await(await request(catalog+'/items/'+item+'/install',{workspace_id:a.workspaceId})).json()
    const binding=await(await request(workspace,{workspace_id:a.workspaceId,catalog_item_id:item})).json()
    const read=async()=>(await(await request(workspace+'?workspace_id='+a.workspaceId)).json()).items[0]
    expect(await read()).toMatchObject({enabled:true,usable:true,version:'1.0.0'})
    const uninstalled=await(await request(catalog+'/items/'+item+'/install',{workspace_id:a.workspaceId,expected:rev(install)},'DELETE')).json()
    expect(await read()).toMatchObject({enabled:true,usable:false})
    expect((await request(catalog+'/items/'+item+'/install',{workspace_id:a.workspaceId,expected:rev(uninstalled)})).status).toBe(201)
    expect(await read()).toMatchObject({usable:false})
    expect((await request(workspace,{workspace_id:a.workspaceId,catalog_item_id:item,expected:rev(binding)})).status).toBe(201)
    const current=await read();expect(current.usable).toBe(true)
    expect((await request(workspace+'/'+current.id,{workspace_id:a.workspaceId,expected:rev(binding)},'DELETE')).status).toBe(409)
    const unbound=await(await request(workspace+'/'+current.id,{workspace_id:a.workspaceId,expected:rev(current)},'DELETE')).json()
    expect(await read()).toMatchObject({enabled:false,usable:false})
    expect((await request(workspace,{workspace_id:a.workspaceId,catalog_item_id:item,expected:rev(unbound)})).status).toBe(201)
    expect(await read()).toMatchObject({enabled:true,usable:true})
  },45_000)
  it('updates the selected skill only and rejects stale publication before blob writes',async()=>{
    const first=await(await upload('selected-skill')).json()
    const update=async(id:string)=>{
      const form=new FormData();form.set('mode','zip');form.set('archive',new File([new Uint8Array(packageBytes(id,'2.0.0'))],'skill.zip'))
      form.set('item_id','selected-skill');form.set('expected_revision',String(first.item.revision))
      return app.request('http://localhost/api'+catalog+'/skills/publish',{method:'POST',headers:{Authorization:'Bearer '+tokens.get(1)},body:form})
    }
    const count=putCount
    expect((await update('wrong-skill')).status).toBe(422);expect(putCount).toBe(count)
    expect((await update('selected-skill')).status).toBe(201)
    expect((await update('selected-skill')).status).toBe(409);expect(putCount).toBe(count+1)
  })
  it('serves the market and management contracts with scoped install receipts and stale-write protection',async()=>{
    const a=await agent(),published=await(await upload('market-contract')).json()
    const status=await request(catalog+'/status');expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({configured:true,root:null,skills:1,mcps:0})
    expect(await(await request(catalog+'/status',undefined,'GET',3)).json()).toMatchObject({skills:0})
    const mine=await(await request(catalog+'/me/items')).json(),item=mine.items[0]
    expect(item).toMatchObject({id:'market-contract',revision:published.item.revision,version_id:published.version.id,has_pending_version:false})
    const install=await(await request(catalog+'/items/'+item.id+'/install',{workspace_id:a.workspaceId,version_id:item.version_id})).json()
    expect((await(await request(catalog+'/installs')).json()).items).toEqual([expect.objectContaining({item_id:item.id,revision:install.revision,grant_id:install.grant_id})])
    expect((await(await request(catalog+'/installs',undefined,'GET',2)).json()).items).toEqual([])
    expect((await(await request(catalog+'/installs',undefined,'GET',3)).json()).items).toEqual([])
    const version=(await(await request(catalog+'/items/'+item.id+'/versions')).json()).items[0]
    expect((await request(catalog+'/items/'+item.id+'/versions/'+version.id+'/review',{status:'revoked',reason:'withdraw version',item_revision:item.revision,review_revision:version.review_revision})).status).toBe(200)
    expect((await request(catalog+'/items/'+item.id,{lifecycle_status:'unlisted',expected_revision:item.revision},'PATCH')).status).toBe(409)
    const current=await(await request(catalog+'/items/'+item.id)).json()
    expect((await request(catalog+'/items/'+item.id,{lifecycle_status:'unlisted',expected_revision:current.revision},'PATCH')).status).toBe(200)
    expect((await request(catalog+'/items/'+item.id+'/install',{workspace_id:a.workspaceId,expected:rev(install)},'DELETE')).status).toBe(200)
    expect((await request(catalog+'/items/'+item.id+'/install',{workspace_id:a.workspaceId,expected:rev(install)},'DELETE')).status).toBe(409)
  })
  it('publishes and downloads actual skill bytes through authenticated routes without SQLite',async()=>{
    expect(()=>getDatabase()).toThrow()
    const response=await upload('http-skill');expect(response.status).toBe(201)
    const result=await response.json();expect(result.version).toMatchObject({item_id:'http-skill',review_status:'approved',name:'Research'})
    expect(result.version).not.toHaveProperty('blob_ref');expect(result.item).not.toHaveProperty('owner_user_id')
    const listing=await request(catalog+'/skills?limit=1');expect(listing.status).toBe(200)
    expect((await listing.json()).items[0]).toMatchObject({id:'http-skill',name:'Research'})
    const versions=await(await request(catalog+'/items/http-skill/versions')).json();expect(versions.items[0]).not.toHaveProperty('blob_ref')
    const download=await request(catalog+'/skills/http-skill/download',undefined,'GET',2)
    expect(download.status).toBe(200);expect(download.headers.get('Cache-Control')).toContain('no-store')
    expect(Buffer.from(await download.arrayBuffer())).toEqual(packageBytes('http-skill'))
  })
  it('hides another tenant library and prevents an invisible ID from being overwritten',async()=>{
    await upload('private-library')
    for(const path of ['/items/private-library','/items/private-library/versions','/skills/private-library/download'])expect((await request(catalog+path,undefined,'GET',3)).status).toBe(404)
    const response=await upload('private-library',{user:3,version:'2.0.0'})
    // Global IDs cannot be overwritten; an invisible existing ID produces a
    // database conflict on commit, so a preflight cannot reveal its ownership.
    expect([403,409]).toContain(response.status)
    expect((await store().get('private-library')).version).toBe('1.0.0')
    expect((await(await request(catalog+'/skills',undefined,'GET',3)).json()).items).toEqual([])
    expect((await app.request('http://localhost/api'+catalog+'/skills')).status).toBe(401)
  })
  it('lets platform reviewers inspect pending public bytes without exposing them to consumers',async()=>{
    const draft=await(await upload('public-review',{user:2,scope:'public'})).json()
    const path=catalog+'/skills/public-review/download?version_id='+draft.version.id
    expect((await request(path,undefined,'GET',3)).status).toBe(404)
    expect((await request(path,undefined,'GET',4)).status).toBe(200)
    expect((await request(catalog+'/items/public-review/versions/'+draft.version.id+'/review',{status:'approved',item_revision:draft.item.revision,review_revision:1},'POST',1)).status).toBe(403)
    const approved=await request(catalog+'/items/public-review/versions/'+draft.version.id+'/review',{status:'approved',item_revision:draft.item.revision,review_revision:1},'POST',4)
    expect(approved.status).toBe(200);expect((await request(path,undefined,'GET',3)).status).toBe(200)
  })
  it('pins HTTP installs and private bindings and rejects stale mutation versions',async()=>{
    const a=await agent(),v1=await(await upload('http-grants')).json(),v2=await(await upload('http-grants',{version:'2.0.0',expected:v1.item.revision})).json()
    expect((await upload('http-grants',{version:'3.0.0',expected:v1.item.revision})).status).toBe(409)
    const install=await request(catalog+'/items/http-grants/install',{workspace_id:a.workspaceId,version_id:v1.version.id});expect(install.status).toBe(201)
    const installed=await install.json();expect(installed.version_id).toBe(v1.version.id)
    expect((await request(catalog+'/items/http-grants/install',{workspace_id:a.workspaceId,version_id:v2.version.id})).status).toBe(409)
    const path='/agents/'+a.id+'/portable-skills',attached=await(await request(path,{catalog_item_id:'http-grants',version_id:v1.version.id})).json()
    expect((await request(path,undefined,'GET',2)).status).toBe(404)
    expect((await request(path+'/'+attached.id,{expected:rev(attached)},'DELETE')).status).toBe(200)
    expect((await request(path+'/'+attached.id,{expected:rev(attached)},'DELETE')).status).toBe(409)
    const binding=await request('/agents/'+a.id+'/catalog-bindings',{workspace_id:a.workspaceId,catalog_item_id:'http-grants'});expect(binding.status).toBe(201)
    expect((await request(catalog+'/items/http-grants/install',{workspace_id:a.workspaceId,expected:rev(installed)},'DELETE')).status).toBe(200)
    expect((await store().resolvePrivate(a.id,a.workspaceId)).invalid).toHaveLength(1)
    const bound=await binding.json()
    expect((await request('/agents/'+a.id+'/catalog-bindings/'+bound.id,{workspace_id:a.workspaceId,expected:rev(bound)},'DELETE')).status).toBe(200)
    expect((await store().bindings(a.id,a.workspaceId)).items[0].enabled).toBe(false)
  })
  it('rechecks catalog authorization and review state after slow blob reads',async()=>{
    const draft=await(await upload('revoked-read')).json()
    onGet=async()=>{onGet=undefined;await store().lifecycle(draft.item.id,'suspended',draft.item.revision)}
    const download=await request(catalog+'/skills/revoked-read/download',undefined,'GET',2)
    expect([403,404,409]).toContain(download.status);expect(await download.text()).not.toContain('Instructions')
    const v=await(await upload('removed-reader')).json()
    onGet=async()=>{onGet=undefined;await owner.query("UPDATE public.memberships SET status='removed' WHERE id='bob-a'")}
    const revoked=await request(catalog+'/skills/'+v.item.id+'/download',undefined,'GET',2)
    expect([403,404]).toContain(revoked.status)
  })
  it('refuses corrupt stored blobs and never publishes unverified upload metadata',async()=>{
    onPut=async()=>{for(const ref of bytesByRef.keys())bytesByRef.set(ref,Buffer.from('corrupt'))}
    expect((await upload('corrupt-upload')).status).toBe(500)
    expect((await owner.query("SELECT id FROM public.catalog_items WHERE id='corrupt-upload'")).rowCount).toBe(0)
    onPut=undefined;const v=await(await upload('corrupt-download')).json()
    const row=(await owner.query('SELECT blob_ref FROM public.catalog_versions WHERE id=$1',[v.version.id])).rows[0]
    bytesByRef.set(row.blob_ref,Buffer.from('tampered'))
    expect((await request(catalog+'/skills/corrupt-download/download')).status).toBe(500)
  })
  it('rechecks membership at publication after blob storage and keeps metadata atomic',async()=>{
    onPut=async()=>{onPut=undefined;await owner.query("UPDATE public.memberships SET status='removed' WHERE id='bob-a'")}
    expect([403,404]).toContain((await upload('revoked-upload',{user:2})).status)
    expect(bytesByRef.size).toBe(1);expect((await owner.query("SELECT id FROM public.catalog_items WHERE id='revoked-upload'")).rowCount).toBe(0)
  })
  it('rejects malformed archives and forged fields before a blob is published',async()=>{
    expect((await upload('invalid',{bytes:Buffer.from('invalid zip')})).status).toBe(422)
    const form=new FormData();form.set('mode','zip');form.set('blob_ref','catalog/arbitrary.zip');form.set('archive',new File([new Uint8Array(packageBytes('invalid'))],'skill.zip'))
    expect((await app.request('http://localhost/api'+catalog+'/skills/publish',{method:'POST',headers:{Authorization:'Bearer '+tokens.get(1)},body:form})).status).toBe(422)
    expect(putCount).toBe(0)
    expect((await request(catalog+'/items/unknown/install',{workspace_id:'x',expected:{revision:1,grant_id:'forged'}})).status).toBe(422)
  })
  it('publishes folder manifests and enforces the request body limit before processing files',async()=>{
    const form=new FormData();form.set('mode','folder');form.set('manifest',JSON.stringify({files:[{path:'example/SKILL.md'}]}))
    form.append('files',new File(['---\nname: Folder\ndescription: Folder instructions\nid: folder-skill\n---\nBody'],'SKILL.md'))
    const response=await app.request('http://localhost/api'+catalog+'/skills/publish',{method:'POST',headers:{Authorization:'Bearer '+tokens.get(1)},body:form})
    expect(response.status).toBe(201);expect((await response.json()).version).toMatchObject({item_id:'folder-skill',name:'Folder'})
    const oversized=await app.request('http://localhost/api'+catalog+'/skills/publish',{method:'POST',headers:{Authorization:'Bearer '+tokens.get(1),'Content-Length':String(52*1024*1024)},body:'too large'})
    expect(oversized.status).toBe(413)
    expect(putCount).toBe(1)
  })
  it('bounds concurrent upload work and releases admission slots after completion',async()=>{
    let started=0,release!:()=>void,ready!:()=>void
    const held=new Promise<void>(resolve=>release=resolve),entered=new Promise<void>(resolve=>ready=resolve)
    onPut=async()=>{if(++started===2)ready();await held}
    const first=upload('concurrent-one'),second=upload('concurrent-two')
    try{
      await entered
      const rejected=await upload('concurrent-three');expect(rejected.status).toBe(429);expect(rejected.headers.get('Retry-After')).toBe('2')
    }finally{onPut=undefined;release();await Promise.all([first,second])}
    expect((await first).status).toBe(201);expect((await second).status).toBe(201)
    expect((await upload('concurrent-three')).status).toBe(201)
  })
})
