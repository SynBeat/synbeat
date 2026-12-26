import {createHash,randomBytes} from 'node:crypto'
import {serve} from '@hono/node-server'
import {afterAll,beforeAll,beforeEach,describe,expect,it} from 'vitest'
import {createAccessToken,getPasswordHashAsync,getDatabase,type AuthUserRow} from '@synbeat/core'
import {PostgresWorkDiscussionStore,PostgresWorkflowStore,createPostgresPool,migratePostgres,grantPostgresKnowledgeRole,grantPostgresConversationRole,grantPostgresIdentityRole,grantPostgresCollaborationRole,
  PostgresExecutionStore,PostgresDatabase,PostgresIdentityStore,PostgresConversationStore,PostgresCollaborationStore,PostgresHubEventStore,grantPostgresExecutionRole,postgresTenantTables,type TenantScope} from '@synbeat/core/postgres'
import {createPostgresIdentityApp} from '../postgresApp.js'

const adminUrl=process.env.SYNBEAT_PG_TEST_ADMIN_URL
if (!adminUrl||!['127.0.0.1','localhost','[::1]'].includes(new URL(adminUrl).hostname)) throw new Error('Run pnpm test:postgres on an isolated local server.')
const dbName='synbeat_shared_'+randomBytes(8).toString('hex'),dataRole=dbName+'_data',identityRole=dbName+'_identity',password=randomBytes(24).toString('hex')
let control:ReturnType<typeof createPostgresPool>,owner:typeof control,data:typeof control,accounts:typeof control
let database:PostgresDatabase,identity:PostgresIdentityStore,server:ReturnType<typeof serve>,origin:string,runtimeUrl:string,created=false,roles:string[]=[]
let alice:AuthUserRow,bob:AuthUserRow,eve:AuthUserRow,aliceToken:string,bobToken:string,eveToken:string,otherToken:string
let aliceScope:TenantScope,bobScope:TenantScope,eveScope:TenantScope,otherScope:TenantScope
const directBlobs=new Map<string,Buffer>()
const repo=(scope=aliceScope)=>new PostgresCollaborationStore(database,scope)
const privateRepo=(scope=aliceScope)=>new PostgresConversationStore(database,scope)
const request=(path:string,body?:unknown,method=body===undefined?'GET':'POST',token=aliceToken)=>fetch(origin+'/api'+path,{method,
  headers:{Authorization:`Bearer ${token}`,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})})
const roomPath=(id:string)=>'/hub/rooms/'+id
const send=(id:string,key='message-1',scope=aliceScope)=>repo(scope).postMessage(id,{requestId:key,text:'群聊内容 '+key})
const fixture=()=>repo().createRoom({name:'共享项目群',userIds:[bob.id]})
beforeAll(async()=> {
  control=createPostgresPool(adminUrl!,{max:2});await control.query(`CREATE DATABASE "${dbName}"`);created=true
  for (const name of [dataRole,identityRole]) {await control.query(`CREATE ROLE "${name}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);roles.push(name)}
  const url=new URL(adminUrl!);url.pathname='/'+dbName;owner=createPostgresPool(url.toString(),{max:4});await migratePostgres(owner)
  await grantPostgresKnowledgeRole(owner,dataRole);await grantPostgresConversationRole(owner,dataRole);await grantPostgresCollaborationRole(owner,dataRole);await grantPostgresIdentityRole(owner,identityRole)
  await grantPostgresExecutionRole(owner,dataRole)
  url.username=dataRole;url.password=password;runtimeUrl=url.toString();data=createPostgresPool(runtimeUrl,{max:8})
  url.username=identityRole;accounts=createPostgresPool(url.toString(),{max:4})
  database=await PostgresDatabase.connect(data);identity=await PostgresIdentityStore.connect(accounts)
  const passwordHash=await getPasswordHashAsync('collaboration-fixture')
  alice=await identity.register({username:'shared_alice',email:'a@example.test',passwordHash})
  bob=await identity.register({username:'shared_bob',email:'b@example.test',passwordHash})
  eve=await identity.register({username:'shared_eve',email:'e@example.test',passwordHash})
  await owner.query("INSERT INTO public.organizations(id,slug,name) VALUES ('org-a','a','A'),('org-b','b','B')")
  await owner.query(`INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES ('a-a','org-a',$1,'owner'),('b-a','org-a',$2,'member'),('e-a','org-a',$3,'admin'),('a-b','org-b',$1,'owner')`,[alice.id,bob.id,eve.id])
  await owner.query("UPDATE public.users SET role='admin' WHERE id=$1",[eve.id])
  aliceScope={organizationId:'org-a',userId:alice.id};bobScope={organizationId:'org-a',userId:bob.id};eveScope={organizationId:'org-a',userId:eve.id};otherScope={organizationId:'org-b',userId:alice.id}
  const token=(user:AuthUserRow,org:string)=>createAccessToken({sub:user.username,uid:user.publicId,org_id:org,ver:0})
  aliceToken=await token(alice,'org-a');bobToken=await token(bob,'org-a');eveToken=await token(eve,'org-a');otherToken=await token(alice,'org-b')
  const app=createPostgresIdentityApp(identity,database,{name:'local',put:async(kind,_name,bytes)=>{const sha256=createHash('sha256').update(bytes).digest('hex'),ref=`${kind}/${sha256.slice(0,24)}.bin`;directBlobs.set(ref,bytes);return {ref,path:ref,sha256,size:bytes.length,kind}},get:async ref=>directBlobs.get(ref)??null})
  await new Promise<void>(resolve=>{server=serve({fetch:app.fetch,hostname:'127.0.0.1',port:0},info=>{origin=`http://127.0.0.1:${info.port}`;resolve()})})
},60_000)
beforeEach(async()=> {
  directBlobs.clear()
  await owner.query(`TRUNCATE ${postgresTenantTables.map(t=>'public.'+t).join(',')} RESTART IDENTITY`)
  await owner.query("UPDATE public.users SET status='active';UPDATE public.memberships SET status='active'")
})

describe('PostgreSQL room history navigation',()=>{
  it.each(['collaboration','agent_team'] as const)('preserves unseen %s replies when acknowledging an older displayed snapshot',async kind=>{
    const agents=kind==='agent_team'?await Promise.all(['Steward','Worker'].map(name=>privateRepo().createAgent({name,harnessKind:'pi'}))):[]
    const room=kind==='agent_team'
      ?await repo().createRoom({name:'Unread team',conversationKind:kind,agentIds:agents.map(agent=>agent.id),stewardAgentId:agents[0].id})
      :await fixture()
    const displayed=await send(room.id,'displayed'),later=await send(room.id,'arrived-in-background')
    const summary=async()=>(await(await request(roomPath(room.id))).json())
    const read=async(sequence:number)=>request(roomPath(room.id)+'/messages/read',{last_read_sequence:sequence})
    expect((await summary()).unread_count).toBe(2)
    expect((await read(displayed.sequence)).status).toBe(200)
    expect((await summary()).unread_count).toBe(1)
    await read(0)
    expect((await summary()).unread_count).toBe(1)
    await read(later.sequence)
    expect((await summary()).unread_count).toBe(0)
    await send(room.id,'new-after-read')
    await read(displayed.sequence)
    expect((await summary()).unread_count).toBe(1)
  })
  it('reads an exact source and adjacent cursor pages through the authenticated routes',async()=>{
    const room=await fixture()
    const first=await send(room.id,'history-first'),target=await send(room.id,'history-target'),last=await send(room.id,'history-last')
    const path=roomPath(room.id)+'/messages'
    const response=await request(path+'/'+target.id,undefined,'GET',bobToken)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({id:target.id,sequence:target.sequence,text:target.text})
    expect(await (await request(path+'?limit=20&before='+target.sequence)).json()).toMatchObject({items:[{id:first.id}],has_more:false})
    expect(await (await request(path+'?limit=20&after='+target.sequence)).json()).toMatchObject({items:[{id:last.id}],has_more:false})
  })
  it('does not expose sources across rooms, organizations, or revoked membership',async()=>{
    const room=await fixture(),target=await send(room.id),other=await fixture()
    const path=roomPath(room.id)+'/messages/'+target.id
    expect((await request(roomPath(other.id)+'/messages/'+target.id)).status).toBe(404)
    expect((await request(path,undefined,'GET',otherToken)).status).toBe(404)
    expect((await request(path,undefined,'GET',eveToken)).status).toBe(404)
    await owner.query("UPDATE public.memberships SET status='removed' WHERE user_id=$1 AND organization_id='org-a'",[bob.id])
    expect((await request(path,undefined,'GET',bobToken)).status).toBe(403)
  })
})

describe('PostgreSQL room message pins',()=>{
  it('pins idempotently, retains older pins across pagination and publishes durable refresh events',async()=>{
    const room=await fixture(),first=await send(room.id,'first')
    for(let i=0;i<4;i++)await send(room.id,'later-'+i)
    const path=roomPath(room.id)+'/messages/'+first.id
    const pinned=await request(path+'/pin',undefined,'POST');expect(pinned.status).toBe(200)
    expect(await pinned.json()).toMatchObject({id:first.id,pinned_by_user_id:alice.id,pinned_at:expect.any(String)})
    expect((await request(path+'/pin',undefined,'POST')).status).toBe(200)
    const page=await (await request(roomPath(room.id)+'/messages?limit=2',undefined,'GET',bobToken)).json()
    expect(page.items).toHaveLength(2);expect(page.items.some((m:any)=>m.id===first.id)).toBe(false)
    expect(page.pinned.map((m:any)=>m.id)).toEqual([first.id])
    const events=await new PostgresHubEventStore(database,bobScope).page('0')
    expect(events.items.filter(i=>i.event.type==='team.room.changed')).toHaveLength(2) // creation and pin
    const unpinned=await request(path+'/unpin',undefined,'POST');expect(await unpinned.json()).toMatchObject({pinned_at:null,pinned_by_user_id:null})
    expect((await repo().chatMessages(room.id)).pinned).toEqual([])
    expect((await repo().getMessage(room.id,first.id)).text).toBe(first.text)
  })
  it('serializes competing pins at the five-message limit and permits replacing a pin',async()=>{
    const room=await fixture(),messages=[]
    for(let i=0;i<7;i++)messages.push(await send(room.id,'pin-'+i))
    const results=await Promise.all(messages.map(m=>request(roomPath(room.id)+'/messages/'+m.id+'/pin',undefined,'POST')))
    expect(results.filter(r=>r.status===200)).toHaveLength(5);expect(results.filter(r=>r.status===422)).toHaveLength(2)
    const pinned=(await repo().chatMessages(room.id)).pinned
    await repo().pinMessage(room.id,pinned[0].id,false)
    const unpinned=messages.find(m=>!pinned.some(p=>p.id===m.id))!
    await repo().pinMessage(room.id,unpinned.id,true)
    expect((await repo().chatMessages(room.id)).pinned).toHaveLength(5)
  })
  it('denies members, outsiders, cross-room messages and archived writes without changing the transcript',async()=>{
    const room=await fixture(),other=await fixture(),message=await send(room.id)
    const path=roomPath(room.id)+'/messages/'+message.id+'/pin'
    expect((await request(path,undefined,'POST',bobToken)).status).toBe(403)
    expect((await request(path,undefined,'POST',eveToken)).status).toBe(404)
    expect((await request(path,undefined,'POST',otherToken)).status).toBe(404)
    expect((await request(roomPath(other.id)+'/messages/'+message.id+'/pin',undefined,'POST')).status).toBe(404)
    await repo().pinMessage(room.id,message.id,true)
    await repo().updateRoom(room.id,room.version,{archive:true})
    expect((await request(path.replace('/pin','/unpin'),undefined,'POST')).status).toBe(409)
    expect((await repo(bobScope).chatMessages(room.id)).pinned).toHaveLength(1)
    expect((await repo().getMessage(room.id,message.id)).text).toBe(message.text)
  })
  it('enforces pin isolation in SQL even without application filters',async()=>{
    const room=await fixture(),message=await send(room.id);await repo().pinMessage(room.id,message.id,true)
    expect((await database.withScope(otherScope,c=>c.query('SELECT * FROM public.team_room_pins'))).rows).toEqual([])
    await expect(database.withScope(bobScope,c=>c.query('DELETE FROM public.team_room_pins RETURNING *'))).resolves.toMatchObject({rowCount:0})
    await owner.query("UPDATE public.memberships SET status='removed' WHERE user_id=$1 AND organization_id='org-a'",[bob.id])
    await expect(repo(bobScope).chatMessages(room.id)).rejects.toMatchObject({statusCode:403})
  })
})

describe('PostgreSQL durable avatar events',()=>{
  const events=async(scope:TenantScope)=>(await new PostgresHubEventStore(database,scope).page('0')).items.filter(i=>i.event.type==='team.avatar.updated')
  it('publishes one metadata invalidation per active organization atomically with the avatar',async()=>{
    const avatar='data:image/png;base64,iVBORw0KGgo='
    const response=await request('/hub/auth/me/avatar',{avatar_data_url:avatar},'PATCH',aliceToken)
    expect(response.status).toBe(200)
    expect(await events(bobScope)).toHaveLength(1)
    expect((await events(bobScope))[0].event).toEqual({type:'team.avatar.updated',organization_id:'org-a'})
    expect(await events(otherScope)).toHaveLength(1)
    expect(await events({organizationId:'personal-'+bob.publicId,userId:bob.id})).toEqual([])
    await identity.updateAvatar(alice.id,avatar)
    expect(await events(bobScope)).toHaveLength(1)
    await owner.query("UPDATE public.memberships SET status='removed' WHERE user_id=$1 AND organization_id='org-b'",[alice.id])
    await identity.updateAvatar(alice.id,null)
    expect(await events(bobScope)).toHaveLength(2)
    expect((await owner.query("SELECT count(*)::int AS n FROM public.hub_event_outbox WHERE kind='team.avatar.updated' AND organization_id='org-b'")).rows[0].n).toBe(1)
  })
  it('rolls avatar events back with the account write and denies revoked readers',async()=>{
    const before=(await identity.identity(alice.id,'org-a')).avatar_data_url
    const client=await owner.connect()
    try{await client.query('BEGIN');await client.query('UPDATE public.users SET avatar_data_url=$1 WHERE id=$2',['rollback-fixture',alice.id])}
    finally{await client.query('ROLLBACK');client.release()}
    expect((await identity.identity(alice.id,'org-a')).avatar_data_url).toBe(before)
    expect(await events(bobScope)).toEqual([])
    await identity.updateAvatar(alice.id,'data:image/png;base64,iVBORw0KGgo=')
    await owner.query("UPDATE public.memberships SET status='removed' WHERE user_id=$1 AND organization_id='org-a'",[bob.id])
    await expect(events(bobScope)).rejects.toMatchObject({statusCode:403})
  })
})

describe('PostgreSQL work discussion notifications',()=>{
  const discussions=(scope=aliceScope)=>new PostgresWorkDiscussionStore(database,scope)
  const inbox=async(token=bobToken)=>(await(await request('/hub/runtime/notifications',undefined,'GET',token)).json()).items
  async function setup(){
    const room=await fixture(),graph={stations:[{id:'start',name:'Start',type:'start'},
      {id:'work',name:'Work',type:'human_task',actor_user:bob.username,hint:'Report'},
      {id:'end',name:'End',type:'end'}],edges:[{from:'start',to:'work'},{from:'work',to:'end'}]}
    const run=await new PostgresWorkflowStore(database,aliceScope).create(room.id,{title:'Discussion',graph,request_id:randomBytes(12).toString('hex')})
    return {room,...run}
  }
  it('shares discussion read cursors, keeps group reads separate and deduplicates message retries',async()=>{
    const f=await setup(),input={message:'first discussion',request_id:'discussion-first-request'}
    const first=await discussions().post(f.run_id,input);await discussions().post(f.run_id,input)
    await repo().postMessage(f.room.id,{requestId:'ordinary-message',text:'group text'})
    await repo(bobScope).markRead(f.room.id,1)
    const notice=(await inbox())[0];expect(await inbox()).toHaveLength(1)
    expect(notice).toMatchObject({kind:'work_item_message',source_type:'work_item',source_id:f.work_item_id,read_at:null,
      metadata:{room_id:f.room.id,run_id:f.run_id,work_item_id:f.work_item_id,message_id:first.id,view:'discussion'}})
    expect((await request('/hub/runtime/notifications/'+notice.id+'/read',{},'POST',bobToken)).status).toBe(200)
    expect((await discussions(bobScope).list(f.run_id)).unread_count).toBe(0)
    const second=await discussions().post(f.run_id,{message:'second discussion',request_id:'discussion-second-request'})
    expect((await inbox())[0].read_at).toBeNull()
    await discussions(bobScope).markRead(f.run_id,second.sequence)
    expect((await inbox()).every((n:any)=>n.read_at)).toBe(true)
    await request('/hub/runtime/notifications/clear',{scope:'read'},'POST',bobToken);expect(await inbox()).toEqual([])
    expect((await owner.query('SELECT last_read_sequence FROM public.team_room_read_cursors WHERE user_id=$1',[bob.id])).rows[0].last_read_sequence).toBe(1)
    expect(await inbox(aliceToken)).toEqual([]);expect(await inbox(eveToken)).toEqual([]);expect(await inbox(otherToken)).toEqual([])
  })
  it('keeps clear separate from read, hides revoked recipients and filters private refresh events',async()=>{
    const f=await setup();await discussions().post(f.run_id,{message:'notice',request_id:'discussion-notice-request'})
    const notice=(await inbox())[0]
    const events=async(scope:TenantScope)=>(await new PostgresHubEventStore(database,scope).page('0')).items.filter(i=>i.event.type==='notification.changed')
    expect(await events(bobScope)).toHaveLength(1);expect(await events(aliceScope)).toEqual([])
    await request('/hub/runtime/notifications/clear',{scope:'all'},'POST',bobToken)
    expect((await discussions(bobScope).list(f.run_id)).unread_count).toBe(1)
    await discussions().post(f.run_id,{message:'next',request_id:'discussion-next-request'})
    const next=(await inbox())[0];expect(next.id).not.toBe(notice.id)
    await repo().changeMember(f.room.workspace_id,bob.id,1,{remove:true})
    expect(await inbox()).toEqual([]);expect(await events(bobScope)).toEqual([])
    expect((await request('/hub/runtime/notifications/'+next.id+'/read',{},'POST',bobToken)).status).toBe(404)
    await discussions().post(f.run_id,{message:'after removal',request_id:'discussion-after-removal'})
    expect((await owner.query('SELECT count(*)::int AS n FROM public.notification_inbox')).rows[0].n).toBe(2)
  })
  it('rolls back discussion, sequence and events when notification insertion fails',async()=>{
    const f=await setup(),input={message:'atomic discussion',request_id:'discussion-atomic-request'}
    await owner.query(`CREATE FUNCTION public.fail_discussion_notice_fixture() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'discussion notice fixture'; END $f$;
      CREATE TRIGGER fail_discussion_notice_fixture BEFORE INSERT ON public.notification_inbox FOR EACH ROW EXECUTE FUNCTION public.fail_discussion_notice_fixture()`)
    try{await expect(discussions().post(f.run_id,input)).rejects.toThrow('discussion notice fixture')}
    finally{await owner.query('DROP TRIGGER fail_discussion_notice_fixture ON public.notification_inbox;DROP FUNCTION public.fail_discussion_notice_fixture()')}
    expect((await discussions().list(f.run_id)).items).toEqual([]);expect(await inbox()).toEqual([])
    expect((await owner.query("SELECT 1 FROM public.hub_event_outbox WHERE kind IN('work_item.message','notification.changed')")).rowCount).toBe(0)
    expect((await discussions().post(f.run_id,input)).sequence).toBe(1);expect(await inbox()).toHaveLength(1)
  })
})

describe('PostgreSQL human task notifications',()=>{
  const flows=(scope=aliceScope)=>new PostgresWorkflowStore(database,scope)
  const inbox=async(token=bobToken)=>(await(await request('/hub/runtime/notifications',undefined,'GET',token)).json()).items
  const tick=async(id:string)=>{await owner.query('UPDATE public.workflow_runs SET next_check_at=clock_timestamp() WHERE id=$1',[id]);await flows().reconcile()}
  async function setup(advance=true,reviewMode?:'all'|'any'){
    const room=await fixture(),graph={stations:[{id:'start',name:'Start',type:'start'},
      {id:'work',name:'报告',type:'human_task',actor_user:bob.username,hint:'Write report'},
      {id:'review',name:'Review',type:'approval_task',actor_user:alice.username,hint:'Review report',...(reviewMode?{approval_policy:{mode:reviewMode,approvers:[alice.username,bob.username]}}:{})},
      {id:'end',name:'End',type:'end'}],edges:[{from:'start',to:'work'},{from:'work',to:'review'},{from:'review',to:'end'}]}
    const run=await flows().create(room.id,{title:'通知测试',graph,request_id:randomBytes(12).toString('hex')})
    expect(await inbox()).toEqual([]);if(advance)await tick(run.run_id)
    return {room,...run}
  }
  it('notifies each ready round once and keeps reading separate from task submission and room cursors',async()=>{
    const f=await setup(),first=(await inbox())[0]
    expect(first).toMatchObject({kind:'task_assigned',source_type:'task',body:'报告',metadata:{room_id:f.room.id,work_item_id:f.work_item_id}})
    await tick(f.run_id);expect(await inbox()).toHaveLength(1)
    const response=await request('/hub/runtime/notifications/'+first.id+'/read',{},'POST',bobToken);expect(response.status).toBe(200)
    expect((await inbox())[0].read_at).not.toBeNull()
    let nodes=(await flows().get(f.run_id)).nodes,work=nodes.find(n=>n.station_id==='work')!
    expect(work.state).toBe('ready');expect((await owner.query('SELECT 1 FROM public.team_room_read_cursors')).rowCount).toBe(0)
    await flows(bobScope).complete(f.run_id,work.id,{version:work.version,action:'complete',message:'report'});await tick(f.run_id)
    const review=(await flows().get(f.run_id)).nodes.find(n=>n.station_id==='review')!
    await flows().complete(f.run_id,review.id,{version:review.version,action:'reject',message:'more evidence'})
    const notices=await inbox();expect(notices).toHaveLength(2);expect(notices[0]).toMatchObject({kind:'task_rework',read_at:null})
    expect(notices[0].source_id).not.toBe(first.source_id)
    await request('/hub/runtime/notifications/clear',{scope:'read'},'POST',bobToken);expect(await inbox()).toHaveLength(1)
    expect(await inbox(eveToken)).toEqual([]);expect(await inbox(otherToken)).toEqual([])
  })
  it('hides notifications after room revocation and publishes only recipient events',async()=>{
    const f=await setup(),notice=(await inbox())[0]
    const events=async(scope:TenantScope)=>(await new PostgresHubEventStore(database,scope).page('0')).items.filter(i=>i.event.type==='notification.changed')
    expect(await events(bobScope)).toHaveLength(1);expect(await events(aliceScope)).toEqual([])
    await repo().changeMember(f.room.workspace_id,bob.id,1,{remove:true})
    expect(await inbox()).toEqual([]);expect(await events(bobScope)).toEqual([])
    expect((await request('/hub/runtime/notifications/'+notice.id+'/read',{},'POST',bobToken)).status).toBe(404)
  })
  it('rolls back task readiness when notification creation fails and retries exactly once',async()=>{
    const f=await setup(false)
    await owner.query(`CREATE FUNCTION public.fail_task_notice_fixture() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'task notice fixture'; END $f$;
      CREATE TRIGGER fail_task_notice_fixture BEFORE INSERT ON public.notification_inbox FOR EACH ROW EXECUTE FUNCTION public.fail_task_notice_fixture()`)
    try{await expect(tick(f.run_id)).rejects.toThrow('task notice fixture')}
    finally{await owner.query('DROP TRIGGER fail_task_notice_fixture ON public.notification_inbox;DROP FUNCTION public.fail_task_notice_fixture()')}
    expect((await flows().get(f.run_id)).nodes.find(n=>n.station_id==='work')!.state).toBe('waiting')
    expect(await inbox()).toEqual([]);await tick(f.run_id);expect(await inbox()).toHaveLength(1)
  })
  const reviews=async(token=bobToken)=>(await inbox(token)).filter((n:any)=>n.kind==='task_review')
  async function readyReview(mode:'all'|'any'){
    const f=await setup(true,mode),work=(await flows().get(f.run_id)).nodes.find(n=>n.station_id==='work')!
    await flows(bobScope).complete(f.run_id,work.id,{version:work.version,action:'complete',message:'report'})
    await tick(f.run_id)
    return {...f,node:(await flows().get(f.run_id)).nodes.find(n=>n.station_id==='review')!}
  }
  it.each(['all','any'] as const)('notifies all reviewers for %s and resolves only the appropriate pending reminders',async mode=>{
    const f=await readyReview(mode)
    expect(await reviews(aliceToken)).toHaveLength(1);expect(await reviews()).toHaveLength(1);expect(await reviews(eveToken)).toEqual([])
    expect((await reviews())[0]).toMatchObject({source_id:f.node.id,read_at:null,title:'任务等待你验收'})
    await tick(f.run_id);expect(await reviews()).toHaveLength(1)
    // Merely opening the notice cannot record an approval.
    await request('/hub/runtime/notifications/'+(await reviews())[0].id+'/read',{},'POST',bobToken)
    expect((await owner.query('SELECT 1 FROM public.workflow_reviews')).rowCount).toBe(0)
    await flows(bobScope).complete(f.run_id,f.node.id,{version:f.node.version,action:'complete',message:'approved'})
    const node=(await flows().get(f.run_id)).nodes.find(n=>n.id===f.node.id)!
    expect(node.state).toBe(mode==='all'?'ready':'completed')
    expect((await reviews())[0].read_at).not.toBeNull()
    if(mode==='all'){
      expect((await reviews(aliceToken))[0].read_at).toBeNull()
      await flows().complete(f.run_id,f.node.id,{version:node.version,action:'complete',message:'approved too'})
    }
    expect((await reviews(aliceToken))[0].read_at).not.toBeNull()
  })
  it('closes old review reminders on rejection and sends fresh reminders for the new round',async()=>{
    const f=await readyReview('all')
    await flows().complete(f.run_id,f.node.id,{version:f.node.version,action:'reject',message:'more evidence'})
    expect((await reviews())[0].read_at).not.toBeNull()
    const work=(await flows().get(f.run_id)).nodes.filter(n=>n.station_id==='work').at(-1)!
    await flows(bobScope).complete(f.run_id,work.id,{version:work.version,action:'complete',message:'revised report'});await tick(f.run_id)
    const notices=await reviews();expect(notices).toHaveLength(2);expect(notices[0].read_at).toBeNull();expect(notices[0].source_id).not.toBe(f.node.id)
    const run=await flows().get(f.run_id);await flows().control(f.run_id,'cancel',run.version)
    expect((await reviews()).every((n:any)=>n.read_at)).toBe(true)
  })
  it('marks the submitting reviewer read without consuming another reviewer reminder',async()=>{
    const f=await readyReview('all')
    await flows(bobScope).complete(f.run_id,f.node.id,{version:f.node.version,action:'complete',message:'approved'})
    expect((await reviews())[0].read_at).not.toBeNull();expect((await reviews(aliceToken))[0].read_at).toBeNull()
    await repo().changeMember(f.room.workspace_id,bob.id,1,{remove:true});expect(await reviews()).toEqual([])
  })
})

describe('PostgreSQL room announcements',()=>{
  const publish=(room:string,announcement:string,version=1,token=aliceToken)=>request(roomPath(room)+'/announcement',{announcement,version},'PATCH',token)
  const inbox=async(token=bobToken)=>(await(await request('/hub/runtime/notifications',undefined,'GET',token)).json()).items
  it('publishes one notification, deduplicates retries, keeps immutable history and clears/re-publishes',async()=>{
    const r=await fixture(),first=await publish(r.id,'首份公告');expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({announcement:'首份公告',announced_by:alice.username,version:2})
    expect((await publish(r.id,'首份公告')).status).toBe(200)
    const notice=(await inbox())[0];expect(notice).toMatchObject({kind:'room_announce',body:'首份公告',source_id:r.id,read_at:null})
    expect(await inbox(aliceToken)).toEqual([]);expect(await inbox(eveToken)).toEqual([])
    expect((await publish(r.id,'修改公告 @'+bob.username,2)).status).toBe(200)
    expect(await inbox()).toHaveLength(1);expect((await inbox())[0].body).toBe('首份公告')
    const messages=(await repo(bobScope).messages(r.id)).items
    expect(messages).toHaveLength(2);expect(messages[0]).toMatchObject({sender_type:'system',metadata:{event:'announcement_updated',announcement:'首份公告'}})
    await request('/hub/runtime/notifications/'+notice.id+'/read',{},'POST',bobToken)
    expect((await repo(bobScope).markRead(r.id,0)).last_read_sequence).toBe(messages[0].sequence)
    expect((await publish(r.id,'',3)).status).toBe(200)
    expect(await repo().getRoom(r.id)).toMatchObject({announcement:null,announced_by:null,announced_at:null,version:4})
    expect((await publish(r.id,'重新发布',4)).status).toBe(200);expect(await inbox()).toHaveLength(2)
    expect((await owner.query("SELECT 1 FROM public.hub_event_outbox WHERE kind='team.room.changed' AND room_id=$1",[r.id])).rowCount).toBe(5)
  })
  it('rejects nonmanagers, foreign organizations, stale concurrent edits and archived rooms',async()=>{
    const r=await fixture()
    expect((await publish(r.id,'forbidden',1,bobToken)).status).toBe(403)
    expect((await publish(r.id,'hidden',1,otherToken)).status).toBe(404)
    const responses=await Promise.all([publish(r.id,'a'),publish(r.id,'b')]);expect(responses.map(r=>r.status).sort()).toEqual([200,409])
    expect(await inbox()).toHaveLength(1)
    await expect(database.withScope(bobScope,c=>c.query("UPDATE public.team_rooms SET announcement='spoof' WHERE id=$1",[r.id]))).rejects.toMatchObject({code:'42501'})
    await repo().updateRoom(r.id,2,{archive:true})
    expect((await publish(r.id,'archive',3)).status).toBe(409)
  })
  it('rolls back announcement metadata and messages when recipient notification fails',async()=>{
    const r=await fixture()
    await owner.query(`CREATE FUNCTION public.fail_announcement_fixture() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'announcement fixture'; END $f$;
      CREATE TRIGGER fail_announcement_fixture BEFORE INSERT ON public.notification_inbox FOR EACH ROW EXECUTE FUNCTION public.fail_announcement_fixture()`)
    try{await expect(repo().updateAnnouncement(r.id,'rollback',1)).rejects.toThrow('announcement fixture')}
    finally{await owner.query('DROP TRIGGER fail_announcement_fixture ON public.notification_inbox;DROP FUNCTION public.fail_announcement_fixture()')}
    expect(await repo().getRoom(r.id)).toMatchObject({announcement:null,version:1,last_sequence:0})
    expect((await repo().messages(r.id)).items).toEqual([]);expect(await inbox()).toEqual([])
  })
})

describe('PostgreSQL unified notification inbox',()=>{
  const inbox=async(token=bobToken,before?:string)=>(await(await request('/hub/runtime/notifications'+(before?'?before='+before:''),undefined,'GET',token)).json())
  const mention=(room:string,key:string,text='@'+bob.username+' 请查看。')=>repo().postMessage(room,{requestId:key,text})
  it('creates mentions atomically once and excludes self, nonmembers, substrings and email addresses',async()=>{
    const r=await fixture()
    await mention(r.id,'skip',`mail@${bob.username} @${bob.username}suffix @@${bob.username} @${eve.username} @${alice.username}`)
    expect((await inbox()).items).toEqual([])
    const m=await mention(r.id,'mention');await mention(r.id,'mention')
    const items=(await inbox()).items
    expect(items).toHaveLength(1);expect(items[0]).toMatchObject({kind:'room_mention',source_type:'room',source_id:r.id,metadata:{room_id:r.id,message_id:m.id},read_at:null})
    expect((await inbox(aliceToken)).items).toEqual([]);expect((await inbox(eveToken)).items).toEqual([]);expect((await inbox(otherToken)).items).toEqual([])
    expect((await request('/hub/runtime/notifications/'+items[0].id+'/read',{},'POST',aliceToken)).status).toBe(404)
    await expect(mention(r.id,'mention','changed')).rejects.toMatchObject({statusCode:409})
    expect((await inbox()).items).toHaveLength(1)
  })
  it('shares room read cursors and dismisses notices without changing unread messages',async()=>{
    const r=await fixture();const first=await mention(r.id,'first');await mention(r.id,'second')
    await repo(bobScope).markRead(r.id,first.sequence)
    expect((await inbox()).items.filter((n:any)=>n.read_at)).toHaveLength(1)
    await request('/hub/runtime/notifications/clear',{scope:'read'},'POST',bobToken)
    let items=(await inbox()).items;expect(items).toHaveLength(1)
    await request('/hub/runtime/notifications/'+items[0].id,undefined,'DELETE',bobToken)
    expect((await inbox()).items).toEqual([])
    expect((await database.withScope(bobScope,c=>c.query('SELECT last_read_sequence FROM public.team_room_read_cursors'))).rows).toEqual([{last_read_sequence:1}])
    const third=await mention(r.id,'third');items=(await inbox()).items
    expect((await request('/hub/runtime/notifications/'+items[0].id+'/read',{},'POST',bobToken)).status).toBe(200)
    expect((await repo(bobScope).markRead(r.id,0)).last_read_sequence).toBe(third.sequence)
    expect((await inbox()).items[0].read_at).not.toBeNull()
    expect((await owner.query("SELECT 1 FROM public.hub_event_outbox WHERE kind='team.room.read' AND audience_user_id=$1",[bob.id])).rowCount).toBe(4)
  })
  it('hides room notifications on revocation and does not notify removed recipients',async()=>{
    const r=await fixture();await mention(r.id,'before');const n=(await inbox()).items[0]
    await repo().changeMember(r.workspace_id,bob.id,1,{remove:true})
    expect((await inbox()).items).toEqual([])
    expect((await request('/hub/runtime/notifications/'+n.id+'/read',{},'POST',bobToken)).status).toBe(404)
    await mention(r.id,'after')
    expect((await owner.query('SELECT 1 FROM public.notification_inbox WHERE room_id=$1',[r.id])).rowCount).toBe(1)
  })
  it('pages mixed direct and room notices with a single descending bigint cursor',async()=>{
    const r=await fixture()
    await owner.query('UPDATE public.team_rooms SET last_sequence=201 WHERE id=$1',[r.id])
    await owner.query(`INSERT INTO public.team_room_messages(id,organization_id,room_id,sequence,sender_user_id,request_id,payload_hash,body)
      SELECT 'page-'||i,'org-a',$1,i,$2,'page-'||i,repeat('a',64),$3 FROM generate_series(1,201) i`,[r.id,alice.id,'@'+bob.username])
    expect((await request('/hub/direct/'+bob.publicId+'/messages',{request_id:'mixed-direct-request-1',message:'direct'})).status).toBe(201)
    const first=await inbox();expect(first.items).toHaveLength(200);expect(first.items[0].kind).toBe('direct_message')
    const second=await inbox(bobToken,first.next_cursor);expect(second.items).toHaveLength(2);expect(second.next_cursor).toBeNull()
    const ids=[...first.items,...second.items].map((n:any)=>n.id);expect(new Set(ids).size).toBe(202)
    expect(ids.every((id:string,i:number)=>i===0||BigInt(id)<BigInt(ids[i-1]))).toBe(true)
    await request('/hub/runtime/notifications/clear',{scope:'all'},'POST',bobToken);expect((await inbox()).items).toEqual([])
  })
  it('rolls back the message and sequence if notification insertion fails',async()=>{
    const r=await fixture()
    await owner.query(`CREATE FUNCTION public.fail_notice_fixture() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'fixture'; END $f$;
      CREATE TRIGGER fail_notice_fixture BEFORE INSERT ON public.notification_inbox FOR EACH ROW EXECUTE FUNCTION public.fail_notice_fixture()`)
    try{await expect(mention(r.id,'rollback')).rejects.toThrow('fixture')}
    finally{await owner.query('DROP TRIGGER fail_notice_fixture ON public.notification_inbox;DROP FUNCTION public.fail_notice_fixture()')}
    expect((await repo().messages(r.id)).items).toEqual([]);expect((await inbox()).items).toEqual([])
    expect((await mention(r.id,'rollback')).sequence).toBe(1)
  })
  it('matches literal Unicode and punctuation names without regex expansion',async()=>{
    for(const [body,name,expected] of [['@小明，收到','小明',true],['(@a.b)','a.b',true],['@axb','a.b',false],['hi@b','b',false],['@@b','b',false],['@bob @b!','b',true],['@beyond','b',false]]){
      expect((await owner.query('SELECT public.synbeat_has_mention($1,$2) AS matched',[body,name])).rows[0].matched).toBe(expected)
    }
  })
})

describe('PostgreSQL direct attachments and inbox',()=>{
  const sendFile=async(key='attachment-request-1',bytes='file contents')=>{
    const form=new FormData();form.append('message','');form.append('request_id',key);form.append('files',new Blob([bytes],{type:'text/plain'}),'hello.txt')
    return fetch(origin+'/api/hub/direct/'+bob.publicId+'/messages',{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:form})
  }
  const inbox=async(token=bobToken)=>(await(await request('/hub/runtime/notifications',undefined,'GET',token)).json()).items
  it('publishes one immutable attachment, deduplicates retries and enforces both participant memberships on download',async()=>{
    const response=await sendFile();expect(response.status).toBe(201);const m=await response.json()
    expect(m.metadata.attachments).toEqual([{name:'hello.txt',size:13,type:'text/plain',path:m.id+'/0',workspace_id:'direct-attachment'}])
    expect((await sendFile()).status).toBe(200);expect((await sendFile('attachment-request-1','changed')).status).toBe(409)
    const url='/hub/direct/attachments/'+m.id+'/0'
    const download=await request(url,undefined,'GET',bobToken);expect(download.status).toBe(200);expect(await download.text()).toBe('file contents')
    expect(download.headers.get('content-disposition')).toContain('attachment;');expect(download.headers.get('cache-control')).toBe('no-store')
    expect((await request(url,undefined,'GET',eveToken)).status).toBe(404);expect((await request(url,undefined,'GET',otherToken)).status).toBe(404)
    await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id='org-a' AND user_id=$1",[bob.id])
    expect((await request(url)).status).toBe(404)
    expect((await owner.query('SELECT 1 FROM public.direct_messages')).rowCount).toBe(1)
  })
  it('rejects corrupt bytes and invalid attachment selectors without exposing storage refs',async()=>{
    const m=await(await sendFile()).json();expect(JSON.stringify(m)).not.toContain('sha256')
    for(const ref of directBlobs.keys())directBlobs.set(ref,Buffer.from('corrupt'))
    expect((await request('/hub/direct/attachments/'+m.id+'/0')).status).toBe(404)
    expect((await request('/hub/direct/attachments/'+m.id+'/10')).status).toBe(404)
  })
  it('shares the read cursor with the bell and clears notices without consuming unread messages',async()=>{
    const first=await(await sendFile()).json();await sendFile('attachment-request-2')
    const notices=await inbox();expect(notices).toHaveLength(2);expect(notices.every((n:any)=>n.read_at===null)).toBe(true);expect(await inbox(eveToken)).toEqual([])
    expect((await request('/hub/runtime/notifications/'+notices[0].id+'/read',{},'POST',eveToken)).status).toBe(404)
    await request('/hub/direct/'+alice.publicId+'/read',{message_id:first.id},'POST',bobToken)
    expect((await inbox()).filter((n:any)=>n.read_at)).toHaveLength(1)
    await request('/hub/runtime/notifications/clear',{scope:'read'},'POST',bobToken);expect(await inbox()).toHaveLength(1)
    await request('/hub/runtime/notifications/clear',{scope:'all'},'POST',bobToken);expect(await inbox()).toEqual([])
    expect((await(await request('/hub/direct/unreads',undefined,'GET',bobToken)).json()).items[0].count).toBe(1)
    await sendFile('attachment-request-3');const next=(await inbox())[0]
    expect((await request('/hub/runtime/notifications/'+next.id+'/read',{},'POST',bobToken)).status).toBe(200)
    expect((await(await request('/hub/direct/unreads',undefined,'GET',bobToken)).json()).items).toEqual([])
    expect((await inbox())[0].read_at).not.toBeNull()
  })
})
afterAll(async()=> {
  if (server) await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))
  try {await data?.end();await accounts?.end();await owner?.end();if (created) await control.query(`DROP DATABASE "${dbName}"`);for (const name of roles) await control.query(`DROP ROLE "${name}"`)}
  finally {await control?.end()}
},30_000)

describe('PostgreSQL direct text conversations',()=>{
  const path=(peer=bob.publicId)=>'/hub/direct/'+peer
  const sendText=(text='hello',key='request-0000000001',token=aliceToken,peer=bob.publicId)=>request(path(peer)+'/messages',{message:text,request_id:key},'POST',token)
  const unreads=async(token=bobToken)=>(await(await request('/hub/direct/unreads',undefined,'GET',token)).json()).items
  it('sends, replays and summarizes messages without marking GET history read',async()=>{
    const sent=await sendText();expect(sent.status).toBe(201);const message=await sent.json()
    expect(message).toMatchObject({text:'hello',user:alice.username,sequence:1,sender_type:'human'})
    const history=await request(path(alice.publicId)+'/messages',undefined,'GET',bobToken)
    expect(history.headers.get('cache-control')).toBe('no-store');expect((await history.json()).items).toEqual([expect.objectContaining({id:message.id})])
    expect(await unreads()).toEqual([{sender_user_id:alice.publicId,count:1}])
    const summary=await(await request('/hub/direct/conversations',undefined,'GET',bobToken)).json()
    expect(summary.items).toEqual([expect.objectContaining({peer_user_id:alice.publicId,unread:1,latest_message:expect.objectContaining({id:message.id})})])
    expect((await sendText()).status).toBe(200)
    expect((await sendText('changed')).status).toBe(409)
    expect((await owner.query('SELECT 1 FROM public.direct_messages')).rowCount).toBe(1)
    expect((await owner.query("SELECT 1 FROM public.hub_event_outbox WHERE kind='team.direct.message'")).rowCount).toBe(2)
  })
  it('rejects unknown peers and self-addressed messages inside the send transaction only',async()=>{
    const threads=async()=>(await owner.query('SELECT count(*)::int AS n FROM public.direct_threads')).rows[0].n as number
    const messages=async()=>(await owner.query('SELECT count(*)::int AS n FROM public.direct_messages')).rows[0].n as number
    const [t,m]=[await threads(),await messages()]
    expect((await sendText('hi','request-0000000002',aliceToken,'missing-person')).status).toBe(404)
    expect((await sendText('hi','request-0000000003',aliceToken,alice.publicId)).status).toBe(422)
    expect((await sendText('hi','request-0000000004',aliceToken,'x'.repeat(201))).status).toBe(422)
    expect([await threads(),await messages()]).toEqual([t,m])
    // A malformed identifier fails before any attachment would be stored.
    const form=new FormData();form.append('message','');form.append('request_id','request-0000000005');form.append('files',new Blob(['x'],{type:'text/plain'}),'x.txt')
    expect((await fetch(origin+'/api/hub/direct/'+encodeURIComponent('x'.repeat(201))+'/messages',{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:form})).status).toBe(422)
  })
  it('serializes concurrent writers and deduplicates concurrent retries',async()=>{
    const responses=await Promise.all(Array.from({length:6},()=>sendText()))
    expect(responses.filter(r=>r.status===201)).toHaveLength(1);expect(responses.filter(r=>r.status===200)).toHaveLength(5)
    const distinct=await Promise.all(Array.from({length:5},(_,n)=>sendText('text '+n,'distinct-request-'+n)))
    expect(distinct.every(r=>r.status===201)).toBe(true)
    expect((await owner.query('SELECT sequence FROM public.direct_messages ORDER BY sequence')).rows.map(r=>r.sequence)).toEqual([1,2,3,4,5,6])
  })
  it('advances only to an explicitly displayed message and never moves read state backwards',async()=>{
    const first=await(await sendText()).json(),second=await(await sendText('second','request-0000000002')).json()
    expect((await request(path(alice.publicId)+'/read',{message_id:first.id},'POST',bobToken)).status).toBe(200)
    expect(await unreads()).toEqual([{sender_user_id:alice.publicId,count:1}])
    await request(path(alice.publicId)+'/read',{message_id:second.id},'POST',bobToken)
    await request(path(alice.publicId)+'/read',{message_id:first.id},'POST',bobToken)
    expect(await unreads()).toEqual([])
    const other=await(await sendText('other','other-request-001',aliceToken,eve.publicId)).json()
    expect((await request(path(alice.publicId)+'/read',{message_id:other.id},'POST',bobToken)).status).toBe(404)
    expect((await owner.query("SELECT 1 FROM public.hub_event_outbox WHERE kind='team.direct.read'")).rowCount).toBe(2)
  })
  it('keeps direct content and events private from administrators and other organizations',async()=>{
    const message=await(await sendText('private body')).json(),events=new PostgresHubEventStore(database,bobScope)
    const page=await events.page('0');expect(page.items).toHaveLength(1)
    expect(page.items[0].event).toMatchObject({type:'team.direct.message',message_id:message.id,sender_user_id:alice.publicId,recipient_user_id:bob.publicId})
    expect(JSON.stringify(page)).not.toContain('private body')
    for(const scope of [eveScope,otherScope]){
      expect((await new PostgresHubEventStore(database,scope).page('0')).items).toEqual([])
      expect((await database.withScope(scope,c=>c.query('SELECT * FROM public.direct_messages'))).rows).toEqual([])
    }
    expect((await request(path(bob.publicId)+'/messages',undefined,'GET',otherToken)).status).toBe(404)
    await owner.query("UPDATE public.memberships SET status='removed' WHERE id='b-a'")
    expect((await sendText('revoked','revoked-request-1')).status).toBe(404)
    expect((await new PostgresHubEventStore(database,aliceScope).page('0')).items).toEqual([])
  })
  it('paginates history without gaps and refuses forged senders, cursors and self chat',async()=>{
    await sendText();await sendText('second','request-0000000002')
    const latest=await(await request(path()+'/messages?limit=1')).json();expect(latest.has_more).toBe(true)
    expect(latest.items[0].sequence).toBe(2)
    const older=await(await request(path()+'/messages?limit=1&before=2')).json();expect(older.items[0].sequence).toBe(1);expect(older.has_more).toBe(false)
    expect((await request(path()+'/messages',{message:'x',sender_user_id:eve.publicId})).status).toBe(422)
    expect((await request(path()+'/messages?limit=201')).status).toBe(422)
    expect((await sendText('x','request-0000000003',aliceToken,alice.publicId)).status).toBe(422)
    const thread=(await owner.query('SELECT id FROM public.direct_threads')).rows[0].id
    await expect(database.withScope(bobScope,c=>c.query('INSERT INTO public.direct_messages(id,organization_id,thread_id,sequence,sender_user_id,request_id,body) VALUES($1,$2,$3,2,$4,$5,$6)',
      ['forged','org-a',thread,alice.id,'forged-request','forged']))).rejects.toMatchObject({code:'42501'})
  })
})

describe('PostgreSQL organization contacts',()=>{
  const base='/hub/direct/contacts',contact=(id:string)=>base+'/'+encodeURIComponent(id)
  it('keeps contacts private, one-way and organization-scoped without granting workspace access',async()=>{
    const room=await fixture()
    expect((await request(contact(eve.publicId),{},'POST')).status).toBe(201)
    const response=await request(base);expect(response.headers.get('cache-control')).toBe('no-store')
    const list=await response.json();expect(list.items).toHaveLength(1)
    expect(list.items[0]).toMatchObject({user_id:eve.publicId,username:eve.username,membership_role:'admin',status:'active'})
    expect(list.items[0]).not.toHaveProperty('email');expect(list.items[0]).not.toHaveProperty('password_hash')
    for(const token of [bobToken,eveToken,otherToken])expect((await(await request(base,undefined,'GET',token)).json()).items).toEqual([])
    expect((await request(roomPath(room.id),undefined,'GET',eveToken)).status).toBe(404)
    expect((await owner.query('SELECT 1 FROM public.team_room_agents')).rowCount).toBe(0)
    expect((await database.withScope(bobScope,c=>c.query('SELECT * FROM public.team_contacts'))).rows).toEqual([])
    await expect(database.withScope(bobScope,c=>c.query('INSERT INTO public.team_contacts(organization_id,owner_user_id,contact_user_id) VALUES($1,$2,$3)',
      ['org-a',alice.id,eve.id]))).rejects.toMatchObject({code:'42501'})
  })
  it('deduplicates concurrent adds and returns the original timestamp',async()=>{
    const results=await Promise.all(Array.from({length:8},()=>request(contact(bob.publicId),{},'POST')))
    expect(results.map(r=>r.status)).toEqual(Array(8).fill(201))
    const rows=await Promise.all(results.map(r=>r.json()));expect(new Set(rows.map(r=>r.added_at)).size).toBe(1)
    expect((await owner.query('SELECT 1 FROM public.team_contacts')).rowCount).toBe(1)
    expect((await(await request(contact(bob.publicId),{},'POST')).json()).added_at).toBe(rows[0].added_at)
  })
  it('hides removed or disabled peers while allowing their saved contact to be removed',async()=>{
    await request(contact(bob.publicId),{},'POST');await request(contact(eve.publicId),{},'POST')
    await owner.query("UPDATE public.memberships SET status='removed' WHERE id='b-a'")
    await owner.query("UPDATE public.users SET status='disabled' WHERE id=$1",[eve.id])
    expect((await(await request(base)).json()).items).toEqual([])
    for(const id of [bob.publicId,eve.publicId]){
      expect((await request(contact(id),{},'POST')).status).toBe(404)
      expect((await request(contact(id),undefined,'DELETE')).status).toBe(200)
      expect((await request(contact(id),undefined,'DELETE')).status).toBe(200)
    }
    expect((await owner.query('SELECT 1 FROM public.team_contacts')).rowCount).toBe(0)
  })
  it('rejects self, missing and foreign-organization peers and revoked owners',async()=>{
    expect((await request(contact(alice.publicId),{},'POST')).status).toBe(422)
    expect((await request(contact('missing'),{},'POST')).status).toBe(404)
    expect((await request(contact(bob.publicId),{},'POST',otherToken)).status).toBe(404)
    await request(contact(bob.publicId),{},'POST')
    await owner.query("UPDATE public.memberships SET status='removed' WHERE id='a-a'")
    expect((await request(base)).status).toBe(403)
    expect((await request(contact(bob.publicId),undefined,'DELETE')).status).toBe(403)
  })
  it('paginates by exact SQL ids and validates cursors without offset duplicates',async()=>{
    await owner.query("ALTER SEQUENCE public.team_contacts_id_seq RESTART WITH 9007199254740993")
    await request(contact(bob.publicId),{},'POST');await request(contact(eve.publicId),{},'POST')
    const first=await(await request(base+'?limit=1')).json()
    expect(first.items.map((i:any)=>i.user_id)).toEqual([eve.publicId]);expect(first.next_cursor).toBe('9007199254740994')
    const next=await(await request(base+'?limit=1&before='+first.next_cursor)).json()
    expect(next.items.map((i:any)=>i.user_id)).toEqual([bob.publicId]);expect(next.next_cursor).toBeNull()
    for(const query of ['limit=0','limit=201','limit=x','before=-1','before=9223372036854775808'])expect((await request(base+'?'+query)).status).toBe(422)
  })
})

describe('PostgreSQL room invitation links',()=>{
  const path=(room:string)=>roomPath(room)+'/invitations'
  const create=async(room:string,combined=false,token=aliceToken)=>{
    const response=await request(path(room),{join_organization:combined},'POST',token)
    expect(response.status).toBe(201);expect(response.headers.get('cache-control')).toBe('no-store')
    return response.json()
  }
  const redeem=(code:string,token=eveToken,action='accept')=>request('/hub/rooms/invitations/'+action,{code},'POST',token)
  it('creates a hashed one-use invitation and joins through the existing HTTP contract without SQLite',async()=>{
    const room=await fixture(),invite=await create(room.id)
    expect(invite.code).toMatch(/^[A-Za-z0-9_-]{32}$/)
    const stored=(await owner.query('SELECT * FROM public.team_room_invitations')).rows[0]
    expect(stored.token_hash).toBe(createHash('sha256').update(invite.code).digest('hex'));expect(JSON.stringify(stored)).not.toContain(invite.code)
    const preview=await redeem(invite.code,eveToken,'preview');expect(preview.status).toBe(200)
    expect(await preview.json()).toMatchObject({room_name:room.name,needs_organization_membership:false})
    expect((await request(roomPath(room.id),undefined,'GET',eveToken)).status).toBe(404)
    expect((await redeem(invite.code)).status).toBe(200)
    expect((await request(roomPath(room.id),undefined,'GET',eveToken)).status).toBe(200)
    expect((await redeem(invite.code,bobToken)).status).toBe(409)
    expect((await request(path(room.id))).status).toBe(200)
    await expect(database.withScope(aliceScope,c=>c.query('SELECT * FROM public.team_room_invitations'))).rejects.toMatchObject({code:'42501'})
  })
  it('allows exactly one concurrent consumer and preserves existing viewer roles',async()=>{
    const room=await fixture();await repo().changeMember(room.workspace_id,bob.id,1,{role:'viewer'})
    const invite=await create(room.id)
    const results=await Promise.all([redeem(invite.code,bobToken),redeem(invite.code,eveToken)])
    expect(results.map(r=>r.status).sort()).toEqual([200,409])
    expect((await repo().members(room.workspace_id)).find(m=>m.user_id===bob.id)?.role).toBe('viewer')
    expect((await request(path(room.id),{join_organization:false},'POST',bobToken)).status).toBe(403)
  })
  it('joins an external account to the organization and room atomically only with administrator consent',async()=>{
    const room=await repo().createRoom({name:'External invitation'})
    const personal=(await owner.query("SELECT organization_id FROM public.memberships WHERE user_id=$1 AND organization_id LIKE 'personal-%'",[bob.id])).rows[0].organization_id
    const token=await createAccessToken({sub:bob.username,uid:bob.publicId,org_id:personal,ver:0})
    await owner.query("UPDATE public.memberships SET status='removed' WHERE id='b-a'")
    const local=await create(room.id);expect((await redeem(local.code,token,'preview')).status).toBe(403)
    const invite=await create(room.id,true)
    expect(await (await redeem(invite.code,token,'preview')).json()).toMatchObject({needs_organization_membership:true})
    expect((await redeem(invite.code,token)).status).toBe(200)
    expect((await owner.query("SELECT role,status FROM public.memberships WHERE id='b-a'")).rows[0]).toEqual({role:'member',status:'active'})
    expect((await repo(bobScope).getRoom(room.id)).id).toBe(room.id)
    expect((await owner.query('SELECT 1 FROM public.team_room_agents')).rowCount).toBe(0)
    expect((await request(path(room.id),{join_organization:true},'POST',bobToken)).status).toBe(403)
  })
  it('limits member listing and revocation to their own invitations',async()=>{
    const room=await fixture(),own=await create(room.id),bobInvite=await create(room.id,false,bobToken)
    const list=await(await request(path(room.id),undefined,'GET',bobToken)).json()
    expect(list.can_invite_organization).toBe(false);expect(list.items.map((i:any)=>i.id)).toEqual([bobInvite.id]);expect(JSON.stringify(list)).not.toContain(bobInvite.code)
    expect((await request(path(room.id)+'/'+own.id,undefined,'DELETE',bobToken)).status).toBe(404)
    expect((await request(path(room.id)+'/'+bobInvite.id,undefined,'DELETE')).status).toBe(200)
    expect((await redeem(bobInvite.code)).status).toBe(409)
    expect((await request(path(room.id),undefined,'GET',otherToken)).status).toBe(404)
  })
  it.each(['expired','archived','removed-rejoined','organization-rejoined'])('invalidates invitations after %s',async reason=>{
    const room=await fixture(),invite=await create(room.id,false,bobToken)
    if(reason==='expired')await owner.query("UPDATE public.team_room_invitations SET expires_at=clock_timestamp()-interval '1 second'")
    if(reason==='archived')await repo().updateRoom(room.id,room.version,{archive:true})
    if(reason==='removed-rejoined'){await repo().changeMember(room.workspace_id,bob.id,1,{remove:true});await repo().addMember(room.workspace_id,bob.id)}
    if(reason==='organization-rejoined'){
      await owner.query("UPDATE public.memberships SET status='removed' WHERE id='b-a';UPDATE public.memberships SET status='active' WHERE id='b-a'")
      await repo().addMember(room.workspace_id,bob.id)
    }
    expect([403,409]).toContain((await redeem(invite.code)).status)
    expect((await owner.query('SELECT status FROM public.team_room_invitations')).rows[0].status).toBe(reason==='organization-rejoined'?'revoked':'pending')
  })
  it('rolls membership, acceptance and notifications back as one transaction',async()=>{
    const room=await fixture(),invite=await create(room.id),digest=createHash('sha256').update(invite.code).digest('hex')
    const before=Number((await owner.query('SELECT count(*) AS n FROM public.hub_event_outbox')).rows[0].n)
    await expect(database.withScope(eveScope,async c=>{
      await c.query("SELECT public.synbeat_room_invitation('accept',$1,NULL,false)",[digest]);throw new Error('abort acceptance')
    })).rejects.toThrow('abort acceptance')
    expect((await repo().members(room.workspace_id)).some(m=>m.user_id===eve.id)).toBe(false)
    expect((await owner.query('SELECT status FROM public.team_room_invitations')).rows[0].status).toBe('pending')
    expect(Number((await owner.query('SELECT count(*) AS n FROM public.hub_event_outbox')).rows[0].n)).toBe(before)
    expect((await redeem(invite.code)).status).toBe(200)
  })
  it.each(['role','account'])('never revives old combined invitations after inviter %s is restored',async kind=>{
    const room=await fixture(),invite=await create(room.id,true)
    if(kind==='role')await owner.query("UPDATE public.memberships SET role='member' WHERE id='a-a';UPDATE public.memberships SET role='owner' WHERE id='a-a'")
    else await owner.query("UPDATE public.users SET status='disabled' WHERE id=$1",[alice.id])
    if(kind==='account')await owner.query("UPDATE public.users SET status='active' WHERE id=$1",[alice.id])
    expect((await redeem(invite.code)).status).toBe(409)
  })
  it('rejects forged fields, malformed codes and private agent-team invitations',async()=>{
    const room=await fixture()
    expect((await request(path(room.id),{join_organization:'yes'})).status).toBe(422)
    expect((await request(path(room.id),{role:'owner'})).status).toBe(422)
    expect((await redeem('bad')).status).toBe(422)
    const agents=await Promise.all(['A','B'].map(name=>privateRepo().createAgent({name,harnessKind:'pi'})))
    const team=await repo().createRoom({name:'Private team',conversationKind:'agent_team',agentIds:agents.map(a=>a.id),stewardAgentId:agents[0].id})
    expect((await request(path(team.id),{join_organization:false})).status).toBe(409)
  })
})

describe('PostgreSQL shared workspaces, room membership and durable human messages',()=> {
  it('creates room, project and canonical human memberships atomically through HTTP without SQLite',async()=> {
    expect(()=>getDatabase()).toThrow()
    const response=await request('/hub/rooms',{name:'项目讨论',user_ids:[bob.id]});expect(response.status).toBe(201)
    const r=await response.json();expect(r).toMatchObject({space_mode:'dedicated',conversation_kind:'collaboration',last_sequence:0})
    expect((await repo().members(r.workspace_id)).map(m=>m.user_id).sort()).toEqual([alice.id,bob.id].sort())
    expect((await request(roomPath(r.id),undefined,'GET',bobToken)).status).toBe(200)
    const failed=await request('/hub/rooms',{name:'不能留下孤立项目',agent_ids:['not-owned']});expect(failed.status).toBe(404)
    expect((await owner.query('SELECT count(*)::int AS n FROM public.workspaces')).rows[0].n).toBe(1)
    expect((await owner.query('SELECT count(*)::int AS n FROM public.team_rooms')).rows[0].n).toBe(1)
  })
  it('does not grant organization administrators or another organization access to private group content',async()=> {
    const r=await fixture(),m=await send(r.id)
    for (const token of [eveToken,otherToken]) {
      for (const path of [roomPath(r.id),roomPath(r.id)+'/members',roomPath(r.id)+'/messages',roomPath(r.id)+'/messages/'+m.id,'/shared-workspaces/'+r.workspace_id]) {
        expect((await request(path,undefined,'GET',token)).status).toBe(404)
      }
      expect((await(await request('/hub/rooms',undefined,'GET',token)).json()).items).toEqual([])
      expect((await request(roomPath(r.id)+'/messages',{request_id:'forged',text:'不应写入'},'POST',token)).status).toBe(404)
    }
  })
  it('reuses an explicit shared project and refuses private project binding at API and foreign-key levels',async()=> {
    const space=await repo().createWorkspace('已有项目');await repo().addMember(space.id,bob.id)
    const r=await repo().createRoom({name:'项目群',workspaceId:space.id});expect(r.workspace_id).toBe(space.id)
    await expect(repo().createRoom({name:'第二个群',workspaceId:space.id})).rejects.toMatchObject({statusCode:409})
    const a=await privateRepo().createAgent({name:'私人助理',harnessKind:'pi'})
    await expect(repo().createRoom({name:'占用私人空间',workspaceId:a.workspaceId})).rejects.toMatchObject({statusCode:404})
    await expect(privateRepo().createSession(a.id,{workspaceId:space.id})).rejects.toMatchObject({statusCode:404})
    expect((await privateRepo().workspaces()).map(w=>w.id)).toEqual([a.workspaceId])
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.sessions(id,organization_id,user_id,agent_id,workspace_id) VALUES ('forged','org-a',$1,$2,$3)`,[alice.id,a.id,space.id]))).rejects.toMatchObject({code:'23503'})
  })
  it('enforces viewer/member/manager roles, preserves roles on duplicate add and detects stale membership updates',async()=> {
    const r=await fixture();await repo().changeMember(r.workspace_id,bob.id,1,{role:'viewer'})
    expect((await request(roomPath(r.id)+'/messages',undefined,'GET',bobToken)).status).toBe(200)
    expect((await request(roomPath(r.id)+'/messages',{request_id:'no',text:'不能写'},'POST',bobToken)).status).toBe(403)
    expect((await request('/shared-workspaces/'+r.workspace_id+'/members',{user_id:eve.id},'POST',bobToken)).status).toBe(403)
    expect((await repo().addMember(r.workspace_id,bob.id,'manager')).role).toBe('viewer')
    await expect(repo().changeMember(r.workspace_id,bob.id,1,{role:'member'})).rejects.toMatchObject({statusCode:409})
    await repo().changeMember(r.workspace_id,bob.id,2,{role:'manager'})
    await expect(repo(bobScope).addMember(r.workspace_id,eve.id,'owner')).rejects.toMatchObject({statusCode:403})
    await expect(repo(bobScope).changeMember(r.workspace_id,alice.id,1,{remove:true})).rejects.toMatchObject({statusCode:403})
    expect((await repo(bobScope).addMember(r.workspace_id,eve.id)).role).toBe('member')
  })
  it('serializes owner changes and never removes the last effective owner through workspace operations',async()=> {
    const r=await fixture();await repo().changeMember(r.workspace_id,bob.id,1,{role:'owner'})
    const result=await Promise.allSettled([repo().changeMember(r.workspace_id,alice.id,1,{role:'member'}),repo(bobScope).changeMember(r.workspace_id,bob.id,2,{role:'member'})])
    expect(result.filter(v=>v.status==='fulfilled')).toHaveLength(1)
    expect((result.find(v=>v.status==='rejected') as PromiseRejectedResult).reason.statusCode).toBe(409)
    expect((await repo().members(r.workspace_id)).filter(m=>m.role==='owner')).toHaveLength(1)
  })
  it('removes a departing human and their Agent binding together without exposing private Agent configuration',async()=> {
    const r=await fixture(),a=await privateRepo(bobScope).createAgent({name:'小王的助理',harnessKind:'pi',harnessConfig:{systemPrompt:'绝不能出现在群成员里'}})
    await repo(bobScope).addAgent(r.id,a.id)
    const roster=await(await request(roomPath(r.id)+'/members')).json()
    expect(roster.items.filter((member:any)=>member.subject_type==='agent')).toMatchObject([{subject_id:a.id,version:1,agent:{name:'小王的助理',createdBy:bob.username}}])
    expect(JSON.stringify(roster)).not.toContain('绝不能');expect((await request('/agents/'+a.id)).status).toBe(404)
    await repo(bobScope).changeMember(r.workspace_id,bob.id,1,{remove:true})
    expect(await repo().agents(r.id)).toEqual([])
    expect((await request(roomPath(r.id),undefined,'GET',bobToken)).status).toBe(404)
    expect((await owner.query('SELECT count(*)::int AS n FROM public.team_room_agents')).rows[0].n).toBe(0)
  })
  it('invalidates old grants on actual organization removal and requires explicit regrant after rejoining',async()=> {
    const r=await fixture(),a=await privateRepo(bobScope).createAgent({name:'成员助理',harnessKind:'pi'});await repo(bobScope).addAgent(r.id,a.id)
    const remove=await request('/hub/organizations/current/members/'+bob.publicId,undefined,'DELETE');expect(remove.status).toBe(200)
    expect((await request(roomPath(r.id),undefined,'GET',bobToken)).status).toBe(403)
    await owner.query("UPDATE public.memberships SET status='active' WHERE id='b-a'")
    expect((await request(roomPath(r.id),undefined,'GET',bobToken)).status).toBe(404)
    expect(await repo().agents(r.id)).toEqual([])
    await repo().addMember(r.workspace_id,bob.id)
    expect((await request(roomPath(r.id),undefined,'GET',bobToken)).status).toBe(200)
    expect(await repo().agents(r.id)).toEqual([])
  })
  it('keeps Agent teams owner-only even through generic workspace membership APIs',async()=> {
    const one=await privateRepo().createAgent({name:'管家',harnessKind:'pi'}),two=await privateRepo().createAgent({name:'设计师',harnessKind:'pi'})
    const r=await repo().createRoom({name:'我的团队',conversationKind:'agent_team',agentIds:[one.id,two.id],stewardAgentId:one.id})
    expect((await repo().agents(r.id)).map(a=>a.display_name).sort()).toEqual(['管家','设计师'].sort())
    await expect(repo().addMember(r.workspace_id,bob.id)).rejects.toMatchObject({statusCode:409})
    await expect(repo().removeAgent(r.id,one.id,1)).rejects.toMatchObject({statusCode:409})
    await expect(repo().removeAgent(r.id,two.id,1)).rejects.toMatchObject({statusCode:409})
    expect((await request(roomPath(r.id),undefined,'GET',eveToken)).status).toBe(404)
    await expect(repo().createRoom({name:'错误团队',conversationKind:'agent_team',agentIds:[one.id,two.id],stewardAgentId:one.id,userIds:[bob.id]})).rejects.toMatchObject({statusCode:422})
  })
  it('edits a SQL team atomically with room and membership grant receipts',async()=>{
    const agents=await Promise.all(['Steward','Worker','Replacement'].map(name=>privateRepo().createAgent({name,harnessKind:'pi'})))
    const room=await repo().createRoom({name:'Team',conversationKind:'agent_team',agentIds:agents.slice(0,2).map(a=>a.id),stewardAgentId:agents[0].id})
    const members=(await repo().agents(room.id)).map(m=>({agent_id:m.agent_id,version:m.version,grant_id:m.grant_id}))
    const body={version:room.version,name:'Updated',description:'New goal',agent_ids:[agents[1].id,agents[2].id],steward_agent_id:agents[1].id,members}
    const response=await request(roomPath(room.id)+'/agent-team',body,'PATCH')
    expect(response.status).toBe(200);expect(await response.json()).toMatchObject({name:'Updated',version:room.version+1,steward_agent_id:agents[1].id})
    expect((await repo().agents(room.id)).map(m=>m.agent_id).sort()).toEqual(body.agent_ids.sort())
    expect((await request(roomPath(room.id)+'/agent-team',body,'PATCH')).status).toBe(409)
    expect((await request(roomPath(room.id)+'/agent-team',body,'PATCH',eveToken)).status).toBe(404)
    expect((await privateRepo().agent(agents[0].id)).id).toBe(agents[0].id)
  })
  it('rejects stale team membership receipts and rolls back invalid replacement agents',async()=>{
    const agents=await Promise.all(['Steward','Worker','Extra','Valid replacement'].map(name=>privateRepo().createAgent({name,harnessKind:'pi'})))
    const room=await repo().createRoom({name:'Team',conversationKind:'agent_team',agentIds:agents.slice(0,3).map(a=>a.id),stewardAgentId:agents[0].id})
    const members=(await repo().agents(room.id)).map(m=>({agent_id:m.agent_id,version:m.version,grant_id:m.grant_id}))
    const extra=members.find(m=>m.agent_id===agents[2].id)!
    await repo().removeAgent(room.id,extra.agent_id,extra.version,extra.grant_id);await repo().addAgent(room.id,extra.agent_id)
    const body={version:room.version,name:'Changed',description:'Changed',agent_ids:agents.slice(0,2).map(a=>a.id),steward_agent_id:agents[0].id,members}
    expect((await request(roomPath(room.id)+'/agent-team',body,'PATCH')).status).toBe(409)
    body.members=(await repo().agents(room.id)).map(m=>({agent_id:m.agent_id,version:m.version,grant_id:m.grant_id}))
    body.agent_ids=[agents[0].id,agents[3].id,'missing-agent']
    expect((await request(roomPath(room.id)+'/agent-team',body,'PATCH')).status).toBe(404)
    expect((await repo().getRoom(room.id)).name).toBe('Team')
    expect((await repo().agents(room.id)).map(m=>m.agent_id).sort()).toEqual(agents.slice(0,3).map(a=>a.id).sort())
  })
  it('deduplicates retries and assigns one contiguous sequence under concurrent writers',async()=> {
    const r=await fixture(),retries=await Promise.all(Array.from({length:8},()=>send(r.id)))
    expect(new Set(retries.map(m=>m.id)).size).toBe(1)
    await expect(repo().postMessage(r.id,{requestId:'message-1',text:'不同内容'})).rejects.toMatchObject({statusCode:409})
    await Promise.all(Array.from({length:16},(_,i)=>send(r.id,'concurrent-'+i,i%2?bobScope:aliceScope)))
    const seen:number[]=[];let after=0
    while (true) {const p=await repo().messages(r.id,4,after);seen.push(...p.items.map(m=>m.sequence));if (p.next_cursor===null) break;after=p.next_cursor}
    expect(seen).toEqual(Array.from({length:17},(_,i)=>i+1))
    expect((await repo().getRoom(r.id)).last_sequence).toBe(17)
  })
  it('accepts App public user IDs and returns a paged canonical member roster',async()=>{
    const response=await request('/hub/rooms',{name:'App group',user_ids:[bob.publicId]});expect(response.status).toBe(201)
    const room=await response.json(),first=await(await request(roomPath(room.id)+'/members?limit=1')).json()
    expect(first.items).toHaveLength(1);expect(first.next_offset).toBe(1)
    const second=await(await request(roomPath(room.id)+'/members?limit=1&offset=1')).json()
    expect(second.next_offset).toBeNull()
    expect([...first.items,...second.items].map((m:any)=>m.subject_id).sort()).toEqual([alice.publicId,bob.publicId].sort())
    expect((await request(roomPath(room.id)+'/members',{subject_type:'user',subject_id:eve.publicId})).status).toBe(201)
    expect((await request(roomPath(room.id)+'/members/user/'+eve.publicId+'?version=1',undefined,'DELETE')).status).toBe(200)
    expect((await repo().members(room.workspace_id)).map(m=>m.user_id).sort()).toEqual([alice.id,bob.id].sort())
  })
  it('serves latest, older and forward message windows with human-readable authors',async()=>{
    const room=await fixture();for(let i=0;i<5;i++)await send(room.id,'page-'+i,i%2?bobScope:aliceScope)
    const latest=await(await request(roomPath(room.id)+'/messages?limit=2')).json()
    expect(latest.items.map((m:any)=>m.sequence)).toEqual([4,5]);expect(latest.has_more).toBe(true)
    expect(latest.items[0]).toMatchObject({user:bob.username,sender_id:bob.publicId,metadata:{workspace_id:room.workspace_id}})
    const older=await(await request(roomPath(room.id)+'/messages?limit=2&before=4')).json()
    expect(older.items.map((m:any)=>m.sequence)).toEqual([2,3]);expect(older.has_more).toBe(true)
    const forward=await(await request(roomPath(room.id)+'/messages?limit=2&after=3')).json()
    expect(forward.items.map((m:any)=>m.sequence)).toEqual([4,5]);expect(forward.has_more).toBe(false)
    expect((await request(roomPath(room.id)+'/messages?before=4&after=1')).status).toBe(422)
    expect((await request(roomPath(room.id)+'/messages?before=4&after_sequence=1')).status).toBe(422)
    expect((await request(roomPath(room.id)+'/messages?before=invalid')).status).toBe(422)
  })
  it('accepts the App text contract with retry identity and marks only the displayed durable messages read',async()=>{
    const room=await fixture(),body={request_id:'client-nonce',message:'App message',thread_key:'general'}
    const sent=await request(roomPath(room.id)+'/messages',body);expect(sent.status).toBe(201)
    const one=await sent.json(),retry=await(await request(roomPath(room.id)+'/messages',body)).json()
    expect(retry).toEqual(one);expect(one).toMatchObject({user:alice.username,sender_id:alice.publicId,sequence:1})
    await send(room.id,'arrived-after-read',bobScope)
    expect((await request(roomPath(room.id)+'/messages/read',{last_read_sequence:one.sequence})).status).toBe(200)
    const detail=await repo().getRoom(room.id),list=await repo().rooms()
    expect(detail).toMatchObject({created_by:alice.username,unread_count:1,latest_message:{sequence:2,user:bob.username}})
    expect(list[0]).toMatchObject({unread_count:1,latest_message:{id:detail.latest_message!.id}})
    expect((await repo(bobScope).getRoom(room.id)).unread_count).toBe(2)
    expect((await request(roomPath(room.id)+'/messages/read',{last_read_sequence:0})).status).toBe(200)
    expect((await repo().getRoom(room.id)).unread_count).toBe(1)
  })
  it('resolves reply targets in the same room and refuses cross-room references, spoofed authors and Agent output',async()=> {
    const r=await fixture(),first=await send(r.id),another=await repo().createRoom({name:'另一群'})
    const response=await request(roomPath(r.id)+'/messages',{request_id:'reply',text:'引用回复',reply_to_message_id:first.id},'POST',bobToken)
    expect(response.status).toBe(201);expect((await response.json()).reply_to_message_id).toBe(first.id)
    expect((await request(roomPath(r.id)+'/messages/'+first.id,undefined,'GET',bobToken)).status).toBe(200)
    await expect(repo().postMessage(another.id,{requestId:'bad',text:'跨群引用',replyToMessageId:first.id})).rejects.toMatchObject({statusCode:404})
    for (const extra of [{sender_id:'agent'},{sender_type:'agent'},{organization_id:'org-b'},{sequence:1000},{metadata:{run_id:'forged'}}]) {
      expect((await request(roomPath(r.id)+'/messages',{request_id:'spoof',text:'冒充',...extra})).status).toBe(422)
    }
    expect((await request(roomPath(r.id)+'/relay',{})).status).toBe(422)
    for (const route of ['/execute','/agent-jobs']) expect((await request(roomPath(r.id)+route,{})).status).toBe(404)
  })
  it('rolls back sequence allocation when message insertion fails',async()=> {
    const r=await fixture()
    await owner.query(`CREATE FUNCTION public.fail_message_fixture() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'fixture'; END$$;
      CREATE TRIGGER fail_message_fixture BEFORE INSERT ON public.team_room_messages FOR EACH ROW EXECUTE FUNCTION public.fail_message_fixture()`)
    try {await expect(send(r.id)).rejects.toThrow();expect((await repo().getRoom(r.id)).last_sequence).toBe(0)}
    finally {await owner.query('DROP TRIGGER fail_message_fixture ON public.team_room_messages;DROP FUNCTION public.fail_message_fixture()')}
    expect((await send(r.id)).sequence).toBe(1)
  })
  it('filters the archive by membership and deletes only the owner private history',async()=>{
    const room=await fixture()
    await repo().updateRoom(room.id,1,{archive:true})
    await owner.query(`INSERT INTO public.legacy_context_sessions(id,organization_id,user_id,agent_id,agent_name,source_scope,source,created_at)
      VALUES('personal-history','org-a',$1,'historical-agent','Agent','private','{}',now())`,[alice.id])
    const path='/hub/legacy-conversations'
    const index=async(token:string)=>(await (await request(path+'/archive-index',undefined,'GET',token)).json()).items
    expect(await index(aliceToken)).toEqual(expect.arrayContaining([expect.objectContaining({id:room.id,can_restore:true}),expect.objectContaining({id:'personal-history'})]))
    expect(await index(bobToken)).toEqual([expect.objectContaining({id:room.id,can_restore:false})])
    expect(await index(otherToken)).toEqual([])
    expect((await request(path+'/personal-history',undefined,'DELETE',bobToken)).status).toBe(404)
    expect((await request(path+'/personal-history',undefined,'DELETE')).status).toBe(200)
    expect((await request(path+'/personal-history/messages')).status).toBe(404)
    expect(await index(aliceToken)).toHaveLength(1)
    const version=(await index(aliceToken))[0].version
    const deletePath=roomPath(room.id)+'/archive?version='+version
    expect((await request(deletePath,undefined,'DELETE',bobToken)).status).toBe(403)
    expect((await request(deletePath,undefined,'DELETE')).status).toBe(200)
    expect(await index(aliceToken)).toEqual([])
    expect((await request(roomPath(room.id)+'/messages')).status).toBe(404)
    expect((await request('/shared-workspaces/'+room.workspace_id,{version,status:'active'},'PATCH')).status).toBe(200)
    expect((await request(roomPath(room.id)+'/messages')).status).toBe(404)
    expect((await request('/hub/runtime/run-page',undefined,'GET',bobToken)).status).toBe(403)
    const agent=await privateRepo().createAgent({name:'归档验收助理',harnessKind:'pi'})
    const session=await privateRepo().createSession(agent.id)
    const job=await new PostgresExecutionStore(database,aliceScope).enqueue({requestId:'archive-test',prompt:'test',target:{sessionId:session.id}})
    const runs='/hub/runtime/run-page?user='+alice.username+'&conversation='+session.id
    expect(await (await request(runs)).json()).toMatchObject({items:[{id:job.id,username:alice.username,agent:agent.name}],counts:{queued:1}})
    expect(await (await request(runs+'&state=failed')).json()).toMatchObject({items:[],counts:{queued:1}})
    expect(await (await request(runs,undefined,'GET',otherToken)).json()).toMatchObject({items:[],counts:{}})
  })
  it('archives the shared project atomically with the room and keeps history read-only',async()=> {
    const r=await fixture();await send(r.id)
    const result=await Promise.allSettled([repo().updateRoom(r.id,1,{archive:true}),send(r.id,'racing-send',bobScope)])
    expect(result[0].status).toBe('fulfilled')
    expect((await repo().getWorkspace(r.workspace_id)).status).toBe('archived')
    expect((await repo(bobScope).messages(r.id)).items.length).toBeGreaterThanOrEqual(1)
    await expect(send(r.id,'after-archive')).rejects.toMatchObject({statusCode:409,message:expect.stringContaining('所在空间已归档')})
    await expect(repo().addMember(r.workspace_id,eve.id)).rejects.toMatchObject({statusCode:409})
    expect((await request(roomPath(r.id)+'/messages',undefined,'GET',bobToken)).status).toBe(200)
    const list = async (status:string) => (await (await request('/hub/rooms?status='+status)).json()).items
    expect(await list('active')).not.toEqual(expect.arrayContaining([expect.objectContaining({id:r.id})]))
    const archived = (await list('archived')).find((room:{id:string}) => room.id === r.id)
    const restore = {status:'active',version:archived.workspace_version}
    const path = '/shared-workspaces/'+r.workspace_id
    expect((await request(path,restore,'PATCH',bobToken)).status).toBe(403)
    expect((await request(path,restore,'PATCH')).status).toBe(200)
    expect(await list('active')).toContainEqual(expect.objectContaining({id:r.id}))
    await expect(send(r.id,'after-restore')).resolves.toBeDefined()
  })
  it('replays room read changes only to their owner and suppresses stale acknowledgements',async()=> {
    const r=await fixture();await send(r.id,'read-event-1');await send(r.id,'read-event-2')
    await repo(bobScope).markRead(r.id,0)
    expect((await owner.query("SELECT 1 FROM public.hub_event_outbox WHERE kind='team.room.read'")).rowCount).toBe(0)
    await repo(bobScope).markRead(r.id,2)
    await repo(bobScope).markRead(r.id,1);await repo(bobScope).markRead(r.id,2)
    expect((await owner.query("SELECT 1 FROM public.hub_event_outbox WHERE kind='team.room.read'")).rowCount).toBe(1)
    const events=async(scope:TenantScope)=>(await new PostgresHubEventStore(database,scope).page('0')).items.filter(x=>x.event.type==='team.room.read')
    expect((await events(bobScope)).map(x=>x.event)).toEqual([{type:'team.room.read',organization_id:'org-a',room_id:r.id,last_read_sequence:2}])
    expect(await events(aliceScope)).toEqual([]);expect(await events(eveScope)).toEqual([]);expect(await events(otherScope)).toEqual([])
    await repo().changeMember(r.workspace_id,bob.id,1,{remove:true})
    expect(await events(bobScope)).toEqual([])
  })
  it('keeps read cursors monotonic and private, and rejects cursors beyond the durable log',async()=> {
    const r=await fixture();for (let i=0;i<5;i++) await send(r.id,'read-'+i)
    await Promise.all([repo().markRead(r.id,5),repo().markRead(r.id,2)])
    expect((await repo().markRead(r.id,0)).last_read_sequence).toBe(5)
    await expect(repo().markRead(r.id,6)).rejects.toMatchObject({statusCode:422})
    expect((await database.withScope(bobScope,c=>c.query('SELECT * FROM public.team_room_read_cursors'))).rows).toEqual([])
    expect((await request(roomPath(r.id)+'/messages?limit=201')).status).toBe(422)
    expect((await request(roomPath(r.id)+'/messages?after_sequence=-1')).status).toBe(422)
  })
  it('enforces RLS without application filters and does not leak a verified workspace claim to the next transaction',async()=> {
    const r=await fixture();await send(r.id)
    expect((await repo().members(r.workspace_id))).toHaveLength(2)
    expect((await data.query('SELECT * FROM public.team_rooms')).rows).toEqual([])
    const own=await database.withScope(aliceScope,c=>c.query('SELECT user_id FROM public.workspace_members'));expect(own.rows).toEqual([{user_id:alice.id}])
    for (const scope of [eveScope,otherScope]) {
      for (const table of ['team_rooms','team_room_messages','team_room_agents','team_room_read_cursors']) expect((await database.withScope(scope,c=>c.query('SELECT * FROM public.'+table))).rows).toEqual([])
    }
    await expect(database.withScope(bobScope,c=>c.query(`INSERT INTO public.team_room_messages(id,organization_id,room_id,sequence,sender_user_id,request_id,payload_hash,body)
      VALUES ('forged','org-a',$1,99,$2,'fake',$3,'fake')`,[r.id,alice.id,'a'.repeat(64)]))).rejects.toMatchObject({code:'42501'})
    for (const sql of ['UPDATE public.team_room_messages SET body=\'edit\'','DELETE FROM public.team_room_messages','UPDATE public.memberships SET access_version=999','SELECT password_hash FROM public.users','SELECT credential FROM public.llm_providers']) {
      await expect(data.query(sql)).rejects.toMatchObject({code:'42501'})
    }
    const fresh=createPostgresPool(runtimeUrl,{max:1})
    try {const db=await PostgresDatabase.connect(fresh);expect((await new PostgresCollaborationStore(db,bobScope).messages(r.id)).items).toHaveLength(1)} finally {await fresh.end()}
  })
  it('rechecks membership after a queued message obtains the workspace lock',async()=> {
    const r=await fixture(),held=await owner.connect();let pending:Promise<any>|undefined
    try {
      await held.query('BEGIN');await held.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337955))',['org-a:'+r.workspace_id])
      await held.query("UPDATE public.workspace_members SET status='removed' WHERE workspace_id=$1 AND user_id=$2",[r.workspace_id,bob.id])
      pending=send(r.id,'queued',bobScope).then(value=>({value}),error=>({error}))
      let waiting=false
      for (let i=0;i<100;i++) {waiting=(await owner.query("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock') AS waiting",[dataRole])).rows[0].waiting;if (waiting) break;await new Promise(resolve=>setTimeout(resolve,10))}
      expect(waiting).toBe(true);await held.query('COMMIT')
      expect(await pending).toMatchObject({error:{statusCode:404}})
      expect((await repo().getRoom(r.id)).last_sequence).toBe(0)
    } finally {await held.query('ROLLBACK');held.release();await pending}
  })
})
