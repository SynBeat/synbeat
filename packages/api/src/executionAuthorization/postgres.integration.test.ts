import {createHash,randomBytes,generateKeyPairSync,randomUUID} from 'node:crypto'
import {createServer} from 'node:http'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {chmodSync,existsSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {basename,dirname,join,relative,isAbsolute,sep} from 'node:path'
import {tmpdir} from 'node:os'
import {unzipSync,zipSync} from 'fflate'
import {serve} from '@hono/node-server'
import {Hono} from 'hono'
import {afterAll,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest'
import {createAccessToken,getPasswordHashAsync,getDatabase,type AuthUserRow} from '@synbeat/core'
import {encodeRunGrantCapability,signRunGrant,verifySignedRunGrant} from '@synbeat/security'
import {remoteToolCallJson,type RunGrantV1,type RuntimeDriver,type RuntimeSessionRequest,type RuntimeSubmitRequest} from '@synbeat/types'
import {createPostgresPool,migratePostgres,grantPostgresKnowledgeRole,grantPostgresConversationRole,grantPostgresCollaborationRole,
  grantPostgresExecutionRole,grantPostgresIdentityRole,grantPostgresModelRole,PostgresDatabase,PostgresIdentityStore,PostgresModelService,
  ModelCredentialCipher,PostgresAgentModelStore,PostgresConversationStore,PostgresCollaborationStore,PostgresExecutionStore,PostgresModelUsageStore,
  grantPostgresExecutionMaintenanceRole,PostgresExecutionMaintenance,PostgresOfficialModelStore,type ModelProviderRecord,
  PostgresExecutionGrantStore,PostgresCatalogStore,grantPostgresCatalogRole,executionSkillGrants,executionMcpGrants,postgresTenantTables,type TenantScope,
  persistCompletedTurn,prepareCompletedTurn,type CompletedTurnInput} from '@synbeat/core/postgres'
import {officialAvatars} from '../assets/officialAvatars.js'
import {createPostgresIdentityApp} from '../postgresApp.js'
import {PostgresEventListener} from '../services/postgresEventListener.js'
import {createNodeChannelHub,type NodeChannelHub} from '../routes/nodeChannelStored.js'
import { WebSocket } from 'ws'
import {PostgresDeviceFileStore} from '@synbeat/core/postgres'
import {PostgresDeviceFilePayloads,cleanupDeviceFilePayloads} from '../storage/postgresDeviceFilePayloads.js'
import {PostgresScheduleStore,PostgresWorkflowStore,PostgresTeamManagementStore,PostgresWorkItemStore} from '@synbeat/core/postgres'
import {PostgresPipelineDefinitionStore,PostgresPipelineTaskStore,PostgresWorkDelegationStore} from '@synbeat/core/postgres'
import {PostgresWorkDiscussionStore,PostgresHubEventStore} from '@synbeat/core/postgres'
import {PostgresWorkChangeSetStore,PostgresNotificationStore} from '@synbeat/core/postgres'
import {PostgresDeviceStore,PostgresNativeRuntimeStore,ModelUsageError} from '@synbeat/core/postgres'
import {PostgresNativeTaskService} from '../services/postgresNativeTasks.js'
import {desktopNodeCapabilities} from '@synbeat/types'
import {postgresScheduleTiming} from '../services/postgresScheduleTiming.js'
import {postgresExternalDelivery} from '../services/postgresExternalEvents.js'
import {PostgresExecutionAuthorizationService} from '../services/postgresExecutionAuthorization.js'
import {PostgresToolAuthorizationService} from '../services/postgresToolAuthorization.js'
import {withPostgresDiagnostics,type PostgresTransactionTiming} from '@synbeat/core/postgres'
import {createPostgresHubPreparer,type PostgresHubDriverInput,type PostgresHubRuntimeOptions} from '../services/postgresHubRuntime.js'
import {createPostgresWorkspaceToolOpener} from '../services/postgresWorkspaceTools.js'
import {openPostgresLoopModelProxy} from '../services/postgresLoopModelProxy.js'
import {PostgresRuntimeSessions} from '../services/postgresRuntimeSessions.js'
import {PostgresExecutionRunner} from '../services/postgresExecutionRunner.js'
import {PostgresRuntimePreparationStore,PostgresExecutionSettingsStore} from '@synbeat/core/postgres'
import {createPostgresCloudPreparer} from '../services/postgresCloudPreparation.js'
import {createStoredModelGateway} from '../routes/modelGatewayStored.js'
import {createStoredOfficialModelRoutes} from '../routes/officialModelsStored.js'
import {createStoredEgressRoutes} from '../routes/egressStored.js'
import {draftPostgresRoomWorkflow} from '../services/postgresWorkflowDraft.js'
import {PostgresEnvironmentStore,PostgresApprovalStore} from '@synbeat/core/postgres'
import {PostgresToolExecutionStore} from '@synbeat/core/postgres'
import {PostgresSandboxOrchestrator,reapPostgresEnvironments} from '../services/postgresSandboxOrchestrator.js'
import {SandboxExecutionManager} from '../services/sandboxExecutionManager.js'
import {PostgresApprovalService} from '../services/postgresApprovalService.js'
import {DockerGvisorSandboxProvider} from '../worker/dockerGvisorSandboxProvider.js'
import {MockSandboxProvider} from '../worker/mockSandboxProvider.js'
import {SandboxPreflightFailed,type SandboxLaunchSpec} from '../worker/sandboxProvider.js'
import {PostgresWorkspaceFileAccess} from '@synbeat/core/postgres'
import {PostgresWorkspaceFiles} from '../storage/postgresWorkspaceFiles.js'
import {createPostgresCloudRuntime} from '../services/postgresCloudRuntime.js'
import {PostgresExecutionDispatcher} from '../services/postgresExecutionDispatcher.js'
import {PostgresPrivateTaskStore,PostgresAgentMemoryStore,PostgresSpaceMemoryStore,PostgresRoomAgentMemoryStore} from '@synbeat/core/postgres'
import {PostgresCatalogArtifacts} from '../storage/postgresCatalogArtifacts.js'
import {PostgresWorkInputs} from '../storage/postgresWorkInputs.js'
import {PostgresWorkOutputs} from '../storage/postgresWorkOutputs.js'
import type {BlobBackend} from '../storage/blobStore.js'
import {createPostgresServer} from '../postgresServer.js'
import {PostgresExecutionCatalogStore,type RoomSkillSelection} from '@synbeat/core/postgres'
import {PostgresRoomExecutionSettingsStore,PostgresRoomTaskStore} from '@synbeat/core/postgres'

const adminUrl=process.env.SYNBEAT_PG_TEST_ADMIN_URL
if(!adminUrl||!['127.0.0.1','localhost','[::1]'].includes(new URL(adminUrl).hostname)) throw new Error('Run pnpm test:postgres on a disposable local server.')
const dbName='synbeat_grants_'+randomBytes(8).toString('hex'),password=randomBytes(24).toString('hex')
const ownerRole=dbName+'_owner',dataRole=dbName+'_data',identityRole=dbName+'_identity',modelRole=dbName+'_models',maintenanceRole=dbName+'_maintenance',roles:string[]=[]
let control:ReturnType<typeof createPostgresPool>,owner:typeof control,data:typeof control,accounts:typeof control,vault:typeof control
let maintenancePool:typeof control,maintenance:PostgresExecutionMaintenance
let database:PostgresDatabase,identity:PostgresIdentityStore,models:PostgresModelService,authorization:PostgresExecutionAuthorizationService
let server:ReturnType<typeof serve>,upstream:ReturnType<typeof createServer>,origin:string,upstreamOrigin:string,runtimeUrl:string,created=false
let eventPool:ReturnType<typeof createPostgresPool>|undefined,eventListener:PostgresEventListener|undefined
let nodeHub:NodeChannelHub|undefined
let alice:AuthUserRow,bob:AuthUserRow,aliceScope:TenantScope,bobScope:TenantScope,otherScope:TenantScope,aliceToken:string,bobToken:string
const key=randomBytes(32),secret='synthetic-model-key-'+randomBytes(12).toString('hex')
const received:{path:string;authorization:string|undefined;apiKey:string|undefined;body:any}[]=[]
let behavior:'normal'|'stream'|'redirect'|'usage-stream'|'sdk-stream'|'sdk-memory'|'sdk-space-memory'|'sdk-skill'|'sdk-schedule'|'sdk-followup'|'sdk-mcp'='normal',streamClosed=false,reply:Record<string,unknown>={output:'model answer'}
const skillBlobBytes=new Map<string,Buffer>()
const skillBlobs:BlobBackend={name:'local',put:async()=>{throw new Error('unused')},get:async ref=>skillBlobBytes.get(ref)??null}
let selectedSkillSha=''
let cloudBackendAvailable=true
let cloudNetworkAvailable=false
let taskAdmissionAvailable=false
let deviceAdmissionAvailable=false
let dispatchers:PostgresExecutionDispatcher[]=[]
let app:Hono
let fileRoot:string,workspaceFiles:PostgresWorkspaceFiles,fileReleaseIdle:((org:string,workspace:string)=>Promise<void>)|undefined
const deliveryBlobs=new Map<string,Buffer>()
let afterDeliveryPut:(()=>Promise<void>)|undefined,afterDeliveryGet:(()=>Promise<void>)|undefined
const appBlobs:BlobBackend={name:'local',async removeTransfer(ref){deliveryBlobs.delete(ref)},async put(kind,filename,bytes){
  const sha256=createHash('sha256').update(bytes).digest('hex'),ref=kind+'/'+sha256.slice(0,24)+'.bin'
  deliveryBlobs.set(ref,Buffer.from(bytes));const hook=afterDeliveryPut;afterDeliveryPut=undefined;await hook?.()
  return {ref,path:ref,size:bytes.length,sha256,kind}
},async get(ref){const bytes=deliveryBlobs.get(ref)??null,hook=afterDeliveryGet;afterDeliveryGet=undefined;await hook?.();return bytes}}
const createApp=()=>createPostgresIdentityApp(identity,database,appBlobs,models,{cloudAvailable:()=>cloudBackendAvailable,networkAvailable:()=>cloudNetworkAvailable},
  {files:workspaceFiles,releaseIdle:async(org,id)=>{await fileReleaseIdle?.(org,id)}},
  {available:()=>taskAdmissionAvailable||dispatchers.some(d=>d.available()),deviceAvailable:()=>deviceAdmissionAvailable,wake:()=>dispatchers.forEach(d=>d.wake())},process.env,eventListener,nodeHub)
const usageStream='data: '+ 'x'.repeat(140_000)+'\n\n'+
  'data: {"message":{"model":"upstream-alias","usage":{"input_tokens":10,"cache_read_input_tokens":50,"cache_creation_input_tokens":20}}}\n\n'+
  'data: {"usage":\ndata: {"output_tokens":5}}\n\n'+'data: {"usage":{"output_tokens":9}}\n\n'
const jobs=(scope=aliceScope)=>new PostgresExecutionStore(database,scope)
const conversations=(scope=aliceScope)=>new PostgresConversationStore(database,scope)
const rooms=(scope=aliceScope)=>new PostgresCollaborationStore(database,scope)
const bindings=(scope=aliceScope)=>new PostgresAgentModelStore(database,scope,models)
const grants=(scope=aliceScope)=>new PostgresExecutionGrantStore(database,scope)
const usage=(scope=aliceScope)=>new PostgresModelUsageStore(database,scope)
const official=(scope=aliceScope)=>new PostgresOfficialModelStore(database,scope,models)
const limits={user_daily_requests:20,org_daily_requests:50,concurrent_requests:32,task_requests:20,max_output_tokens:8192}
async function officialFixture(patch:Partial<typeof limits>={}) {
  const provider=await models.forScope(aliceScope).create({name:'Beta',shared:true,baseUrl:upstreamOrigin+'/v1',models:['model-a','model-b'],apiKey:secret})
  await official().configure({provider_id:provider.id,model:'model-a',version:0,...limits,...patch})
  return provider
}
const usageRange=()=>({scope:'me' as const,from:new Date(Date.now()-86400_000).toISOString(),to:new Date(Date.now()+86400_000).toISOString(),timezone:'Asia/Shanghai'})
const usagePath=()=>'/usage?'+new URLSearchParams(usageRange()).toString()
const request=(path:string,body?:unknown,method=body===undefined?'GET':'POST',token=aliceToken)=>fetch(origin+'/api'+path,{method,
  headers:{Authorization:'Bearer '+token,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})})
const modelCall=async(f:Awaited<ReturnType<typeof fixture>>,overrides:{capability?:string;providerId?:string;model?:string;path?:string;body?:Record<string,unknown>}={})=> {
  const response=await fetch(origin+'/api/model-gateway/'+(overrides.providerId??f.provider.id)+'/'+(overrides.path??'chat/completions'),{
  method:'POST',headers:{Authorization:'Bearer '+(overrides.capability??encodeRunGrantCapability(f.grant)),'Content-Type':'application/json'},
  body:JSON.stringify({model:overrides.model??'model-a',messages:[{role:'user',content:'hello'}],...overrides.body})})
  if(behavior!=='stream') await response.clone().arrayBuffer()
  return response
}
async function fixture(group=false,start=true,options:{scope?:TenantScope;provider?:ModelProviderRecord;model?:string;teamProjection?:boolean|'write';harness?:string;config?:Record<string,unknown>;readOnly?:boolean;privateMemory?:string;memoryEntries?:string[];mcps?:(agentId:string,workspaceId:string)=>Promise<RunGrantV1['mcps']>}={}) {
  const actorScope=options.scope??aliceScope,ownerScope=group?bobScope:actorScope
  const agent=await conversations(ownerScope).createAgent({name:'Agent-'+randomBytes(3).toString('hex'),harnessKind:options.harness??'pi',harnessConfig:{systemPrompt:'private-prompt',...options.config}})
  const provider=options.provider??await models.forScope(ownerScope).create({name:'Provider',baseUrl:upstreamOrigin+'/v1',models:['model-a','model-b'],apiKey:secret})
  const binding=await bindings(ownerScope).bind(agent.id,0,provider.id,options.model??'model-a')
  const room=group?await rooms().createRoom({name:'Project',userIds:[bob.id]}):null
  if(options.privateMemory!==undefined)await new PostgresAgentMemoryStore(database,ownerScope).update(agent.id,options.privateMemory,0)
  if(room) await rooms(bobScope).addAgent(room.id,agent.id,options.memoryEntries??[])
  const session=room?null:await conversations(actorScope).createSession(agent.id)
  const job=await jobs(actorScope).enqueue({requestId:'request-'+randomBytes(6).toString('hex'),prompt:'a private task',target:room?{roomId:room.id,agentId:agent.id}:{sessionId:session!.id}})
  const claim=(await jobs(actorScope).claim('authorization-worker',60_000))!,context=await grants(actorScope).inspect(claim.lease),now=Date.now()
  const payload:RunGrantV1={version:1,organizationId:actorScope.organizationId,workspaceId:context.workspaceId,agentId:agent.id,systemSessionId:context.systemSessionId,
    runId:job.id,attempt:claim.lease.attempt,harness:options.harness??'pi',permissionMode:options.readOnly?'read-only':'workspace-write',approvalPolicy:{version:1,mode:'request',scope:'assigned-environment'},
    workspace:{access:options.readOnly?'read':'write',mountPath:'/workspace'},...(options.teamProjection?{teamWorkspace:{access:options.teamProjection==='write'?'write' as const:'read' as const,mountPath:'/team' as const}}:{}),skills:[],network:{mode:'model-only',allowedDomains:[]},
    secrets:[{alias:'model-provider:'+provider.id,allowedHosts:['127.0.0.1']}],limits:{cpu:1,memoryMb:512,diskMb:512,pids:256,timeoutSeconds:300},
    policyDecisionId:'fixture-policy',issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+300_000).toISOString()}
  if(options.mcps){payload.mcps=await options.mcps(agent.id,context.workspaceId);payload.network={mode:'restricted',allowedDomains:['gateway.example.com'],egress:{proxyOrigin:'https://gateway.example.com'}}}
  const grant=await authorization.issue(actorScope,claim.lease,payload)
  if(start) await jobs(actorScope).start(claim.lease)
  return {agent,provider,binding,room,session,job,claim,context,payload,grant,ownerScope,actorScope}
}
type Fixture=Awaited<ReturnType<typeof fixture>>
const environment=(f:Fixture)=>new PostgresEnvironmentStore(database,f.actorScope)
const environmentRef=(f:Fixture)=>({jobId:f.job.id,attempt:f.claim.lease.attempt,grantDigest:f.grant.payloadDigest})
const specOf=(f:Fixture):SandboxLaunchSpec=>({grant:f.grant,image:'runtime@sha256:'+'a'.repeat(64),workspaceSource:'/fixture/'+f.context.systemSessionId,
  ...(f.payload.teamWorkspace?{teamWorkspaceSource:'/team-fixture'}:{}),skillSources:[]})
const reserve=(f:Fixture)=>environment(f).reserve(environmentRef(f),{providerKind:'mock',providerKey:'node-a/docker',workerId:'worker-a',image:specOf(f).image,boundaryHash:'b'.repeat(64)})
async function until(check:()=>boolean|Promise<boolean>) {
  for(let i=0;i<200;i++) {if(await check()) return;await new Promise(r=>setTimeout(r,10))}
  throw new Error('Expected sandbox state did not arrive')
}
async function nextEnvironment(f:Fixture,options:{agentId?:string;scope?:TenantScope;teamProjection?:boolean;reuseSession?:boolean}={}):Promise<Fixture> {
  const actorScope=options.scope??f.actorScope,agentId=options.agentId??f.agent.id
  const session=f.room?null:options.reuseSession?f.session:await conversations(actorScope).createSession(agentId)
  const job=await jobs(actorScope).enqueue({requestId:'environment-'+randomBytes(8).toString('hex'),prompt:'next environment',
    target:f.room?{roomId:f.room.id,agentId}:{sessionId:session!.id}})
  const claim=(await jobs(actorScope).claim('second-worker',60000))!,context=await grants(actorScope).inspect(claim.lease)
  expect(claim.job.id).toBe(job.id)
  const payload={...f.payload,runId:job.id,attempt:claim.lease.attempt,agentId,systemSessionId:context.systemSessionId,
    ...(options.teamProjection===false?{teamWorkspace:undefined}:options.teamProjection===true?{teamWorkspace:{access:'read' as const,mountPath:'/team' as const}}:{})}
  const grant=await authorization.issue(actorScope,claim.lease,payload);await jobs(actorScope).start(claim.lease)
  return {...f,actorScope,session,job,claim,context,payload,grant}
}
async function idleEnvironment(f:Fixture) {
  const store=environment(f),ref=environmentRef(f),receipt=await reserve(f)
  await store.activate(ref,receipt,'starting');await store.transition(receipt,'created',{backendRef:'fixture-backend'})
  await store.activate(ref,receipt,'running');await store.idle(ref,receipt,new Date(Date.now()+120000).toISOString())
  await jobs(f.actorScope).complete(f.claim.lease)
  return receipt
}
const warmInput=(f:Fixture)=>({spec:specOf(f),agent:{name:'Agent',llmProvider:'test',llmModel:'model-a',harnessConfig:{}},
  submit:{type:'submit' as const,query:f.job.id,systemPrompt:'system',history:[]}})
async function finishWarm(provider:MockSandboxProvider,backend:string,f:Fixture) {
  await until(()=>provider.commands(backend).some(c=>c.type==='initialize'&&c.grant.payload.runId===f.job.id))
  provider.emit(backend,{type:'ready',runId:f.job.id,runtimeSession:{type:'pi',id:'fixture'},approvalPolicyVersion:1,environmentReuse:true})
  await until(()=>provider.commands(backend).some(c=>c.type==='submit'&&c.query===f.job.id))
  provider.emit(backend,{type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'fixture'}})
  provider.emit(backend,{type:'status',state:'completed'})
}
beforeAll(async()=> {
  fileRoot=realpathSync(mkdtempSync(join(realpathSync(tmpdir()),'synbeat-pg-workspaces-')))
  workspaceFiles=new PostgresWorkspaceFiles(fileRoot)
  upstream=createServer(async(req,res)=> {
    const chunks:Buffer[]=[];for await(const chunk of req) chunks.push(Buffer.from(chunk))
    received.push({path:req.url!,authorization:req.headers.authorization,apiKey:req.headers['x-api-key'] as string|undefined,body:JSON.parse(Buffer.concat(chunks).toString())})
    if(behavior.startsWith('sdk-')) {
      res.writeHead(200,{'Content-Type':'text/event-stream'})
      const base={id:'chatcmpl-sql-fixture',object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),model:'model-a'}
      const toolCount=received.at(-1)!.body.messages.filter((m:any)=>m.role==='tool').length
      if(behavior==='sdk-mcp'&&toolCount<3){
        const args=[{action:'servers'},{action:'tools',serverId:'pi-cloud-mcp'},
          {action:'call',serverId:'pi-cloud-mcp',tool:'echo',argumentsJson:'{"text":"hello"}'}][toolCount]
        res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'sql-mcp-call-'+toolCount,type:'function',function:{name:'mcp',arguments:JSON.stringify(args)}}]},finish_reason:null}]})+'\n\n')
        res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10}})+'\n\n')
        res.end('data: [DONE]\n\n');return
      }
      if((behavior==='sdk-schedule'||behavior==='sdk-followup')&&!toolCount){
        const args=behavior==='sdk-followup'?{action:'create',title:'Native follow-up',instructions:'Check if the report is ready.',due_at:new Date(Date.now()+3600000).toISOString()}:{action:'create',name:'Native schedule',instructions:'Report the status.',cron:'0 9 * * *',timezone:'Asia/Shanghai',ends_at:null,reason:'User requested a daily report.'}
        res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'sql-schedule-call',type:'function',function:{name:behavior==='sdk-followup'?'manage_followup':'manage_schedule',arguments:JSON.stringify(args)}}]},finish_reason:null}]})+'\n\n')
        res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10}})+'\n\n')
        res.end('data: [DONE]\n\n');return
      }
      if(behavior==='sdk-skill'&&toolCount<2){
        const path='/opt/synbeat/skills/'+selectedSkillSha+'/'+(toolCount?'references/guide.txt':'SKILL.md')
        res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'sql-skill-call-'+toolCount,type:'function',function:{name:'read',arguments:JSON.stringify({path})}}]},finish_reason:null}]})+'\n\n')
        res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10}})+'\n\n')
        res.end('data: [DONE]\n\n');return
      }
      if((behavior==='sdk-memory'||behavior==='sdk-space-memory')&&!received.at(-1)!.body.messages.some((m:any)=>m.role==='tool')) {
        res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'sql-memory-call',type:'function',function:{name:'memory',arguments:JSON.stringify({scope:behavior==='sdk-space-memory'?'space':'agent',action:'remember',content:'The project uses PostgreSQL.'})}}]},finish_reason:null}]})+'\n\n')
        res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10}})+'\n\n')
        res.end('data: [DONE]\n\n');return
      }
      res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{role:'assistant',content:'SQL runtime answer'},finish_reason:null}]})+'\n\n')
      res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10}})+'\n\n')
      res.end('data: [DONE]\n\n');return
    }
    if(behavior==='redirect') {res.writeHead(302,{Location:upstreamOrigin+'/must-not-follow'});res.end();return}
    if(behavior==='usage-stream') {res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(usageStream);return}
    if(behavior==='stream') {
      res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: {"delta":"hello"}\n\n')
      const timer=setInterval(()=>res.write(': ping\n\n'),100)
      res.on('close',()=>{streamClosed=true;clearInterval(timer)});return
    }
    res.writeHead(200,{'Content-Type':'application/json','Set-Cookie':'must-not-forward=1'});res.end(JSON.stringify(reply))
  })
  await new Promise<void>(resolve=>upstream.listen(0,'127.0.0.1',()=>{upstreamOrigin='http://127.0.0.1:'+(upstream.address() as {port:number}).port;resolve()}))
  control=createPostgresPool(adminUrl!,{max:2})
  for(const name of [ownerRole,dataRole,identityRole,modelRole,maintenanceRole]) {await control.query(`CREATE ROLE "${name}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);roles.push(name)}
  await control.query(`CREATE DATABASE "${dbName}" OWNER "${ownerRole}"`);created=true
  const url=new URL(adminUrl!);url.pathname='/'+dbName;url.username=ownerRole;url.password=password;owner=createPostgresPool(url.toString(),{max:5})
  await migratePostgres(owner);await grantPostgresKnowledgeRole(owner,dataRole);await grantPostgresConversationRole(owner,dataRole)
  await grantPostgresCollaborationRole(owner,dataRole);await grantPostgresExecutionRole(owner,dataRole);await grantPostgresIdentityRole(owner,identityRole);await grantPostgresModelRole(owner,modelRole)
  await grantPostgresExecutionMaintenanceRole(owner,maintenanceRole);await grantPostgresCatalogRole(owner,dataRole)
  url.username=dataRole;runtimeUrl=url.toString();data=createPostgresPool(runtimeUrl,{max:8});database=await PostgresDatabase.connect(data)
  eventPool=createPostgresPool(runtimeUrl,{max:1});eventListener=new PostgresEventListener(eventPool);await eventListener.start()
  url.username=identityRole;accounts=createPostgresPool(url.toString(),{max:3});identity=await PostgresIdentityStore.connect(accounts)
  url.username=modelRole;vault=createPostgresPool(url.toString(),{max:3});models=await PostgresModelService.connect(vault,new ModelCredentialCipher('fixture',new Map([['fixture',key]])))
  url.username=maintenanceRole;maintenancePool=createPostgresPool(url.toString(),{max:2});maintenance=await PostgresExecutionMaintenance.connect(maintenancePool)
  authorization=new PostgresExecutionAuthorizationService(database,models)
  const passwordHash=await getPasswordHashAsync('grant-fixture')
  alice=await identity.register({username:'grant_alice',email:'a@example.test',passwordHash});bob=await identity.register({username:'grant_bob',email:'b@example.test',passwordHash})
  await owner.query("INSERT INTO public.organizations(id,slug,name) VALUES ('org-a','a','A'),('org-b','b','B')")
  await owner.query("INSERT INTO public.memberships(id,organization_id,user_id,role) VALUES ('a-a','org-a',$1,'owner'),('b-a','org-a',$2,'member'),('a-b','org-b',$1,'owner')",[alice.id,bob.id])
  aliceScope={organizationId:'org-a',userId:alice.id};bobScope={organizationId:'org-a',userId:bob.id};otherScope={organizationId:'org-b',userId:alice.id}
  aliceToken=await createAccessToken({sub:alice.username,uid:alice.publicId,org_id:'org-a',ver:0});bobToken=await createAccessToken({sub:bob.username,uid:bob.publicId,org_id:'org-a',ver:0})
  // The channel takes the app's database when createApp() mounts its routes, so it follows a rebuilt app.
  nodeHub=createNodeChannelHub(process.env)
  app=createApp()
  await new Promise<void>(resolve=>{server=serve({fetch:request=>app.fetch(request),hostname:'127.0.0.1',port:0},info=>{origin='http://127.0.0.1:'+info.port;resolve()})})
  nodeHub.attach(server as unknown as import('node:http').Server)
},60_000)
beforeEach(async()=> {
  await Promise.all(dispatchers.map(d=>d.close()));dispatchers=[];taskAdmissionAvailable=false;deviceAdmissionAvailable=false
  fileReleaseIdle=undefined;skillBlobBytes.clear();selectedSkillSha=''
  deliveryBlobs.clear();afterDeliveryPut=undefined;afterDeliveryGet=undefined
  received.length=0;behavior='normal';streamClosed=false;reply={output:'model answer'};cloudBackendAvailable=true
  await owner.query(`TRUNCATE ${postgresTenantTables.map(t=>'public.'+t).join(',')} RESTART IDENTITY`)
  await owner.query("UPDATE public.users SET status='active';UPDATE public.memberships SET status='active'")
})
afterAll(async()=> {
  await Promise.all(dispatchers.map(d=>d.close()))
  if(server&&'closeAllConnections' in server) server.closeAllConnections()
  upstream?.closeAllConnections()
  if(server) await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))
  if(upstream) await new Promise<void>((resolve,reject)=>upstream.close(error=>error?reject(error):resolve()))
  try {
    await eventListener?.close();await eventPool?.end()
    await data?.end();await vault?.end();await accounts?.end();await maintenancePool?.end();await owner?.end()
    if(created){
      // Check for leaked pools instead of hiding them with DROP DATABASE FORCE.
      let remaining:number=0
      for(let attempt=0;attempt<50;attempt++){
        remaining=(await control.query('SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname=$1',[dbName])).rows[0].count
        if(!remaining)break
        await new Promise(resolve=>setTimeout(resolve,100))
      }
      expect(remaining,'All fixture pools must close before database removal').toBe(0)
      const cleanup=await control.connect()
      try{
        // Windows can take longer to remove the files left by hundreds of TRUNCATEs.
        // Only fixture teardown gets this budget; runtime statement limits stay intact.
        await cleanup.query("SET statement_timeout='90s'")
        await cleanup.query(`DROP DATABASE "${dbName}"`)
      }finally{await cleanup.query('RESET statement_timeout');cleanup.release()}
    }
    for(const name of roles)await control.query(`DROP ROLE "${name}"`)
  }
  finally {
    await control?.end()
    if(fileRoot) {
      if(dirname(fileRoot)!==realpathSync(tmpdir())||!basename(fileRoot).startsWith('synbeat-pg-workspaces-')||realpathSync(fileRoot)!==fileRoot) throw new Error('Refusing to clean an unexpected workspace fixture root')
      const writable=(path:string)=>{const stat=lstatSync(path);if(stat.isSymbolicLink())return;chmodSync(path,stat.isDirectory()?0o700:0o600);if(stat.isDirectory())for(const child of readdirSync(path))writable(join(path,child))}
      writable(fileRoot);rmSync(fileRoot,{recursive:true,force:true})
    }
  }
},120_000)

describe('PostgreSQL execution grants and model gateway',()=> {
  it('composes post-credential authorization and usage in one transaction with a single data connection',async()=>{
    const f=await fixture(),pool=createPostgresPool(runtimeUrl,{max:1})
    try{
      const db=await PostgresDatabase.connect(pool),service=new PostgresExecutionAuthorizationService(db,models),events:PostgresTransactionTiming[]=[]
      const prepared=await withPostgresDiagnostics({jobId:f.job.id,attempt:f.claim.lease.attempt},event=>events.push(event),()=>
        service.prepareRequest(encodeRunGrantCapability(f.grant),f.provider.id,'model-a',()=>{},()=>{}))
      // Two actor transactions plus metadata and credential-role transactions.
      expect(events).toHaveLength(4);expect(events.every(event=>event.outcome==='committed')).toBe(true)
      await prepared.usage.store.finish(prepared.usage.receipt,'completed')
      expect((await owner.query('SELECT status FROM public.model_usage')).rows).toEqual([{status:'completed'}])
    }finally{await pool.end()}
  })
  it('rolls back usage when the final request authorization fails',async()=>{
    const f=await fixture(),original=PostgresExecutionAuthorizationService.prototype.checkActive
    let checks=0
    const spy=vi.spyOn(PostgresExecutionAuthorizationService.prototype,'checkActive').mockImplementation(function(this:PostgresExecutionAuthorizationService,capability){
      if(++checks===3)throw new Error('final authorization failed')
      return original.call(this,capability)
    })
    try{
      await expect(authorization.prepareRequest(encodeRunGrantCapability(f.grant),f.provider.id,'model-a',()=>{},()=>{})).rejects.toThrow('final authorization failed')
      expect((await owner.query('SELECT id FROM public.model_usage')).rowCount).toBe(0)
    }finally{spy.mockRestore()}
  })
  it('rejects revocation between credential resolution and the combined request transaction',async()=>{
    const f=await fixture(),original=models.resolveForUse.bind(models)
    const spy=vi.spyOn(models,'resolveForUse').mockImplementation(async(...args)=>{
      const credential=await original(...args);await grants().revoke(f.claim.lease);return credential
    })
    try{
      expect((await modelCall(f)).status).toBe(403)
      expect(received).toHaveLength(0);expect((await owner.query('SELECT id FROM public.model_usage')).rowCount).toBe(0)
    }finally{spy.mockRestore()}
  })
  it('uses runtime supervision without a duplicate monitor and aborts the upstream stream',async()=>{
    const f=await fixture(),supervisor=new AbortController();behavior='stream'
    const spy=vi.spyOn(authorization,'checkActive')
    try{
      const gateway=createStoredModelGateway(authorization,process.env,undefined,supervisor.signal)
      const response=await gateway.request('/'+f.provider.id+'/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+encodeRunGrantCapability(f.grant),'Content-Type':'application/json'},body:JSON.stringify({model:'model-a'})})
      expect(response.status).toBe(200)
      const checks=spy.mock.calls.length,body=response.text().catch(()=>undefined)
      await new Promise(resolve=>setTimeout(resolve,1200));expect(spy.mock.calls.length).toBe(checks)
      supervisor.abort();await body
      await vi.waitFor(()=>expect(streamClosed).toBe(true))
    }finally{supervisor.abort();spy.mockRestore()}
  })
  it('observes actual upstream dispatch and first byte only after successful authorization',async()=>{
    const f=await fixture(),phases:string[]=[]
    const gateway=createStoredModelGateway(authorization,process.env,phase=>{phases.push(phase);throw new Error('observer failure')})
    const send=(capability:string)=>gateway.request('/'+f.provider.id+'/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+capability,'Content-Type':'application/json'},body:JSON.stringify({model:'model-a'})})
    expect((await send('invalid')).status).toBe(401)
    expect(phases).toEqual([])
    const response=await send(encodeRunGrantCapability(f.grant))
    expect(response.status).toBe(200);await response.text()
    expect(phases).toEqual(['model_upstream_request','model_response_headers','model_first_byte'])
    phases.length=0;await jobs().cancel(f.job.id)
    expect((await send(encodeRunGrantCapability(f.grant))).status).toBe(403)
    expect(phases).toEqual([])
  })
  it('binds only an owned Agent and usable model through HTTP with optimistic concurrency',async()=> {
    const f=await fixture(false,false),path='/agents/'+f.agent.id+'/model-binding'
    expect((await request(path)).status).toBe(200)
    expect((await request(path,undefined,'GET',bobToken)).status).toBe(404)
    const updates=await Promise.all(['model-a','model-b'].map(model=>request(path,{version:1,provider_id:f.provider.id,model},'PUT')))
    expect(updates.map(r=>r.status).sort()).toEqual([200,409])
    expect((await request(path,{version:2,provider_id:f.provider.id,model:'not-allowed'},'PUT')).status).toBe(404)
    expect((await request(path,{version:2,provider_id:f.provider.id,model:'model-a',user_id:bob.id},'PUT')).status).toBe(422)
    expect((await request(path+'?version=1',undefined,'DELETE')).status).toBe(409)
    expect((await request(path+'?version=2',undefined,'DELETE')).status).toBe(200)
    expect((await request(path).then(r=>r.json())).binding).toBeNull()
    expect(JSON.stringify(await request(path).then(r=>r.json()))).not.toContain(secret)
  })
  it('persists one immutable signed grant per attempt and rolls back incompatible issuance',async()=> {
    const f=await fixture(false,false)
    const duplicates=await Promise.all(Array.from({length:6},()=>authorization.issue(aliceScope,f.claim.lease,f.payload)))
    expect(duplicates.every(g=>g.payloadDigest===f.grant.payloadDigest&&verifySignedRunGrant(g))).toBe(true)
    const records=await owner.query('SELECT * FROM public.execution_grants');expect(records.rowCount).toBe(1);expect(JSON.stringify(records.rows)).not.toContain(secret)
    await expect(authorization.issue(aliceScope,f.claim.lease,{...f.payload,workspaceId:'wrong'})).rejects.toMatchObject({statusCode:409})
    await expect(authorization.issue(aliceScope,f.claim.lease,{...f.payload,limits:{...f.payload.limits,timeoutSeconds:1}})).rejects.toMatchObject({statusCode:403})
    await expect(authorization.issue(aliceScope,f.claim.lease,{...f.payload,secrets:[{alias:'model-provider:'+f.provider.id,allowedHosts:['attacker.test']}]})).rejects.toMatchObject({statusCode:403})
    expect((await request('/executions/'+f.job.id+'/grant',{})).status).toBe(404)
  })
  it('calls a real local model upstream only after start, using private credentials without SQLite',async()=> {
    expect(()=>getDatabase()).toThrow()
    const f=await fixture(false,false)
    expect((await modelCall(f)).status).toBe(403);expect(received).toHaveLength(0)
    await jobs().start(f.claim.lease)
    const response=await modelCall(f);expect(response.status).toBe(200);expect(await response.json()).toEqual({output:'model answer'})
    expect(response.headers.get('set-cookie')).toBeNull();expect(response.headers.get('cache-control')).toBe('no-store, no-transform')
    expect(received).toMatchObject([{path:'/v1/chat/completions',authorization:'Bearer '+secret,body:{model:'model-a'}}])
    expect((await modelCall(f,{path:'v1/responses'})).status).toBe(200);expect(received[1].path).toBe('/v1/responses')
    expect((await modelCall(f,{path:'v1/messages?beta=true'})).status).toBe(200);expect(received[2].path).toBe('/v1/messages?beta=true')
  })
  it('rejects missing, forged, unpersisted, expired, wrong-provider and wrong-model capabilities before upstream',async()=> {
    const f=await fixture()
    expect((await modelCall(f,{capability:aliceToken})).status).toBe(401)
    expect((await modelCall(f,{capability:encodeRunGrantCapability({...f.grant,payload:{...f.payload,agentId:'forged'}})})).status).toBe(401)
    const unrecorded=encodeRunGrantCapability(signRunGrant({...f.payload,policyDecisionId:'not-recorded'}))
    const expired=encodeRunGrantCapability(signRunGrant({...f.payload,issuedAt:new Date(Date.now()-2000).toISOString(),expiresAt:new Date(Date.now()-1000).toISOString()}))
    expect((await modelCall(f,{capability:unrecorded})).status).toBe(403)
    expect((await modelCall(f,{capability:expired})).status).toBe(401)
    expect((await modelCall(f,{providerId:'unknown'})).status).toBe(403)
    expect((await modelCall(f,{model:'model-b'})).status).toBe(403)
    expect(received).toHaveLength(0)
  })
  it.each(['cancel','completed','lease-expired','grant-revoked','member-removed','account-suspended'] as const)('denies subsequent model calls after %s',async change=> {
    const f=await fixture()
    if(change==='cancel') await jobs().cancel(f.job.id)
    if(change==='completed') await jobs().complete(f.claim.lease)
    if(change==='lease-expired') await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.job.id])
    if(change==='grant-revoked') await grants().revoke(f.claim.lease)
    if(change==='member-removed') await owner.query("UPDATE public.memberships SET status='removed' WHERE id='a-a'")
    if(change==='account-suspended') await owner.query("UPDATE public.users SET status='suspended' WHERE id=$1",[alice.id])
    expect((await modelCall(f)).status).toBe(403);expect(received).toHaveLength(0)
  })
  it.each(['provider-edited','provider-disabled','provider-deleted','binding-edited','binding-recreated','agent-edited'] as const)('does not reuse an old grant after %s',async change=> {
    const f=await fixture()
    if(change==='provider-edited') await models.forScope(aliceScope).update(f.provider.id,1,{baseUrl:upstreamOrigin+'/changed'})
    if(change==='provider-disabled') await models.forScope(aliceScope).update(f.provider.id,1,{enabled:false})
    if(change==='provider-deleted') await models.forScope(aliceScope).remove(f.provider.id,1)
    if(change==='binding-edited') await bindings().bind(f.agent.id,1,f.provider.id,'model-b')
    if(change==='binding-recreated') {await bindings().remove(f.agent.id,1);await bindings().bind(f.agent.id,0,f.provider.id,'model-a')}
    if(change==='agent-edited') {const current=await conversations().agent(f.agent.id);await conversations().updateAgent(f.agent.id,current.version,{harnessConfig:{systemPrompt:'changed'}})}
    expect((await modelCall(f)).status).toBe(403);expect(received).toHaveLength(0)
  })
  it('authorizes group work against the Agent owner while keeping config and credentials private',async()=> {
    const f=await fixture(true)
    expect((await request('/agents/'+f.agent.id+'/model-binding')).status).toBe(404)
    expect((await request('/llm/providers/'+f.provider.id)).status).toBe(404)
    const serialized=JSON.stringify(await request('/executions/'+f.job.id).then(r=>r.json()))
    expect(serialized).not.toContain('private-prompt');expect(serialized).not.toContain(secret);expect(serialized).not.toContain(f.grant.signature)
    expect((await modelCall(f)).status).toBe(200)
    const active=await authorization.checkActive(encodeRunGrantCapability(f.grant))
    expect(active.context).toMatchObject({userId:alice.id,agentOwnerUserId:bob.id})
    await rooms(bobScope).removeAgent(f.room!.id,f.agent.id,1)
    expect((await modelCall(f)).status).toBe(403);expect(received).toHaveLength(1)
  })
  it('keeps new tables under RLS and separated from the credential and identity roles',async()=> {
    const f=await fixture()
    for(const table of ['agent_model_bindings','execution_grants']) {
      expect((await data.query('SELECT * FROM public.'+table)).rowCount).toBe(0)
      await database.withScope(bobScope,async c=>expect((await c.query('SELECT * FROM public.'+table)).rowCount).toBe(0))
      await database.withScope(otherScope,async c=>expect((await c.query('SELECT * FROM public.'+table)).rowCount).toBe(0))
      await expect(vault.query('SELECT * FROM public.'+table)).rejects.toMatchObject({code:'42501'})
      await expect(accounts.query('SELECT * FROM public.'+table)).rejects.toMatchObject({code:'42501'})
    }
    await expect(grants(bobScope).inspect(f.claim.lease)).rejects.toMatchObject({statusCode:404})
    await expect(grants(otherScope).inspect(f.claim.lease)).rejects.toMatchObject({statusCode:404})
    expect(await database.executionGrantScope({organizationId:'org-b',jobId:f.job.id,attempt:1,digest:f.grant.payloadDigest})).toBeNull()
    expect((await owner.query("SELECT rolbypassrls,rolsuper FROM pg_roles WHERE rolname=current_user")).rows[0]).toEqual({rolbypassrls:false,rolsuper:false})
  })
  it('restricts proxy operations, query parameters, host policy and redirects',async()=> {
    const f=await fixture()
    for(const path of ['models','files','chat/completions?url=http://attacker.test','messages?beta=true&beta=false']) expect([404,422]).toContain((await modelCall(f,{path})).status)
    const app=new Hono().route('/gateway',createStoredModelGateway(authorization,{NODE_ENV:'production'}))
    expect((await app.request('/gateway/'+f.provider.id+'/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+encodeRunGrantCapability(f.grant),'Content-Type':'application/json'},body:JSON.stringify({model:'model-a'})})).status).toBe(403)
    expect(received).toHaveLength(0)
    behavior='redirect';expect((await modelCall(f)).status).toBe(502);expect(received).toHaveLength(1)
  })
  it('interrupts an in-flight model stream when the job is cancelled',async()=> {
    const f=await fixture();behavior='stream'
    const response=await modelCall(f);expect(response.status).toBe(200)
    const reader=response.body!.getReader();expect(new TextDecoder().decode((await reader.read()).value)).toContain('hello')
    await jobs().cancel(f.job.id)
    let interrupted=false
    try {for(let i=0;i<50;i++) {if((await reader.read()).done) break}} catch {interrupted=true}
    expect(interrupted).toBe(true)
    for(let i=0;i<50&&!streamClosed;i++) await new Promise(resolve=>setTimeout(resolve,20))
    expect(streamClosed).toBe(true)
  })
  it('records JSON request usage before finishing the HTTP response and aggregates with SQL',async()=> {
    const f=await fixture(true);reply={output:'model answer',model:'reported-model',usage:{prompt_tokens:120,completion_tokens:7,prompt_tokens_details:{cached_tokens:30}}}
    expect(await (await modelCall(f)).json()).toEqual(reply)
    const rows=(await owner.query('SELECT * FROM public.model_usage')).rows
    expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({organization_id:'org-a',user_id:alice.id,agent_id:f.agent.id,
      funding_organization_id:'org-a',funding:'personal',model:'model-a',reported_model:'reported-model',status:'completed',input_tokens:'120',output_tokens:'7',cache_read_tokens:'30',cache_write_tokens:null})
    const response=await request(usagePath());expect(response.status).toBe(200)
    const report=await response.json();expect(report.summary).toMatchObject({input:120,output:7,total:127,cache_read:30,records:1,reported:1,unknown:0,active:0})
    expect(report.agents[0].name).toBe('');expect(JSON.stringify(report)).not.toContain(secret);expect(JSON.stringify(report)).not.toContain(rows[0].completion_token_hash)
    expect((await request('/usage/runs/'+f.job.id).then(r=>r.json())).total).toBe(127)
    expect((await request('/usage/runs/'+f.job.id,undefined,'GET',bobToken)).status).toBe(403)
    expect((await request(usagePath(),undefined,'GET',bobToken).then(r=>r.json())).summary.records).toBe(0)
  })
  it('observes bounded multiline SSE without changing bytes or double-counting cache and cumulative deltas',async()=> {
    const f=await fixture();behavior='usage-stream'
    expect(await (await modelCall(f,{path:'v1/messages'})).text()).toBe(usageStream)
    expect((await usage().report(usageRange())).summary).toMatchObject({input:80,output:9,total:89,cache_read:50,cache_write:20,records:1,reported:1})
    expect((await owner.query('SELECT model,reported_model,status FROM public.model_usage')).rows).toEqual([{model:'model-a',reported_model:'upstream-alias',status:'completed'}])
  })
  it('distinguishes unknown and partial usage from explicit zero, and rejects invalid aggregate ranges',async()=> {
    const f=await fixture();await (await modelCall(f)).text()
    reply={usage:{prompt_tokens:0,completion_tokens:0}};await (await modelCall(f)).text()
    reply={usage:{input_tokens:11}};await (await modelCall(f)).text()
    const report=await usage().report(usageRange());expect(report.summary).toMatchObject({input:11,output:0,records:3,reported:1,partial:1,unknown:1,input_reported:2,output_reported:1})
    expect((await usage().report({...usageRange(),agentId:'not-owned'})).summary.records).toBe(0)
    for(const params of ['from=bad&to=bad','from=2025-01-01&to=2026-01-01','from=2026-11-01&to=2026-11-30&timezone=not-a-zone','from=2026-11-01&to=2026-11-30&scope=anything']) expect((await request('/usage?'+params)).status).toBe(422)
    await expect(usage(bobScope).report({...usageRange(),scope:'organization'})).rejects.toMatchObject({statusCode:403})
    expect((await usage(otherScope).report(usageRange())).summary.records).toBe(0)
  })
  it('completes a request using only its unguessable receipt after authorization is revoked',async()=> {
    const f=await fixture(),receipt=await usage().begin({jobId:f.job.id,attempt:1,grantDigest:f.grant.payloadDigest},'personal')
    const counts={inputTokens:20,outputTokens:3,cacheReadTokens:null,cacheWriteTokens:null}
    await expect(usage().finish({...receipt,token:'a'.repeat(64)},'completed',counts)).rejects.toMatchObject({statusCode:409})
    await expect(data.query("UPDATE public.model_usage SET input_tokens=999 WHERE id=$1",[receipt.id])).rejects.toMatchObject({code:'42501'})
    await owner.query("UPDATE public.memberships SET status='removed' WHERE id='a-a'")
    await Promise.all(Array.from({length:6},()=>usage().finish(receipt,'completed',counts)))
    expect((await owner.query('SELECT status,input_tokens,output_tokens FROM public.model_usage WHERE id=$1',[receipt.id])).rows[0]).toEqual({status:'completed',input_tokens:'20',output_tokens:'3'})
    await expect(usage().finish(receipt,'completed',{...counts,outputTokens:4})).rejects.toMatchObject({statusCode:409})
    await expect(usage().finish(receipt,'failed',counts)).rejects.toMatchObject({statusCode:409})
    await expect(usage().finish(receipt,'completed',{...counts,inputTokens:-1})).rejects.toMatchObject({statusCode:422})
    await expect(usage().begin({jobId:f.job.id,attempt:1,grantDigest:f.grant.payloadDigest},'personal')).rejects.toMatchObject({statusCode:403})
  })
  it('recovers only bounded expired accounting rows and accepts late counts without claiming the request completed',async()=> {
    const f=await fixture(),ref={jobId:f.job.id,attempt:1,grantDigest:f.grant.payloadDigest}
    const receipts=await Promise.all(Array.from({length:5},()=>usage().begin(ref,'personal')))
    expect(await maintenance.recoverModelUsage()).toBe(0)
    await owner.query("UPDATE public.model_usage SET deadline_at=clock_timestamp()-interval '1 second' WHERE id=ANY($1::text[])",[receipts.slice(0,3).map(r=>r.id)])
    expect(await maintenance.recoverModelUsage(2)).toBe(2);expect(await maintenance.recoverModelUsage(2)).toBe(1);expect(await maintenance.recoverModelUsage(2)).toBe(0)
    const counts={inputTokens:7,outputTokens:2,cacheReadTokens:null,cacheWriteTokens:null}
    await usage().finish(receipts[0],'completed',counts);await usage().finish(receipts[0],'completed',counts)
    expect((await owner.query('SELECT status,input_tokens FROM public.model_usage WHERE id=$1',[receipts[0].id])).rows[0]).toEqual({status:'interrupted',input_tokens:'7'})
    expect((await owner.query("SELECT count(*)::int AS n FROM public.model_usage WHERE status='active'")).rows[0].n).toBe(2)
    await expect(maintenancePool.query('SELECT * FROM public.model_usage')).rejects.toMatchObject({code:'42501'})
    await expect(data.query('SELECT public.synbeat_recover_model_usage(200)')).rejects.toMatchObject({code:'42501'})
  })
  it('preserves separate funding and execution organizations for borrowed shared models',async()=> {
    const shared=await models.forScope(aliceScope).create({name:'Organization model',shared:true,baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    const home={organizationId:'personal-'+bob.publicId,userId:bob.id},agent=await conversations(home).createAgent({name:'Home Agent',harnessKind:'pi'})
    await bindings(home).bind(agent.id,0,shared.id,'model-a')
    const session=await conversations(home).createSession(agent.id),job=await jobs(home).enqueue({requestId:'borrowed',prompt:'home task',target:{sessionId:session.id}})
    const claim=(await jobs(home).claim('home-worker',60_000))!,context=await grants(home).inspect(claim.lease),now=Date.now()
    const grant=await authorization.issue(home,claim.lease,{version:1,organizationId:home.organizationId,workspaceId:context.workspaceId,agentId:agent.id,systemSessionId:session.id,
      runId:job.id,attempt:1,harness:'pi',permissionMode:'read-only',workspace:{access:'read',mountPath:'/workspace'},skills:[],network:{mode:'model-only',allowedDomains:[]},
      secrets:[{alias:'model-provider:'+shared.id,allowedHosts:['127.0.0.1']}],limits:{cpu:1,memoryMb:512,diskMb:512,pids:256,timeoutSeconds:300},policyDecisionId:'home-fixture',issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+300_000).toISOString()})
    await jobs(home).start(claim.lease)
    const receipt=await usage(home).begin({jobId:job.id,attempt:1,grantDigest:grant.payloadDigest},'shared')
    await usage(home).finish(receipt,'completed',{inputTokens:100,outputTokens:10,cacheReadTokens:null,cacheWriteTokens:null})
    expect((await owner.query('SELECT organization_id,funding_organization_id,user_id FROM public.model_usage')).rows).toEqual([{organization_id:home.organizationId,funding_organization_id:'org-a',user_id:bob.id}])
    expect((await usage(home).report(usageRange())).summary.total).toBe(110)
    const orgReport=await usage().report({...usageRange(),scope:'organization'});expect(orgReport.summary.total).toBe(110);expect(orgReport.agents).toEqual([]);expect(orgReport.members[0].id).toBe(String(bob.id))
    expect((await usage().report(usageRange())).summary.total).toBe(0)
    expect((await usage(otherScope).report({...usageRange(),scope:'organization'})).summary.total).toBe(0)
  })
  it('refuses an upstream call when its accounting insert cannot commit',async()=> {
    const f=await fixture()
    await owner.query("CREATE FUNCTION public.reject_usage_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER reject_usage_fixture BEFORE INSERT ON public.model_usage FOR EACH ROW EXECUTE FUNCTION public.reject_usage_fixture()")
    try {expect((await modelCall(f)).status).toBe(503);expect(received).toHaveLength(0);expect((await owner.query('SELECT * FROM public.model_usage')).rowCount).toBe(0)}
    finally {await owner.query('DROP TRIGGER reject_usage_fixture ON public.model_usage; DROP FUNCTION public.reject_usage_fixture()')}
  })
  it('configures only dedicated shared beta models through versioned admin HTTP',async()=> {
    const path='/hub/catalog/official-model'
    expect(await request(path).then(r=>r.json())).toMatchObject({configured:false,version:0,used_requests:0})
    const privateProvider=await models.forScope(aliceScope).create({name:'Private',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    expect((await request(path,{provider_id:privateProvider.id,model:'model-a',version:0,...limits},'PUT')).status).toBe(422)
    const shared=await models.forScope(aliceScope).create({name:'Dedicated',shared:true,baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    const settings={provider_id:shared.id,model:'model-a',version:0,...limits}
    expect((await request(path,settings,'PUT',bobToken)).status).toBe(403)
    const response=await request(path,settings,'PUT');expect(response.status).toBe(200);expect(await response.json()).toMatchObject({configured:true,version:1,reset_timezone:'UTC'})
    const concurrent=await Promise.all([request(path,{...settings,version:1,user_daily_requests:10},'PUT'),request(path,{...settings,version:1,user_daily_requests:11},'PUT')])
    expect(concurrent.map(r=>r.status).sort()).toEqual([200,409])
    expect((await request(path,{...settings,version:2,organization_id:'org-b'},'PUT')).status).toBe(422)
    expect(JSON.stringify(await request(path).then(r=>r.json()))).not.toContain(secret)
  })
  it('does not convert a provider already bound by another user into a restricted beta pool',async()=> {
    const shared=await models.forScope(aliceScope).create({name:'General',shared:true,baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    const f=await fixture(false,true,{scope:bobScope,provider:shared})
    await expect(official().configure({provider_id:shared.id,model:'model-a',version:0,...limits})).rejects.toMatchObject({statusCode:409})
    expect((await modelCall(f)).status).toBe(200)
    expect((await owner.query('SELECT official_pool FROM public.model_usage')).rows[0].official_pool).toBe(false)
  })
  it('atomically enforces a user daily allowance across concurrent distinct execution jobs',async()=> {
    const provider=await officialFixture({user_daily_requests:3}),a=await fixture(false,true,{provider}),b=await fixture(false,true,{provider})
    const results=await Promise.allSettled(Array.from({length:12},(_,i)=>{const f=i%2?a:b;return usage().begin({jobId:f.job.id,attempt:1,grantDigest:f.grant.payloadDigest},'shared')}))
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(3)
    for(const r of results) if(r.status==='rejected') expect(r.reason).toMatchObject({statusCode:429})
    expect(await official().view()).toMatchObject({used_requests:3,remaining_requests:0})
    expect((await owner.query('SELECT count(*)::int AS n FROM public.model_usage WHERE official_pool')).rows[0].n).toBe(3)
  })
  it('shares the organization budget across users even when RLS hides other users usage',async()=> {
    const provider=await officialFixture({org_daily_requests:3}),a=await fixture(false,true,{provider}),b=await fixture(false,true,{provider,scope:bobScope})
    const results=await Promise.allSettled(Array.from({length:12},(_,i)=>{const f=i%2?a:b;return usage(f.actorScope).begin({jobId:f.job.id,attempt:1,grantDigest:f.grant.payloadDigest},'shared')}))
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(3)
    for(const r of results) if(r.status==='rejected') expect(r.reason).toMatchObject({statusCode:429})
    expect((await owner.query('SELECT count(*)::int AS n FROM public.model_usage')).rows[0].n).toBe(3)
  })
  it('releases concurrent admission on completion while retaining the per-task request limit',async()=> {
    const provider=await officialFixture({concurrent_requests:1,task_requests:2}),f=await fixture(false,true,{provider})
    const ref={jobId:f.job.id,attempt:1,grantDigest:f.grant.payloadDigest},first=await usage().begin(ref,'shared')
    await expect(usage().begin(ref,'shared')).rejects.toMatchObject({statusCode:429,message:expect.stringContaining('并发')})
    await usage().finish(first,'completed')
    const second=await usage().begin(ref,'shared');await usage().finish(second,'completed')
    await expect(usage().begin(ref,'shared')).rejects.toMatchObject({statusCode:429,message:expect.stringContaining('本次任务')})
    const other=await fixture(false,true,{provider})
    expect(await usage().begin({jobId:other.job.id,attempt:1,grantDigest:other.grant.payloadDigest},'shared')).toHaveProperty('id')
  })
  it('retains previous defaults and their usage when an administrator changes the beta provider',async()=> {
    const old=await officialFixture({user_daily_requests:2}),a=await fixture(false,true,{provider:old})
    await usage().finish(await usage().begin({jobId:a.job.id,attempt:1,grantDigest:a.grant.payloadDigest},'shared'),'completed')
    const next=await models.forScope(aliceScope).create({name:'Next beta',shared:true,baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await official().configure({provider_id:next.id,model:'model-a',version:1,...limits,user_daily_requests:2})
    const b=await fixture(false,true,{provider:next})
    await usage().finish(await usage().begin({jobId:b.job.id,attempt:1,grantDigest:b.grant.payloadDigest},'shared'),'completed')
    expect(await official().view()).toMatchObject({used_requests:2,remaining_requests:0})
    expect(await usage().isOfficial('org-a',old.id,'model-a')).toBe(true)
    await expect(usage().begin({jobId:a.job.id,attempt:1,grantDigest:a.grant.payloadDigest},'shared')).rejects.toMatchObject({statusCode:429})
    expect((await owner.query('SELECT * FROM public.official_model_models')).rowCount).toBe(2)
  })
  it('counts home-space borrowing against the same organization-funded user allowance',async()=> {
    const provider=await officialFixture({user_daily_requests:1}),home={organizationId:'personal-'+bob.publicId,userId:bob.id}
    const f=await fixture(false,true,{scope:home,provider}),ref={jobId:f.job.id,attempt:1,grantDigest:f.grant.payloadDigest}
    await usage(home).finish(await usage(home).begin(ref,'shared'),'completed')
    expect(await official(bobScope).view()).toMatchObject({used_requests:1,remaining_requests:0})
    const inOrg=await fixture(false,true,{scope:bobScope,provider})
    await expect(usage(bobScope).begin({jobId:inOrg.job.id,attempt:1,grantDigest:inOrg.grant.payloadDigest},'shared')).rejects.toMatchObject({statusCode:429})
    await database.withScope(bobScope,async c=>expect((await c.query('SELECT * FROM public.model_usage')).rowCount).toBe(0))
  })
  it('bounds beta request size and outputs before admission, then reports exhaustion without another upstream call',async()=> {
    const provider=await officialFixture({user_daily_requests:1}),f=await fixture(false,true,{provider})
    expect((await modelCall(f,{body:{n:2}})).status).toBe(422)
    expect((await modelCall(f,{body:{max_tokens:-1}})).status).toBe(422)
    expect((await modelCall(f,{body:{messages:[{role:'user',content:'x'.repeat(140*1024)}]}})).status).toBe(413)
    expect(received).toHaveLength(0);expect((await owner.query('SELECT * FROM public.model_usage')).rowCount).toBe(0)
    const capped=await modelCall(f,{body:{max_tokens:9000}})
    expect(capped.status).toBe(200)
    expect(received[0].body.max_tokens).toBe(8192)
    expect(capped.headers.get('X-Synbeat-Max-Output-Tokens')).toBe('8192')
    expect((await modelCall(f)).status).toBe(429);expect(received).toHaveLength(1)
  })
  it('makes the beta output budget an administrator setting that the gateway enforces and reports',async()=>{
    const path='/hub/catalog/official-model',provider=await officialFixture({user_daily_requests:5}),f=await fixture(false,true,{provider})
    expect(await (await request(path)).json()).toMatchObject({max_output_tokens:8192,max_output_tokens_ceiling:32768})
    // Budgets outside the pool range, or missing, never reach the database.
    for(const max_output_tokens of [1023,32769,4096.5,undefined])
      expect((await request(path,{provider_id:provider.id,model:'model-a',version:1,...limits,max_output_tokens},'PUT')).status).toBe(422)
    const saved=await request(path,{provider_id:provider.id,model:'model-a',version:1,...limits,max_output_tokens:2048},'PUT')
    expect(saved.status).toBe(200);expect(await saved.json()).toMatchObject({max_output_tokens:2048,version:2})
    expect((await official().view()).max_output_tokens).toBe(2048)
    const capped=await modelCall(f,{body:{max_tokens:9000}})
    expect(capped.status).toBe(200)
    expect(received[0].body.max_tokens).toBe(2048)
    expect(capped.headers.get('X-Synbeat-Max-Output-Tokens')).toBe('2048')
    // Preparation hands the same budget to every harness for its model requests.
    await runtimeTools(f)
    expect(await new PostgresRuntimePreparationStore(database,aliceScope).load(f.claim.lease)).toMatchObject({officialOutputTokens:2048})
    const personal=await fixture(false,true);await runtimeTools(personal)
    expect(await new PostgresRuntimePreparationStore(database,aliceScope).load(personal.claim.lease)).toMatchObject({officialOutputTokens:null})
    // A personal provider keeps the budget it asks for and carries no pool header.
    const own=await modelCall(personal,{body:{max_tokens:12000}})
    expect(own.status).toBe(200);expect(received[1].body.max_tokens).toBe(12000)
    expect(own.headers.get('X-Synbeat-Max-Output-Tokens')).toBeNull()
    // A deployment may lower the budget an organization may ask for.
    const env={SYNBEAT_OFFICIAL_MAX_OUTPUT_TOKENS:'1024'}
    const routes=new Hono().onError((error,c)=>c.json({detail:error.message},(error as ModelUsageError).statusCode??500))
      .route('/',createStoredOfficialModelRoutes(identity,scope=>new PostgresOfficialModelStore(database,scope,models),env))
    const call=(body:unknown)=>routes.request('/',{method:'PUT',headers:{Authorization:'Bearer '+aliceToken,'Content-Type':'application/json'},body:JSON.stringify(body)})
    expect((await call({provider_id:provider.id,model:'model-a',version:2,...limits,max_output_tokens:2048})).status).toBe(422)
    const lowered=await call({provider_id:provider.id,model:'model-a',version:2,...limits,max_output_tokens:1024})
    expect(lowered.status).toBe(200);expect(await lowered.json()).toMatchObject({max_output_tokens:1024,max_output_tokens_ceiling:1024})
    const gateway=new Hono().route('/',createStoredModelGateway(authorization,env))
    const bounded=await gateway.request('/'+provider.id+'/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+encodeRunGrantCapability(f.grant),'Content-Type':'application/json'},body:JSON.stringify({model:'model-a',messages:[{role:'user',content:'hello'}],max_tokens:2048})})
    expect(bounded.status).toBe(200)
    expect(received[2].body.max_tokens).toBe(1024)
    expect(bounded.headers.get('X-Synbeat-Max-Output-Tokens')).toBe('1024')
    expect(()=>createStoredModelGateway(authorization,{SYNBEAT_OFFICIAL_MAX_OUTPUT_TOKENS:'abc'})).toThrow('SYNBEAT_OFFICIAL_MAX_OUTPUT_TOKENS')
  })
  it('enforces registered models and daily admission inside the database, without trusting a caller pool flag',async()=> {
    const provider=await officialFixture({user_daily_requests:1})
    const probeAgent=await conversations(aliceScope).createAgent({name:'Reject-Unregistered-'+randomBytes(3).toString('hex'),harnessKind:'pi'})
    await expect(bindings(aliceScope).bind(probeAgent.id,0,provider.id,'model-b')).rejects.toMatchObject({statusCode:422})
    // Simulate a pre-existing stale binding in the database to verify gateway + SQL trigger defense-in-depth.
    const adminDbUrl=new URL(adminUrl!);adminDbUrl.pathname='/'+dbName
    const adminDb=createPostgresPool(adminDbUrl.toString(),{max:1})
    let wrong:Awaited<ReturnType<typeof fixture>>
    try {
      wrong=await fixture(false,false,{provider,model:'model-a'})
      await adminDb.query("UPDATE public.agent_model_bindings SET model='model-b' WHERE agent_id=$1",[wrong.agent.id])
      await adminDb.query("UPDATE public.execution_grants SET model='model-b' WHERE job_id=$1",[wrong.job.id])
      await jobs(aliceScope).start(wrong.claim.lease)
    } finally {await adminDb.end()}
    expect((await modelCall(wrong,{model:'model-b'})).status).toBe(403)
    await expect(usage().begin({jobId:wrong.job.id,attempt:1,grantDigest:wrong.grant.payloadDigest},'shared')).rejects.toMatchObject({statusCode:403})
    const f=await fixture(false,true,{provider}),receipt=await usage().begin({jobId:f.job.id,attempt:1,grantDigest:f.grant.payloadDigest},'shared')
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.model_usage(id,organization_id,user_id,job_id,attempt,agent_id,room_id,
      funding_organization_id,provider_id,provider_version,model,funding,completion_token_hash,deadline_at,official_pool)
      SELECT 'bypass-fixture',organization_id,user_id,job_id,attempt,agent_id,room_id,funding_organization_id,provider_id,provider_version,model,funding,
        completion_token_hash,deadline_at,false FROM public.model_usage WHERE id=$1`,[receipt.id]))).rejects.toMatchObject({code:'P0001',message:'official_daily_limit'})
    expect((await owner.query('SELECT * FROM public.model_usage')).rowCount).toBe(1)
  })
  it('reserves one sandbox per attempt before launch and keeps bindings immutable after cleanup',async()=> {
    const f=await fixture(),results=await Promise.allSettled(Array.from({length:8},()=>reserve(f)))
    const accepted=results.filter(r=>r.status==='fulfilled');expect(accepted).toHaveLength(1)
    const receipt=accepted[0].status==='fulfilled'?accepted[0].value:null;expect(receipt).toBeTruthy()
    const saved=(await owner.query('SELECT state,owner_token_hash,launch_attempted FROM public.execution_environments')).rows[0]
    expect(saved).toMatchObject({state:'reserved',launch_attempted:false});expect(saved.owner_token_hash).not.toBe(receipt!.token)
    await environment(f).transition(receipt!,'destroyed',{reason:'unused'})
    await expect(reserve(f)).rejects.toMatchObject({statusCode:409})
    expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_environment_bindings')).rows[0].n).toBe(1)
    for(const scope of [bobScope,otherScope]) expect(await database.withScope(scope,async c=>(await c.query('SELECT * FROM public.execution_environments')).rows)).toEqual([])
    await expect(maintenancePool.query('SELECT * FROM public.execution_environments')).rejects.toMatchObject({code:'42501'})
    await expect(vault.query('SELECT * FROM public.execution_workspace_fences')).rejects.toMatchObject({code:'42501'})
    await expect(data.query("SELECT * FROM public.synbeat_claim_environment_recovery('node-a/docker','worker',1)")).rejects.toMatchObject({code:'42501'})
  })
  it('retains writer fences after lease expiry until provider destruction is confirmed',async()=> {
    const f=await fixture(),first=await reserve(f);await environment(f).activate(environmentRef(f),first,'starting')
    await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.job.id])
    await maintenance.recoverExpired()
    const next=await nextEnvironment(f)
    await owner.query("UPDATE public.execution_environments SET owner_expires_at=clock_timestamp()-interval '1 second',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[first.id])
    await expect(reserve(next)).rejects.toMatchObject({statusCode:409})
    await expect(environment(f).transition(first,'destroyed',{reason:'guessed_stopped'})).rejects.toMatchObject({statusCode:409})
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences WHERE environment_id=$1',[first.id])).rows[0].released_at).toBeNull()
    await environment(f).transition(first,'created',{backendRef:'confirmed-container'})
    await environment(f).transition(first,'destroyed',{reason:'provider_destroyed'})
    expect((await reserve(next)).id).not.toBe(first.id)
  })
  it('permits separate room working copies while blocking a canonical writer across requester RLS',async()=> {
    const f=await fixture(true,true,{teamProjection:true}),one=await reserve(f)
    const secondAgent=await conversations(bobScope).createAgent({name:'Second room Agent',harnessKind:'pi'})
    await bindings(bobScope).bind(secondAgent.id,0,f.provider.id,'model-a');await rooms(bobScope).addAgent(f.room!.id,secondAgent.id)
    const next=await nextEnvironment(f,{scope:bobScope,agentId:secondAgent.id}),two=await reserve(next)
    expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_workspace_fences WHERE released_at IS NULL')).rows[0].n).toBe(4)
    const thirdAgent=await conversations(bobScope).createAgent({name:'Direct writer',harnessKind:'pi'})
    await bindings(bobScope).bind(thirdAgent.id,0,f.provider.id,'model-a');await rooms(bobScope).addAgent(f.room!.id,thirdAgent.id)
    const direct=await nextEnvironment(f,{scope:bobScope,agentId:thirdAgent.id,teamProjection:false})
    await expect(reserve(direct)).rejects.toMatchObject({statusCode:409})
    await environment(f).transition(one,'destroyed',{reason:'unused'});await environment(next).transition(two,'destroyed',{reason:'unused'})
    expect((await reserve(direct)).jobId).toBe(direct.job.id)
  })
  it('allows a live room write alongside peers but blocks an expired or uncertain writer',async()=> {
    const f=await fixture(true,true,{teamProjection:'write'}),{tools,grant}=await runtimeTools(f)
    const active=await tools.checkActive(encodeRunGrantCapability(grant)),ref={jobId:f.job.id,attempt:f.claim.lease.attempt,toolGrantDigest:grant.payloadDigest}
    const reservation=await active.store.reserve(ref,{version:1,id:'parallel-live-write',scope:grant.payload.toolExecution!.scope,
      deadlineAt:Date.parse(grant.payload.expiresAt),operation:{operation:'write',path:'/team/report.txt',content:'shared'}})
    if(reservation.kind!=='reserved')throw new Error('Expected reserved write')
    await active.store.dispatch(ref,reservation.receipt)
    const busy=()=>database.withScope(bobScope,async c=>(await c.query('SELECT public.synbeat_room_workspace_unsettled($1,NULL) AS busy',[f.context.workspaceId])).rows[0].busy)
    expect(await busy()).toBe(false)
    await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.job.id])
    expect(await busy()).toBe(true)
    await active.store.interrupt(reservation.receipt)
    expect(await busy()).toBe(true)
  })
  it('runs the executor protocol and durable approval adapter through the PostgreSQL orchestrator',async()=> {
    expect(()=>getDatabase()).toThrow()
    const f=await fixture(),provider=new MockSandboxProvider(),orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a'})
    const manager=new SandboxExecutionManager(orchestrator),store=new PostgresApprovalStore(database,f.actorScope)
    const approvals=new PostgresApprovalService(store,f.claim.lease,f.context.systemSessionId)
    let pendingId=''
    const executing=manager.execute({spec:specOf(f),agent:{name:'Agent',llmProvider:'test',llmModel:'model-a',harnessConfig:{}},
      submit:{type:'submit',query:'work',systemPrompt:'system',history:[]},decideApproval:async request=> {
        const saved=await approvals.createRequest(request,f.job.id);pendingId=saved.id
        const decision=await approvals.waitForDecision(saved.id);return {decision:decision==='approved'?'approved':'rejected'}
      }})
    try {
      await until(()=>provider.launches.length===1);const backend=provider.launches[0].backendRef
      await until(()=>provider.commands(backend).some(c=>c.type==='initialize'))
      provider.emit(backend,{type:'ready',runId:f.job.id,runtimeSession:{type:'pi',id:'fixture'},approvalPolicyVersion:1})
      await until(()=>provider.commands(backend).some(c=>c.type==='submit'))
      provider.emit(backend,{type:'approval_request',request:{id:'executor-request',sessionId:f.context.systemSessionId,actionDigest:'executor-digest',toolName:'write',toolInput:{path:'a.txt'},severity:'high',summary:'write',createdAt:Date.now(),timeoutMs:10000}})
      await until(()=>!!pendingId)
      expect((await owner.query('SELECT state FROM public.execution_environments')).rows[0].state).toBe('awaiting_approval')
      await store.decide(pendingId,'approved');await until(()=>provider.commands(backend).some(c=>c.type==='approval_decision'))
      provider.emit(backend,{type:'result',result:{outputText:'done'},runtimeSession:{type:'pi',id:'fixture'}})
      provider.emit(backend,{type:'status',state:'completed'})
      await until(()=>provider.commands(backend).some(c=>c.type==='shutdown'));provider.complete(backend,{exitCode:0})
      expect(await executing).toMatchObject({result:{outputText:'done'}})
      expect((await owner.query('SELECT state,destroyed_at FROM public.execution_environments')).rows[0]).toMatchObject({state:'destroyed',destroyed_at:expect.any(Date)})
      expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_workspace_fences WHERE released_at IS NULL')).rows[0].n).toBe(0)
    } finally {await orchestrator.close().catch(()=>undefined);await executing.catch(()=>undefined)}
  })
  it('does not submit or replay a sandbox whose job is cancelled during provider launch',async()=> {
    const f=await fixture();let release!:()=>void
    const gate=new Promise<void>(r=>{release=r})
    class SlowProvider extends MockSandboxProvider {override async launch(id:string,spec:SandboxLaunchSpec) {await gate;return super.launch(id,spec)}}
    const provider=new SlowProvider(),orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a'})
    const launching=orchestrator.launch(specOf(f)).then(()=>null,error=>error)
    await until(async()=>!!(await owner.query("SELECT 1 FROM public.execution_environments WHERE state='starting'")).rowCount)
    await jobs().cancel(f.job.id);release()
    expect(await launching).toBeInstanceOf(Error)
    expect(provider.launches).toHaveLength(1);expect(provider.commands(provider.launches[0].backendRef)).toEqual([])
    expect((await owner.query('SELECT state FROM public.execution_environments')).rows[0].state).toBe('destroyed')
    await orchestrator.close()
  })
  it.each(['guessed receipt','recovery owner','observed resource','confirmed resource'])('rejects preflight cleanup proof from %s',async scenario=>{
    const f=await fixture(),receipt=await reserve(f)
    await environment(f).activate(environmentRef(f),receipt,'starting')
    let proof=receipt
    if(scenario==='guessed receipt') proof={...receipt,token:'0'.repeat(64)}
    if(scenario==='recovery owner') {
      await environment(f).transition(receipt,'orphaned',{reason:'worker_crashed'})
      const [claim]=await maintenance.claimEnvironments('node-a/docker','recovery')
      proof={...receipt,token:claim.token}
    }
    if(scenario==='observed resource'||scenario==='confirmed resource')
      await environment(f).transition(receipt,scenario==='observed resource'?'observed':'created',{backendRef:'existing-backend'})
    await expect(environment(f).transition(proof,'creation_rejected')).rejects.toMatchObject({statusCode:409})
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeNull()
  })
  it('releases a late preflight rejection only after the provider has actually rejected',async()=>{
    const f=await fixture();let rejectLaunch!:(error:Error)=>void
    const gate=new Promise<never>((_,reject)=>{rejectLaunch=reject})
    class SlowPreflight extends MockSandboxProvider {override async launch(_id:string,_spec:SandboxLaunchSpec) {return gate}}
    const provider=new SlowPreflight(),orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a',operationTimeoutMs:50})
    try {
      await expect(orchestrator.launch(specOf(f))).rejects.toThrow('timed out')
      expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeNull()
      rejectLaunch(new SandboxPreflightFailed(new Error('quota rejected')))
      await until(async()=>(await owner.query("SELECT 1 FROM public.execution_environments WHERE state='destroyed' AND failure_code='preflight_failed'")).rowCount===1)
      expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeInstanceOf(Date)
      expect(provider.launches).toHaveLength(0)
    } finally {rejectLaunch(new SandboxPreflightFailed(new Error('quota rejected')));await orchestrator.close()}
  })
  it('holds ambiguous creates and destroys a handle that arrives after the launch timeout',async()=> {
    const f=await fixture();let release!:()=>void
    const gate=new Promise<void>(r=>{release=r})
    class LateProvider extends MockSandboxProvider {override async launch(id:string,spec:SandboxLaunchSpec) {await gate;return super.launch(id,spec)}}
    const provider=new LateProvider(),orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a',operationTimeoutMs:50})
    await expect(orchestrator.launch(specOf(f))).rejects.toThrow('timed out')
    expect((await owner.query('SELECT state,creation_confirmed FROM public.execution_environments')).rows[0]).toMatchObject({state:'orphaned',creation_confirmed:false})
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeNull()
    release();await until(async()=>(await owner.query("SELECT 1 FROM public.execution_environments WHERE state='destroyed'")).rowCount===1)
    expect(provider.launches).toHaveLength(1);expect(provider.launches[0].destroyCount).toBeGreaterThan(0)
    await orchestrator.close()
  })
  it.each(['replaced idle environment','cancelled preparation'])('keeps live ownership during cleanup of a %s',async scenario=>{
    const f=await fixture()
    let releaseDestroy!:()=>void,destroying=false,releaseLaunch!:()=>void
    const destroyGate=new Promise<void>(resolve=>{releaseDestroy=resolve})
    const launchGate=new Promise<void>(resolve=>{releaseLaunch=resolve})
    class GatedProvider extends MockSandboxProvider {
      override async launch(id:string,spec:SandboxLaunchSpec) {await launchGate;return super.launch(id,spec)}
      override async destroy(ref:string) {destroying=true;await destroyGate;await super.destroy(ref)}
    }
    const provider=new GatedProvider(),orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a'})
    const launching=orchestrator.launch(specOf(f)).then(instance=>({instance}),error=>({error}))
    let stopping:Promise<boolean>|undefined
    try{
      await until(async()=>!!(await owner.query("SELECT 1 FROM public.execution_environments WHERE state='starting'")).rowCount)
      if(scenario==='cancelled preparation'){
        await jobs().cancel(f.job.id)
        expect(await maintenance.claimEnvironments('node-a/docker','recovery')).toEqual([])
      }
      releaseLaunch()
      if(scenario==='replaced idle environment'){
        const result=await launching
        if(!('instance' in result))throw result.error
        await orchestrator.idle(result.instance.id,new Date(Date.now()+120000).toISOString())
        await jobs().complete(f.claim.lease)
        stopping=orchestrator.cancel(result.instance.id,'idle_tools_replaced');void stopping.catch(()=>{})
      }
      await until(()=>destroying)
      expect(await maintenance.claimEnvironments('node-a/docker','recovery')).toEqual([])
      releaseDestroy()
      if(stopping) await expect(stopping).resolves.toBe(true)
      else expect(await launching).toMatchObject({error:expect.objectContaining({name:'PostgresToolOpeningFailed'})})
      expect((await owner.query('SELECT state FROM public.execution_environments')).rows).toEqual([{state:'destroyed'}])
      expect((await owner.query('SELECT 1 FROM public.execution_workspace_fences WHERE released_at IS NULL')).rowCount).toBe(0)
    }finally{
      releaseLaunch();releaseDestroy();await launching;await stopping?.catch(()=>undefined);await orchestrator.close().catch(()=>undefined)
    }
  })
  it('fences recovery ownership by backend identity and never treats missing uncertain creates as stopped',async()=> {
    const f=await fixture(),receipt=await reserve(f);await environment(f).activate(environmentRef(f),receipt,'starting')
    await environment(f).transition(receipt,'orphaned',{reason:'worker_crashed'})
    expect(await maintenance.claimEnvironments('other-node/docker','recovery')).toEqual([])
    const provider=new MockSandboxProvider()
    expect(await reapPostgresEnvironments({maintenance,provider,providerKey:'node-a/docker',workerId:'recovery'})).toEqual({reaped:0,unconfirmed:1})
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeNull()
    await expect(environment(f).activate(environmentRef(f),receipt,'running')).rejects.toMatchObject({statusCode:409})
    await provider.launch(receipt.id,specOf(f))
    expect(await reapPostgresEnvironments({maintenance,provider,providerKey:'node-a/docker',workerId:'recovery'})).toEqual({reaped:1,unconfirmed:0})
    expect((await owner.query('SELECT state FROM public.execution_environments')).rows[0].state).toBe('destroyed')
  })
  it('recovers an orphan from its saved Docker network receipt after the network disappears',async()=>{
    const f=await fixture()
    let network='',available=true
    const provider=new DockerGvisorSandboxProvider({runGrantPublicKey:'unused',runner:{run:async args=>{
      if(!available) throw new Error('daemon unavailable')
      if(args[0]==='network'&&args[1]==='ls') return network
      if(args[0]==='network'&&args[1]==='rm') throw new Error('network already gone')
      return ''
    }}})
    const receipt=await environment(f).reserve(environmentRef(f),{providerKind:provider.kind,providerKey:'node-a/docker',
      workerId:'worker-a',image:specOf(f).image,boundaryHash:'b'.repeat(64)})
    await environment(f).activate(environmentRef(f),receipt,'starting')
    network='synbeat-run-'+receipt.id
    await environment(f).transition(receipt,'observed',{backendRef:(await provider.lookup(receipt.id))!})
    await environment(f).transition(receipt,'orphaned')
    network='';available=false
    const recover=()=>reapPostgresEnvironments({maintenance,provider,providerKey:'node-a/docker',workerId:'recovery'})
    expect(await recover()).toEqual({reaped:0,unconfirmed:1})
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeNull()
    available=true
    expect(await recover()).toEqual({reaped:1,unconfirmed:0})
    expect((await owner.query('SELECT state FROM public.execution_environments')).rows[0].state).toBe('destroyed')
    expect((await owner.query('SELECT 1 FROM public.execution_workspace_fences WHERE released_at IS NULL')).rowCount).toBe(0)
  })
  it('does not release a workspace after cleaning only an intermediate provider resource',async()=> {
    const f=await fixture(),receipt=await reserve(f);await environment(f).activate(environmentRef(f),receipt,'starting')
    await environment(f).transition(receipt,'orphaned',{reason:'worker_crashed'})
    class PartialProvider extends MockSandboxProvider {
      partial=true;cleanedPartial=0
      override async recoveryLookup(id:string) {return this.partial?{backendRef:'network-only',creationComplete:false}:super.recoveryLookup(id)}
      override async cancel(ref:string) {if(ref!=='network-only') await super.cancel(ref)}
      override async destroy(ref:string) {if(ref==='network-only') this.cleanedPartial++;else await super.destroy(ref)}
    }
    const provider=new PartialProvider()
    expect(await reapPostgresEnvironments({maintenance,provider,providerKey:'node-a/docker',workerId:'recovery'})).toEqual({reaped:0,unconfirmed:1})
    expect(provider.cleanedPartial).toBe(1)
    expect((await owner.query('SELECT creation_confirmed,backend_ref FROM public.execution_environments')).rows[0]).toEqual({creation_confirmed:false,backend_ref:'network-only'})
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeNull()
    await provider.launch(receipt.id,specOf(f));provider.partial=false
    expect(await reapPostgresEnvironments({maintenance,provider,providerKey:'node-a/docker',workerId:'recovery'})).toEqual({reaped:1,unconfirmed:0})
    expect((await owner.query('SELECT backend_ref FROM public.execution_environments')).rows[0].backend_ref).toBe(provider.launches[0].backendRef)
  })
  it('claims abandoned reservations once and safely releases mounts when creation never started',async()=> {
    const f=await fixture(),receipt=await reserve(f)
    await owner.query("UPDATE public.execution_environments SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[receipt.id])
    const batches=await Promise.all(Array.from({length:8},(_,i)=>maintenance.claimEnvironments('node-a/docker','recovery-'+i)))
    const claims=batches.flat();expect(claims).toHaveLength(1);expect(claims[0].launch_attempted).toBe(false)
    expect(await maintenance.transitionEnvironment(claims[0],'destroyed',null,'never_started')).toBe(true)
    expect(await maintenance.transitionEnvironment(receipt,'destroyed',null,'old_worker')).toBe(false)
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeInstanceOf(Date)
  })
  it('recovers an abandoned stopping environment after its cleanup window ends',async()=>{
    const f=await fixture(),receipt=await reserve(f)
    await environment(f).transition(receipt,'stopping',{reason:'shutdown'})
    await owner.query("UPDATE public.execution_environments SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[receipt.id])
    expect(await maintenance.claimEnvironments('node-a/docker','recovery')).toEqual([])
    await owner.query("UPDATE public.execution_environments SET updated_at=clock_timestamp()-interval '61 seconds' WHERE id=$1",[receipt.id])
    const [claim]=await maintenance.claimEnvironments('node-a/docker','recovery')
    expect(claim).toMatchObject({id:receipt.id,previous_state:'stopping',launch_attempted:false})
    expect(await maintenance.transitionEnvironment(claim,'destroyed',null,'orphan_recovered')).toBe(true)
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeInstanceOf(Date)
  })
  it('retains fences after failed destruction, then recovers without requester credentials',async()=> {
    const f=await fixture()
    class FailingDestroy extends MockSandboxProvider {fail=true;override async destroy(ref:string) {if(this.fail) throw new Error('not stopped');return super.destroy(ref)}}
    const provider=new FailingDestroy(),orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a'})
    const instance=await orchestrator.launch(specOf(f))
    await owner.query("UPDATE public.users SET status='disabled' WHERE id=$1",[alice.id])
    await expect(orchestrator.cancel(instance.id)).rejects.toThrow('not stopped')
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeNull()
    expect((await owner.query("SELECT 1 FROM public.hub_event_outbox WHERE kind='workspace.files.changed'")).rowCount).toBe(0)
    provider.fail=false
    expect(await reapPostgresEnvironments({maintenance,provider,providerKey:'node-a/docker',workerId:'recovery'})).toEqual({reaped:1,unconfirmed:0})
    expect((await owner.query("SELECT payload FROM public.hub_event_outbox WHERE kind='workspace.files.changed'")).rows).toEqual([
      {payload:{type:'workspace.files.changed',organization_id:aliceScope.organizationId,workspace_id:f.context.workspaceId}},
    ])
    await orchestrator.close().catch(()=>undefined)
  })
  it('records a late create after recovery takes ownership without allowing the old worker to release fences',async()=> {
    const f=await fixture();let release!:()=>void
    const gate=new Promise<void>(r=>{release=r})
    class LateProvider extends MockSandboxProvider {override async launch(id:string,spec:SandboxLaunchSpec) {await gate;return super.launch(id,spec)}}
    const provider=new LateProvider(),orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a',operationTimeoutMs:50})
    await expect(orchestrator.launch(specOf(f))).rejects.toThrow('timed out')
    const [recovery]=await maintenance.claimEnvironments('node-a/docker','recovery');expect(recovery.creation_confirmed).toBe(false)
    release();await until(()=>provider.launches.length===1&&provider.launches[0].destroyCount>0)
    await until(async()=>(await owner.query('SELECT creation_confirmed FROM public.execution_environments')).rows[0].creation_confirmed)
    expect((await owner.query('SELECT state FROM public.execution_environments')).rows[0].state).toBe('orphaned')
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeNull()
    expect(await maintenance.transitionEnvironment(recovery,'destroyed',null,'late_create_destroyed')).toBe(true)
    await orchestrator.close().catch(()=>undefined)
  })
  it.each([false,true])('reuses a live process with new grants and receipts (room: %s)',async group=> {
    const f=await fixture(group,true,{teamProjection:group}),provider=new MockSandboxProvider()
    const orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a'})
    const manager=new SandboxExecutionManager(orchestrator,{reuse:true})
    const first=manager.execute(warmInput(f));void first.catch(()=>{})
    try {
      await until(()=>provider.launches.length===1);const backend=provider.launches[0].backendRef
      await finishWarm(provider,backend,f);expect(await first).toMatchObject({result:{outputText:'done'}})
      const old=(await owner.query('SELECT id,state,owner_token_hash FROM public.execution_environments')).rows[0]
      expect(old.state).toBe('idle');expect((await modelCall(f)).status).toBe(403)
      await jobs(f.actorScope).complete(f.claim.lease)
      expect(await maintenance.claimEnvironments('node-a/docker','recovery')).toEqual([])
      const next=await nextEnvironment(f,{reuseSession:true,...(group?{scope:bobScope}:{})})
      const second=manager.execute(warmInput(next));void second.catch(()=>{})
      await finishWarm(provider,backend,next);await second;await jobs(next.actorScope).complete(next.claim.lease)
      expect(provider.launches).toHaveLength(1)
      expect((await owner.query('SELECT owner_token_hash FROM public.execution_environments')).rows[0].owner_token_hash).not.toBe(old.owner_token_hash)
      expect((await owner.query('SELECT job_id FROM public.execution_environment_bindings ORDER BY created_at')).rows.map(r=>r.job_id)).toEqual([f.job.id,next.job.id])
      expect(provider.commands(backend).filter(c=>c.type==='initialize')).toHaveLength(2)
      expect(provider.commands(backend).some(c=>c.type==='shutdown')).toBe(false)
      expect((await modelCall(next)).status).toBe(403)
      await manager.closeSession(next.actorScope.organizationId,next.context.systemSessionId)
      expect(provider.get(backend)?.state).toBe('destroyed')
      expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_workspace_fences WHERE released_at IS NULL')).rows[0].n).toBe(0)
    } finally {await orchestrator.close().catch(()=>undefined);await first.catch(()=>undefined)}
  })
  it('retains exclusive canonical write mounts while idle instead of treating them as read projections',async()=> {
    const f=await fixture(true,true),receipt=await idleEnvironment(f)
    const agent=await conversations(bobScope).createAgent({name:'Another writer',harnessKind:'pi',harnessConfig:{}})
    await bindings(bobScope).bind(agent.id,0,f.provider.id,'model-a');await rooms(bobScope).addAgent(f.room!.id,agent.id)
    const next=await nextEnvironment(f,{agentId:agent.id,scope:bobScope})
    await expect(reserve(next)).rejects.toMatchObject({statusCode:409})
    expect((await owner.query('SELECT access,released_at FROM public.execution_workspace_fences WHERE environment_id=$1',[receipt.id])).rows)
      .toEqual([{access:'write',released_at:null}])
    await environment(f).transition(receipt,'destroyed',{reason:'provider_stopped'})
    expect((await reserve(next)).jobId).toBe(next.job.id)
  })
  it('retains shared writer ownership while allowing another room writer and reuse',async()=> {
    const f=await fixture(true,true,{teamProjection:'write'}),receipt=await idleEnvironment(f)
    const agent=await conversations(bobScope).createAgent({name:'Parallel writer',harnessKind:'pi'})
    await bindings(bobScope).bind(agent.id,0,f.provider.id,'model-a');await rooms(bobScope).addAgent(f.room!.id,agent.id)
    const other=await nextEnvironment(f,{agentId:agent.id,scope:bobScope}),otherReceipt=await reserve(other)
    const next=await nextEnvironment(f,{reuseSession:true})
    const renewed=await environment(next).reuse(environmentRef(next),receipt,'b'.repeat(64))
    expect(renewed.token).not.toBe(receipt.token)
    expect((await owner.query("SELECT count(*)::int AS n FROM public.execution_workspace_fences WHERE access='shared-write' AND released_at IS NULL")).rows[0].n).toBe(2)
    expect(await database.withScope(aliceScope,async c=>(await c.query('SELECT public.synbeat_workspace_fence_busy($1,$2) AS busy',['workspace:'+f.context.workspaceId,'write'])).rows[0].busy)).toBe(true)
    await environment(other).transition(otherReceipt,'destroyed',{reason:'unused'})
  })
  it('evicts an idle canonical writer before launching another Agent projection in the same room',async()=> {
    const f=await fixture(true,true,{teamProjection:'write'}),provider=new MockSandboxProvider()
    const orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a'})
    const manager=new SandboxExecutionManager(orchestrator,{reuse:true})
    const first=manager.execute(warmInput(f));void first.catch(()=>{})
    try {
      await until(()=>provider.launches.length===1);const old=provider.launches[0].backendRef
      await finishWarm(provider,old,f);await first;await jobs().complete(f.claim.lease)
      const agent=await conversations(bobScope).createAgent({name:'Reader',harnessKind:'pi',harnessConfig:{}})
      await bindings(bobScope).bind(agent.id,0,f.provider.id,'model-a');await rooms(bobScope).addAgent(f.room!.id,agent.id)
      const next=await nextEnvironment(f,{agentId:agent.id,scope:bobScope,teamProjection:true})
      const second=manager.execute(warmInput(next));void second.catch(()=>{})
      await until(()=>provider.launches.length===2);expect(provider.get(old)?.state).toBe('destroyed')
      await finishWarm(provider,provider.launches[1].backendRef,next);await second
    } finally {await orchestrator.close().catch(()=>undefined);await first.catch(()=>undefined)}
  })
  it('revokes idle capabilities while retaining write fences and rejects old cleanup receipts after reuse',async()=> {
    const f=await fixture(),receipt=await idleEnvironment(f)
    expect((await owner.query('SELECT status FROM public.execution_grants')).rows[0].status).toBe('revoked')
    await environment(f).keepIdle(environmentRef(f),receipt)
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeNull()
    const next=await nextEnvironment(f,{reuseSession:true})
    const renewed=await environment(next).reuse(environmentRef(next),receipt,'b'.repeat(64)),current={id:receipt.id,token:renewed.token}
    expect(current.token).not.toBe(receipt.token)
    await expect(environment(f).transition(receipt,'stopping',{reason:'old_callback'})).rejects.toMatchObject({statusCode:409})
    await expect(environment(f).transition(receipt,'destroyed',{reason:'old_callback'})).rejects.toMatchObject({statusCode:409})
    await expect(environment(f).keepIdle(environmentRef(f),receipt)).rejects.toMatchObject({statusCode:409})
    await environment(next).activate(environmentRef(next),current,'heartbeat')
    expect((await owner.query('SELECT state FROM public.execution_environments')).rows[0].state).toBe('running')
  })
  it('releases only read projections during idle and atomically reacquires them before reuse',async()=> {
    const f=await fixture(true,true,{teamProjection:true}),receipt=await idleEnvironment(f)
    const fences=(await owner.query('SELECT access,released_at FROM public.execution_workspace_fences ORDER BY access')).rows
    expect(fences).toEqual([{access:'shared-read',released_at:expect.any(Date)},{access:'write',released_at:null}])
    const agent=await conversations(bobScope).createAgent({name:'Writer',harnessKind:'pi',harnessConfig:{}})
    await bindings(bobScope).bind(agent.id,0,f.provider.id,'model-a');await rooms(bobScope).addAgent(f.room!.id,agent.id)
    const writer=await nextEnvironment(f,{agentId:agent.id,scope:bobScope,teamProjection:false}),writeReceipt=await reserve(writer)
    const next=await nextEnvironment(f,{reuseSession:true})
    await expect(environment(next).reuse(environmentRef(next),receipt,'b'.repeat(64))).rejects.toMatchObject({statusCode:409})
    expect((await owner.query('SELECT 1 FROM public.execution_environment_bindings WHERE job_id=$1',[next.job.id])).rowCount).toBe(0)
    expect((await owner.query("SELECT released_at FROM public.execution_workspace_fences WHERE environment_id=$1 AND access='shared-read'",[receipt.id])).rows[0].released_at).toBeInstanceOf(Date)
    await environment(writer).transition(writeReceipt,'destroyed',{reason:'unused'})
    const renewed=await environment(next).reuse(environmentRef(next),receipt,'b'.repeat(64))
    expect(renewed.token).not.toBe(receipt.token)
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences WHERE environment_id=$1',[receipt.id])).rows.every(r=>r.released_at===null)).toBe(true)
  })
  it.each(['boundary','session','agent','membership','expired','owner_expired'])('fails closed when the idle reuse boundary changes: %s',async change=> {
    const f=await fixture(),receipt=await idleEnvironment(f)
    if(change==='agent') await conversations(f.ownerScope).updateAgent(f.agent.id,f.context.agent.version,{harnessConfig:{systemPrompt:'changed'}})
    if(change==='membership') await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id=$1 AND user_id=$2",[aliceScope.organizationId,alice.id])
    if(change==='expired') await owner.query("UPDATE public.execution_environments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[receipt.id])
    if(change==='owner_expired') await owner.query("UPDATE public.execution_environments SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[receipt.id])
    if(['agent','membership','expired','owner_expired'].includes(change)) await expect(environment(f).keepIdle(environmentRef(f),receipt)).rejects.toThrow()
    if(change==='boundary'||change==='session') {
      const next=await nextEnvironment(f,{reuseSession:change==='boundary'})
      await expect(environment(next).reuse(environmentRef(next),receipt,change==='boundary'?'c'.repeat(64):'b'.repeat(64))).rejects.toThrow('no longer reusable')
    }
    expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows[0].released_at).toBeNull()
  })
  it('stops an idle provider on access revocation and makes expired idle environments recoverable',async()=> {
    const f=await fixture(),provider=new MockSandboxProvider()
    const orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a'})
    try {
      const instance=await orchestrator.launch(specOf(f))
      await orchestrator.idle(instance.id,new Date(Date.now()+120000).toISOString());await jobs().complete(f.claim.lease)
      await owner.query("UPDATE public.users SET status='disabled' WHERE id=$1",[alice.id])
      // The idle authorization monitor runs independently of active execution heartbeats.
      await new Promise(r=>setTimeout(r,2050));await until(()=>provider.get(instance.backendRef!)?.state==='destroyed')
      // Provider destruction precedes the durable acknowledgement. Wait for
      // both boundaries instead of racing the monitor's final SQL write.
      await eventually(async()=>(await owner.query('SELECT state FROM public.execution_environments WHERE id=$1',[instance.id])).rows[0]?.state==='destroyed')
      expect((await owner.query('SELECT state FROM public.execution_environments')).rows[0].state).toBe('destroyed')
    } finally {await orchestrator.close().catch(()=>undefined)}
    await owner.query("UPDATE public.users SET status='active' WHERE id=$1",[alice.id])
    const g=await fixture(),receipt=await idleEnvironment(g)
    await owner.query("UPDATE public.execution_environments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[receipt.id])
    expect(await maintenance.claimEnvironments('node-a/docker','recovery')).toEqual([])
    await owner.query("UPDATE public.execution_environments SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[receipt.id])
    const recovered=await maintenance.claimEnvironments('node-a/docker','recovery')
    expect(recovered).toHaveLength(1);expect(recovered[0].id).toBe(receipt.id);expect(recovered[0].previous_state).toBe('idle')
  })
  it('caps idle retention at the persisted hard deadline and stops the provider at that deadline',async()=> {
    const f=await fixture(),provider=new MockSandboxProvider()
    const orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a'})
    try {
      const instance=await orchestrator.launch(specOf(f))
      const hard=(await owner.query("UPDATE public.execution_environments SET hard_expires_at=clock_timestamp()+interval '1 second' WHERE id=$1 RETURNING hard_expires_at",[instance.id])).rows[0].hard_expires_at
      await orchestrator.idle(instance.id,new Date(Date.now()+120000).toISOString());await jobs().complete(f.claim.lease)
      expect((await owner.query('SELECT expires_at FROM public.execution_environments WHERE id=$1',[instance.id])).rows[0].expires_at).toEqual(hard)
      await until(()=>provider.get(instance.backendRef!)?.state==='destroyed')
    } finally {await orchestrator.close().catch(()=>undefined)}
  })
  it.each(['agent','mount'])('creates a fresh environment when the %s boundary changes',async change=> {
    const f=await fixture(),provider=new MockSandboxProvider()
    const orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a'})
    const manager=new SandboxExecutionManager(orchestrator,{reuse:true})
    const first=manager.execute(warmInput(f));void first.catch(()=>{})
    try {
      await until(()=>provider.launches.length===1);const old=provider.launches[0].backendRef
      await finishWarm(provider,old,f);await first;await jobs().complete(f.claim.lease)
      if(change==='agent') await conversations(f.ownerScope).updateAgent(f.agent.id,f.context.agent.version,{harnessConfig:{systemPrompt:'changed'}})
      const next=await nextEnvironment(f,{reuseSession:true}),input=warmInput(next)
      if(change==='mount') input.spec.workspaceSource+='/changed'
      const second=manager.execute(input);void second.catch(()=>{})
      await until(()=>provider.launches.length===2);expect(provider.get(old)?.state).toBe('destroyed')
      await finishWarm(provider,provider.launches[1].backendRef,next);await second
    } finally {await orchestrator.close().catch(()=>undefined);await first.catch(()=>undefined)}
  })
  it('ignores a delayed heartbeat failure from the previous execution after receipt rotation',async()=> {
    const f=await fixture(),provider=new MockSandboxProvider()
    const orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a'})
    const instance=await orchestrator.launch(specOf(f));let reject!:(error:Error)=>void
    const pending=new Promise<void>((_,r)=>{reject=r}),original=PostgresEnvironmentStore.prototype.activate
    const spy=vi.spyOn(PostgresEnvironmentStore.prototype,'activate').mockImplementationOnce(function(this:PostgresEnvironmentStore,ref,receipt,action) {
      return action==='heartbeat'?pending:original.call(this,ref,receipt,action)
    })
    try {
      const heartbeat=orchestrator.heartbeat(instance.id)
      await orchestrator.idle(instance.id,new Date(Date.now()+120000).toISOString());await jobs().complete(f.claim.lease)
      const next=await nextEnvironment(f,{reuseSession:true});await orchestrator.reuse(instance.id,specOf(next))
      reject(new Error('old grant revoked'));expect(await heartbeat).toBe(true)
      expect(await orchestrator.heartbeat(instance.id)).toBe(true)
      expect(provider.get(instance.backendRef!)?.state).toBe('running')
      expect((await owner.query('SELECT state,job_id FROM public.execution_environments')).rows[0]).toMatchObject({state:'running',job_id:next.job.id})
    } finally {reject(new Error('finished'));spy.mockRestore();await orchestrator.close().catch(()=>undefined)}
  })
  it('waits for a concurrent receipt rotation before cancellation cleans up the provider',async()=> {
    const f=await fixture(),provider=new MockSandboxProvider()
    const orchestrator=new PostgresSandboxOrchestrator(database,authorization,provider,{providerKey:'node-a/docker',workerId:'worker-a'})
    const instance=await orchestrator.launch(specOf(f))
    await orchestrator.idle(instance.id,new Date(Date.now()+120000).toISOString());await jobs().complete(f.claim.lease)
    const next=await nextEnvironment(f,{reuseSession:true});let release!:()=>void,rotated=false
    const gate=new Promise<void>(r=>{release=r}),original=PostgresEnvironmentStore.prototype.reuse
    const spy=vi.spyOn(PostgresEnvironmentStore.prototype,'reuse').mockImplementationOnce(async function(this:PostgresEnvironmentStore,...args) {
      const result=await original.apply(this,args);rotated=true;await gate;return result
    })
    const reusing=orchestrator.reuse(instance.id,specOf(next)).then(()=>null,error=>error)
    try {
      await until(()=>rotated);const cancelling=orchestrator.cancel(instance.id);void cancelling.catch(()=>{})
      expect(provider.get(instance.backendRef!)?.state).toBe('running')
      release();expect(await reusing).toMatchObject({message:'Sandbox reuse was cancelled.'});expect(await cancelling).toBe(true)
      expect(provider.get(instance.backendRef!)?.state).toBe('destroyed')
      expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_workspace_fences WHERE released_at IS NULL')).rows[0].n).toBe(0)
    } finally {release();spy.mockRestore();await orchestrator.close().catch(()=>undefined);await reusing}
  })
  it('keeps tool and model capabilities separate within the same job and revokes tools independently',async()=> {
    const f=await fixture(),tools=new PostgresToolAuthorizationService(database)
    const payload:RunGrantV1={...f.payload,harness:'tools-only',approvalPolicy:undefined,secrets:[],network:{mode:'offline',allowedDomains:[]},
      toolExecution:{scope:{organizationId:aliceScope.organizationId,userId:alice.publicId,agentId:f.agent.id,sessionId:f.context.systemSessionId,
        runId:f.job.id,nodeId:'cloud-sandbox',nodeEpoch:randomBytes(32).toString('hex'),consentId:'fixture-consent',workspaceRef:f.context.workspaceId},projectMemory:false}}
    const toolGrant=await tools.issue(aliceScope,f.claim.lease,payload)
    await expect(authorization.checkActive(encodeRunGrantCapability(toolGrant))).rejects.toMatchObject({statusCode:401})
    await expect(tools.checkActive(encodeRunGrantCapability(f.grant))).rejects.toMatchObject({statusCode:401})
    const active=await tools.checkActive(encodeRunGrantCapability(toolGrant));await active.store.revoke(f.claim.lease)
    await expect(tools.checkActive(encodeRunGrantCapability(toolGrant))).rejects.toThrow()
    expect((await modelCall(f)).status).toBe(200)
  })
  it('recovers persisted capability checks after restarting the tenant connection pool',async()=> {
    const f=await fixture();await data.end();data=createPostgresPool(runtimeUrl,{max:3});database=await PostgresDatabase.connect(data)
    authorization=new PostgresExecutionAuthorizationService(database,models)
    // A restarted service must rebuild every HTTP repository that held the
    // closed pool, not just its worker-side authorization service.
    app=createApp()
    const active=await authorization.checkActive(encodeRunGrantCapability(f.grant));expect(active.record.providerId).toBe(f.provider.id)
    expect((await authorization.resolve(encodeRunGrantCapability(f.grant),f.provider.id,'model-a',()=>{})).context.jobId).toBe(f.job.id)
    expect((await modelCall(f)).status).toBe(200)
  })
})

async function runtimeTools(f:Fixture) {
  const tools=new PostgresToolAuthorizationService(database)
  const payload:RunGrantV1={...f.payload,harness:'tools-only',secrets:[],network:f.payload.mcps?.length?f.payload.network:{mode:'offline',allowedDomains:[]},
    approvalPolicy:f.payload.mcps?.length?f.payload.approvalPolicy:undefined,...(f.room?{teamWorkspace:{access:f.payload.workspace.access,mountPath:'/team' as const}}:{}),
    toolExecution:{scope:{organizationId:f.actorScope.organizationId,userId:alice.publicId,agentId:f.agent.id,sessionId:f.context.systemSessionId,
      runId:f.job.id,nodeId:'cloud-sandbox',nodeEpoch:randomBytes(32).toString('hex'),consentId:f.room?f.job.id:'fixture-consent',workspaceRef:f.context.workspaceId},
      projectMemory:false,...(f.room?{room:{roomId:f.room.id,jobId:f.job.id}}:{})}}
  return {tools,grant:await tools.issue(f.actorScope,f.claim.lease,payload)}
}
async function approvalMcpFixture() {
  const repo=new PostgresCatalogStore(database,aliceScope)
  return fixture(false,false,{config:{permissionMode:'bypass'},mcps:async(agentId,workspaceId)=>{
    const publication=await repo.publish({id:'approval-docs',kind:'mcp',version:'1',name:'Docs',metadata:{url:'https://docs.example.com/mcp'}})
    await repo.install(workspaceId,publication.item.id)
    return executionMcpGrants((await repo.resolvePrivate(agentId,workspaceId)).valid)
  }})
}
function runtimeInput(f:Fixture,signal=new AbortController().signal) {return {...f.claim,signal,deadlineAt:Date.parse(f.payload.expiresAt)}}
function runtimeFixtureDriver(onSubmit?:(input:PostgresHubDriverInput,config:RuntimeSessionRequest,request:RuntimeSubmitRequest)=>Promise<void>) {
  let prepared:PostgresHubDriverInput,config:RuntimeSessionRequest,request:RuntimeSubmitRequest
  const dispose=vi.fn(async()=>{}),submit=vi.fn()
  const factory=(input:PostgresHubDriverInput):RuntimeDriver&{dispose():Promise<void>}=> {
    prepared=input
    return {descriptor:{id:'fixture',kind:input.harness,displayName:'fixture'},features:{},canUse:()=>({usable:true}),
      createSession:async value=>{config=value;return {type:input.harness,id:input.sessionId}},dispose,
      submit:(_ref,value)=> {
        submit();request=value
        const result=(async()=>{await onSubmit?.(input,config,value);return {outputText:'SQL fixture output'}})()
        return {runId:'native-fixture',result,cancel:async()=>{},events:(async function*(){await result;yield {type:'text_delta' as const,runId:'native-fixture',source:input.harness,delta:'SQL fixture output'};yield {type:'run.completed' as const,runId:'native-fixture',source:input.harness}})()}
      }}
  }
  return {factory,dispose,submit,get prepared(){return prepared!},get config(){return config!},get request(){return request!}}
}
const collectRuntime=async(handle:ReturnType<import('../services/agentExecutionService.js').PreparedAgentExecution['submit']>)=> {
  const [result,events]=await Promise.all([handle.result,(async()=>{const events=[];for await(const event of handle.events) events.push(event);return events})()])
  return {result,events}
}
function runtimeOptions(f:Fixture,tools:PostgresToolAuthorizationService,driverFactory?:ReturnType<typeof runtimeFixtureDriver>['factory']) {
  const execute=vi.fn(async(call:import('@synbeat/types').RemoteToolCall)=>({version:1 as const,id:call.id,
    digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed' as const,output:'authorized file'}))
  const release=vi.fn(async()=>{}),close=vi.fn(async()=>{}),openTools=vi.fn(async()=>({execute,release,close}))
  return {execute,release,close,openTools,options:{database,scope:f.actorScope,models,authorization,toolAuthorization:tools,openTools,driverFactory}}
}

describe('PostgreSQL Hub runtime preparation and SDK broker',()=> {
  it.each([false,true])('publishes large tool events and only the final answer (room=%s)',async group=>{
    const f=await fixture(group,false),{tools}=await runtimeTools(f)
    const repository=jobs()
    vi.spyOn(repository,'claim').mockResolvedValueOnce(f.claim)
    const base=runtimeFixtureDriver(),large='中文 log\n'.repeat(85000)
    const support=runtimeOptions(f,tools,input=>({...base.factory(input),submit:()=>({
      runId:'big',cancel:async()=>{},result:Promise.resolve({outputText:'Checking…Finished'}),
      events:(async function*(){
        const event={runId:'big',source:'fixture'}
        yield {...event,type:'text_delta' as const,delta:'Checking…'}
        for(let i=0;i<22;i++){
          const tool={...event,toolCallId:'call-'+i,toolName:i===0?'write':'bash'}
          yield {...tool,type:'tool_call' as const,arguments:i===0?JSON.stringify({path:'test',content:large}):'{}'}
          yield {...tool,type:'tool_result' as const,isError:false,content:i===0?'written':large+'END'}
        }
        yield {...event,type:'text_delta' as const,delta:'Finished'}
        yield {...event,type:'run.completed' as const,finalText:'Finished'}
      })()
    })}))
    const result=await new PostgresExecutionRunner(repository,{workerId:'big-tool',prepare:createPostgresHubPreparer(support.options)}).runNext()
    expect(result?.state).toBe('completed')
    if(group){
      const body=await database.withScope(f.actorScope,async c=>(await c.query('SELECT body FROM public.team_room_messages WHERE id=$1',[result!.published_room_message_id])).rows[0]?.body)
      expect(body).toBe('Finished')
    }else{
      const history=await database.withScope(f.actorScope,async c=>(await c.query('SELECT role,content FROM public.messages WHERE run_id=$1 ORDER BY sequence',[result!.published_run_id])).rows)
      expect(history.filter(row=>row.role==='assistant').map(row=>row.content)).toEqual(['Checking…','Finished'])
      expect(JSON.parse(history.find(row=>row.role==='toolCall')!.content).truncated).toBe(true)
      expect(history.some(row=>row.role==='toolResult'&&row.content.endsWith('END'))).toBe(true)
      expect(history.filter(row=>row.role==='toolResult')).toHaveLength(22)
    }
  },30000)
  it.each([['pi',false],['dsh',false],['opencode',false],['hermes',false],['pi',true],['dsh',true],['opencode',true],['hermes',true]] as const)('rebinds resident %s model and tool authority after durable publication (room=%s)',async(harness,group)=>{
    const pool=new PostgresRuntimeSessions({idleMs:600000,maxLifetimeMs:28800000,maxSessions:32})
    let endpoint='',token=''
    const driver=runtimeFixtureDriver(async(input,config)=>{
      await Promise.resolve()
      endpoint=String(config.agentConfig.harnessConfig.baseUrl);token=String(config.agentConfig.harnessConfig.apiKey)
      const response=await fetch(endpoint+'/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({model:'model-a',messages:[{role:'user',content:'test'}]})})
      expect(response.status).toBe(200);await response.text()
      await input.execute({sessionId:input.sessionId,runId:'native-fixture',toolCallId:'read',operation:{operation:'read',path:'x'}})
    }),factory=vi.fn(driver.factory)
    try{
      let f=await fixture(group,true,{harness})
      let previousSession:unknown,previousEndpoint=''
      for(let round=0;round<2;round++){
        const {tools}=await runtimeTools(f),support=runtimeOptions(f,tools,factory)
        const timings:PostgresTransactionTiming[]=[]
        const prepared=await withPostgresDiagnostics({jobId:f.job.id,attempt:f.claim.lease.attempt},event=>timings.push(event),
          ()=>createPostgresHubPreparer({...support.options,runtimeSessions:pool})(runtimeInput(f)))
        if(round)expect(prepared.session).toEqual(previousSession)
        const outcome=await collectRuntime(prepared.submit({query:f.claim.prompt}))
        expect(timings).toContainEqual(expect.objectContaining({operation:'tool',jobId:f.job.id,attempt:f.claim.lease.attempt}))
        expect(outcome.result.error).toBeUndefined();expect(support.execute).toHaveBeenCalledTimes(1)
        expect((await fetch(endpoint+'/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer '+token},body:'{}'})).status).toBe(403)
        if(round)expect(endpoint).toBe(previousEndpoint)
        const published=await jobs().publish(f.claim.lease,{state:'completed',messages:[{role:'assistant',content:outcome.result.outputText!}],...(group?{roomText:outcome.result.outputText!}:{})})
        await prepared.finalize!(true,published.published_room_message_id??published.published_run_id)
        previousSession=prepared.session;previousEndpoint=endpoint
        if(!round)f=await nextEnvironment(f,{reuseSession:true})
      }
      expect(factory).toHaveBeenCalledTimes(1);expect(driver.dispose).not.toHaveBeenCalled()
      expect((await owner.query('SELECT count(DISTINCT job_id)::integer AS n FROM public.model_usage')).rows[0].n).toBe(2)
    }finally{await pool.close()}
    expect(driver.dispose).toHaveBeenCalledTimes(1)
  })
  it.each(['pi','dsh',...(process.env.SYNBEAT_HERMES_PYTHON?['hermes']:[])])('keeps the real %s native session for two freshly authorized turns',async harness=>{
    const pool=new PostgresRuntimeSessions({idleMs:600000,maxLifetimeMs:28800000,maxSessions:32})
    behavior='sdk-stream'
    try{
      let f=await fixture(false,true,{harness}),previousSession:unknown
      for(let round=0;round<2;round++){
        // This direct-preparer test has no runner heartbeat. Keep its fixture
        // lease valid through a slow Windows ACP cold start.
        expect((await jobs().heartbeat(f.claim.lease,180000)).continueExecution).toBe(true)
        const {tools}=await runtimeTools(f),support=runtimeOptions(f,tools)
        const prepared=await createPostgresHubPreparer({...support.options,runtimeSessions:pool})(runtimeInput(f))
        if(round)expect(prepared.session).toEqual(previousSession)
        const outcome=await collectRuntime(prepared.submit({query:f.claim.prompt}))
        expect(outcome.result.error).toBeUndefined();expect(outcome.result.outputText).toContain('SQL runtime answer')
        const published=await jobs().publish(f.claim.lease,{state:'completed',messages:[{role:'assistant',content:outcome.result.outputText!}]})
        await prepared.finalize!(true,published.published_run_id);previousSession=prepared.session
        if(!round)f=await nextEnvironment(f,{reuseSession:true})
      }
      expect((await owner.query('SELECT count(DISTINCT job_id)::integer AS n FROM public.model_usage')).rows[0].n).toBe(2)
    }finally{await pool.close()}
  },180000)
  it('checks both capabilities within one transaction using a single-connection pool',async()=>{
    const f=await fixture(),tools=await runtimeTools(f),pool=createPostgresPool(runtimeUrl,{max:1})
    try{
      const isolated=await PostgresDatabase.connect(pool),events:PostgresTransactionTiming[]=[]
      await withPostgresDiagnostics({jobId:f.job.id,attempt:f.claim.lease.attempt},event=>events.push(event),()=>isolated.transaction(aliceScope,async scoped=>{
        expect((await new PostgresExecutionAuthorizationService(scoped,models).checkActive(encodeRunGrantCapability(f.grant))).context.jobId).toBe(f.job.id)
        await new PostgresToolAuthorizationService(scoped).checkActive(encodeRunGrantCapability(tools.grant))
      }))
      expect(events).toHaveLength(1);expect(events[0].outcome).toBe('committed')
    }finally{await pool.end()}
  })
  it('refuses missing or stale grants and another user lease before a driver opens',async()=> {
    const f=await fixture(false,false),store=new PostgresRuntimePreparationStore(database,aliceScope)
    await expect(store.load(f.claim.lease)).rejects.toMatchObject({statusCode:409})
    await runtimeTools(f)
    await expect(new PostgresRuntimePreparationStore(database,bobScope).load(f.claim.lease)).rejects.toThrow()
    await expect(store.load({...f.claim.lease,token:'0'.repeat(64)})).rejects.toThrow()
    const a=await conversations().agent(f.agent.id);await conversations().updateAgent(a.id,a.version,{name:'Updated'})
    await expect(store.load(f.claim.lease)).rejects.toMatchObject({statusCode:409})
  })
  it('rebuilds complete private turns including tool calls and never reads another session',async()=> {
    const f=await fixture();await jobs().publish(f.claim.lease,{state:'completed',messages:[
      {role:'toolCall',content:'{"path":"x"}',toolName:'read',toolCallId:'call1'},
      {role:'toolResult',content:'file content',toolName:'read',toolCallId:'call1'},{role:'assistant',content:'prior answer'}]})
    const next=await nextEnvironment(f,{reuseSession:true});await runtimeTools(next)
    const loaded=await new PostgresRuntimePreparationStore(database,aliceScope).load(next.claim.lease)
    expect(loaded.history.flatMap(m=>m.content).map(b=>b.type)).toEqual(['text','tool_call','tool_result','text'])
    expect(JSON.stringify(loaded.history)).toContain('prior answer')
    const another=await fixture(false,false);await runtimeTools(another)
    expect((await new PostgresRuntimePreparationStore(database,aliceScope).load(another.claim.lease)).history).toEqual([])
  })
  it('loads room history under current membership and retains the private owner configuration internally',async()=> {
    const f=await fixture(true,false);await runtimeTools(f)
    await rooms().postMessage(f.room!.id,{requestId:'prior',text:'room history'})
    const loaded=await new PostgresRuntimePreparationStore(database,aliceScope).load(f.claim.lease)
    expect(JSON.stringify(loaded.history)).toContain('room history');expect(loaded.context.agent.harnessConfig.systemPrompt).toBe('private-prompt')
    await rooms(bobScope).removeAgent(f.room!.id,f.agent.id,1)
    await expect(new PostgresRuntimePreparationStore(database,aliceScope).load(f.claim.lease)).rejects.toThrow()
  })
  it('exposes only a local token and requires a running SQL attempt for every SDK request',async()=> {
    const f=await fixture(false,false),abort=new AbortController(),proxy=await openPostgresLoopModelProxy({authorization,grant:f.grant,providerId:f.provider.id,signal:abort.signal})
    const call=(token=proxy.apiKey,path='/v1/chat/completions',model='model-a')=>fetch(proxy.baseUrl+path,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({model,messages:[]})})
    try {
      expect(proxy.apiKey).not.toBe(secret);expect(proxy.apiKey).not.toBe(encodeRunGrantCapability(f.grant))
      expect((await call('wrong')).status).toBe(403);expect((await call()).status).toBe(403);expect(received).toHaveLength(0)
      await jobs().start(f.claim.lease)
      expect((await call(proxy.apiKey,'/admin')).status).toBe(404)
      expect((await call(proxy.apiKey,'/v1/chat/completions','unbound')).status).toBe(403)
      const response=await call();expect(response.status).toBe(200);await response.arrayBuffer()
      expect(received).toHaveLength(1);expect(received[0].authorization).toBe('Bearer '+secret)
      await jobs().cancel(f.job.id);expect((await call()).status).toBe(403);expect(received).toHaveLength(1)
    } finally {abort.abort();await proxy.close()}
    await expect(call()).rejects.toThrow()
  })
  it('prepares while leased without starting models or tools and submits once from persisted input',async()=> {
    expect(()=>getDatabase()).toThrow()
    const f=await fixture(false,false),{tools}=await runtimeTools(f),driver=runtimeFixtureDriver(),support=runtimeOptions(f,tools,driver.factory)
    const prepared=await createPostgresHubPreparer(support.options)(runtimeInput(f))
    try {
      expect(driver.submit).not.toHaveBeenCalled();expect(support.openTools).not.toHaveBeenCalled();expect(received).toHaveLength(0)
      expect(JSON.stringify(driver.config)).not.toContain(secret)
      await jobs().start(f.claim.lease)
      const handle=prepared.submit({query:'injected query',systemPrompt:'injected prompt'}),outcome=await collectRuntime(handle)
      expect(outcome.result.error).toBeUndefined();expect(outcome.events.every(e=>e.runId===handle.runId)).toBe(true)
      expect(driver.request.query).toBe(f.claim.prompt);expect(driver.request.systemPrompt).toContain('private-prompt');expect(driver.request.systemPrompt).toContain('Current Agent memory (version 0')
      expect(()=>prepared.submit({query:'replay'})).toThrow();expect(driver.submit).toHaveBeenCalledTimes(1)
      expect(driver.dispose).toHaveBeenCalledTimes(1)
    } finally {await prepared.dispose?.()}
  })
  it('denies submission before start without opening the native runtime turn',async()=> {
    const f=await fixture(false,false),{tools}=await runtimeTools(f),driver=runtimeFixtureDriver(),support=runtimeOptions(f,tools,driver.factory)
    const prepared=await createPostgresHubPreparer(support.options)(runtimeInput(f))
    const outcome=await collectRuntime(prepared.submit({query:f.claim.prompt}))
    expect(outcome.result.error).toBeTruthy();expect(driver.submit).not.toHaveBeenCalled();expect(support.openTools).not.toHaveBeenCalled()
  })
  it.each([false,true])('waits for a late ACP session and closes it when preparation is cancelled (resident=%s)',async resident=> {
    const f=await fixture(false,false),{tools}=await runtimeTools(f),support=runtimeOptions(f,tools),abort=new AbortController()
    const pool=new PostgresRuntimeSessions({idleMs:600000,maxLifetimeMs:28800000,maxSessions:32})
    let entered!:()=>void,release!:(value:{type:string;id:string})=>void
    const opening=new Promise<{type:string;id:string}>(resolve=>{release=resolve}),started=new Promise<void>(resolve=>{entered=resolve})
    const closeSession=vi.fn(async()=>{}),submit=vi.fn(()=>{throw new Error('should not submit')})
    const pending=createPostgresHubPreparer({...support.options,runtimeSessions:resident?pool:undefined,driverFactory:()=>({descriptor:{id:'late',kind:'pi',displayName:'late'},features:{},
      canUse:()=>({usable:true}),createSession:()=>{entered();return opening},submit,closeSession})})(runtimeInput(f,abort.signal))
    const settled=pending.catch(error=>error)
    await started;abort.abort();expect(closeSession).not.toHaveBeenCalled()
    release({type:'pi',id:'late-session'});expect(await settled).toBeInstanceOf(Error)
    expect(closeSession).toHaveBeenCalledExactlyOnceWith({type:'pi',id:'late-session'});expect(submit).not.toHaveBeenCalled()
    await pool.close()
  })
  it('closing a local SDK proxy interrupts its upstream stream without replaying the request',async()=> {
    const f=await fixture(),abort=new AbortController(),proxy=await openPostgresLoopModelProxy({authorization,grant:f.grant,providerId:f.provider.id,signal:abort.signal})
    behavior='stream'
    try {
      const response=await fetch(proxy.baseUrl+'/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+proxy.apiKey,'Content-Type':'application/json'},body:JSON.stringify({model:'model-a',stream:true,messages:[]})})
      const reader=response.body!.getReader();await reader.read();await proxy.close();await until(()=>streamClosed)
      try {await reader.read()} catch { /* Socket was intentionally closed. */ } finally {await reader.cancel().catch(()=>undefined)}
      expect(received).toHaveLength(1)
      await until(async()=>!(await owner.query("SELECT 1 FROM public.model_usage WHERE status='active'")).rowCount)
    } finally {abort.abort();await proxy.close()}
  })
  it('dispatches through the SQL tool ledger and retains an idle environment after completion',async()=> {
    const f=await fixture(false,false),{tools}=await runtimeTools(f),driver=runtimeFixtureDriver(async input=> {
      expect(await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'read1',operation:{operation:'read',path:'x'}})).toEqual({output:'authorized file'})
    }),support=runtimeOptions(f,tools,driver.factory)
    const prepared=await createPostgresHubPreparer(support.options)(runtimeInput(f));await jobs().start(f.claim.lease)
    expect((await collectRuntime(prepared.submit({query:f.claim.prompt}))).result.error).toBeUndefined()
    expect(support.execute).toHaveBeenCalledTimes(1);expect(support.release).toHaveBeenCalledTimes(1)
    expect((await owner.query('SELECT state,result FROM public.execution_tool_calls')).rows).toMatchObject([{state:'done',result:{status:'completed'}}])
  })
  it('allows workspace writes in request mode without creating an approval',async()=> {
    const f=await fixture(false,false),{tools}=await runtimeTools(f),driver=runtimeFixtureDriver(async input=> {
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'write1',operation:{operation:'write',path:'x',content:'new'}})
    }),support=runtimeOptions(f,tools,driver.factory),approvals=new PostgresApprovalStore(database,aliceScope)
    const prepared=await createPostgresHubPreparer(support.options)(runtimeInput(f));await jobs().start(f.claim.lease)
    expect((await collectRuntime(prepared.submit({query:f.claim.prompt}))).result.error).toBeUndefined()
    expect(support.execute).toHaveBeenCalledTimes(1)
    expect(await approvals.pendingForAttempt(f.claim.lease)).toEqual([])
    expect((await owner.query('SELECT * FROM public.execution_approvals')).rows).toEqual([])
  })
  it('cancels pending approval and closes the driver without dispatch after runner abort',async()=> {
    const f=await approvalMcpFixture(),{tools}=await runtimeTools(f),abort=new AbortController(),driver=runtimeFixtureDriver(async input=> {
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'mcp1',operation:{operation:'mcp',action:'call',serverId:'approval-docs',tool:'search',argumentsJson:JSON.stringify({query:'example'})}})
    }),support=runtimeOptions(f,tools,driver.factory),approvals=new PostgresApprovalStore(database,aliceScope)
    const prepared=await createPostgresHubPreparer(support.options)(runtimeInput(f,abort.signal));await jobs().start(f.claim.lease)
    const pending=collectRuntime(prepared.submit({query:f.claim.prompt}));await until(async()=>Boolean((await approvals.pendingForAttempt(f.claim.lease)).length))
    abort.abort();expect((await pending).result.error).toBe('cancelled');expect(support.openTools).not.toHaveBeenCalled();expect(driver.dispose).toHaveBeenCalledTimes(1)
    expect((await owner.query('SELECT status FROM public.execution_approvals')).rows).toMatchObject([{status:'cancelled'}])
  })
  it('requires MCP approval despite unsigned Agent bypass settings',async()=> {
    const f=await approvalMcpFixture(),{tools}=await runtimeTools(f),driver=runtimeFixtureDriver(async input=> {
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'mcp1',operation:{operation:'mcp',action:'call',serverId:'approval-docs',tool:'search',argumentsJson:JSON.stringify({query:'example'})}})
    }),support=runtimeOptions(f,tools,driver.factory),approvals=new PostgresApprovalStore(database,aliceScope)
    const prepared=await createPostgresHubPreparer(support.options)(runtimeInput(f));await jobs().start(f.claim.lease)
    const pending=collectRuntime(prepared.submit({query:f.claim.prompt}))
    await until(async()=>Boolean((await approvals.pendingForAttempt(f.claim.lease)).length))
    expect(support.openTools).not.toHaveBeenCalled()
    await approvals.decide((await approvals.pendingForAttempt(f.claim.lease))[0].id,'approved')
    expect((await pending).result.error).toBeUndefined();expect(support.execute).toHaveBeenCalledTimes(1)
  })
  it.each(['pi','dsh'])('runs the real %s driver through SQL authorization, the local SDK broker and result publication',async harness=> {
    const f=await fixture(false,false,{harness}),{tools}=await runtimeTools(f),support=runtimeOptions(f,tools)
    behavior='sdk-stream'
    const repository=jobs();vi.spyOn(repository,'claim').mockResolvedValueOnce(f.claim)
    const progress:{phase:string;elapsedMs:number}[]=[]
    const runner=new PostgresExecutionRunner(repository,{workerId:'sdk-runtime',timeoutMs:120000,stopGraceMs:10000,prepare:createPostgresHubPreparer({...support.options,onProgress:event=>progress.push(event)})})
    const result=await runner.runNext()
    console.info('[postgres-sdk-timing]',harness,progress.map(({phase,elapsedMs})=>({phase,elapsedMs})))
    expect({state:result?.state,progress,requests:received.map(r=>({path:r.path,model:r.body.model}))}).toMatchObject({state:'completed'})
    expect((await conversations().history(f.agent.id,f.session!.id)).items.some(m=>m.content.includes('SQL runtime answer'))).toBe(true)
    expect(received.length).toBeGreaterThan(0);expect(received.every(r=>r.authorization==='Bearer '+secret)).toBe(true)
    expect((await owner.query('SELECT status FROM public.model_usage')).rows.every(r=>r.status==='completed')).toBe(true)
    expect(support.openTools).not.toHaveBeenCalled();expect(()=>getDatabase()).toThrow()
  },150000)
})

const settings=(scope=aliceScope)=>new PostgresExecutionSettingsStore(database,scope,models)
async function settingsFixture(scope=aliceScope,harness='pi') {
  const f=await fixture(false,false,{scope,harness});await jobs(scope).cancel(f.job.id)
  return {...f,path:`/agents/${f.agent.id}/sessions/${f.session!.id}/execution`}
}
async function selectedJob(f:Awaited<ReturnType<typeof settingsFixture>>) {
  const job=await jobs(f.actorScope).enqueue({requestId:randomBytes(12).toString('hex'),target:{sessionId:f.session!.id},prompt:'configured private task'})
  const claim=(await jobs(f.actorScope).claim('configured-worker',60000))!,context=await grants(f.actorScope).inspect(claim.lease)
  expect(claim.job.id).toBe(job.id)
  return {...f,job,claim,context}
}
async function uncertainWrite(f:Fixture) {
  const {tools,grant}=await runtimeTools(f),active=await tools.checkActive(encodeRunGrantCapability(grant))
  const ref={jobId:f.job.id,attempt:f.claim.lease.attempt,toolGrantDigest:grant.payloadDigest}
  const reservation=await active.store.reserve(ref,{version:1,id:'uncertain-write',scope:grant.payload.toolExecution!.scope,deadlineAt:Date.parse(grant.payload.expiresAt),
    operation:{operation:'write',path:'x',content:'may have been written'}})
  if(reservation.kind!=='reserved') throw new Error('Expected reserved write')
  await active.store.dispatch(ref,reservation.receipt)
  await active.store.interrupt(reservation.receipt)
  await jobs().publish(f.claim.lease,{state:'failed',messages:[]})
  return {grant,tools}
}

describe('PostgreSQL device execution selection',()=>{
  async function deviceFixture(){
    const f=await settingsFixture(),devices=new PostgresDeviceStore(database,aliceScope),deviceId='desktop-'+randomUUID()
    const node=await devices.register(deviceId,'Selected desktop',desktopNodeCapabilities(['pi'],'win32',true,true,true,true))
    const grant=await devices.authorize(node,{agentId:f.agent.id,workspaceRef:'project',workspaceName:'Local project',readOnly:true,projectMemory:true,fileAccess:true,enabled:true,version:0})
    const body={version:0,grant_id:grant.id,grant_version:grant.version,expected_grant_id:grant.grant_id,mode:'cloud_loop'}
    return {...f,devices,deviceId,node,grant,body}
  }
  it('keeps read-only device grants read-only when switching permissions',async()=>{
    const f=await deviceFixture(),selected=await (await request(f.path+'/device-workspace',f.body)).json()
    for(const mode of ['auto','full'])expect((await request(f.path+'/permission-mode',{version:1,expected_consent_id:selected.binding.consent_id,permission_mode:mode})).status).toBe(422)
  })
  it('persists versioned device selection, reports readiness honestly, and never admits it as cloud work',async()=>{
    const f=await deviceFixture(),response=await request(f.path+'/device-workspace',f.body)
    expect(response.status).toBe(200);const selected=await response.json()
    expect(selected).toMatchObject({available:false,device_execution_available:false,settings_version:1,
      binding:{execution_target:'device',workspace_grant_id:f.grant.id,node_id:f.node.nodeId,online:true,cloud_tools_online:false,read_only:true,project_memory:true},
      settings:{device_grant_id:f.grant.id,device_grant_version:1,device_node_epoch:f.node.epoch}})
    expect((await settings().get(f.agent.id,f.session!.id)).settings?.device_grant_id).toBe(f.grant.id)
    await expect(jobs().enqueue({requestId:randomUUID(),target:{sessionId:f.session!.id},prompt:'must not run in cloud'})).rejects.toMatchObject({statusCode:404})
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.execution_jobs(id,organization_id,user_id,membership_version,request_id,payload_hash,
      session_id,room_id,agent_id,agent_owner_user_id,workspace_id,authorization_snapshot,concurrency_key,prompt,max_attempts)
      SELECT $2,organization_id,user_id,membership_version,$3,payload_hash,session_id,room_id,agent_id,agent_owner_user_id,workspace_id,authorization_snapshot,concurrency_key,prompt,max_attempts
      FROM public.execution_jobs WHERE id=$1`,[f.job.id,randomUUID(),randomUUID()]))).rejects.toMatchObject({code:'23514'})
    await settings().update(f.agent.id,f.session!.id,1,{enabled:true,device:null})
    expect((await jobs().enqueue({requestId:randomUUID(),target:{sessionId:f.session!.id},prompt:'explicit cloud choice'})).state).toBe('queued')
  })
  it('rejects stale versions, foreign grants and client supplied permission changes',async()=>{
    const f=await deviceFixture(),foreign=await settingsFixture(bobScope)
    expect((await request(f.path+'/device-workspace',{...f.body,grant_version:2})).status).toBe(409)
    expect((await request(f.path+'/device-workspace',{...f.body,expected_grant_id:randomUUID()})).status).toBe(409)
    expect((await request(f.path+'/device-workspace',{...f.body,read_only:false})).status).toBe(422)
    expect((await request(f.path+'/device-workspace',f.body,'POST',bobToken)).status).toBe(404)
    await expect(settings(bobScope).update(foreign.agent.id,foreign.session!.id,0,{enabled:true,device:{grantId:f.grant.id,version:1,token:f.grant.grant_id,mode:'cloud_loop'}})).rejects.toMatchObject({statusCode:404})
    const concurrent=await Promise.all([request(f.path+'/device-workspace',f.body),request(f.path+'/device-workspace',f.body)])
    expect(concurrent.map(r=>r.status).sort()).toEqual([200,409])
  })
  it('retains an invalid selection after revocation and device reconnect until explicit reselection',async()=>{
    const f=await deviceFixture();expect((await request(f.path+'/device-workspace',f.body)).status).toBe(200)
    await f.devices.revokeWorkspace(f.agent.id,f.grant.id,f.grant.version,f.grant.grant_id)
    const revoked=await (await request(f.path)).json()
    expect(revoked).toMatchObject({binding:{execution_target:'device',online:false},device_workspaces:[{usable:false}]})
    expect((await request(f.path+'/device-workspace',{...f.body,version:1})).status).toBe(409)
    const reconnected=await f.devices.register(f.deviceId,'Reconnected',desktopNodeCapabilities(['pi'],'win32',true,true,true,true))
    const previous=(await f.devices.grants(f.agent.id)).items[0]
    const renewed=await f.devices.authorize(reconnected,{agentId:f.agent.id,workspaceRef:'project',workspaceName:'Local project',readOnly:false,projectMemory:false,fileAccess:true,enabled:true,version:previous.version,grantId:previous.grant_id})
    expect((await (await request(f.path)).json()).binding.online).toBe(false)
    const updated=await request(f.path+'/device-workspace',{...f.body,version:1,grant_version:renewed.version,expected_grant_id:renewed.grant_id})
    expect(updated.status).toBe(200);expect((await updated.json()).binding).toMatchObject({online:true,read_only:false,project_memory:false})
  })
  it('blocks source changes during managed work or an explicitly selected native runtime',async()=>{
    const f=await deviceFixture(),job=await jobs().enqueue({requestId:randomUUID(),target:{sessionId:f.session!.id},prompt:'busy'})
    expect((await request(f.path+'/device-workspace',f.body)).status).toBe(409)
    await jobs().cancel(job.id)
    const native=new PostgresNativeRuntimeStore(database,aliceScope),connection=await native.register(f.deviceId,'codex')
    await native.bind(f.agent.id,connection.id,0)
    expect((await request(f.path+'/device-workspace',f.body)).status).toBe(409)
  })
  it('permits explicit disable after authority is revoked without silently clearing the selected device',async()=>{
    const f=await deviceFixture();await request(f.path+'/device-workspace',f.body)
    await f.devices.revoke(f.node.nodeId,f.node.epoch)
    const response=await request(f.path+'/sandbox',{version:1,enabled:false})
    expect(response.status).toBe(200);const disabled=await response.json()
    expect(disabled.settings).toMatchObject({enabled:false,device_grant_id:f.grant.id,version:2})
    expect(disabled.binding).toBeUndefined();expect(disabled.available).toBe(false)
  })
})

describe('PostgreSQL shared queue device dispatch',()=>{
  it('routes cloud_loop model execution to the Hub and tools to the exact authenticated device',async()=>{
    const f=await settingsFixture(),devices=new PostgresDeviceStore(database,aliceScope)
    const caps=desktopNodeCapabilities(['pi'],'win32',true,true,true,true)
    const node=await devices.register('desktop-'+randomUUID(),'Cloud tool host',caps)
    const other=await devices.register('desktop-'+randomUUID(),'Other computer',caps)
    const grant=await devices.authorize(node,{agentId:f.agent.id,workspaceRef:'device-project',workspaceName:'On device',readOnly:true,
      projectMemory:false,fileAccess:false,enabled:true,version:0})
    const selected=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,device:{grantId:grant.id,version:1,token:grant.grant_id,mode:'cloud_loop'}})
    const nodeRequest=(credential:typeof node,path:string,body:unknown,token=aliceToken)=>fetch(origin+'/api/hub/runtime/nodes/'+credential.nodeId+path,{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','x-synbeat-node-epoch':credential.epoch,'x-synbeat-node-token':credential.token},
      body:JSON.stringify(body)})
    const poll={version:1,active:[],busyAgents:[],stopped:[]}
    const taskBody={request_id:randomUUID(),message:'Read the computer file',expected_consent_id:selected.consent_id}
    taskAdmissionAvailable=true
    expect((await request(f.path+'/tasks',taskBody)).status).toBe(503)
    expect((await nodeRequest(node,'/cloud-tools/poll',poll)).status).toBe(200)
    const opened=await request(f.path+'/tasks',taskBody)
    expect(opened.status).toBe(200)
    const task=await opened.json()
    expect(task).toMatchObject({execution_mode:'cloud_loop',execution_target:'device',state:'queued'})
    expect(await jobs().claimDevice(node)).toBeNull()
    const driver=runtimeFixtureDriver(async(input,_config,request)=>{
      expect(request.systemPrompt).toContain('user-approved desktop directory')
      const result=await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'desktop-read',operation:{operation:'read',path:'document.md'}})
      expect(result.output).toBe('computer file')
    })
    const {provider}=await publicWorker(driver.factory)
    expect((await (await nodeRequest(other,'/cloud-tools/poll',poll)).json()).items).toEqual([])
    let delivery:import('@synbeat/types').RemoteToolDelivery|undefined
    await eventually(async()=>{
      const response=await nodeRequest(node,'/cloud-tools/poll',poll)
      expect(response.status).toBe(200)
      delivery=(await response.json()).items[0]
      return Boolean(delivery?.call)
    },6000)
    const call=delivery!.call!
    expect(delivery!.run).toMatchObject({scope:{runId:task.id,workspaceRef:'device-project',nodeId:node.nodeId},readOnly:true})
    expect(call.operation).toMatchObject({operation:'read',path:'document.md'})
    const result={version:1,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed',output:'computer file'}
    const resultPath='/tool-calls/'+call.id+'/result'
    expect((await nodeRequest(other,resultPath,result)).status).toBe(409)
    expect((await nodeRequest(node,resultPath,result,bobToken)).status).toBe(403)
    const receipt=await nodeRequest(node,resultPath,result);expect(receipt.status).toBe(200)
    expect(await (await nodeRequest(node,resultPath,result)).json()).toEqual(await receipt.json())
    expect((await nodeRequest(node,resultPath,{...result,output:'altered'})).status).toBe(409)
    await eventually(async()=>((await privateTasks().get(f.agent.id,f.session!.id,task.id)).task.state)==='completed',7000)
    expect(provider.launches).toHaveLength(0)
  })
  it('retires device_loop: public selection only accepts cloud_loop and legacy rows are refused with an actionable reason',async()=>{
    const f=await settingsFixture(),devices=new PostgresDeviceStore(database,aliceScope)
    const node=await devices.register('desktop-'+randomUUID(),'Desktop',desktopNodeCapabilities(['pi'],'win32',true,true,true,true))
    const grant=await devices.authorize(node,{agentId:f.agent.id,workspaceRef:'project',workspaceName:'Local project',readOnly:true,projectMemory:false,fileAccess:false,enabled:true,version:0})
    const body={version:0,grant_id:grant.id,grant_version:grant.version,expected_grant_id:grant.grant_id,mode:'device_loop'}
    expect((await request(f.path+'/device-workspace',body)).status).toBe(422)
    const selected=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,device:{grantId:grant.id,version:grant.version,token:grant.grant_id,mode:'cloud_loop'}})
    // Admission is ready, so the advertised modes reflect the retirement and not a closed queue.
    taskAdmissionAvailable=true
    const view=await (await request(f.path)).json()
    expect(view).toMatchObject({device_execution_modes:['cloud_loop'],binding:{execution_target:'device',execution_mode:'cloud_loop',workspace_grant_id:grant.id}})
    // A legacy row still pinned to the retired mode is refused rather than dispatched.
    await database.withScope(aliceScope,c=>c.query("UPDATE public.session_execution_settings SET device_mode='device_loop' WHERE session_id=$1",[f.session!.id]))
    const submitted=await request(f.path+'/tasks',{request_id:randomUUID(),message:'legacy run',expected_consent_id:selected.consent_id})
    expect(submitted.status).toBe(409)
    expect((await submitted.json()).detail).toContain('已停用')
    expect(await jobs().claimDevice(node)).toBeNull()
    await database.withScope(aliceScope,c=>c.query("UPDATE public.session_execution_settings SET device_mode='cloud_loop' WHERE session_id=$1",[f.session!.id]))
  })
})

describe('PostgreSQL private execution settings',()=> {
  it('rejects unregistered official session models at save time and exposes only registered choices',async()=> {
    const provider=await officialFixture(),f=await settingsFixture()
    const listed=await (await request('/llm/providers/'+provider.id)).json()
    expect(listed).toMatchObject({official_pool:true,official_models:['model-a'],official_default_model:'model-a'})
    expect((await request(f.path+'/config',{version:0,provider_id:provider.id,model:'model-b'})).status).toBe(422)
    expect((await settings().get(f.agent.id,f.session!.id)).settings).toBeNull()
    expect((await request(f.path+'/config',{version:0,provider_id:provider.id,model:'model-a'})).status).toBe(200)
  })
  it('enables available networking through the two-mode private settings without a separate checkbox',async()=>{
    cloudNetworkAvailable=true
    try{
      const f=await settingsFixture()
      const response=await request(f.path+'/sandbox',{version:0,enabled:true,read_only:false,permission_mode:'request'})
      expect(response.status).toBe(200)
      const selected=await response.json()
      expect(selected).toMatchObject({permission_modes:['request','full'],permission_mode:'request',settings:{network_enabled:true}})
      const changed=await request(f.path+'/permission-mode',{version:1,expected_consent_id:selected.binding.consent_id,permission_mode:'full'})
      expect(changed.status).toBe(200)
      expect(await changed.json()).toMatchObject({permission_mode:'full',settings:{network_enabled:true}})
    }finally{cloudNetworkAvailable=false}
  })
  it('stores selected resources and scoped consent through HTTP without accepting paths or credentials',async()=> {
    const f=await settingsFixture(),initial=await request(f.path)
    expect((await request(f.path+'/sandbox',{version:0,enabled:true,read_only:false,permission_mode:'auto'})).status).toBe(422)
    expect(initial.status).toBe(200)
    expect(await initial.json()).toMatchObject({settings:null,settings_version:0,task:null,available:false,cloud_config:{provider_id:f.provider.id,model:'model-a'}})
    for(const extra of [{organization_id:'org-b'},{user_id:bob.id},{workspaceSource:'C:/private'},{api_key:'x'},{node_id:'arbitrary'}]) {
      expect((await request(f.path+'/sandbox',{version:0,enabled:true,...extra})).status).toBe(422)
    }
    const response=await request(f.path+'/sandbox',{version:0,enabled:true,workspace_id:f.session!.workspaceId,read_only:false,project_memory:true,permission_mode:'request'})
    expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toBe('no-store')
    const selected=await response.json()
    expect(selected.settings).toMatchObject({version:1,enabled:true,read_only:false,project_memory:true,permission_mode:'request'})
    expect(selected).toMatchObject({settings_version:1,permission_mode:'request',permission_modes:['request','full'],task:null,device_workspaces:[],cloud_sandbox:{available:false,items:expect.arrayContaining([{id:f.session!.workspaceId,name:expect.any(String)}])}})
    expect(selected.binding).toMatchObject({consent_id:selected.settings.consent_id,workspace_ref:f.session!.workspaceId,workspace_name:expect.any(String),execution_target:'cloud_sandbox',online:false})
    expect(JSON.stringify(selected)).not.toContain(secret);expect(()=>getDatabase()).toThrow()
    expect((await request(f.path+'/permission-mode',{version:1,expected_consent_id:selected.binding.consent_id,permission_mode:'full'})).status).toBe(200)
    expect((await request(f.path+'/sandbox',{version:1,enabled:false})).status).toBe(409)
    const latest=await (await request(f.path)).json()
    expect(latest).toMatchObject({settings_version:2,permission_mode:'full'})
    expect(latest.binding.consent_id).toBe(selected.binding.consent_id)
  })
  it('rejects another owner, organization, agent/session pair and unowned workspace',async()=> {
    const f=await settingsFixture(),foreign=await settingsFixture(bobScope)
    expect((await request(f.path,undefined,'GET',bobToken)).status).toBe(404)
    await expect(settings(otherScope).get(f.agent.id,f.session!.id)).rejects.toMatchObject({statusCode:404})
    await expect(settings().update(f.agent.id,foreign.session!.id,0,{enabled:true})).rejects.toMatchObject({statusCode:404})
    await expect(settings().update(f.agent.id,f.session!.id,0,{enabled:true,workspaceId:foreign.session!.workspaceId})).rejects.toMatchObject({statusCode:404})
    expect((await settings().get(f.agent.id,f.session!.id)).settings).toBeNull()
  })
  it('serializes concurrent selections by version and binds permission changes to the current consent',async()=> {
    const f=await settingsFixture(),first=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false})
    const updates=await Promise.allSettled(['request','full'].map(permissionMode=>settings().update(f.agent.id,f.session!.id,1,{permissionMode:permissionMode as 'auto'|'full'},first.consent_id)))
    expect(updates.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    expect(updates.find(r=>r.status==='rejected')).toMatchObject({reason:{statusCode:409,message:expect.stringContaining('版本已变化')}})
    const current=(await settings().get(f.agent.id,f.session!.id)).settings!
    expect(current.version).toBe(2);expect(current.consent_id).not.toBe(first.consent_id)
    await expect(settings().update(f.agent.id,f.session!.id,2,{permissionMode:'full'},first.consent_id)).rejects.toMatchObject({statusCode:409})
  })
  it('resets approval scope when switching workspaces and does not carry full access into a read-only binding',async()=> {
    const f=await settingsFixture(),space=await conversations().createWorkspace('Second project')
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:'full'})
    const selected=await settings().update(f.agent.id,f.session!.id,1,{workspaceId:space.id})
    expect(selected.permission_mode).toBe('request');expect((await conversations().session(f.agent.id,f.session!.id)).workspaceId).toBe(space.id)
    expect((await jobs().get(f.job.id)).workspace_id).toBe(f.session!.workspaceId)
    const next=await selectedJob(f)
    expect(next.context.workspaceId).toBe(space.id)
    await jobs().cancel(next.job.id)
    expect((await settings().update(f.agent.id,f.session!.id,2,{readOnly:true})).permission_mode).toBe('request')
    await expect(settings().update(f.agent.id,f.session!.id,3,{permissionMode:'full'})).rejects.toMatchObject({statusCode:422})
  })
  it('keeps backend availability separate from consent and always allows revocation',async()=> {
    const f=await settingsFixture();cloudBackendAvailable=false
    expect((await request(f.path+'/sandbox',{version:0,enabled:true})).status).toBe(503)
    expect((await settings().get(f.agent.id,f.session!.id)).settings).toBeNull()
    cloudBackendAvailable=true
    expect((await request(f.path+'/sandbox',{version:0,enabled:true,read_only:false,network_enabled:true})).status).toBe(503)
    expect((await request(f.path+'/sandbox',{version:0,enabled:true})).status).toBe(200)
    cloudBackendAvailable=false
    expect((await request(f.path+'/sandbox',{version:1,enabled:false})).status).toBe(200)
  })
  it('supports a private per-session model without changing the Agent default or another session',async()=> {
    const f=await settingsFixture(),provider=await models.forScope(aliceScope).create({name:'Session model',baseUrl:upstreamOrigin+'/v1',models:['session-model'],apiKey:secret})
    const response=await request(f.path+'/sandbox',{version:0,enabled:true,cloud_config:{provider_id:provider.id,model:'session-model'}})
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({cloud_config_overridden:true,agent_model:{provider_id:f.provider.id,model:'model-a'}})
    const next=await selectedJob(f)
    expect(next.context.binding).toMatchObject({providerId:provider.id,model:'session-model',version:1})
    expect((await bindings().get(f.agent.id)).provider_id).toBe(f.provider.id)
    await jobs().cancel(next.job.id)
    const another=await conversations().createSession(f.agent.id)
    expect((await settings().get(f.agent.id,another.id)).model.provider_id).toBe(f.provider.id)
    expect((await request(f.path+'/config',{version:1,provider_id:null,model:null})).status).toBe(200)
    expect((await settings().get(f.agent.id,f.session!.id)).model.provider_id).toBe(f.provider.id)
    const binding=await bindings().get(f.agent.id)
    await bindings().bind(f.agent.id,binding.version,provider.id,'session-model')
    expect(await (await request(f.path)).json()).toMatchObject({cloud_config_overridden:false,
      cloud_config:{provider_id:provider.id,model:'session-model'},agent_model:{provider_id:provider.id,model:'session-model'}})
    const following=await selectedJob(f)
    expect(following.context.binding).toMatchObject({providerId:provider.id,model:'session-model'})
    const issued=await authorization.issue(aliceScope,following.claim.lease,{...f.payload,
      runId:following.job.id,attempt:following.claim.lease.attempt,workspaceId:following.context.workspaceId,
      permissionMode:'read-only',workspace:{access:'read',mountPath:'/workspace'},
      secrets:[{alias:'model-provider:'+provider.id,allowedHosts:['127.0.0.1']}]})
    await jobs().start(following.claim.lease)
    expect((await modelCall({...following,grant:issued},{providerId:provider.id,model:'session-model'})).status).toBe(200)
    expect(received.at(-1)?.body.model).toBe('session-model')
  })
  it('refuses an unauthorized model override and prevents session bindings from being adopted into a new official pool',async()=> {
    const f=await settingsFixture(),other=await models.forScope(bobScope).create({name:'Private other model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await expect(settings().update(f.agent.id,f.session!.id,0,{modelSelection:{providerId:other.id,model:'model-a'}})).rejects.toMatchObject({statusCode:404})
    const shared=await models.forScope(aliceScope).create({name:'Already selected shared model',shared:true,baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    const bobFixture=await settingsFixture(bobScope)
    await settings(bobScope).update(bobFixture.agent.id,bobFixture.session!.id,0,{modelSelection:{providerId:shared.id,model:'model-a'}})
    await expect(official().configure({version:0,provider_id:shared.id,model:'model-a',...limits})).rejects.toMatchObject({statusCode:409})
  })
  it('binds jobs to selection versions and refuses changing a queued or leased task except by revocation',async()=> {
    const f=await settingsFixture();await settings().update(f.agent.id,f.session!.id,0,{enabled:true})
    const job=await jobs().enqueue({requestId:'queued-selection',target:{sessionId:f.session!.id},prompt:'queued'})
    await expect(settings().update(f.agent.id,f.session!.id,1,{readOnly:false})).rejects.toMatchObject({statusCode:409,message:expect.stringContaining('仍有排队')})
    const claim=(await jobs().claim('selected'))!
    await expect(settings().update(f.agent.id,f.session!.id,1,{permissionMode:'request'})).rejects.toMatchObject({statusCode:409})
    await settings().update(f.agent.id,f.session!.id,1,{enabled:false})
    expect((await jobs().get(job.id)).state).toBe('cancelled');await expect(grants().inspect(claim.lease)).rejects.toThrow()
    await settings().update(f.agent.id,f.session!.id,2,{enabled:true})
    await expect(grants().inspect(claim.lease)).rejects.toThrow()
  })
  it('revokes running model/tool grants and pending approvals atomically with disabling the environment',async()=> {
    const f=await settingsFixture();await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false})
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),driver=runtimeFixtureDriver(),support=runtimeOptions(next,tools,driver.factory)
    const prepared=await createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true})(runtimeInput(next))
    try {
      await jobs().start(next.claim.lease)
      const snapshot=await new PostgresRuntimePreparationStore(database,aliceScope).load(next.claim.lease),approvals=new PostgresApprovalService(new PostgresApprovalStore(database,aliceScope),next.claim.lease,next.context.systemSessionId)
      await approvals.createRequest({sessionId:next.context.systemSessionId,toolName:'write',toolInput:{path:'x'},summary:'Write file',severity:'medium',timeoutMs:30000},next.job.id)
      await settings().update(f.agent.id,f.session!.id,1,{enabled:false})
      expect((await jobs().get(next.job.id)).state).toBe('cancel_requested')
      await expect(authorization.checkActive(encodeRunGrantCapability(snapshot.modelGrant))).rejects.toThrow()
      await expect(tools.checkActive(encodeRunGrantCapability(snapshot.toolGrant))).rejects.toThrow()
      expect((await owner.query('SELECT status FROM public.execution_approvals WHERE job_id=$1',[next.job.id])).rows).toMatchObject([{status:'cancelled'}])
    } finally {await prepared.dispose?.()}
  })
  it('does not transfer full mode or a forged consent into an internally signed capability',async()=> {
    const f=await settingsFixture(),selected=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:true})
    const next=await selectedJob(f),payload={...f.payload,runId:next.job.id,attempt:next.claim.lease.attempt}
    await expect(authorization.issue(aliceScope,next.claim.lease,payload)).rejects.toMatchObject({statusCode:409})
    const readOnly:RunGrantV1={...payload,permissionMode:'read-only',workspace:{access:'read',mountPath:'/workspace'}}
    await expect(authorization.issue(aliceScope,next.claim.lease,{...readOnly,approvalPolicy:{version:1,scope:'assigned-environment',mode:'full'}})).rejects.toMatchObject({statusCode:409})
    await authorization.issue(aliceScope,next.claim.lease,readOnly)
    const tools=new PostgresToolAuthorizationService(database)
    await expect(tools.issue(aliceScope,next.claim.lease,{...payload,harness:'tools-only',permissionMode:'read-only',workspace:{access:'read',mountPath:'/workspace'},approvalPolicy:undefined,secrets:[],network:{mode:'offline',allowedDomains:[]},
      toolExecution:{projectMemory:false,scope:{organizationId:'org-a',userId:alice.publicId,agentId:f.agent.id,sessionId:f.session!.id,runId:next.job.id,nodeId:'cloud-sandbox',nodeEpoch:randomBytes(32).toString('hex'),consentId:selected.consent_id+'-forged',workspaceRef:f.session!.workspaceId}}})).rejects.toThrow()
    expect((await owner.query('SELECT 1 FROM public.execution_tool_grants WHERE job_id=$1',[next.job.id])).rowCount).toBe(0)
  })
  it('blocks another conversation on the same workspace until uncertain writes are explicitly reviewed',async()=> {
    const f=await fixture(),{grant,tools}=await uncertainWrite(f),another=await conversations().createSession(f.agent.id)
    await expect(jobs().enqueue({requestId:'bypass-review',target:{sessionId:another.id},prompt:'retry'})).rejects.toThrow()
    await expect(settings().update(f.agent.id,another.id,0,{enabled:true})).rejects.toMatchObject({statusCode:409,message:expect.stringContaining('检查确认')})
    const denied=await request(`/agents/${f.agent.id}/sessions/${another.id}/execution/sandbox`,{version:0,enabled:true})
    expect(denied.status).toBe(409)
    expect(await denied.json()).toMatchObject({detail:expect.stringContaining('来源会话')})
    expect((await settings().get(f.agent.id,another.id)).reviews).toMatchObject([{job_id:f.job.id,session_id:f.session!.id,attempt:1}])
    await expect(settings(bobScope).acknowledgeReview(f.agent.id,f.session!.id,f.job.id,1,0)).rejects.toThrow()
    await settings().acknowledgeReview(f.agent.id,f.session!.id,f.job.id,1,0)
    await settings().acknowledgeReview(f.agent.id,f.session!.id,f.job.id,1,0)
    expect((await database.withScope(aliceScope,c=>c.query('SELECT 1 FROM public.execution_review_acknowledgements'))).rowCount).toBe(1)
    await settings().update(f.agent.id,another.id,0,{enabled:true})
    expect((await jobs().enqueue({requestId:'reviewed',target:{sessionId:another.id},prompt:'new authorized work'})).state).toBe('queued')
    await expect(tools.checkActive(encodeRunGrantCapability(grant))).rejects.toThrow()
  })
  it('requires provider cleanup before acknowledging review and still permits review after the session is closed',async()=> {
    const f=await fixture(),reserved=await reserve(f);await uncertainWrite(f)
    await expect(settings().acknowledgeReview(f.agent.id,f.session!.id,f.job.id,1,0)).rejects.toMatchObject({statusCode:409,message:expect.stringContaining('环境尚未停止或清理完成')})
    await environment(f).transition(reserved,'destroyed')
    const current=await conversations().session(f.agent.id,f.session!.id);await conversations().closeSession(f.agent.id,current.id,current.version)
    expect((await settings().acknowledgeReview(f.agent.id,f.session!.id,f.job.id,1,0)).acknowledged).toBe(true)
  })
  it('retains revocation for a closed session whose private workspace was archived',async()=> {
    const f=await settingsFixture();await settings().update(f.agent.id,f.session!.id,0,{enabled:true})
    const session=await conversations().session(f.agent.id,f.session!.id);await conversations().closeSession(f.agent.id,session.id,session.version)
    await conversations().updateWorkspace(session.workspaceId,1,{status:'archived'})
    expect((await settings().update(f.agent.id,session.id,1,{enabled:false})).enabled).toBe(false)
    await expect(settings().update(f.agent.id,session.id,2,{enabled:true})).rejects.toThrow()
  })
  it('enforces RLS and immutable review receipts without application filters',async()=> {
    const f=await settingsFixture();await settings().update(f.agent.id,f.session!.id,0,{enabled:true})
    for(const scope of [bobScope,otherScope]) {
      expect(await database.withScope(scope,async c=>(await c.query('SELECT * FROM public.session_execution_settings')).rows)).toEqual([])
      expect(await database.withScope(scope,async c=>(await c.query('UPDATE public.session_execution_settings SET enabled=false RETURNING session_id')).rows)).toEqual([])
    }
    await expect(database.withScope(aliceScope,c=>c.query('DELETE FROM public.execution_review_acknowledgements'))).rejects.toMatchObject({code:'42501'})
    await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id='org-a' AND user_id=$1",[alice.id])
    await expect(settings().get(f.agent.id,f.session!.id)).rejects.toThrow()
  })
  it('rolls back both admission grants when tool issuance fails',async()=>{
    const f=await settingsFixture()
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false})
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),support=runtimeOptions(next,tools)
    await owner.query("CREATE FUNCTION public.admission_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER admission_failure BEFORE INSERT ON public.execution_tool_grants FOR EACH ROW EXECUTE FUNCTION public.admission_failure()")
    try{
      await expect(createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true})(runtimeInput(next))).rejects.toThrow()
      expect((await owner.query('SELECT 1 FROM public.execution_grants WHERE job_id=$1',[next.job.id])).rowCount).toBe(0)
      expect((await owner.query('SELECT 1 FROM public.execution_tool_grants WHERE job_id=$1',[next.job.id])).rowCount).toBe(0)
      expect(support.openTools).not.toHaveBeenCalled()
    }finally{await owner.query('DROP TRIGGER admission_failure ON public.execution_tool_grants; DROP FUNCTION public.admission_failure()')}
  })
  it('prepares and executes a real Pi turn using only persisted selections, without pre-issued fixture grants',async()=> {
    const f=await settingsFixture(),override=await models.forScope(aliceScope).create({name:'Selected model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,modelSelection:{providerId:override.id,model:'model-a'}})
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),support=runtimeOptions(next,tools)
    behavior='sdk-stream'
    const repository=jobs();vi.spyOn(repository,'claim').mockResolvedValueOnce(next.claim)
    const phases:string[]=[]
    const runner=new PostgresExecutionRunner(repository,{workerId:'configured-runtime',timeoutMs:120000,prepare:createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true,onProgress:event=>phases.push(event.phase)})})
    expect((await runner.runNext())?.state).toBe('completed')
    expect((await conversations().history(f.agent.id,f.session!.id)).items.some(m=>m.content==='SQL runtime answer')).toBe(true)
    expect((await owner.query('SELECT provider_id FROM public.execution_grants WHERE job_id=$1',[next.job.id])).rows[0].provider_id).toBe(override.id)
    const stored=(await owner.query('SELECT payload FROM public.execution_tool_grants WHERE job_id=$1',[next.job.id])).rows[0].payload
    expect(stored.toolExecution.scope.consentId).toBe((await settings().get(f.agent.id,f.session!.id)).settings!.consent_id)
    expect(support.openTools).not.toHaveBeenCalled();expect(()=>getDatabase()).toThrow()
    expect(phases.indexOf('model_upstream_request')).toBeGreaterThan(phases.indexOf('model_request'))
    expect(phases.indexOf('model_first_byte')).toBeGreaterThan(phases.indexOf('model_upstream_request'))
  },150000)
})

const filePath=(workspace:string)=>'/workspace/workspaces/'+workspace+'/files'
const fileAccess=(scope=aliceScope)=>new PostgresWorkspaceFileAccess(database,scope)
async function fileFixture() {
  const f=await settingsFixture(),context=await fileAccess().inspect(f.session!.workspaceId)
  return {...f,filePath:filePath(context.workspaceId),fileContext:context}
}
function fileRuntime(provider:WorkspaceToolProvider,driverFactory?:ReturnType<typeof runtimeFixtureDriver>['factory']) {
  return createPostgresCloudRuntime({database,models,provider,driverFactory,blobs:skillBlobs,workerId:'workspace-fixture',configuration:{
    workspaceRoot:fileRoot,providerKey:'workspace-fixture',image:'tools@sha256:'+'a'.repeat(64),runtime:'runsc',quotaCommand:join(fileRoot,'fixture-quota'),capacity:4,idleMs:60000,pids:512}})
}
const privateTasks=(scope=aliceScope)=>new PostgresPrivateTaskStore(database,scope)
async function dispatchFixture(mode:'full'|'request'='full') {
  const f=await settingsFixture(),selected=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:mode})
  return {...f,body:{request_id:randomBytes(12).toString('hex'),message:'public SQL task',expected_consent_id:selected.consent_id}}
}
async function eventually(check:()=>Promise<boolean>|boolean,timeout=15000) {
  const deadline=Date.now()+timeout
  while(Date.now()<deadline) {if(await check())return;await new Promise(r=>setTimeout(r,50))}
  throw new Error('Expected public task state did not arrive')
}
async function publicTask(f:Awaited<ReturnType<typeof dispatchFixture>>) {
  const response=await request(f.path+'/tasks',f.body)
  if(response.status!==200) throw new Error('Task admission failed '+response.status+': '+await response.text())
  return await response.json() as import('@synbeat/types').PrivateTask
}
describe('PostgreSQL private task controls and execution policy',()=>{
  it('applies saved organization and workspace policy to actual claims',async()=>{
    const a=await dispatchFixture(),b=await dispatchFixture(),organization='/hub/organizations/current'
    taskAdmissionAvailable=true
    expect((await request(organization+'/policy',{max_concurrent_runs:1,max_run_seconds:120},'PATCH',bobToken)).status).toBe(403)
    expect((await request(organization+'/policy',{max_concurrent_runs:1,max_run_seconds:120},'PATCH')).status).toBe(200)
    const workspace=organization+'/workspaces/'+a.session!.workspaceId+'/policy'
    const workspacePolicy=await request(workspace,{allowed_harnesses:['opencode']},'PATCH')
    expect(workspacePolicy.status).toBe(200)
    expect((await request(a.path+'/tasks',a.body)).status).toBe(409)
    expect((await request(workspace,{allowed_harnesses:['pi'],max_run_seconds:30},'PATCH')).status).toBe(200)
    await publicTask(a);await publicTask(b)
    const first=(await jobs().claim('policy-worker',60_000,'private-cloud'))!
    expect(first.job.id).toBe((await publicTask(a)).id)
    expect(Date.parse(first.job.policy_deadline_at!)-Date.now()).toBeLessThanOrEqual(30_000)
    expect(await jobs().claim('policy-worker-2',60_000,'private-cloud')).toBeNull()
    await jobs().cancel(first.job.id)
    expect(await jobs().claim('policy-worker-2',60_000,'private-cloud')).not.toBeNull()
  })
  it('dispatches private subagents and persists child status on the owning run',async()=>{
    const f=await dispatchFixture();taskAdmissionAvailable=true
    const task=await publicTask(f),driver=runtimeFixtureDriver()
    await publicWorker(input=>{
      const parent=driver.factory(input)
      return {...parent,submit:(ref,request)=>{
        const turn=parent.submit(ref,request)
        return {...turn,events:(async function*(){
          yield {type:'subagent_started' as const,runId:turn.runId,source:'pi',subagentId:'child',label:'Research'}
          yield {type:'subagent_completed' as const,runId:turn.runId,source:'pi',subagentId:'child',output:'Finding'}
          yield* turn.events
        })()}
      }}
    })
    await eventually(async()=>(await jobs().get(task.id)).state==='completed')
    expect(driver.config.agentConfig.harnessConfig.subagentsEnabled).toBe(true)
    const path=f.path.replace(/\/execution$/,'')+'/subagents?run_id='+task.id
    expect(await (await request(path)).json()).toMatchObject({items:[{run_id:task.id,label:'Research',status:'completed',output:'Finding'}]})
    expect((await request(path,undefined,'GET',bobToken)).status).toBe(404)
  })
  it('delivers private steering once and retains the accepted message in history',async()=>{
    const f=await dispatchFixture();taskAdmissionAvailable=true
    const task=await publicTask(f),claim=(await jobs().claim('steering-worker',60_000,'private-cloud'))!
    await jobs().start(claim.lease)
    const polling=jobs(),authorize=vi.spyOn(polling,'withAuthorizedAttempt')
    expect(await polling.takeSteering(claim.lease)).toBeNull()
    expect(authorize).not.toHaveBeenCalled()
    const url=f.path+'/tasks/'+task.id+'/control',body={type:'steer',request_id:'steering-fixture',message:'Use the revised direction'}
    expect((await request(url,body)).status).toBe(200)
    expect((await request(url,body)).status).toBe(200)
    expect((await request(url,{...body,message:'Different content'})).status).toBe(409)
    expect(await polling.takeSteering({...claim.lease,token:'0'.repeat(64)})).toBeNull()
    expect(authorize).not.toHaveBeenCalled()
    expect(await polling.takeSteering(claim.lease)).toEqual({request_id:body.request_id,message:body.message})
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(await jobs().takeSteering(claim.lease)).toBeNull()
    const messages=[
      {role:'toolCall',toolName:'read',toolCallId:'read',content:'{}'},
      {role:'toolResult',toolCallId:'read',toolName:'read',content:'File'},
      {role:'assistant',content:'Before'},
      {role:'reasoning',content:'Reconsidering'},
      {role:'toolCall',toolName:'read',toolCallId:'again',content:'{}'},
      {role:'toolResult',toolCallId:'again',toolName:'read',content:'File again'},
      {role:'assistant',content:'After'},
    ] as const
    const read=()=>privateTasks().get(f.agent.id,f.session!.id,task.id)
    await privateTasks().writeProgress(claim.lease,3,[...messages],'running')
    const pending=await read()
    expect(pending.task.snapshot.events?.at(-1)).toMatchObject({kind:'steering',delivery:'pending'})
    await jobs().finishSteering(claim.lease,body.request_id,3,true)
    const live=await read()
    expect(live.cursor).not.toBe(pending.cursor)
    const ordered=[{kind:'tool',id:'read',result:'File'},{kind:'text',text:'Before'},
      {kind:'steering',text:body.message,delivery:'delivered'},{kind:'thinking',text:'Reconsidering'},
      {kind:'tool',id:'again',result:'File again'},{kind:'text',text:'After'}]
    expect(live.task.snapshot.events).toMatchObject(ordered)
    const completed=await jobs().publish(claim.lease,{state:'completed',messages:[...messages]})
    expect(completed.state).toBe('completed')
    expect((await read()).task.snapshot.events).toMatchObject(ordered)
    expect(await database.withScope(aliceScope,async c=>(await c.query('SELECT content FROM public.messages WHERE run_id=$1 ORDER BY sequence',[completed.published_run_id])).rows.map(row=>row.content)))
      .toEqual([f.body.message,'{}','File','Before',body.message,'Reconsidering','{}','File again','After'])
  })
  it('persists lifecycle progress atomically and preserves subsequent streamed blocks',async()=>{
    const f=await dispatchFixture();taskAdmissionAvailable=true
    const task=await publicTask(f)
    await owner.query("CREATE FUNCTION public.lifecycle_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER lifecycle_failure BEFORE INSERT ON public.execution_progress FOR EACH ROW EXECUTE FUNCTION public.lifecycle_failure()")
    try{
      await expect(jobs().claim('progress-worker',60000,'private-cloud',true)).rejects.toThrow()
      expect((await jobs().get(task.id)).state).toBe('queued')
      expect((await owner.query('SELECT 1 FROM public.execution_attempts WHERE job_id=$1',[task.id])).rowCount).toBe(0)
    }finally{await owner.query('DROP TRIGGER lifecycle_failure ON public.execution_progress; DROP FUNCTION public.lifecycle_failure()')}
    const claim=(await jobs().claim('progress-worker',60000,'private-cloud',true))!
    const progress=async()=>(await owner.query('SELECT revision,snapshot FROM public.execution_progress WHERE job_id=$1 AND attempt=$2',[task.id,claim.lease.attempt])).rows[0]
    expect(await progress()).toMatchObject({revision:1})
    await jobs().start(claim.lease,true)
    expect(await progress()).toMatchObject({revision:2})
    await privateTasks().writeProgress(claim.lease,3,[{role:'reasoning',content:'Thinking'},{role:'toolCall',content:'{}',toolName:'read',toolCallId:'call-1'},{role:'toolResult',content:'Result',toolName:'read',toolCallId:'call-1'},{role:'assistant',content:'Answer'}],'running')
    const streamed=await progress()
    expect(streamed.revision).toBe(3)
    expect(JSON.stringify(streamed.snapshot)).toContain('Thinking')
    expect(JSON.stringify(streamed.snapshot)).toContain('Result')
    expect(JSON.stringify(streamed.snapshot)).toContain('Answer')
  })
  it('publishes a private context summary without creating a visible conversation turn',async()=>{
    const f=await dispatchFixture();taskAdmissionAvailable=true
    const base=f.path.replace(/\/execution$/,'')
    const response=await request(base+'/compact',{request_id:'compact-fixture'})
    expect(response.status).toBe(202)
    const {task_id:id}=await response.json(),claim=(await jobs().claim('compact-worker',60_000,'private-cloud'))!
    expect(claim.job).toMatchObject({id,purpose:'compact'})
    await jobs().start(claim.lease)
    await jobs().publish(claim.lease,{state:'completed',messages:[{role:'assistant',content:'Work confirmed. Keep the original objective.'}]})
    expect(await (await request(base+'/compact/'+id)).json()).toMatchObject({status:'completed',summary:'Work confirmed. Keep the original objective.'})
    expect(await database.withScope(aliceScope,async c=>(await c.query('SELECT * FROM public.runs WHERE session_id=$1',[f.session!.id])).rowCount)).toBe(0)
    expect(await database.withScope(aliceScope,async c=>(await c.query('SELECT through_run FROM public.session_context_checkpoints WHERE session_id=$1',[f.session!.id])).rows)).toEqual([{through_run:0}])
  })
})
async function publicWorker(factory?:ReturnType<typeof runtimeFixtureDriver>['factory'],timeoutMs=15000,heartbeatMs=500) {
  const provider=new WorkspaceToolProvider(),runtime=fileRuntime(provider,factory)
  const dispatcher=new PostgresExecutionDispatcher({database,maintenance,runtime,workerId:'public-'+randomBytes(4).toString('hex'),pollMs:50,capacity:2,
    timing:{leaseMs:10000,heartbeatMs,timeoutMs,stopGraceMs:1000}})
  dispatchers.push(dispatcher);dispatcher.start();await eventually(()=>dispatcher.available())
  return {dispatcher,runtime,provider}
}
function streamingDriver(reasoningFirst=false) {
  let release!:()=>void,submits=0;const gate=new Promise<void>(r=>{release=r}),base=runtimeFixtureDriver()
  let releaseReasoning!:()=>void;const reasoningGate=new Promise<void>(r=>{releaseReasoning=r})
  const factory:ReturnType<typeof runtimeFixtureDriver>['factory']=input=> {
    const driver=base.factory(input)
    input.signal.addEventListener('abort',()=>{releaseReasoning();release()},{once:true})
    return {...driver,dispose:async()=>{release();await driver.dispose()},submit:()=> {
      submits++
      return {runId:'native-stream',result:gate.then(()=>({outputText:'durable live text'})),cancel:async()=>{release()},
        events:(async function*(){
          if(reasoningFirst){yield {type:'reasoning_delta' as const,runId:'native-stream',source:'fixture',delta:'live reasoning'};await reasoningGate}
          yield {type:'text_delta' as const,runId:'native-stream',source:'fixture',delta:'durable live text'};await gate;yield {type:'run.completed' as const,runId:'native-stream',source:'fixture'}
        })()}
    }}
  }
  return {factory,release:()=>{releaseReasoning();release()},releaseReasoning,get submits(){return submits}}
}
async function taskStream(path:string,token=aliceToken) {
  const abort=new AbortController(),response=await fetch(origin+'/api'+path,{headers:{Authorization:'Bearer '+token},signal:abort.signal})
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store, no-transform')
  expect(response.headers.get('x-accel-buffering')).toBe('no')
  let text='';const decoder=new TextDecoder()
  const done=(async()=>{for await(const bytes of response.body!) text+=decoder.decode(bytes,{stream:true})})().catch(error=>{if(!abort.signal.aborted)throw error})
  void done.catch(()=>{})
  return {get text(){return text},done,close:async()=>{abort.abort();await done.catch(()=>{})}}
}

describe('PostgreSQL first-use private chat',()=>{
  it.each(['unused','removed-room-member','catalog','portable-skill'] as const)('retires a sessionless agent with %s references without losing history',async kind=>{
    const agent=await conversations().createAgent({name:'Deletable agent',harnessKind:'pi'})
    if(kind==='removed-room-member') {
      const room=await rooms().createRoom({name:'Former group'})
      const grant=await rooms().addAgent(room.id,agent.id)
      const blocked=await request('/agents/'+agent.id,undefined,'DELETE')
      expect(blocked.status).toBe(409)
      expect(await blocked.text()).toContain('请先从群聊中移除')
      await rooms().removeAgent(room.id,agent.id,grant.version,grant.grant_id)
    }
    if(kind==='catalog'||kind==='portable-skill') {
      const catalog=new PostgresCatalogStore(database,aliceScope),sha='a'.repeat(64)
      const published=await catalog.publish({id:'delete-skill',kind:'skill',version:'1.0',name:'Deletion skill',blob:{ref:'catalog/'+sha+'.zip',sha256:sha,size:1}})
      if(kind==='portable-skill')await catalog.attach(agent.id,published.item.id,published.version.id)
      else {
        await catalog.install(agent.workspaceId,published.item.id,published.version.id)
        await catalog.bind(agent.id,agent.workspaceId,published.item.id)
      }
    }
    const adminDbUrl=new URL(adminUrl!);adminDbUrl.pathname='/'+dbName
    const adminDb=createPostgresPool(adminDbUrl.toString(),{max:1})
    try {
      const referenceTables=kind==='removed-room-member'?['room_agent_memory_versions','room_agent_skill_versions']:
        kind==='catalog'?['agent_catalog_bindings']:kind==='portable-skill'?['agent_portable_skill_bindings']:[]
      for(const table of referenceTables)
        expect((await adminDb.query(`SELECT 1 FROM public.${table} WHERE agent_id=$1`,[agent.id])).rowCount).toBe(1)
      expect(await conversations().sessions(agent.id)).toEqual([])
      expect((await request('/agents/'+agent.id,undefined,'DELETE',bobToken)).status).toBe(404)
      expect((await request('/agents/'+agent.id,undefined,'DELETE')).status).toBe(200)
      expect((await request('/agents/'+agent.id)).status).toBe(404)
      expect((await conversations().listAgents()).some(a=>a.id===agent.id)).toBe(false)
      await expect(conversations().createSession(agent.id)).rejects.toMatchObject({statusCode:404})
      for(const table of referenceTables)
        expect((await adminDb.query(`SELECT 1 FROM public.${table} WHERE agent_id=$1`,[agent.id])).rowCount).toBe(1)
      expect((await adminDb.query('SELECT deleted_at FROM public.agents WHERE id=$1',[agent.id])).rows[0].deleted_at).toBeTruthy()
      expect((await adminDb.query('SELECT 1 FROM public.retired_agents WHERE agent_id=$1',[agent.id])).rowCount).toBe(1)
      const replacement=await conversations().createAgent({name:agent.name,harnessKind:'pi'})
      expect(replacement.id).not.toBe(agent.id)
    } finally {await adminDb.end()}
  })
  it.each(['request','full'] as const)('runs assigned workspace commands and writes without approval in %s mode',async mode=>{
    const f=await settingsFixture()
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:mode})
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database)
    const driver=runtimeFixtureDriver(async input=>{
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'list',operation:{operation:'command',command:'ls -la',scope:'workspace',timeoutMs:1000}})
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'write',operation:{operation:'write',path:'report.txt',content:'test'}})
    })
    const support=runtimeOptions(next,tools,driver.factory)
    const prepared=await createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true})(runtimeInput(next))
    try{
      await jobs().start(next.claim.lease)
      const result=await collectRuntime(prepared.submit({query:next.claim.prompt}))
      expect(result.result.error).toBeUndefined()
      expect(support.execute).toHaveBeenCalledTimes(2)
      expect((await owner.query('SELECT 1 FROM public.execution_approvals WHERE job_id=$1',[next.job.id])).rowCount).toBe(0)
    }finally{await prepared.dispose?.()}
  })
  it('deletes completed execution conversations while retaining receipts and rejects active deletion',async()=>{
    const f=await settingsFixture()
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false})
    const next=await selectedJob(f)
    const current=await conversations().session(f.agent.id,f.session!.id)
    await expect(conversations().removeSession(f.agent.id,current.id,current.version)).rejects.toMatchObject({statusCode:409})
    await jobs().start(next.claim.lease)
    await jobs().publish(next.claim.lease,{state:'completed',messages:[{role:'assistant',content:'finished'}]})
    const finished=await conversations().session(f.agent.id,current.id)
    await conversations().removeSession(f.agent.id,current.id,finished.version)
    expect(await conversations().sessions(f.agent.id)).toEqual([])
    await expect(conversations().history(f.agent.id,current.id)).rejects.toMatchObject({statusCode:404})
    expect((await request(f.path)).status).toBe(404)
    expect((await request(f.path+'/sandbox',{version:2,enabled:false})).status).toBe(404)
    await expect(settings().get(f.agent.id,current.id)).rejects.toMatchObject({statusCode:404})
    expect((await owner.query('SELECT 1 FROM public.execution_jobs WHERE id=$1',[next.job.id])).rowCount).toBe(1)
    expect((await owner.query('SELECT 1 FROM public.messages WHERE run_id IN (SELECT id FROM public.runs WHERE session_id=$1)',[current.id])).rowCount).toBe(0)
    await expect(conversations().removeSession(f.agent.id,current.id,finished.version)).resolves.toBeUndefined()
    await conversations().removeAgent(f.agent.id)
    await expect(conversations().agent(f.agent.id)).rejects.toMatchObject({statusCode:404})
    expect((await owner.query('SELECT 1 FROM public.execution_jobs WHERE id=$1',[next.job.id])).rowCount).toBe(1)
    const replacement=await conversations().createAgent({name:f.agent.name,harnessKind:'unsupported-test-harness'})
    const empty=await conversations().createSession(replacement.id)
    const environment=await request(`/agents/${replacement.id}/sessions/${empty.id}/execution`)
    expect(await environment.json()).toMatchObject({cloud_supported:false,cloud_sandbox:{available:false,reason:expect.stringContaining('unsupported-test-harness')}})
    await conversations().removeAgent(replacement.id)
    await expect(conversations().agent(replacement.id)).rejects.toMatchObject({statusCode:404})
  })
  it('initializes new conversations from the agent workspace instead of the latest session override',async()=>{
    const f=await settingsFixture(),temporary=await conversations().createWorkspace('Temporary project')
    const previous=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,workspaceId:temporary.id,
      readOnly:false,permissionMode:'full',networkEnabled:true,projectMemory:true,
      modelSelection:{providerId:f.provider.id,model:'model-b'}})
    const response=await request(`/agents/${f.agent.id}/conversations`,{request_id:'agent-environment'})
    expect(response.status).toBe(201)
    const created=await response.json(),result=await settings().get(f.agent.id,created.id),value=result.settings!
    expect(created.workspace_id).toBe(f.agent.workspaceId)
    expect(value).toMatchObject({enabled:true,workspace_id:f.agent.workspaceId,read_only:false,permission_mode:'request',
      network_enabled:false,project_memory:false,provider_id:null,model:null,device_grant_id:null})
    expect(result.model).toEqual({provider_id:f.provider.id,model:'model-a'})
    expect(value.consent_id).not.toBe(previous.consent_id)
    expect((await settings().get(f.agent.id,f.session!.id)).settings).toMatchObject({workspace_id:temporary.id,permission_mode:'full'})
    // An idempotent creation retry must not reset this conversation's own choice.
    const changed=await settings().update(f.agent.id,created.id,value.version,{enabled:true,workspaceId:temporary.id})
    const retry=await request(`/agents/${f.agent.id}/conversations`,{request_id:'agent-environment'})
    expect((await retry.json()).id).toBe(created.id)
    expect((await settings().get(f.agent.id,created.id)).settings?.consent_id).toBe(changed.consent_id)
    const following=await request(`/agents/${f.agent.id}/conversations`,{request_id:'next-agent-environment'})
    expect((await following.json()).workspace_id).toBe(f.agent.workspaceId)
  })
  it('initializes an agent own environment without any previous session selection',async()=>{
    const f=await settingsFixture()
    const response=await request(`/agents/${f.agent.id}/conversations`,{request_id:'first-agent-environment'})
    expect(response.status).toBe(201)
    const created=await response.json()
    expect((await settings().get(f.agent.id,created.id)).settings).toMatchObject({enabled:true,workspace_id:f.agent.workspaceId,permission_mode:'request'})
  })
  it('keeps environment selection without a model but refuses execution until the agent is bound',async()=>{
    const agent=await conversations().createAgent({name:'Model pending',harnessKind:'pi'})
    const response=await request(`/agents/${agent.id}/conversations`,{request_id:'model-pending'})
    expect(response.status).toBe(201)
    const session=await response.json(),initial=await settings().get(agent.id,session.id)
    expect(initial.settings).toMatchObject({version:1,enabled:true,workspace_id:agent.workspaceId,provider_id:null,model:null})
    expect(initial.model).toEqual({provider_id:null,model:null})
    const input={requestId:'after-model-binding',message:'Start work',consentId:initial.settings!.consent_id}
    await expect(privateTasks().submit(agent.id,session.id,input)).rejects.toMatchObject({statusCode:409})
    expect((await owner.query('SELECT 1 FROM public.execution_jobs WHERE session_id=$1',[session.id])).rowCount).toBe(0)
    const provider=await models.forScope(aliceScope).create({name:'Model added later',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await bindings().bind(agent.id,0,provider.id,'model-a')
    expect((await settings().get(agent.id,session.id)).model).toEqual({provider_id:provider.id,model:'model-a'})
    expect(await privateTasks().submit(agent.id,session.id,input)).toMatchObject({state:'queued'})
  })
  it('switches live permission policy without revoking grants and applies network expansion only to the next run',async()=>{
    const f=await settingsFixture(),selected=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:'request'})
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),support=runtimeOptions(next,tools,runtimeFixtureDriver().factory)
    const prepared=await createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true})(runtimeInput(next))
    try{
      await jobs().start(next.claim.lease)
      const before=await new PostgresRuntimePreparationStore(database,aliceScope).load(next.claim.lease)
      const changed=await settings().setPermissionMode(f.agent.id,f.session!.id,1,'full',selected.consent_id,true)
      expect(changed).toMatchObject({version:2,consent_id:selected.consent_id,permission_mode:'full',network_enabled:true})
      const active=await tools.checkActive(encodeRunGrantCapability(before.toolGrant))
      expect(active.context.environment).toMatchObject({permissionMode:'request',effectivePermissionMode:'full',networkEnabled:false})
      await expect(authorization.checkActive(encodeRunGrantCapability(before.modelGrant))).resolves.toBeTruthy()
      await expect(settings().setPermissionMode(f.agent.id,f.session!.id,1,'request',selected.consent_id,true)).rejects.toMatchObject({statusCode:409})
      await settings().setPermissionMode(f.agent.id,f.session!.id,2,'request',selected.consent_id,true)
      expect((await tools.checkActive(encodeRunGrantCapability(before.toolGrant))).context.environment?.effectivePermissionMode).toBe('request')
    }finally{await prepared.dispose?.();await jobs().publish(next.claim.lease,{state:'completed',messages:[]})}
    const following=await selectedJob(f)
    expect(following.context.environment).toMatchObject({permissionMode:'request',networkEnabled:true})
  })
  it('rechecks live policy for pending and subsequent network connections',async()=>{
    const f=await settingsFixture(),selected=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,networkEnabled:true,permissionMode:'request'})
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),support=runtimeOptions(next,tools,runtimeFixtureDriver().factory)
    const prepared=await createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true,networkProxyOrigin:'https://gateway.example.com'})(runtimeInput(next))
    try{
      await jobs().start(next.claim.lease)
      const snapshot=await new PostgresRuntimePreparationStore(database,aliceScope).load(next.claim.lease)
      const route=createStoredEgressRoutes(database,authorization,()=>({enabled:true,proxyOrigin:'https://gateway.example.com',protectedHosts:[]}))
      const headers={Authorization:'Bearer '+encodeRunGrantCapability(snapshot.toolGrant),'Content-Type':'application/json'}
      const connect=()=>route.request('http://localhost/authorize',{method:'POST',headers,body:JSON.stringify({kind:'connect',target:'example.com:443'})})
      const approvals=new PostgresApprovalStore(database,aliceScope),first=connect()
      await eventually(async()=>(await approvals.pendingForAttempt(next.claim.lease)).length===1)
      await settings().setPermissionMode(f.agent.id,f.session!.id,1,'full',selected.consent_id,true)
      expect((await first).status).toBe(200)
      expect((await connect()).status).toBe(200)
      await settings().setPermissionMode(f.agent.id,f.session!.id,2,'request',selected.consent_id,true)
      const third=connect()
      await eventually(async()=>(await approvals.pendingForAttempt(next.claim.lease)).length===1)
      await approvals.decide((await approvals.pendingForAttempt(next.claim.lease))[0].id,'rejected')
      expect((await third).status).toBe(403)
    }finally{await prepared.dispose?.()}
  })
  it('atomically admits only one private workspace lease across competing workers',async()=>{
    const f=await dispatchFixture(),second=await conversations().createSession(f.agent.id)
    await settings().update(f.agent.id,second.id,0,{enabled:true,readOnly:false,permissionMode:'full'})
    const tasks=await Promise.all([f.session!.id,second.id].map((sessionId,i)=>jobs().enqueue({requestId:'race-'+i,prompt:'write',target:{sessionId}})))
    const claims=await Promise.all([jobs().claim('worker-one',30000),jobs().claim('worker-two',30000)])
    const claimed=claims.find(c=>c!==null)!
    expect(claims.filter(Boolean)).toHaveLength(1)
    const waiting=tasks.find(t=>t.id!==claimed.job.id)!
    expect(await jobs().get(waiting.id)).toMatchObject({state:'queued',attempt:0})
    const independentAgent=await conversations().createAgent({name:'Independent',harnessKind:'pi'})
    await bindings().bind(independentAgent.id,0,f.provider.id,'model-a')
    const independentSession=await conversations().createSession(independentAgent.id)
    const independent=await jobs().enqueue({requestId:'independent-behind-waiter',prompt:'work',target:{sessionId:independentSession.id}})
    expect(await jobs().claim('independent-worker',30000)).toMatchObject({job:{id:independent.id,state:'leased'}})
    await jobs().cancel(independent.id)
    await jobs().cancel(claimed.job.id)
    expect(await jobs().claim('worker-three',30000)).toMatchObject({job:{id:waiting.id,state:'leased',attempt:1}})
  })
  it('queues three tool-using conversations of one agent without consuming leases across five rounds',async()=>{
    const f=await dispatchFixture(),sessions=[f.session!]
    const consents=[f.body.expected_consent_id]
    for(let i=1;i<3;i++){
      const session=await conversations().createSession(f.agent.id);sessions.push(session)
      expect(session.workspaceId).toBe(f.session!.workspaceId)
      consents.push((await settings().update(f.agent.id,session.id,0,{enabled:true,readOnly:false,permissionMode:'full'})).consent_id)
    }
    let active=0,peak=0,entered=false,release=()=>{}
    const driver=runtimeFixtureDriver(async input=>{
      active++;peak=Math.max(peak,active)
      try{await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'write-report',operation:{operation:'write',path:'report.txt',content:input.runId}})}
      finally{active--}
    })
    const worker=await publicWorker(driver.factory)
    try{
      for(let round=0;round<5;round++){
        entered=false;const gate=new Promise<void>(resolve=>{release=resolve})
        worker.provider.beforeExecute=async()=>{worker.provider.beforeExecute=undefined;entered=true;await gate}
        const submit=async(i:number)=>{
          const response=await request(`/agents/${f.agent.id}/sessions/${sessions[i].id}/execution/tasks`,
            {request_id:`shared-workspace-${round}-${i}`,message:'write a report',expected_consent_id:consents[i]})
          expect(response.status,await response.clone().text()).toBe(200)
          return await response.json() as {id:string}
        }
        const first=await submit(0);await eventually(()=>entered)
        // Submit while the first modifying tool is dispatched, not merely while
        // a model is thinking. Separate worker claims must also leave these queued.
        const others=await Promise.all([submit(1),submit(2)])
        expect(await Promise.all([jobs().claim('competing-a',10000,'cloud'),jobs().claim('competing-b',10000,'cloud')])).toEqual([null,null])
        for(const task of others)expect(await jobs().get(task.id)).toMatchObject({state:'queued',attempt:0,failure_code:null})
        expect(await jobs().get(first.id)).toMatchObject({state:'running'})
        release()
        const tasks=[first,...others]
        await eventually(async()=> (await Promise.all(tasks.map(t=>jobs().get(t.id)))).every(t=>t.state==='completed'))
        for(const task of tasks)expect(await jobs().get(task.id)).toMatchObject({state:'completed',attempt:1,failure_code:null})
      }
      expect(peak).toBe(1);expect(driver.submit).toHaveBeenCalledTimes(15)
    }finally{release()}
  },120000)
  it('runs independent private conversations concurrently for one account',async()=>{
    const fixtures=[await dispatchFixture(),await dispatchFixture()]
    let release!:()=>void;const gate=new Promise<void>(r=>{release=r}),started=new Set<string>()
    const driver=runtimeFixtureDriver(async input=>{
      input.signal.addEventListener('abort',release,{once:true})
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'private-write',operation:{operation:'write',path:'report.txt',content:input.runId}})
      started.add(input.runId);await gate
    })
    const worker=await publicWorker(driver.factory)
    try{
      const tasks=await Promise.all(fixtures.map(f=>publicTask(f)))
      await eventually(()=>started.size===2)
      expect(await Promise.all(tasks.map(async t=>(await jobs().get(t.id)).state))).toEqual(['running','running'])
      expect(worker.provider.launches[0].spec.workspaceSource).not.toBe(worker.provider.launches[1].spec.workspaceSource)
      expect((await request(fixtures[0].path+'/tasks',{...fixtures[0].body,request_id:'same-session-busy'})).status).toBe(409)
      release();await eventually(async()=> (await Promise.all(tasks.map(t=>jobs().get(t.id)))).every(t=>t.state==='completed'))
    }finally{release()}
  },30000)
  it('starts a new agent conversation without environment selection and persists task history',async()=>{
    const capabilities=(await (await request('/hub/auth/me')).json()).hub_capabilities
    expect(capabilities).toMatchObject({private_execution_control:true,shared_private_conversations:true,hub_private_conversations:true,hub_device_conversations:false})
    const providerResponse=await request('/llm/providers',{name:'UI model',base_url:upstreamOrigin+'/v1',models:['model-a'],api_key:secret})
    expect(providerResponse.status).toBe(201);const provider=await providerResponse.json()
    const created=await request('/agents',{name:'First assistant',harness_kind:'pi',llm_provider:provider.id,llm_model:'model-a'})
    expect(created.status).toBe(201);const agent=await created.json()
    const conversation=await request('/agents/'+agent.id+'/conversations',{request_id:'first-chat-ui'})
    expect(conversation.status).toBe(201);const session=await conversation.json(),path=`/agents/${agent.id}/sessions/${session.id}/execution`
    const space=await request('/hub/conversation-workspaces/agents/'+agent.id+'?session_id='+session.id)
    expect(space.status).toBe(200);expect((await space.json()).current_id).toBe(session.workspace_id)
    expect((await request('/hub/conversation-workspaces/agents/'+agent.id,undefined,'GET',bobToken)).status).toBe(404)
    await publicWorker(runtimeFixtureDriver().factory)
    const setup=await request(path)
    expect(setup.status).toBe(200);const environment=await setup.json()
    expect(environment.binding).toMatchObject({enabled:true,workspace_ref:agent.workspaceId,execution_target:'cloud_sandbox'})
    const submitted=await request(path+'/tasks',{request_id:'first-task-ui',message:'hello',expected_consent_id:environment.binding.consent_id})
    expect(submitted.status).toBe(200);const task=await submitted.json()
    await eventually(async()=>(await jobs().get(task.id)).state==='completed')
    const stream=await request(path+'/tasks/'+task.id+'/events');expect(stream.status).toBe(200)
    expect(await stream.text()).toContain('event: run.completed')
    const history=await (await request(`/agents/${agent.id}/sessions/${session.id}/messages`)).json()
    expect(history.items.some((m:any)=>m.role==='user'&&m.content==='hello')).toBe(true)
    expect(history.items.some((m:any)=>m.role==='assistant')).toBe(true)
    expect(()=>getDatabase()).toThrow()
  },45000)
  it('installs official assistants idempotently and keeps installations private with no automatic resurrection',async()=>{
    await officialFixture()
    const path='/hub/catalog/official/default',responses=await Promise.all([request(path,{}),request(path,{})])
    expect(responses.map(r=>r.status)).toEqual([200,200])
    const installed=await Promise.all(responses.map(r=>r.json())),id=installed[0].agent_id
    expect(installed[1].agent_id).toBe(id);expect(installed.filter(x=>x.created)).toHaveLength(1)
    const agent=await (await request('/agents/'+id)).json();expect(agent).toMatchObject({llmModel:'model-a',revision:2})
    expect(agent.llmProvider).toBeTruthy()
    const listing=await (await request('/hub/catalog/official')).json()
    expect(listing.items.find((t:any)=>t.id==='synbeat-assistant').installation.agent_id).toBe(id)
    expect((await (await request('/hub/catalog/official',undefined,'GET',bobToken)).json()).items.every((t:any)=>!t.installation)).toBe(true)
    for(const s of await conversations().sessions(id))await conversations().removeSession(id,s.id,s.version)
    await conversations().removeAgent(id)
    expect(await (await request(path,{})).json()).toMatchObject({agent_id:id,available:false,created:false})
    const explicit=await (await request('/hub/catalog/official/synbeat-assistant/install',{})).json()
    expect(explicit.agent_id).not.toBe(id);expect(explicit.available).toBe(true)
    expect(await database.withScope(aliceScope,async c=>(await c.query('SELECT count(*)::int AS n FROM public.official_template_installs')).rows[0].n)).toBe(1)
  })
  it('installs all official team members atomically and never grants execution consent',async()=>{
    const response=await request('/hub/catalog/official/synbeat-review-team/install',{})
    expect(response.status).toBe(200);const result=await response.json()
    expect(result.agent_ids).toHaveLength(3);expect(result.room_id).toBeTruthy()
    expect((await rooms().getRoom(result.room_id)).conversation_kind).toBe('agent_team')
    expect(await database.withScope(aliceScope,async c=>(await c.query('SELECT count(*)::int AS n FROM public.execution_jobs')).rows[0].n)).toBe(0)
    expect(await database.withScope(aliceScope,async c=>(await c.query('SELECT count(*)::int AS n FROM public.room_execution_settings')).rows[0].n)).toBe(0)
  })
  it('saves UI agent metadata and model binding together and rejects stale edits and inaccessible providers',async()=>{
    const provider=await models.forScope(aliceScope).create({name:'Mine',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    const response=await request('/agents',{name:'UI assistant',harness_kind:'pi',harness_config:{systemPrompt:'work'},llm_provider:provider.id,llm_model:'model-a'})
    expect(response.status).toBe(201);const agent=await response.json()
    expect(agent).toMatchObject({llmProvider:provider.id,llmModel:'model-a',revision:2})
    expect((await request('/agents/'+agent.id,{expected_revision:1,name:'stale'},'PATCH')).status).toBe(409)
    const denied=await request('/agents',{name:'Must roll back',harness_kind:'pi',llm_provider:provider.id,llm_model:'model-a'},'POST',bobToken)
    expect(denied.status).toBe(404);expect(await conversations(bobScope).listAgents()).toEqual([])
    const bad=await request('/agents/'+agent.id,{expected_revision:2,name:'Must not persist',llm_provider:provider.id,llm_model:'missing'},'PATCH')
    expect(bad.status).toBe(404);expect((await conversations().agent(agent.id)).name).toBe('UI assistant')
    const changed=await request('/agents/'+agent.id,{expected_revision:2,name:'Updated',llm_provider:provider.id,llm_model:'model-a'},'PATCH')
    expect(changed.status).toBe(200);expect((await changed.json()).revision).toBe(4)
  })
  it('rolls back composed repositories and expires the transaction facade without allowing tenant changes',async()=>{
    let retained:PostgresDatabase|undefined
    await expect(database.transaction(aliceScope,async db=>{
      retained=db;await new PostgresConversationStore(db,aliceScope).createAgent({name:'rolled back',harnessKind:'pi'})
      await expect(db.withScope(bobScope,async()=>null)).rejects.toThrow()
      throw new Error('rollback fixture')
    })).rejects.toThrow('rollback fixture')
    expect(await conversations().listAgents()).toEqual([])
    await expect(retained!.withScope(aliceScope,async()=>null)).rejects.toThrow()
  })
  it('serves the newest whole turns of a long private history first and pages older ones by turn',async()=>{
    const agent=await (await request('/agents',{name:'Pager',harness_kind:'pi'})).json()
    const session=await (await request(`/agents/${agent.id}/sessions`,{workspace_id:agent.workspace_id})).json()
    const turn=(n:number):CompletedTurnInput=>{
      const messages:CompletedTurnInput['messages']=[{role:'user',content:'question '+n},
        ...[2,1,0].map((i):CompletedTurnInput['messages'][number]=>({role:'toolCall',content:'{"path":"x"}',toolName:'read',toolCallId:`call-${n}-${i}`})),
        {role:'toolResult',content:'file content',toolName:'read',toolCallId:`call-${n}-0`},{role:'assistant',content:'answer '+n}]
      return {requestId:'page-turn-'+n,state:'completed',messages}
    }
    for(let n=1;n<=5;n++){
      const input=turn(n)
      await database.transaction(aliceScope,db=>db.withScope(aliceScope,async c=>{
        await c.query('SELECT id FROM public.sessions WHERE id=$1 FOR UPDATE',[session.system_session_id])
        return persistCompletedTurn(c,aliceScope,session.system_session_id,input,prepareCompletedTurn(input))
      }))
    }
    const path=`/agents/${agent.id}/sessions/${session.id}/messages`,read=async(query:string)=>{
      const response=await request(path+query);expect(response.status).toBe(200);return response.json() as Promise<{items:Array<{id:number;role:string;content:string}>;revision:string;next_cursor:string|null}>
    }
    const answers=(items:Array<{role:string;content:string}>)=>items.filter(m=>m.role==='assistant').map(m=>m.content)
    // Six rows per turn. A window of five ends inside its oldest turn, which is completed.
    const small=await read('?latest=1&limit=5')
    expect(answers(small.items)).toEqual(['answer 5']);expect(small.items[0]!.content).toBe('question 5');expect(small.revision).toBe('5');expect(small.next_cursor).toBeTruthy()
    // Eight rows reach from turn 4 into turn 5; both come back whole and oldest first.
    const wide=await read('?latest=1&limit=8')
    expect(answers(wide.items)).toEqual(['answer 4','answer 5']);expect(wide.items[0]!.content).toBe('question 4')
    const older=await read('?latest=1&limit=8&after='+wide.next_cursor)
    expect(answers(older.items)).toEqual(['answer 2','answer 3'])
    const oldest=await read('?latest=1&limit=8&after='+older.next_cursor)
    expect(answers(oldest.items)).toEqual(['answer 1']);expect(oldest.next_cursor).toBeNull()
    // Every row of each turn is present exactly once across the pages.
    const all=new Set([...oldest.items,...older.items,...wide.items].map(m=>m.id))
    expect(all.size).toEqual(30)
    // A short history is returned whole, and the oldest-first pages are unchanged.
    const fresh=await (await request(`/agents/${agent.id}/sessions`,{workspace_id:agent.workspace_id})).json()
    const one=await (await request(`/agents/${agent.id}/sessions/${fresh.id}/messages?latest=1`)).json()
    expect(one.items).toEqual([]);expect(one.next_cursor).toBeNull();expect(one.revision).toBe('0')
    const first=await read('?limit=4')
    expect(first.items.map(m=>m.content)).toEqual(['question 1','{"path":"x"}','{"path":"x"}','{"path":"x"}']);expect(first.next_cursor).toBeTruthy()
    expect((await request(path+'?latest=1&limit=201')).status).toBe(422)
    expect((await request(path+'?latest=1',undefined,'GET',bobToken)).status).toBe(404)
  })
})

describe('PostgreSQL public private task dispatch and durable streams',()=> {
  it('admits a message without loading the previous task or settings inventories',async()=>{
    const f=await dispatchFixture();taskAdmissionAvailable=true
    const history=vi.spyOn(PostgresPrivateTaskStore.prototype,'latest').mockRejectedValue(new Error('History must not block admission'))
    const inventories=vi.spyOn(PostgresExecutionSettingsStore.prototype,'get').mockRejectedValue(new Error('Settings inventories must not block admission'))
    try{
      expect(await publicTask(f)).toMatchObject({state:'queued',message:f.body.message})
      expect(history).not.toHaveBeenCalled()
      expect(inventories).not.toHaveBeenCalled()
    }finally{history.mockRestore();inventories.mockRestore()}
  })
  it('creates canonical Hub conversations idempotently through the existing client route',async()=> {
    const agent=await conversations().createAgent({name:'UI conversation',harnessKind:'pi'}),path='/agents/'+agent.id+'/conversations',body={request_id:'ui-create'}
    const responses=await Promise.all(Array.from({length:5},()=>request(path,body)))
    expect(responses.map(r=>r.status)).toEqual([201,201,201,201,201])
    const sessions=await Promise.all(responses.map(r=>r.json()));expect(new Set(sessions.map(s=>s.id)).size).toBe(1)
    expect(sessions[0]).toMatchObject({storage:'hub',shared:true,execution_kind:'hub-loop',execution_preference:'cloud_loop',scope:'private'})
    const other=await conversations().createAgent({name:'Other UI Agent',harnessKind:'pi'})
    expect((await request('/agents/'+other.id+'/conversations',body)).status).toBe(409)
    expect((await request(path,body,'POST',bobToken)).status).toBe(404)
    expect((await request(path,{request_id:'字'.repeat(100)})).status).toBe(422)
    await conversations().closeSession(agent.id,sessions[0].id,sessions[0].version)
    const replay=await (await request(path,body)).json();expect(replay.id).toBe(sessions[0].id);expect(replay.closed_at).not.toBeNull()
  })
  it('requires current owner consent, a configured environment and a ready dispatcher before admitting a public task',async()=> {
    const f=await dispatchFixture()
    expect((await request(f.path+'/tasks',f.body)).status).toBe(503)
    taskAdmissionAvailable=true
    expect((await request(f.path+'/tasks',f.body,'POST',bobToken)).status).toBe(404)
    expect((await request(f.path+'/tasks',{...f.body,organization_id:'org-b'})).status).toBe(422)
    expect((await request(f.path+'/tasks',{...f.body,expected_consent_id:'00000000-0000-0000-0000-000000000000'})).status).toBe(409)
    expect((await owner.query('SELECT * FROM public.execution_dispatch')).rowCount).toBe(0)
    const agent=await conversations().createAgent({name:'Different Agent',harnessKind:'pi'})
    expect((await request(f.path.replace(f.agent.id,agent.id)+'/tasks',f.body)).status).toBe(404)
    expect((await publicTask(f)).state).toBe('queued')
  })
  it('commits one admission under concurrent retries and refuses rewritten requests or a second active turn',async()=> {
    const f=await dispatchFixture();taskAdmissionAvailable=true
    const tasks=await Promise.all(Array.from({length:6},()=>publicTask(f)))
    expect(new Set(tasks.map(t=>t.id)).size).toBe(1)
    expect((await owner.query('SELECT * FROM public.execution_dispatch')).rowCount).toBe(1)
    expect((await request(f.path+'/tasks',{...f.body,message:'changed'})).status).toBe(409)
    expect((await request(f.path+'/tasks',{...f.body,request_id:'second'})).status).toBe(409)
    const view=await (await request(f.path)).json();expect(view.task.id).toBe(tasks[0].id)
    expect(JSON.stringify(view)).not.toContain('lease_token');expect(JSON.stringify(view)).not.toContain(secret)
  })
  it('does not inherit the settings route body limit and bounds task text by UTF-8 bytes',async()=> {
    const f=await dispatchFixture();taskAdmissionAvailable=true
    f.body.message='a'.repeat(12000);const accepted=await publicTask(f);expect(accepted.message).toHaveLength(12000)
    await jobs().cancel(accepted.id)
    const other=await dispatchFixture();other.body.message='字'.repeat(30000)
    expect((await request(other.path+'/tasks',other.body)).status).toBe(422)
  })
  it('rolls back admission if its durable dispatch record cannot be inserted',async()=> {
    const f=await dispatchFixture();taskAdmissionAvailable=true
    await owner.query(`CREATE FUNCTION public.fail_dispatch_fixture() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'fixture'; END$$;
      CREATE TRIGGER fail_dispatch_fixture BEFORE INSERT ON public.execution_dispatch FOR EACH ROW EXECUTE FUNCTION public.fail_dispatch_fixture()`)
    try {
      expect((await request(f.path+'/tasks',f.body)).status).toBe(500)
      expect((await owner.query('SELECT 1 FROM public.execution_jobs WHERE request_id=$1',[f.body.request_id])).rowCount).toBe(0)
    } finally {await owner.query('DROP TRIGGER fail_dispatch_fixture ON public.execution_dispatch; DROP FUNCTION public.fail_dispatch_fixture()')}
    expect((await publicTask(f)).state).toBe('queued')
  })
  it('discovers an already committed public task after worker startup and executes it once across two workers',async()=> {
    const f=await dispatchFixture();taskAdmissionAvailable=true;const task=await publicTask(f),driver=streamingDriver()
    await Promise.all([publicWorker(driver.factory),publicWorker(driver.factory)]);taskAdmissionAvailable=false
    try {
      await eventually(()=>driver.submits===1)
      driver.release();await eventually(async()=> (await jobs().get(task.id)).state==='completed')
      expect(driver.submits).toBe(1);expect((await jobs().attempts(task.id))).toHaveLength(1)
      expect((await conversations().history(f.agent.id,f.session!.id)).items.filter(m=>m.role==='assistant').map(m=>m.content)).toEqual(['durable live text'])
    } finally {driver.release()}
  })
  it('keeps unadmitted internal work outside the public worker queue',async()=> {
    const f=await dispatchFixture(),job=await jobs().enqueue({target:{sessionId:f.session!.id},requestId:'internal',prompt:'must stay internal'}),driver=runtimeFixtureDriver()
    await publicWorker(driver.factory)
    expect(await maintenance.privateDispatchScopes()).toEqual([])
    expect((await jobs().get(job.id)).state).toBe('queued');expect(driver.submit).not.toHaveBeenCalled()
    await expect(data.query('SELECT * FROM public.synbeat_private_dispatch_scopes(32)')).rejects.toMatchObject({code:'42501'})
    await expect(maintenancePool.query('SELECT * FROM public.execution_dispatch')).rejects.toMatchObject({code:'42501'})
  })
  it('persists live progress and resumes its SSE snapshot after disconnect and HTTP app recreation',async()=> {
    const f=await dispatchFixture(),driver=streamingDriver();await publicWorker(driver.factory)
    const task=await publicTask(f),path=f.path+'/tasks/'+task.id+'/events',first=await taskStream(path)
    let second:Awaited<ReturnType<typeof taskStream>>|undefined
    try {
      await eventually(()=>first.text.includes('durable live text'))
      const saved=(await owner.query('SELECT snapshot FROM public.execution_progress WHERE job_id=$1',[task.id])).rows[0].snapshot
      expect(saved.output).toBe('durable live text');await first.close()
      app=createApp();second=await taskStream(path)
      await eventually(()=>second!.text.includes('durable live text'))
      driver.release();await second.done
      expect(second.text).toContain('event: run.completed');expect(second.text).toContain('id: ')
      expect((await (await request(f.path)).json()).task.state).toBe('completed')
    } finally {driver.release();await first.close();await second?.close()}
  })
  it('streams reasoning then text before completion with the same revision as polling',async()=>{
    const f=await dispatchFixture(),driver=streamingDriver(true);await publicWorker(driver.factory)
    const task=await publicTask(f),path=f.path+'/tasks/'+task.id,stream=await taskStream(path+'/events')
    try{
      await eventually(()=>stream.text.includes('live reasoning'))
      const thinking=await(await request(path)).json()
      expect(thinking).toMatchObject({state:'running',created_at:task.created_at,snapshot:{phase:'thinking',output:''}})
      const streamed=stream.text.split('\n').filter(line=>line.startsWith('data:')).map(line=>JSON.parse(line.slice(5))).find(value=>value.snapshot?.phase==='thinking')
      // Heartbeats may advance job.version between the stream and poll reads.
      expect(streamed.revision.split(':')[0]).toBe(thinking.revision.split(':')[0])
      expect(streamed.revision.split(':')[2]).toBe(thinking.revision.split(':')[2])
      expect(stream.text).not.toContain('event: run.completed')
      driver.releaseReasoning()
      await eventually(()=>stream.text.includes('durable live text'))
      expect((await(await request(path)).json()).snapshot.phase).toBe('responding')
      expect(stream.text).not.toContain('event: run.completed')
      driver.release();await stream.done
      expect(stream.text).toContain('event: run.completed')
      const history=await conversations().history(f.agent.id,f.session!.id)
      expect(history.items.filter(m=>m.role==='reasoning').map(m=>m.content)).toEqual(['live reasoning'])
    }finally{driver.release();await stream.close()}
  })
  it('shows explicit runtime approvals and requires the exact pending digest before resuming',async()=> {
    const f=await dispatchFixture('request'),context=await fileAccess().inspect(f.session!.workspaceId)
    workspaceFiles.create(context,'report.txt','before approval')
    const driver=runtimeFixtureDriver(async input=> {
      // Exercise durable approval control independently of file permissions:
      // workspace writes themselves no longer request approval.
      const approval=await input.approvals.createRequest({sessionId:input.sessionId,toolName:'mcp',toolInput:{serverId:'docs',tool:'search'},severity:'high',summary:'Allow external MCP call',timeoutMs:10000},input.runId)
      if(await input.approvals.waitForDecision(approval.id)!=='approved') throw new Error('External call was not approved')
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'approved-file',operation:{operation:'write',path:'report.txt',content:'after approval'}})
    })
    await publicWorker(driver.factory);const task=await publicTask(f),path=f.path+'/tasks/'+task.id
    let pending:any
    await eventually(async()=>{const view=await (await request(path)).json();pending=view.snapshot.approvals[0];return Boolean(pending)})
    const activity=await (await request('/agents/activity/private')).json()
    expect(activity.items).toContainEqual(expect.objectContaining({id:task.id,agent_id:f.agent.id,session_id:f.session!.id,approvals:[{id:pending.id,summary:pending.summary}]}))
    expect((await (await request('/agents/activity/private',undefined,'GET',bobToken)).json()).items).toEqual([])
    expect(workspaceFiles.read(context,'report.txt').toString()).toBe('before approval')
    const body={type:'approval',request_id:'approval-request',id:pending.id,action_digest:pending.action_digest,decision:'approved'}
    expect((await request(path+'/control',{...body,action_digest:'0'.repeat(64)})).status).toBe(409)
    expect((await request(path+'/control',body,'POST',bobToken)).status).toBe(404)
    expect((await request(path+'/control',body)).status).toBe(200)
    await eventually(async()=> (await jobs().get(task.id)).state==='completed')
    expect((await (await request(path)).json()).snapshot.approvals).toEqual([])
    expect((await (await request('/agents/activity/private')).json()).items).toEqual([])
    expect(workspaceFiles.read(context,'report.txt').toString()).toBe('after approval')
  })
  it('reads what runs in private conversations in one transaction, and opens one for approvals only where one waits',async()=> {
    const fixtures=[await dispatchFixture(),await dispatchFixture(),await dispatchFixture()];taskAdmissionAvailable=true
    const tasks:string[]=[]
    for(const f of fixtures)tasks.push((await publicTask(f)).id)
    const read=async()=>{const transactions:PostgresTransactionTiming[]=[];const activity=await withPostgresDiagnostics({jobId:'activity',attempt:0},event=>transactions.push(event),()=>privateTasks().activity());return {activity,transactions}}
    // Each task used to open a transaction of its own to look for an approval it did not have.
    const waiting=await read()
    expect(waiting.activity.items.map(item=>item.id).sort()).toEqual(tasks.sort())
    expect(waiting.transactions).toHaveLength(1)
    const claim=(await jobs().claim('activity-approvals',60_000,'private-cloud'))!
    await jobs().start(claim.lease)
    const context=await grants().inspect(claim.lease),approval=await new PostgresApprovalStore(database,aliceScope).create(claim.lease,
      {id:randomUUID(),sessionId:context.systemSessionId,actionDigest:'a'.repeat(64),toolName:'mcp',toolInput:{serverId:'docs'},severity:'medium',summary:'Allow external call',timeoutMs:60_000})
    const answered=await read()
    expect(answered.activity.items.map(item=>item.id).sort()).toEqual(tasks.sort())
    const withApproval=answered.activity.items.filter(item=>item.approvals.length)
    expect(withApproval).toHaveLength(1)
    expect(withApproval[0]).toMatchObject({id:claim.job.id,approvals:[{id:approval.id,summary:approval.summary}]})
    // The waiting task: one transaction to find what waits, then the two that check its approval may be shown.
    expect(answered.transactions).toHaveLength(3)
  })
  it('cancels queued work without execution and stops an active streamed turn through SQL control',async()=> {
    const f=await dispatchFixture();taskAdmissionAvailable=true;const queued=await publicTask(f)
    const cancelled=await request(f.path+'/tasks/'+queued.id+'/control',{type:'cancel',request_id:'cancel-queued'})
    expect(cancelled.status).toBe(200);expect((await cancelled.json()).state).toBe('cancelled')
    const next=await dispatchFixture(),driver=streamingDriver()
    let releaseProgress!:()=>void,progressEntered=false;const gate=new Promise<void>(r=>{releaseProgress=r}),original=PostgresPrivateTaskStore.prototype.writeProgress
    const spy=vi.spyOn(PostgresPrivateTaskStore.prototype,'writeProgress').mockImplementation(async function(this:PostgresPrivateTaskStore,...args) {
      if(args[1]===3) {progressEntered=true;await gate}
      return original.apply(this,args)
    })
    try {
      // Make the rejected progress write observe cancellation before heartbeat.
      await publicWorker(driver.factory,15000,4000)
      const running=await publicTask(next),path=next.path+'/tasks/'+running.id
      await eventually(()=>progressEntered);expect(driver.submits).toBe(1)
      expect((await request(path+'/control',{type:'cancel',request_id:'cancel-running'})).status).toBe(200)
      releaseProgress()
      await eventually(async()=> (await jobs().get(running.id)).state==='cancelled')
      expect((await jobs().attempts(queued.id))).toHaveLength(0);expect(driver.submits).toBe(1)
      expect((await jobs().attempts(running.id))[0].state).toBe('cancelled')
    } finally {releaseProgress();driver.release();spy.mockRestore()}
  })
  it('rejects stale progress and cross-tenant reads, and publishes terminal progress atomically with history',async()=> {
    const f=await dispatchFixture();taskAdmissionAvailable=true;const task=await publicTask(f),claim=(await jobs().claim('progress-worker',60000,'private-cloud'))!
    await jobs().start(claim.lease)
    await privateTasks().writeProgress(claim.lease,2,[{role:'assistant',content:'visible'}],'running')
    await privateTasks().writeProgress(claim.lease,2,[{role:'assistant',content:'visible'}],'running')
    await expect(privateTasks().writeProgress(claim.lease,1,[],'running')).rejects.toMatchObject({statusCode:409})
    await expect(privateTasks(bobScope).get(f.agent.id,f.session!.id,task.id)).rejects.toMatchObject({statusCode:404})
    expect(await database.withScope(otherScope,async c=>(await c.query('SELECT * FROM public.execution_progress')).rows)).toEqual([])
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.execution_progress SET attempt=9"))).rejects.toMatchObject({code:'42501'})
    await owner.query(`CREATE FUNCTION public.fail_progress_fixture() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'fixture'; END$$;
      CREATE TRIGGER fail_progress_fixture BEFORE UPDATE ON public.execution_progress FOR EACH ROW EXECUTE FUNCTION public.fail_progress_fixture()`)
    try {
      await expect(jobs().publish(claim.lease,{state:'completed',messages:[{role:'assistant',content:'final'}]})).rejects.toThrow()
      expect((await jobs().get(task.id)).state).toBe('running');expect((await conversations().history(f.agent.id,f.session!.id)).items).toEqual([])
    } finally {await owner.query('DROP TRIGGER fail_progress_fixture ON public.execution_progress; DROP FUNCTION public.fail_progress_fixture()')}
    await jobs().publish(claim.lease,{state:'completed',messages:[{role:'assistant',content:'final'}]})
    expect((await privateTasks().get(f.agent.id,f.session!.id,task.id)).task.snapshot).toMatchObject({phase:'completed',final_text:'final'})
    await expect(privateTasks().writeProgress(claim.lease,3,[],'running')).rejects.toMatchObject({statusCode:409})
  })
  it('retains interrupted progress after lease recovery and never resubmits a started attempt',async()=> {
    const f=await dispatchFixture();taskAdmissionAvailable=true;const task=await publicTask(f),claim=(await jobs().claim('lost-worker',1000,'private-cloud'))!
    await jobs().start(claim.lease);await privateTasks().writeProgress(claim.lease,1,[{role:'assistant',content:'before crash'}],'running')
    await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[task.id])
    await maintenance.recoverExpired();const driver=runtimeFixtureDriver();await publicWorker(driver.factory)
    expect((await privateTasks().get(f.agent.id,f.session!.id,task.id)).task).toMatchObject({state:'interrupted',snapshot:{output:'before crash',phase:'interrupted'}})
    expect(await maintenance.privateDispatchScopes()).toEqual([]);expect(driver.submit).not.toHaveBeenCalled()
  })
  it('revalidates JWT token versions during an open SSE connection',async()=> {
    const f=await dispatchFixture();taskAdmissionAvailable=true;const task=await publicTask(f),stream=await taskStream(f.path+'/tasks/'+task.id+'/events')
    try {
      await eventually(()=>stream.text.includes(task.id))
      await owner.query('UPDATE public.users SET token_version=token_version+1 WHERE id=$1',[alice.id])
      await stream.done
      expect((await request(f.path+'/tasks/'+task.id)).status).toBe(401)
    } finally {await stream.close();await owner.query('UPDATE public.users SET token_version=token_version-1 WHERE id=$1',[alice.id])}
  })
  it('runs a real Pi task from client conversation creation through public HTTP dispatch and durable completion',async()=> {
    behavior='sdk-stream';expect(()=>getDatabase()).toThrow()
    const created=await request('/agents',{name:'Public HTTP Agent',harness_kind:'pi'});expect(created.status).toBe(201);const agent=await created.json()
    const sessionResponse=await request('/agents/'+agent.id+'/conversations',{request_id:'real-pi-session'});expect(sessionResponse.status).toBe(201);const session=await sessionResponse.json()
    expect(session).toMatchObject({execution_kind:'hub-loop',shared:true,storage:'hub'})
    const provider=await models.forScope(aliceScope).create({name:'HTTP model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await bindings().bind(agent.id,0,provider.id,'model-a')
    const base='/agents/'+agent.id+'/sessions/'+session.id,path=base+'/execution'
    const initial=await (await request(path)).json()
    expect(initial).toMatchObject({settings_version:1,settings:{enabled:true,permission_mode:'request'}})
    const selected=await request(path+'/sandbox',{version:initial.settings_version,enabled:true,read_only:false,permission_mode:'full'});expect(selected.status).toBe(200)
    const consent=(await selected.json()).binding.consent_id
    await publicWorker(undefined,120000)
    expect((await (await request(path)).json()).available).toBe(true)
    const submitted=await request(path+'/tasks',{request_id:'real-pi-task',message:'Describe the SQL task',expected_consent_id:consent});expect(submitted.status).toBe(200);const task=await submitted.json()
    await eventually(async()=>['completed','failed','interrupted'].includes((await jobs().get(task.id)).state),120000)
    const result=await (await request(path+'/tasks/'+task.id)).json()
    expect(result.state).toBe('completed');expect(result.snapshot.final_text).toBe('SQL runtime answer')
    const conversation=await (await request('/agents/'+agent.id+'/conversation?session_id='+session.id)).json()
    expect(conversation.current).toMatchObject({id:session.id,title:'Describe the SQL task',execution_kind:'hub-loop'})
    expect(conversation.messages.items.some((m:{content:string})=>m.content==='SQL runtime answer')).toBe(true)
    expect(conversation.messages.items.every((m:{run_id:string;run_state:string})=>m.run_id===task.id&&m.run_state==='completed')).toBe(true)
    expect(received).toHaveLength(1);expect((await jobs().attempts(task.id))).toHaveLength(1)
  },150000)
})
describe('PostgreSQL device identity and workspace consent',()=>{
  const devices=(scope=aliceScope)=>new PostgresDeviceStore(database,scope)
  const caps=()=>desktopNodeCapabilities(['pi'],'win32',true,true,true,true)
  const register=()=>devices().register('desktop-'+randomUUID(),'我的电脑',caps())
  const consent=(agentId:string)=>({agentId,workspaceRef:'local:project',workspaceName:'本机项目',readOnly:true,projectMemory:false,fileAccess:true,enabled:true,version:0})
  const deviceRequest=(node:{nodeId:string;epoch:string;token:string},suffix:string,body?:unknown,token=aliceToken)=>fetch(origin+'/api/hub/runtime/nodes/'+node.nodeId+suffix,{
    method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','x-synbeat-node-epoch':node.epoch,'x-synbeat-node-token':node.token},body:JSON.stringify(body??{})})
  it('registers through HTTP and requires both account and current device credentials',async()=>{
    const body={version:2,deviceId:'desktop-'+randomUUID(),name:'HTTP laptop',capabilities:caps()}
    expect((await request('/hub/runtime/nodes/register',body,'POST','')).status).toBe(401)
    const response=await request('/hub/runtime/nodes/register',body),node=await response.json()
    expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toBe('no-store')
    expect(node).toMatchObject({version:2,nativeIdentity:{organizationId:aliceScope.organizationId,ownerUserId:alice.id,publicUserId:alice.publicId}})
    expect(node.publicKey).toContain('PUBLIC KEY')
    expect((await deviceRequest(node,'/heartbeat')).status).toBe(200)
    expect((await deviceRequest(node,'/heartbeat',{},bobToken)).status).toBe(403)
    expect((await deviceRequest({...node,token:'x'.repeat(43)},'/revoke')).status).toBe(403)
    const reconnected=await (await request('/hub/runtime/nodes/register',body)).json()
    expect((await deviceRequest(node,'/revoke')).status).toBe(403)
    expect((await deviceRequest(reconnected,'/heartbeat')).status).toBe(200)
    expect((await deviceRequest(reconnected,'/revoke')).status).toBe(200)
    expect((await deviceRequest(reconnected,'/heartbeat')).status).toBe(403)
  })
  it('enforces versioned HTTP consent and owner-only offline revocation',async()=>{
    const f=await settingsFixture(),node=await register(),path='/hub/runtime/nodes'
    const body={agent_id:f.agent.id,workspace_ref:'local:project',workspace_name:'Project',read_only:true,project_memory:false,file_access:true,enabled:true,version:0}
    const response=await deviceRequest(node,'/agent-workspaces',body),grant=await response.json()
    expect(response.status).toBe(200);expect(grant).toMatchObject({version:1,usable:true})
    expect((await deviceRequest(node,'/agent-workspaces',body)).status).toBe(409)
    expect((await deviceRequest(node,'/agent-workspaces',{...body,version:1,grant_id:grant.grant_id,enabled:false})).status).toBe(200)
    const list=await request(path+'/agents/'+f.agent.id+'/workspaces')
    expect(list.status).toBe(200);expect((await list.json()).items[0].usable).toBe(false)
    expect((await request(path+'/agents/'+f.agent.id+'/workspaces',undefined,'GET',bobToken)).status).toBe(404)
    expect((await request(path+'/'+node.nodeId,{epoch:node.epoch},'DELETE',bobToken)).status).toBe(404)
    expect((await request(path+'/'+node.nodeId,{epoch:randomUUID()},'DELETE')).status).toBe(409)
    expect((await request(path+'/'+node.nodeId,{epoch:node.epoch},'DELETE')).status).toBe(200)
    expect((await deviceRequest(node,'/heartbeat')).status).toBe(403)
  })
  it('rejects malformed HTTP bodies and bounded pagination without advertising execution',async()=>{
    expect((await request('/hub/runtime/nodes?limit=201')).status).toBe(422)
    expect((await request('/hub/runtime/nodes?after=not-a-cursor')).status).toBe(422)
    expect((await request('/hub/runtime/nodes/register',{version:2,deviceId:'x',name:'x',capabilities:{},extra:true})).status).toBe(422)
    expect((await request('/hub/runtime/nodes/register',{name:'x'.repeat(20000)})).status).toBe(413)
    const node=await register()
    // Registration is not a task queue; no empty-success compatibility poll.
    expect((await deviceRequest(node,'/poll',{commandCursors:{}})).status).toBe(404)
    expect((await (await request('/hub/runtime/nodes')).json()).items).toHaveLength(1)
  })
  it('revokes workspace consent without requiring the offline device and rejects stale reauthorization',async()=>{
    const f=await settingsFixture(),node=await register(),input=consent(f.agent.id),grant=await devices().authorize(node,input)
    const path='/hub/runtime/nodes/agents/'+f.agent.id+'/workspaces/'+grant.id,body={version:grant.version,grant_id:grant.grant_id}
    expect((await request(path,body,'DELETE',bobToken)).status).toBe(404)
    expect((await request(path,{...body,version:2},'DELETE')).status).toBe(409)
    await database.withScope(aliceScope,c=>c.query("UPDATE public.execution_devices SET heartbeat_at=clock_timestamp()-interval '1 hour' WHERE id=$1",[node.nodeId]))
    expect((await devices().list()).items[0].online).toBe(false)
    const response=await request(path,body,'DELETE'),revoked=await response.json()
    expect(response.status).toBe(200);expect(revoked.version).toBe(2)
    expect((await devices().grants(f.agent.id)).items[0].usable).toBe(false)
    await expect(devices().authorize(node,{...input,version:1,grantId:grant.grant_id})).rejects.toMatchObject({statusCode:409})
    expect((await devices().authorize(node,{...input,version:2,grantId:revoked.grant_id})).version).toBe(3)
  })
  it('does not issue file consent when the registered device lacks file capabilities',async()=>{
    const f=await settingsFixture(),node=await devices().register('desktop-'+randomUUID(),'No files',desktopNodeCapabilities(['pi'],'win32',true,true,false,true))
    await expect(devices().authorize(node,consent(f.agent.id))).rejects.toMatchObject({statusCode:409})
    expect((await devices().grants(f.agent.id)).items).toEqual([])
    expect((await devices().authorize(node,{...consent(f.agent.id),fileAccess:false})).usable).toBe(true)
  })
  it('rotates one device epoch on reconnect and never stores or lists the bearer token',async()=>{
    const id='desktop-'+randomUUID(),first=await devices().register(id,'Windows',caps())
    await devices().heartbeat(first)
    const second=await devices().register(id,'Windows renamed',caps())
    expect(second.nodeId).toBe(first.nodeId);expect(second.epoch).not.toBe(first.epoch)
    await expect(devices().heartbeat(first)).rejects.toMatchObject({statusCode:403})
    expect((await devices().list()).items).toMatchObject([{id:first.nodeId,name:'Windows renamed',online:true}])
    const rows=(await database.withScope(aliceScope,c=>c.query('SELECT * FROM public.execution_devices'))).rows
    expect(rows).toHaveLength(1)
    expect(JSON.stringify(rows)).not.toContain(first.token);expect(JSON.stringify(rows)).not.toContain(second.token)
    expect(JSON.stringify(await devices().list())).not.toContain('token_hash')
  })
  it('snapshots validated inputs before waiting for database transactions',async()=>{
    const capabilities=caps(),pending=devices().register('desktop-'+randomUUID(),'Snapshot',capabilities)
    Object.assign(capabilities,{deviceFiles:999})
    const node=await pending
    expect((await database.withScope(aliceScope,c=>c.query('SELECT capabilities FROM public.execution_devices WHERE id=$1',[node.nodeId]))).rows[0].capabilities.deviceFiles).toBe(1)
    const heartbeat=devices().heartbeat(node)
    node.token='x'.repeat(43)
    await expect(heartbeat).resolves.toMatchObject({leaseMs:45000})
  })
  it('isolates devices and space grants by user and organization even with unfiltered SQL',async()=>{
    const f=await settingsFixture(),node=await register(),grant=await devices().authorize(node,consent(f.agent.id))
    expect(grant).toMatchObject({version:1,usable:true,read_only:true})
    expect((await devices(bobScope).list()).items).toEqual([])
    expect((await devices(otherScope).list()).items).toEqual([])
    await expect(devices(bobScope).heartbeat(node)).rejects.toMatchObject({statusCode:403})
    await expect(devices(bobScope).grants(f.agent.id)).rejects.toMatchObject({statusCode:404})
    for(const table of ['execution_devices','device_workspace_grants']){
      expect((await database.withScope(bobScope,c=>c.query('SELECT * FROM public.'+table))).rows).toEqual([])
      expect((await database.withScope(otherScope,c=>c.query('SELECT * FROM public.'+table))).rows).toEqual([])
    }
  })
  it('renews only matching local folders and respects folder and device revocation',async()=>{
    const f=await settingsFixture(),id='desktop-'+randomUUID(),connect=()=>devices().register(id,'Laptop',caps())
    const first=await connect(),input={...consent(f.agent.id),workspaceRef:'local-space:'+randomUUID()}
    const grant=await devices().authorize(first,input)
    const item={id:grant.id,agent_id:f.agent.id,workspace_ref:input.workspaceRef,read_only:true,project_memory:false,file_access:true}
    await devices().revokeAuthenticated(first)
    const next=await connect()
    await expect(devices().restoreWorkspaces(next,[{...item,read_only:false}])).resolves.toEqual({restored:0})
    await expect(devices().restoreWorkspaces(next,[item])).resolves.toEqual({restored:1})
    expect((await devices().grants(f.agent.id)).items[0]).toMatchObject({usable:true,version:grant.version,grant_id:grant.grant_id})
    await devices().revokeWorkspace(f.agent.id,grant.id,grant.version,grant.grant_id)
    const third=await connect()
    await expect(devices().restoreWorkspaces(third,[item])).resolves.toEqual({restored:0})
    const disabled=(await devices().grants(f.agent.id)).items[0]
    await devices().authorize(third,{...input,version:disabled.version,grantId:disabled.grant_id})
    await devices().revoke(third.nodeId,third.epoch)
    const fourth=await connect()
    await expect(devices().restoreWorkspaces(fourth,[item])).resolves.toEqual({restored:0})
  })
  it('keeps workspace consent inactive on registration alone',async()=>{
    const f=await settingsFixture(),id='desktop-'+randomUUID(),node=await devices().register(id,'Laptop',caps()),input=consent(f.agent.id)
    const first=await devices().authorize(node,input),next=await devices().register(id,'Laptop',caps())
    expect((await devices().grants(f.agent.id)).items[0].usable).toBe(false)
    await expect(devices().authorize(next,input)).rejects.toMatchObject({statusCode:409})
    const restored=await devices().authorize(next,{...input,version:first.version,grantId:first.grant_id})
    expect(restored).toMatchObject({version:2,usable:true});expect(restored.grant_id).not.toBe(first.grant_id)
    await expect(devices().revoke(next.nodeId,node.epoch)).rejects.toMatchObject({statusCode:409})
    await devices().revoke(next.nodeId,next.epoch)
    await expect(devices().heartbeat(next)).rejects.toMatchObject({statusCode:403})
    expect((await devices().grants(f.agent.id)).items[0].usable).toBe(false)
  })
  it('serializes parallel registration and rejects concurrent stale consent writes',async()=>{
    const f=await settingsFixture(),id='desktop-'+randomUUID()
    const nodes=await Promise.all([devices().register(id,'A',caps()),devices().register(id,'B',caps())])
    expect(nodes[0].nodeId).toBe(nodes[1].nodeId)
    const checks=await Promise.allSettled(nodes.map(node=>devices().heartbeat(node)))
    expect(checks.filter(result=>result.status==='fulfilled')).toHaveLength(1)
    const node=nodes[checks.findIndex(result=>result.status==='fulfilled')]
    const writes=await Promise.allSettled([devices().authorize(node,consent(f.agent.id)),devices().authorize(node,consent(f.agent.id))])
    expect(writes.filter(result=>result.status==='fulfilled')).toHaveLength(1)
    expect((await devices().grants(f.agent.id)).items).toHaveLength(1)
  })
  it('does not revive device credentials after membership removal and rejoin or password reset',async()=>{
    const f=await settingsFixture(),node=await register()
    await devices().authorize(node,consent(f.agent.id))
    await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id=$1 AND user_id=$2",[aliceScope.organizationId,alice.id])
    await expect(devices().heartbeat(node)).rejects.toMatchObject({statusCode:403})
    await owner.query("UPDATE public.memberships SET status='active' WHERE organization_id=$1 AND user_id=$2",[aliceScope.organizationId,alice.id])
    await expect(devices().heartbeat(node)).rejects.toMatchObject({statusCode:403})
    expect((await devices().list()).items[0].online).toBe(false)
    expect((await devices().grants(f.agent.id)).items[0].usable).toBe(false)
    const fresh=await register()
    await owner.query('UPDATE public.users SET token_version=token_version+1 WHERE id=$1',[alice.id])
    try{await expect(devices().heartbeat(fresh)).rejects.toMatchObject({statusCode:403})}
    finally{await owner.query('UPDATE public.users SET token_version=token_version-1 WHERE id=$1',[alice.id])}
  })
  it('paginates device and workspace lists without silently truncating them',async()=>{
    const f=await settingsFixture(),nodes=[await register(),await register(),await register()]
    for(const node of nodes)await devices().authorize(node,consent(f.agent.id))
    const first=await devices().list(2),second=await devices().list(2,first.next_cursor!)
    expect(first.items).toHaveLength(2);expect(second.items).toHaveLength(1);expect(second.next_cursor).toBeNull()
    expect(new Set([...first.items,...second.items].map(row=>row.id)).size).toBe(3)
    const grants=await devices().grants(f.agent.id,2),rest=await devices().grants(f.agent.id,2,grants.next_cursor!)
    expect(grants.items).toHaveLength(2);expect(rest.items).toHaveLength(1);expect(rest.next_cursor).toBeNull()
  })
  it('rejects unsupported capabilities and arbitrary host paths without persisting grants',async()=>{
    expect(()=>devices().register('desktop-'+randomUUID(),'Laptop',{...caps(),sandbox:'unrestricted'})).toThrow()
    const f=await settingsFixture(),node=await register()
    expect(()=>devices().authorize(node,{...consent(f.agent.id),workspaceRef:'C:\\private'})).toThrow()
    expect((await devices().grants(f.agent.id)).items).toEqual([])
  })
})

describe('PostgreSQL native runtime source selection',()=>{
  const native=(scope=aliceScope)=>new PostgresNativeRuntimeStore(database,scope)
  async function connected(scope=aliceScope){
    const deviceId='desktop-'+randomUUID(),devices=new PostgresDeviceStore(database,scope)
    const node=await devices.register(deviceId,'Native laptop',desktopNodeCapabilities(['pi'],'win32',true,true,true,true))
    return {deviceId,node,connection:await native(scope).register(deviceId,'codex'),devices}
  }
  it('registers idempotently and exposes only the current owner and organization connections',async()=>{
    const f=await connected(),second=await native().register(f.deviceId,'codex')
    expect(second.id).toBe(f.connection.id);expect(second).toMatchObject({status:'online'})
    expect((await native(bobScope).list()).items).toEqual([]);expect((await native(otherScope).list()).items).toEqual([])
    await expect(native(bobScope).revoke(f.connection.id)).rejects.toMatchObject({statusCode:404})
    const rows=(await database.withScope(bobScope,c=>c.query('SELECT * FROM public.native_runtime_connections'))).rows
    expect(rows).toEqual([])
    await f.devices.revoke(f.node.nodeId,f.node.epoch)
    expect((await native().list()).items[0].host.online).toBe(false)
    await expect(native().register(f.deviceId,'codex')).rejects.toMatchObject({statusCode:409})
  })
  it('creates and edits a native agent atomically and exposes its runtime in summary and detail',async()=>{
    const n=await connected(),name='Connector '+randomUUID()
    const runtime_binding={connection_id:n.connection.id,expected_revision:0}
    const created=await request('/agents',{name,runtime_binding})
    expect(created.status).toBe(201)
    const agent=await created.json() as any
    const expected={id:agent.id,nativeRuntimeConnectionId:n.connection.id,nativeRuntimeRevision:1,nativeHarness:'codex'}
    expect(agent).toMatchObject(expected)
    const list=await (await request('/agents?view=summary',undefined,'GET')).json() as any
    expect(list.items).toEqual(expect.arrayContaining([expect.objectContaining(expected)]))
    const path='/agents/'+agent.id
    const patch={expected_revision:agent.revision,name:'Changed',runtime_binding:{connection_id:null,expected_revision:1}}
    expect((await request(path,{...patch,expected_revision:agent.revision+1},'PATCH')).status).toBe(409)
    expect(await (await request(path,undefined,'GET')).json()).toMatchObject({...expected,name})
    const updated=await request(path,patch,'PATCH')
    expect(updated.status).toBe(200)
    expect(await updated.json()).toMatchObject({nativeRuntimeConnectionId:null,nativeRuntimeRevision:2,nativeHarness:null})
  })
  it('keeps the agent native binding when creating a conversation instead of selecting cloud',async()=>{
    const f=await settingsFixture(),n=await connected()
    await native().bind(f.agent.id,n.connection.id,0)
    for(const revoked of [false,true]){
      if(revoked)await native().revoke(n.connection.id)
      const response=await request(`/agents/${f.agent.id}/conversations`,{request_id:'native-own-environment-'+revoked})
      expect(response.status).toBe(201)
      const session=await response.json()
      expect((await settings().get(f.agent.id,session.id)).settings).toBeNull()
      expect((await native().binding(f.agent.id)).access?.connectionId).toBe(n.connection.id)
    }
  })
  it('retains native selection after revocation and requires explicit versioned managed selection',async()=>{
    const f=await settingsFixture(),n=await connected(),path='/agents/'+f.agent.id+'/runtime-binding'
    const response=await request(path,{connection_id:n.connection.id,expected_revision:0},'PUT'),binding=await response.json()
    expect(response.status).toBe(200);expect(binding).toMatchObject({revision:1,access:{connectionId:n.connection.id}})
    await native().revoke(n.connection.id)
    expect((await native().binding(f.agent.id)).connection?.status).toBe('revoked')
    await expect(jobs().enqueue({requestId:randomUUID(),prompt:'must not bill',target:{sessionId:f.session!.id}})).rejects.toMatchObject({statusCode:404})
    expect((await request(path,{connection_id:null,expected_revision:0},'PUT')).status).toBe(409)
    expect((await request(path,{connection_id:null,expected_revision:1},'PUT')).status).toBe(200)
    expect((await jobs().enqueue({requestId:randomUUID(),prompt:'explicit managed selection',target:{sessionId:f.session!.id}})).state).toBe('queued')
  })
  it('does not switch a private or another member requested room task while it is active',async()=>{
    for(const group of [false,true]){
      const f=await fixture(group),n=await connected(f.ownerScope)
      await expect(native(f.ownerScope).bind(f.agent.id,n.connection.id,0)).rejects.toMatchObject({statusCode:409})
      await jobs(f.actorScope).complete(f.claim.lease)
      expect((await native(f.ownerScope).bind(f.agent.id,n.connection.id,0)).revision).toBe(1)
      await expect(jobs(f.actorScope).enqueue({requestId:randomUUID(),prompt:'no managed fallback',target:group?{roomId:f.room!.id,agentId:f.agent.id}:{sessionId:f.session!.id}})).rejects.toMatchObject({statusCode:404})
    }
  })
  it('serializes source changes with concurrent cloud admission',async()=>{
    const f=await settingsFixture(),n=await connected()
    const outcomes=await Promise.allSettled([
      native().bind(f.agent.id,n.connection.id,0),
      jobs().enqueue({requestId:randomUUID(),prompt:'race',target:{sessionId:f.session!.id}}),
    ])
    expect(outcomes.filter(result=>result.status==='fulfilled')).toHaveLength(1)
    const rows=(await database.withScope(aliceScope,c=>c.query("SELECT id FROM public.execution_jobs WHERE agent_id=$1 AND state='queued'",[f.agent.id]))).rows
    const binding=await native().binding(f.agent.id)
    expect(Boolean(binding.access)).toBe(rows.length===0)
  })
  it('validates HTTP inputs, ownership and connection pagination',async()=>{
    const first=await connected(),second=await connected(),path='/hub/runtime/native-connections'
    const response=await request(path+'?limit=1'),page=await response.json(),rest=await (await request(path+'?limit=1&after='+page.next_cursor)).json()
    expect(response.headers.get('cache-control')).toBe('no-store');expect(page.items).toHaveLength(1);expect(rest.items).toHaveLength(1)
    expect(new Set([...page.items,...rest.items].map(item=>item.id))).toEqual(new Set([first.connection.id,second.connection.id]))
    expect(rest.next_cursor).toBeNull()
    expect((await request(path,{device_id:first.deviceId,harness_kind:'codex'})).status).toBe(201)
    expect((await request(path,{device_id:first.deviceId,harness_kind:'anything'})).status).toBe(422)
    const agent=await conversations().createAgent({name:'Private',harnessKind:'pi'})
    expect((await request('/agents/'+agent.id+'/runtime-binding',undefined,'GET',bobToken)).status).toBe(404)
    await expect(native(bobScope).bind(agent.id,first.connection.id,0)).rejects.toMatchObject({statusCode:404})
    expect((await request(path+'/'+first.connection.id,undefined,'DELETE')).status).toBe(200)
  })
  it('cannot bind a device identity from before an organization removal and rejoin',async()=>{
    const f=await settingsFixture(),n=await connected()
    await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id=$1 AND user_id=$2",[aliceScope.organizationId,alice.id])
    await owner.query("UPDATE public.memberships SET status='active' WHERE organization_id=$1 AND user_id=$2",[aliceScope.organizationId,alice.id])
    expect((await native().list()).items[0].host.online).toBe(false)
    await expect(native().bind(f.agent.id,n.connection.id,0)).rejects.toMatchObject({statusCode:409})
  })
})

describe('PostgreSQL device roster',()=>{
  const devices=(scope=aliceScope)=>new PostgresDeviceStore(database,scope)
  it('paginates computers, grants and phones with one cursor and preserves revoked consent status',async()=>{
    const agent=await conversations().createAgent({name:'Roster',harnessKind:'pi'})
    const deviceId='desktop-'+randomUUID(),caps=desktopNodeCapabilities(['pi'],'win32',true,true,true,true)
    const node=await devices().register(deviceId,'Office',caps)
    const grant=await devices().authorize(node,{agentId:agent.id,workspaceRef:'project',workspaceName:'Project',readOnly:true,projectMemory:false,fileAccess:true,enabled:true,version:0})
    const phone=randomUUID();await devices().touchPhone(phone,'android')
    const pages=[];let after:string|undefined
    do{const result=await devices().roster(1,after);pages.push(result);after=result.next_cursor??undefined}while(after)
    expect(pages).toHaveLength(3)
    expect(pages.flatMap(p=>p.computers)).toMatchObject([{id:node.nodeId,online:true}])
    expect(pages.flatMap(p=>p.grants)).toMatchObject([{id:grant.id,usable:true,online:true,version:1,grant_id:grant.grant_id}])
    expect(pages.flatMap(p=>p.phones)).toMatchObject([{id:phone,online:true}])
    expect(await devices(bobScope).roster()).toMatchObject({computers:[],grants:[],phones:[]})
    expect(await devices(otherScope).roster()).toMatchObject({computers:[],grants:[],phones:[]})
    await devices().register(deviceId,'Office',caps)
    expect((await devices().roster()).grants[0]).toMatchObject({usable:false,online:false})
    expect(()=>devices().roster(1,'c:invalid')).toThrowError(expect.objectContaining({statusCode:422}))
  })
  it('serializes phone heartbeats and keeps a bounded owner-only presence history',async()=>{
    await Promise.all(Array.from({length:23},()=>devices().touchPhone(randomUUID(),'web')))
    const roster=await devices().roster(100)
    expect(roster.phones).toHaveLength(20)
    const phone=roster.phones[0].id
    await expect(devices().removePhone(phone)).rejects.toMatchObject({statusCode:409})
    await devices(bobScope).removePhone(phone)
    expect((await devices().roster()).phones).toHaveLength(20)
    await database.withScope(aliceScope,c=>c.query("UPDATE public.mobile_device_presence SET last_seen_at=clock_timestamp()-interval '2 minutes' WHERE device_id=$1",[phone]))
    await devices().removePhone(phone)
    expect((await devices().roster()).phones).toHaveLength(19)
  })
  it('supports organization-aware HTTP listing and CAS workspace revocation',async()=>{
    const agent=await conversations().createAgent({name:'HTTP roster',harnessKind:'pi'})
    const node=await devices().register('desktop-'+randomUUID(),'Office',desktopNodeCapabilities(['pi'],'win32',true,true,true,true))
    const grant=await devices().authorize(node,{agentId:agent.id,workspaceRef:'project',workspaceName:'Project',readOnly:true,projectMemory:false,fileAccess:false,enabled:true,version:0})
    const org='?organization_context='+encodeURIComponent(aliceScope.organizationId)
    for(const path of ['/hub/runtime/devices','/hub/runtime/nodes','/hub/runtime/native-connections',`/hub/runtime/nodes/agents/${agent.id}/workspaces`]){
      const response=await request(path+org);expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toBe('no-store')
    }
    expect((await request('/hub/runtime/devices?unknown=1')).status).toBe(422)
    const path=`/agents/${agent.id}/device-workspaces`
    expect((await (await request(path+org)).json()).items).toMatchObject([{id:grant.id,device_name:'Office',usable:true}])
    expect((await request(path+'/'+grant.id,{version:1,grant_id:randomUUID()},'DELETE')).status).toBe(409)
    expect((await request(path+'/'+grant.id,{version:1,grant_id:grant.grant_id},'DELETE')).status).toBe(200)
    expect((await (await request(path)).json()).items).toEqual([])
    const phone=randomUUID()
    expect((await request('/hub/runtime/devices/mobile-presence',{id:phone,platform:'android'})).status).toBe(200)
    expect((await request('/hub/runtime/devices/mobile-presence/'+phone,undefined,'DELETE')).status).toBe(409)
    expect((await request('/hub/runtime/devices/mobile-presence',{id:phone,platform:'unknown'})).status).toBe(422)
  })
})

describe('PostgreSQL device file control ledger',()=>{
  const files=(scope=aliceScope)=>new PostgresDeviceFileStore(database,scope)
  async function fixture(readOnly=false){
    const agent=await conversations().createAgent({name:'File owner '+randomUUID(),harnessKind:'pi'}),devices=new PostgresDeviceStore(database,aliceScope)
    const deviceId='desktop-'+randomUUID(),caps=desktopNodeCapabilities(['pi'],'win32',true,true,true,true)
    const node=await devices.register(deviceId,'File host',caps)
    const grant=await devices.authorize(node,{agentId:agent.id,workspaceRef:'project',workspaceName:'Project',readOnly,projectMemory:false,fileAccess:true,enabled:true,version:0})
    const input={requestId:randomUUID(),grantId:grant.id,operation:'edit' as const,path:'notes.txt',inputDigest:'a'.repeat(64)}
    return {agent,devices,deviceId,caps,node,grant,input}
  }
  it('persists admission across instances and allows only one claim and immutable report',async()=>{
    const f=await fixture(),task=await files().enqueue(f.input)
    expect((await files().enqueue(f.input)).id).toBe(task.id)
    const claims=(await Promise.all([files().claim(f.node),files().claim(f.node)])).flat()
    expect(claims).toHaveLength(1);expect(claims[0]).toMatchObject({id:task.id,path:'notes.txt',nodeEpoch:f.node.epoch,grantId:f.grant.id})
    expect(await files().input(f.node,task.id)).toBe(f.input.inputDigest)
    expect((await files().report(f.node,task.id,'b'.repeat(64))).state).toBe('completed')
    expect((await files().report(f.node,task.id,'b'.repeat(64))).state).toBe('completed')
    await expect(files().report(f.node,task.id,'c'.repeat(64))).rejects.toMatchObject({statusCode:409})
    expect(await files().claim(f.node)).toEqual([])
    await expect(files().enqueue({...f.input,path:'other.txt'})).rejects.toMatchObject({statusCode:409})
  })
  it('isolates owners and organizations and refuses read-only mutation and path traversal',async()=>{
    const f=await fixture(true)
    await expect(files().enqueue(f.input)).rejects.toMatchObject({statusCode:403})
    expect(()=>files().enqueue({...f.input,path:'../outside'})).toThrow()
    const task=await files().enqueue({...f.input,operation:'read',inputDigest:undefined})
    await expect(files(bobScope).inspect(task.id)).rejects.toMatchObject({statusCode:404})
    await expect(files(otherScope).inspect(task.id)).rejects.toMatchObject({statusCode:404})
    await expect(files(bobScope).enqueue({...f.input,requestId:randomUUID(),operation:'read',inputDigest:undefined})).rejects.toMatchObject({statusCode:404})
    await expect(files().report(f.node,task.id,'b'.repeat(64))).rejects.toMatchObject({statusCode:409})
  })
  it('persists unknown for a claimed mutation after revocation and refuses late success',async()=>{
    const f=await fixture(),task=await files().enqueue(f.input)
    await files().claim(f.node)
    await f.devices.revokeWorkspace(f.agent.id,f.grant.id,f.grant.version,f.grant.grant_id)
    await expect(files().report(f.node,task.id,'b'.repeat(64))).rejects.toMatchObject({statusCode:409})
    expect(await files().inspect(task.id)).toMatchObject({state:'unknown',accessible:false,requiresReview:true,resultDigest:null})
    expect(await files().claim(f.node)).toEqual([])
  })
  it('cancels undelivered work and marks interrupted writes uncertain without replay',async()=>{
    const f=await fixture(),queued=await files().enqueue(f.input)
    expect((await files().cancel(queued.id)).state).toBe('cancelled')
    const claimed=await files().enqueue({...f.input,requestId:randomUUID()})
    await files().claim(f.node)
    expect((await files().cancel(claimed.id)).state).toBe('unknown')
    await expect(files().input(f.node,claimed.id)).rejects.toMatchObject({statusCode:409})
    expect(await files().claim(f.node)).toEqual([])
  })
  it('invalidates old epochs and expires requests using database time',async()=>{
    const f=await fixture(),task=await files().enqueue(f.input)
    await files().claim(f.node)
    const replacement=await f.devices.register(f.deviceId,'File host',f.caps)
    await expect(files().report(f.node,task.id,'b'.repeat(64))).rejects.toMatchObject({statusCode:403})
    expect(await files().claim(replacement)).toEqual([])
    expect((await files().inspect(task.id)).state).toBe('unknown')
    const fresh=await fixture(),read=await files().enqueue({...fresh.input,operation:'read',inputDigest:undefined})
    await files().claim(fresh.node)
    await database.withScope(aliceScope,c=>c.query("UPDATE public.device_file_requests SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[read.id]))
    expect(await files(bobScope).recoverExpired()).toBe(0)
    await maintenance.claimFileCleanup()
    expect(await files().recoverExpired()).toBe(0)
    expect(await files().inspect(read.id)).toMatchObject({state:'cancelled',accessible:false,requiresReview:false})
  })
  it('bounds concurrent pending requests without allowing parallel admissions to bypass the quota',async()=>{
    const f=await fixture()
    const results=await Promise.allSettled(Array.from({length:12},()=>files().enqueue({...f.input,requestId:randomUUID()})))
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(8)
    expect(results.filter(r=>r.status==='rejected')).toHaveLength(4)
    const claims=await files().claim(f.node,4)
    expect(claims).toHaveLength(2)
    expect(await files().claim(f.node,4)).toEqual([])
    await files().report(f.node,claims[0].id,'b'.repeat(64))
    expect(await files().claim(f.node,4)).toHaveLength(1)
  })
  it('stores payload bytes outside SQL and rechecks authority after a slow read',async()=>{
    const f=await fixture(),bytes=Buffer.from('synthetic file input'),hash=createHash('sha256').update(bytes).digest('hex')
    const task=await files().enqueue({...f.input,inputDigest:hash}),objects=new Map<string,Buffer>()
    let afterGet:(()=>Promise<void>)|undefined=undefined
    const blobs:BlobBackend={name:'local',async put(kind,filename,data){
      const sha256=createHash('sha256').update(data).digest('hex'),ref=kind+'/'+sha256.slice(0,24)+'.bin'
      objects.set(ref,Buffer.from(data));return {ref,path:ref,kind,size:data.length,sha256}
    },async get(ref){const bytes=objects.get(ref)??null;await afterGet?.();return bytes},async removeTransfer(ref){objects.delete(ref)}}
    const payloads=new PostgresDeviceFilePayloads(files(),blobs)
    await payloads.put(task.id,'input',bytes)
    expect(await files().claim(f.node)).toHaveLength(1)
    expect((await new PostgresDeviceFilePayloads(files(),blobs).get(task.id,'input',f.node)).equals(bytes)).toBe(true)
    const result=Buffer.from('synthetic validated result'),receipt=await payloads.put(task.id,'result',result,f.node)
    await files().report(f.node,task.id,receipt.sha256)
    expect((await payloads.get(task.id,'result')).equals(result)).toBe(true)
    await expect(new PostgresDeviceFilePayloads(files(bobScope),blobs).get(task.id,'result')).rejects.toMatchObject({statusCode:404})
    afterGet=()=>f.devices.revokeWorkspace(f.agent.id,f.grant.id,f.grant.version,f.grant.grant_id).then(()=>{})
    await expect(payloads.get(task.id,'result')).rejects.toMatchObject({statusCode:409})
  })
  it('round-trips HTTP uploads and downloads through independent desktop polling without the legacy body limit',async()=>{
    const f=await fixture(),base=`/workspace/workspaces/device-files:${f.grant.id}/files`,nodeBase=`/hub/runtime/nodes/${f.node.nodeId}/files`
    const nodeRequest=(path:string,body:unknown)=>fetch(origin+'/api'+nodeBase+path,{method:'POST',headers:{Authorization:'Bearer '+aliceToken,'Content-Type':'application/json','x-synbeat-node-epoch':f.node.epoch,'x-synbeat-node-token':f.node.token},body:JSON.stringify(body)})
    const bytes=Buffer.alloc(20000,97),form=new FormData();form.append('file',new Blob([bytes]),'test.txt');form.append('path','')
    const waiting=fetch(origin+'/api'+base,{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:form})
    let claimed:any
    await vi.waitFor(async()=>{const response=await nodeRequest('/poll',{version:1,busy:[]});expect(response.status).toBe(200);const page=await response.json();if(page.items.length)claimed=page.items[0];expect(claimed).toBeTruthy()},{timeout:10000})
    const input=await nodeRequest('/'+claimed.id+'/input',{});expect(input.status).toBe(200)
    expect(Buffer.from((await input.json()).base64,'base64').equals(bytes)).toBe(true)
    expect((await nodeRequest('/'+claimed.id+'/result',{kind:'upload',path:'test.txt',size:bytes.length})).status).toBe(200)
    const uploaded=await waiting;expect(uploaded.status).toBe(200);expect(await uploaded.json()).toMatchObject({kind:'upload',path:'test.txt',size:20000})
    claimed=undefined
    const download=request(base+'/download?path=test.txt')
    await vi.waitFor(async()=>{const page=await (await nodeRequest('/poll',{version:1,busy:[]})).json();if(page.items.length)claimed=page.items[0];expect(claimed).toBeTruthy()},{timeout:10000})
    expect((await nodeRequest('/'+claimed.id+'/result',{kind:'download',filename:'test.txt',base64:bytes.toString('base64')})).status).toBe(200)
    const downloaded=await download;expect(downloaded.status).toBe(200);expect(Buffer.from(await downloaded.arrayBuffer()).equals(bytes)).toBe(true)
    claimed=undefined
    const edit=request(base+'/content',{path:'test.txt',content:'changed',expected_content:bytes.toString()},'PUT')
    await vi.waitFor(async()=>{const page=await (await nodeRequest('/poll',{version:1,busy:[]})).json();if(page.items.length)claimed=page.items[0];expect(claimed).toBeTruthy()},{timeout:10000})
    expect(await (await nodeRequest('/'+claimed.id+'/input',{})).json()).toEqual({content:'changed',expectedContent:bytes.toString()})
    expect((await nodeRequest('/'+claimed.id+'/result',{kind:'edit',path:'test.txt',size:7})).status).toBe(200)
    expect((await edit).status).toBe(200)
    expect((await request(base+'/read?path=test.txt',undefined,'GET',bobToken)).status).toBe(404)
    expect((await nodeRequest('/poll',{version:1,busy:[],unexpected:true})).status).toBe(422)
  })
  it('does not dispatch a mutation until its input object is ready',async()=>{
    const f=await fixture(),bytes=Buffer.from('prepared input'),inputDigest=createHash('sha256').update(bytes).digest('hex')
    const task=await files().enqueue({...f.input,inputDigest},true)
    expect(await files().claim(f.node)).toEqual([])
    await new PostgresDeviceFilePayloads(files(),appBlobs).put(task.id,'input',bytes)
    expect(await files().claim(f.node)).toHaveLength(1)
  })
  it('retains failed-upload reservations and cleans expired objects with a leased function-only maintenance role',async()=>{
    const f=await fixture(),bytes=Buffer.from('reserved'),hash=createHash('sha256').update(bytes).digest('hex')
    const task=await files().enqueue({...f.input,inputDigest:hash})
    const blobs:BlobBackend={name:'local',put:async()=>{throw new Error('upload interrupted')},get:async()=>null,removeTransfer:async()=>{}}
    await expect(new PostgresDeviceFilePayloads(files(),blobs).put(task.id,'input',bytes)).rejects.toThrow('upload interrupted')
    const row=(await database.withScope(aliceScope,c=>c.query('SELECT ref,ready FROM public.device_file_payloads WHERE request_id=$1',[task.id]))).rows[0]
    expect(row.ready).toBe(false);expect(await maintenance.claimFileCleanup()).toEqual([])
    await database.withScope(aliceScope,c=>c.query("UPDATE public.device_file_payloads SET expires_at=clock_timestamp()-interval '2 days',sweep_after=clock_timestamp()-interval '1 second' WHERE request_id=$1",[task.id]))
    const leases=(await Promise.all([maintenance.claimFileCleanup(),maintenance.claimFileCleanup()])).flat()
    expect(leases).toHaveLength(1);expect(leases[0].ref).toBe(row.ref)
    expect(await maintenance.ackFileCleanup(row.ref,randomUUID())).toBe(false)
    await database.withScope(aliceScope,c=>c.query("UPDATE public.device_file_payloads SET sweep_after=clock_timestamp()-interval '1 second' WHERE request_id=$1",[task.id]))
    let removed=''
    await cleanupDeviceFilePayloads(maintenance,{...blobs,removeTransfer:async ref=>{removed=ref}})
    expect(removed).toBe(row.ref);expect(await maintenance.claimFileCleanup()).toEqual([])
    expect(await maintenance.ackFileCleanup(row.ref,leases[0].token)).toBe(false)
  })
})

describe('PostgreSQL durable native task control',()=>{
  let savedPrivate:string|undefined,savedPublic:string|undefined
  beforeAll(()=>{
    savedPrivate=process.env.SYNBEAT_RUN_GRANT_PRIVATE_KEY;savedPublic=process.env.SYNBEAT_RUN_GRANT_PUBLIC_KEY
    const keys=generateKeyPairSync('ed25519')
    process.env.SYNBEAT_RUN_GRANT_PRIVATE_KEY=keys.privateKey.export({format:'pem',type:'pkcs8'}).toString()
    process.env.SYNBEAT_RUN_GRANT_PUBLIC_KEY=keys.publicKey.export({format:'pem',type:'spki'}).toString()
  })
  afterAll(()=>{
    if(savedPrivate===undefined)delete process.env.SYNBEAT_RUN_GRANT_PRIVATE_KEY;else process.env.SYNBEAT_RUN_GRANT_PRIVATE_KEY=savedPrivate
    if(savedPublic===undefined)delete process.env.SYNBEAT_RUN_GRANT_PUBLIC_KEY;else process.env.SYNBEAT_RUN_GRANT_PUBLIC_KEY=savedPublic
  })
  const service=(scope=aliceScope)=>new PostgresNativeTaskService(database,scope)
  async function nativeFixture(kind='codex',withHistory=false){
    const managed=await settingsFixture()
    if(withHistory){
      const prior=await selectedJob(managed)
      await jobs().start(prior.claim.lease)
      await jobs().publish(prior.claim.lease,{state:'completed',messages:[{role:'assistant',content:'Managed response'}]})
    }
    const f={...managed,previous:managed.session!,session:await conversations().createSession(managed.agent.id)},deviceId='desktop-'+randomUUID(),devices=new PostgresDeviceStore(database,aliceScope)
    const node=await devices.register(deviceId,'Native task host',desktopNodeCapabilities(['pi'],'win32',true,true,true,true))
    const connections=new PostgresNativeRuntimeStore(database,aliceScope),connection=await connections.register(deviceId,kind)
    const binding=await connections.bind(f.agent.id,connection.id,0),grant=await devices.authorize(node,{agentId:f.agent.id,workspaceRef:'workspace',workspaceName:'Project',readOnly:true,projectMemory:false,fileAccess:false,enabled:true,version:0})
    const configuration={credentialGeneration:1,runtimeVersion:'0.163.0-alpha.10.2',binaryDigest:'a'.repeat(64),permissionProfileId:'synbeat_project',permissionProfileDigest:'b'.repeat(64),nativeModelId:'native-model',instructionsDigest:'c'.repeat(64)}
    const preparation={version:1,agentId:f.agent.id,sessionId:f.session!.id,connectionId:connection.id,bindingRevision:binding.revision,workspaceGrantId:grant.id,configuration}
    const body={request_id:randomUUID(),message:'native-only task',connection_id:connection.id,binding_revision:binding.revision,workspace_grant_id:grant.id}
    const path=`/agents/${f.agent.id}/sessions/${f.session!.id}/native-tasks`
    await service().prepare(node,preparation)
    return {...f,devices,deviceId,node,connections,connection,grant,preparation,body,path}
  }
  const submit=(f:Awaited<ReturnType<typeof nativeFixture>>)=>service().submit(f.agent.id,f.session!.id,f.body)
  it.each(['codex','claude-code'])('publishes and submits %s only once from the authenticated device',async kind=>{
    const f=await nativeFixture(kind)
    const url=origin+'/api/hub/runtime/nodes/'+f.node.nodeId+'/native-tasks/submit'
    const configuration={...f.preparation.configuration,credentialGeneration:4}
    const payload={...f.preparation,configuration,message:f.body.message,request_id:f.body.request_id}
    const headers={Authorization:'Bearer '+aliceToken,'Content-Type':'application/json'}
    const post=(body:object,token=f.node.token)=>fetch(url,{method:'POST',headers:{...headers,
      'x-synbeat-node-epoch':f.node.epoch,'x-synbeat-node-token':token},body:JSON.stringify(body)})
    expect((await post(payload,'wrong')).status).toBe(403)
    expect((await post({...payload,bindingRevision:77})).status).toBe(409)
    expect((await post({...payload,configuration:{...configuration,modelKey:'forbidden'}})).status).toBe(422)
    expect((await fetch(origin+'/api'+f.path,{method:'POST',headers,body:JSON.stringify({...f.body,configuration})})).status).toBe(422)
    const response=await post(payload)
    expect(response.status).toBe(201)
    const task=await response.json()
    expect((await (await post(payload)).json()).id).toBe(task.id)
    expect((await post({...payload,message:'different'})).status).toBe(409)
    const deliveries=await service().poll(f.node,{version:1,active:[]})
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0].start?.grant.payload).toMatchObject({credentialGeneration:4,harness:kind,runId:task.id})
  })
  it('delivers native work over one node channel and cuts it on revocation',async()=>{
    const f=await nativeFixture('codex')
    const base=origin+'/api/hub/runtime/nodes/'+f.node.nodeId
    const owner={Authorization:'Bearer '+aliceToken,'Content-Type':'application/json'}
    const device={...owner,'x-synbeat-node-epoch':f.node.epoch,'x-synbeat-node-token':f.node.token}
    // The ticket needs the node credential and runs the device authentication.
    expect((await fetch(base+'/ws-ticket',{method:'POST',headers:{...device,'x-synbeat-node-token':'wrong'}})).status).toBe(403)
    const issued=await (await fetch(base+'/ws-ticket',{method:'POST',headers:device})).json()
    expect(issued.expiresIn).toBe(30)
    const socketUrl=(ticket:string)=>origin.replace('http:','ws:')+'/api/hub/runtime/nodes/'+f.node.nodeId+'/ws?ticket='+encodeURIComponent(ticket)
    type Frame=Record<string,any>
    const connect=(ticket:string)=>new Promise<{frames:Frame[];send(frame:object):void;next(type:string):Promise<Frame>;closed:Promise<{code:number;reason:string}>;close():void}>((resolve,reject)=>{
      const socket=new WebSocket(socketUrl(ticket)),frames:Frame[]=[],waiters:{type:string;resolve:(frame:Frame)=>void;timer?:ReturnType<typeof setTimeout>}[]=[]
      let closed!:(value:{code:number;reason:string})=>void
      const done=new Promise<{code:number;reason:string}>(doneResolve=>{closed=doneResolve})
      socket.on('message',data=>{const frame=JSON.parse(String(data))
        // A waiting reader takes the frame; otherwise it stays for a later reader.
        const index=waiters.findIndex(waiter=>waiter.type===frame.type)
        if(index>=0)waiters.splice(index,1)[0].resolve(frame);else frames.push(frame)})
      socket.on('open',()=>{clearTimeout(timer);resolve({frames,send:frame=>socket.send(JSON.stringify(frame)),next:type=>new Promise<Frame>((nextResolve,rejectNext)=>{
        // Frames are consumed in order, so a reader never sees an older reply twice.
        const present=frames.findIndex(frame=>frame.type===type);if(present>=0)return nextResolve(frames.splice(present,1)[0])
        const waiter:{type:string;resolve:(frame:Frame)=>void;timer?:ReturnType<typeof setTimeout>}={type,resolve:frame=>{clearTimeout(waiter.timer);nextResolve(frame)}};waiters.push(waiter)
        waiter.timer=setTimeout(()=>{const at=waiters.indexOf(waiter);if(at>=0)waiters.splice(at,1);rejectNext(Error('Frame timed out: '+type))},8000)}),
        closed:done,close:()=>socket.close()})})
      socket.on('close',(code,reason)=>closed({code,reason:String(reason)}))
      socket.on('unexpected-response',(_request,response)=>{clearTimeout(timer);reject(Error('Upgrade rejected: '+response.statusCode))})
      socket.on('error',()=>undefined)
      const timer=setTimeout(()=>{socket.terminate();reject(Error('Channel did not open'))},8000)
    })
    const live=await connect(issued.ticket)
    try{
      // The registration advertises the channel so clients can choose it.
      const registered=await (await fetch(origin+'/api/hub/runtime/nodes/register',{method:'POST',headers:owner,
        body:JSON.stringify({version:2,deviceId:'desktop-'+randomUUID(),name:'Channel check',capabilities:desktopNodeCapabilities(['pi'],'win32',true,true,true,true)})})).json()
      expect(registered.control.nodeWebSocket).toBe(true)
      // Streamed replies ride that socket only when the Hub says it reads them.
      expect(registered.control.remoteReply).toBe(true)
      live.send({type:'ping',id:'ignored'})
      expect(await live.next('pong')).toEqual({type:'pong'})
      live.send({type:'poll',id:'1',active:[],compact:true})
      expect(await live.next('poll.reply')).toMatchObject({type:'poll.reply',id:'1',items:[],remote:[],preparedSubmit:true})
      // A phone submit reaches the socket without waiting for a poll timer.
      const submitted=await fetch(origin+'/api'+f.path,{method:'POST',headers:owner,body:JSON.stringify(f.body)})
      expect(submitted.status).toBe(201)
      const task=await submitted.json()
      expect(await live.next('wake')).toEqual({type:'wake'})
      live.send({type:'poll',id:'2',active:[]})
      const delivery=await live.next('poll.reply')
      expect(delivery.id).toBe('2')
      expect(delivery.items.map((item:{task:{id:string}})=>item.task.id)).toEqual([task.id])
      // The socket owns relay commands: the HTTP short poll leaves them alone.
      const phone=fetch(origin+'/api'+f.path+'/remote',{method:'POST',headers:owner,
        body:JSON.stringify({connectionId:f.connection.id,bindingRevision:f.preparation.bindingRevision,action:{kind:'view'}})})
      await live.next('wake')
      const short=await (await fetch(base+'/native-tasks/poll',{method:'POST',headers:{...device,'X-Synbeat-Native-Remote':'1'},body:JSON.stringify({version:1,active:[]})})).json()
      expect(short.remote??[]).toEqual([])
      live.send({type:'poll',id:'3',active:[task.id]})
      const claimed=(await live.next('poll.reply'))
      expect(claimed.id).toBe('3')
      expect(claimed.remote).toHaveLength(1)
      expect(claimed.remote[0].action).toEqual({kind:'view'})
      // Exercise the mounted routers with a full view larger than the device control limit.
      const view={items:[{content:{outputText:'会话'.repeat(5000)}}],permissionMode:'request'}
      expect((await fetch(base+'/native-tasks/remote/'+claimed.remote[0].id,{method:'POST',headers:device,body:JSON.stringify({status:200,body:view})})).status).toBe(200)
      const page=await phone
      expect(page.status).toBe(200)
      expect(await page.json()).toEqual(view)
      // A v3 page without a running task uses ordered socket frames, too.
      const largePage=fetch(origin+'/api'+f.path+'/remote?stream=3',{method:'POST',
        headers:{...owner,Accept:'application/json, text/event-stream'},
        body:JSON.stringify({connectionId:f.connection.id,bindingRevision:f.preparation.bindingRevision,action:{kind:'view'}})})
      await live.next('wake')
      live.send({type:'poll',id:'30',active:[task.id]})
      const [read]=(await live.next('poll.reply')).remote
      expect(read).toMatchObject({stream:true,parts:true,action:{kind:'view'}})
      const text=JSON.stringify({items:[{content:{outputText:'正文'.repeat(60000)}}]})
      for(let offset=0;offset<text.length;offset+=60000){
        const last=offset+60000>=text.length
        live.send({type:'remote.reply',id:read.id,status:200,
          body:{kind:'native.part',offset,text:text.slice(offset,offset+60000),last},...(!last?{more:true}:{})})
      }
      const source=await (await largePage).text()
      const pieces=source.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)).body)
      expect(pieces.map(piece=>piece.offset)).toEqual([0,60000,120000])
      expect(pieces.map(piece=>piece.text).join('')).toBe(text)
      expect(source.match(/^event: .+$/gm)).toEqual(['event: native.progress','event: native.progress','event: native.end'])
      // A streamed phone request is answered from the socket. The owner side is
      // the same SSE stream as before; the node posts no HTTP answer for it.
      const follow={connectionId:f.connection.id,bindingRevision:f.preparation.bindingRevision,action:{kind:'view',follow:task.id,cursor:0}}
      let serial=0
      const subscribe=async()=>{
        const response=fetch(origin+'/api'+f.path+'/remote?stream=2',{method:'POST',headers:{...owner,Accept:'text/event-stream'},body:JSON.stringify(follow)})
        await live.next('wake')
        live.send({type:'poll',id:'1'+(++serial),active:[task.id]})
        const claimed=await live.next('poll.reply')
        expect(claimed.remote).toHaveLength(1)
        expect(claimed.remote[0]).toMatchObject({stream:true,longStream:true,action:{kind:'view',follow:task.id,cursor:0}})
        return {response,id:claimed.remote[0].id as string}
      }
      const events=(text:string)=>text.split('\n\n').filter(part=>part.includes('event: ')).map(part=>part.split('\n').filter(line=>line.startsWith('event: ')||line.startsWith('data: ')).join(' '))
      const first=await subscribe()
      const delta=(cursor:number,append:boolean,output:string)=>({id:task.id,cursor,append,output,reasoning:'',state:'running',controllable:true,approvals:[]})
      for(const [cursor,append,output] of [[1,false,'Hel'],[2,true,'lo']] as const)
        live.send({type:'remote.reply',id:first.id,status:200,body:{delta:delta(cursor,append,output)},more:true})
      live.send({type:'remote.reply',id:first.id,status:200,body:{delta:delta(3,true,'!')}})
      const streamed=await first.response
      expect(streamed.headers.get('content-type')).toContain('text/event-stream')
      // Frames reach the owner in wire order, and the last one ends the stream.
      expect(events(await streamed.text())).toEqual(['event: native.progress data: {"status":200,"body":{"delta":{"id":"'+task.id+'","cursor":1,"append":false,"output":"Hel","reasoning":"","state":"running","controllable":true,"approvals":[]}}}',
        'event: native.progress data: {"status":200,"body":{"delta":{"id":"'+task.id+'","cursor":2,"append":true,"output":"lo","reasoning":"","state":"running","controllable":true,"approvals":[]}}}',
        'event: native.end data: {"status":200,"body":{"delta":{"id":"'+task.id+'","cursor":3,"append":true,"output":"!","reasoning":"","state":"running","controllable":true,"approvals":[]}}}'])
      // The request is over: a late frame is refused and the node is told to stop.
      live.send({type:'remote.reply',id:first.id,status:200,body:{delta:delta(4,true,'late')},more:true})
      expect(await live.next('remote.stop')).toEqual({type:'remote.stop',id:first.id})
      // A stream this socket carried ends when the socket goes, instead of
      // continuing after a gap. The owner sees why.
      const cut=await subscribe()
      live.send({type:'remote.reply',id:cut.id,status:200,body:{delta:delta(1,false,'partial')},more:true})
      await new Promise(resolve=>setTimeout(resolve,300))
      live.close()
      const interrupted=await (await cut.response).text()
      expect(events(interrupted).at(-1)).toBe('event: native.end data: {"status":503,"body":{"detail":"电脑连接已中断，正在重新同步。"}}')
      // A ticket is single use: replaying the URL never authenticates.
      await expect(connect(issued.ticket)).rejects.toThrow('Upgrade rejected: 401')
    }finally{live.close()}
    // A replayed ticket is consumed; a fresh channel is still possible before revocation.
    const again=await connect((await (await fetch(base+'/ws-ticket',{method:'POST',headers:device})).json()).ticket)
    // Revocation closes the live socket at once instead of waiting for its next frame.
    expect((await fetch(base+'/revoke',{method:'POST',headers:device})).status).toBe(200)
    const closed=await again.closed
    expect(closed).toMatchObject({code:4003,reason:'revoked'})
    expect(nodeHub!.channels.size).toBe(0)
  },30000)
  it.each(['codex','claude-code'])('routes owner phone chats through the current %s device only',async kind=>{
    const f=await nativeFixture(kind)
    const nodeUrl=origin+'/api/hub/runtime/nodes/'+f.node.nodeId+'/native-tasks'
    const headers={Authorization:'Bearer '+aliceToken,'Content-Type':'application/json'}
    const device={...headers,'x-synbeat-node-epoch':f.node.epoch,'x-synbeat-node-token':f.node.token,'X-Synbeat-Native-Remote':'1'}
    const poll=async()=>{
      const response=await fetch(nodeUrl+'/poll',{method:'POST',headers:device,body:JSON.stringify({version:1,active:[]})})
      expect(response.status).toBe(200)
      return (await response.json()).remote
    }
    const send=()=>fetch(origin+'/api'+f.path+'/remote',{method:'POST',headers,
      body:JSON.stringify({connectionId:f.connection.id,bindingRevision:f.preparation.bindingRevision,action:{kind:'view'}})})
    expect((await send()).status).toBe(503)
    expect(await poll()).toEqual([])
    await expect(service(bobScope).remoteTarget(f.agent.id,f.session.id)).rejects.toMatchObject({statusCode:409})
    const pending=send()
    let commands=await poll()
    for(let i=0;i<40&&!commands.length;i++){
      await new Promise(resolve=>setTimeout(resolve,25))
      commands=await poll()
    }
    expect(commands).toHaveLength(1)
    expect(commands[0]).toMatchObject({harness:kind,agentId:f.agent.id,sessionId:f.session.id,connectionId:f.connection.id,action:{kind:'view'}})
    const answer=(token:string)=>fetch(nodeUrl+'/remote/'+commands[0].id,{method:'POST',
      headers:{...device,'x-synbeat-node-token':token},body:JSON.stringify({status:200,body:{items:[]}})})
    expect((await answer('invalid')).ok).toBe(false)
    expect(await poll()).toEqual([])
    expect((await answer(f.node.token)).status).toBe(200)
    const result=await pending
    expect(result.status).toBe(200)
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(await result.json()).toEqual({items:[]})
    expect((await answer(f.node.token)).status).toBe(404)
  })
  it('keeps managed and native history readable but rejects sending from a different runtime',async()=>{
    const f=await nativeFixture('codex',true)
    const old=f.previous.id,current=f.session.id
    await expect(service().submit(f.agent.id,old,{...f.body,request_id:randomUUID()})).rejects.toMatchObject({statusCode:409})
    const task=await submit(f)
    await service().cancel(f.agent.id,current,task.id)
    await f.connections.bind(f.agent.id,null,f.preparation.bindingRevision)
    const list=await fetch(origin+'/api/agents/'+f.agent.id+'/sessions',{headers:{Authorization:'Bearer '+aliceToken}})
    expect(list.status).toBe(200)
    const {items}=await list.json()
    expect(items).toContainEqual(expect.objectContaining({id:current,native_connection_id:f.connection.id}))
    expect(items).toContainEqual(expect.objectContaining({id:old,has_managed_history:true}))
    await expect(jobs().enqueue({requestId:randomUUID(),prompt:'wrong chat',target:{sessionId:current}})).rejects.toMatchObject({statusCode:409})
    const resumed=await jobs().enqueue({requestId:randomUUID(),prompt:'continue',target:{sessionId:old}})
    await jobs().cancel(resumed.id)
  })
  it('isolates CLI projects from shared grants and signs them only for the bound connection',async()=>{
    const f=await nativeFixture()
    const project={agentId:f.agent.id,connectionId:f.connection.id,bindingRevision:f.preparation.bindingRevision,projectId:randomUUID(),restore:false}
    await expect(service().project(f.node,{...project,restore:true})).rejects.toMatchObject({statusCode:409})
    // Exercise the exact endpoint and device headers used by the desktop.
    const select=(restore:boolean)=>fetch(origin+'/api/hub/runtime/nodes/'+f.node.nodeId+'/native-projects',{
      method:'POST',headers:{Authorization:'Bearer '+aliceToken,'Content-Type':'application/json',
        'x-synbeat-node-epoch':f.node.epoch,'x-synbeat-node-token':f.node.token},
      body:JSON.stringify({...project,restore})})
    const selected=await select(false)
    expect(selected.status).toBe(200)
    expect(selected.headers.get('cache-control')).toBe('no-store')
    const p=await selected.json()
    expect(p).toMatchObject({agentId:f.agent.id,nodeId:f.node.nodeId})
    expect(p.workspaceRef).toBe('native-project:'+f.connection.id+':'+project.projectId)
    const restored=await select(true)
    expect(restored.status).toBe(200)
    expect(await restored.json()).toEqual(p)
    expect((await f.devices.grants(f.agent.id,100)).items.map(g=>g.id)).toEqual([f.grant.id])
    const other=await f.connections.register(f.deviceId,'claude-code')
    await expect(service().project(f.node,{...project,connectionId:other.id})).rejects.toMatchObject({statusCode:409})
    await service().prepare(f.node,{...f.preparation,workspaceGrantId:p.id})
    const task=await service().submit(f.agent.id,f.session!.id,{...f.body,workspace_grant_id:p.id})
    expect(task.workspaceRef).toBe(p.workspaceRef)
    const [delivery]=await service().poll(f.node,{version:1,active:[]})
    expect(delivery.start?.grant.payload.workspaceRef).toBe(p.workspaceRef)
    await service().report(f.node,task.id,{version:1,outcome:'completed'})
  })
  it('queues native compaction only for an existing authorized thread and a capable peer',async()=>{
    const f=await nativeFixture(),base=f.path.replace('/native-tasks','/compact')
    expect((await request(base,{})).status).toBe(409)
    const first=await submit(f);await service().poll(f.node,{version:1,active:[]})
    await service().report(f.node,first.id,{version:1,outcome:'completed'})
    const requestId=randomUUID(),queued=await request(base,{request_id:requestId})
    expect(queued.status).toBe(202)
    const {task_id:taskId}=await queued.json(),task=await service().compactIfNative(f.agent.id,f.session!.id,requestId)
    expect(task!.id).toBe(taskId)
    expect(task!.id).toMatch(/^native-compact-/)
    const [delivery]=await service().poll(f.node,{version:1,active:[]},true)
    expect(delivery.start?.query).toBe('/compact')
    await service().report(f.node,task!.id,{version:1,outcome:'completed'})
    expect(await (await request(base+'/'+task!.id)).json()).toEqual({status:'completed'})
    const legacy=await service().compactIfNative(f.agent.id,f.session!.id,randomUUID())
    expect(await service().poll(f.node,{version:1,active:[]})).toEqual([])
    expect((await service().get(f.agent.id,f.session!.id,legacy!.id)).state).toBe('failed')
  })
  it('separates Claude Code from Codex in bindings, policies and signed tasks',async()=>{
    const f=await nativeFixture('claude-code')
    const other=await f.connections.register(f.deviceId,'codex')
    expect(other.id).not.toBe(f.connection.id)
    expect(f.connection.harnessKind).toBe('claude-code')
    const policy='/hub/organizations/current/policy'
    expect((await request(policy,{allowed_harnesses:['codex']},'PATCH')).status).toBe(200)
    await expect(submit(f)).rejects.toMatchObject({statusCode:409})
    expect((await request(policy,{allowed_harnesses:[]},'PATCH')).status).toBe(200)
    await submit(f)
    const [delivery]=await service().poll(f.node,{version:1,active:[]})
    expect(delivery.start!.grant.payload.harness).toBe('claude-code')
  })
  it('enforces the native Codex selection against the shared execution policy',async()=>{
    const f=await nativeFixture(),policy='/hub/organizations/current/policy'
    expect((await request(policy,{allowed_harnesses:['pi']},'PATCH')).status).toBe(200)
    await expect(submit(f)).rejects.toMatchObject({statusCode:409})
    expect((await request(policy,{allowed_harnesses:['codex'],max_run_seconds:30},'PATCH')).status).toBe(200)
    const task=await submit(f),[delivery]=await service().poll(f.node,{version:1,active:[]})
    expect(delivery.task).toMatchObject({id:task.id,state:'running'})
    const grant=delivery.start!.grant.payload
    expect(Date.parse(grant.expiresAt)-Date.parse(grant.issuedAt)).toBeLessThanOrEqual(30_000)
  })
  it('admits native requests without retired Home controls and preserves an admitted request replay',async()=>{
    const f=await nativeFixture(),task=await submit(f),path='/agents/'+f.agent.id+'/home'
    expect((await request(path+'/sleep',{expected_version:1})).status).toBe(404)
    expect((await submit(f)).id).toBe(task.id)
    await service().cancel(f.agent.id,f.session!.id,task.id)
    const next={...f.body,request_id:randomUUID()}
    expect((await request(path+'/wake',{expected_version:2})).status).toBe(404)
    expect((await request(f.path,next)).status).toBe(201)
  })
  it('persists startup configuration across service recreation, claims once, and accepts one immutable completion',async()=>{
    const f=await nativeFixture(),response=await request(f.path,f.body),task=await response.json()
    expect(response.status).toBe(201)
    expect((await submit(f)).id).toBe(task.id)
    const [first,second]=await Promise.all([service().poll(f.node,{version:1,active:[]}),service().poll(f.node,{version:1,active:[]})])
    const starts=[...first,...second].filter(row=>row.start)
    expect(starts).toHaveLength(1);expect(starts[0].start!.grant.payload.nativeModelId).toBe('native-model')
    expect(starts[0].start!.grant.payload.permissionMode).toBe('read-only')
    const report={version:1,outcome:'completed'}
    expect((await service().report(f.node,task.id,report)).state).toBe('completed')
    expect((await service().report(f.node,task.id,report)).state).toBe('completed')
    await expect(service().report(f.node,task.id,{version:1,outcome:'failed'})).rejects.toMatchObject({statusCode:409})
    expect((await database.withScope(aliceScope,c=>c.query("SELECT count(*)::integer AS n FROM public.execution_jobs WHERE state='queued'"))).rows[0].n).toBe(0)
  })
  it('cancels queued work without a claim and asks a running native process to stop',async()=>{
    const f=await nativeFixture(),queued=await submit(f)
    expect((await service().cancel(f.agent.id,f.session!.id,queued.id)).state).toBe('cancelled')
    expect(await service().poll(f.node,{version:1,active:[]})).toEqual([])
    const task=await service().submit(f.agent.id,f.session!.id,{...f.body,request_id:randomUUID()})
    await service().poll(f.node,{version:1,active:[]})
    expect((await service().cancel(f.agent.id,f.session!.id,task.id)).state).toBe('cancelling')
    expect((await service().poll(f.node,{version:1,active:[task.id]}))[0]).toMatchObject({task:{state:'cancelling'}})
    expect((await service().report(f.node,task.id,{version:1,outcome:'completed'})).state).toBe('cancelled')
  })
  it('recovers expired leases without a cloud worker and never overwrites unknown with late success',async()=>{
    const f=await nativeFixture(),task=await submit(f)
    await service().poll(f.node,{version:1,active:[]})
    await database.withScope(aliceScope,c=>c.query("UPDATE public.native_runtime_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[task.id]))
    expect(await maintenance.recoverExpired()).toBe(1)
    expect((await service().get(f.agent.id,f.session!.id,task.id))).toMatchObject({state:'unknown',requiresReview:true})
    expect((await service().report(f.node,task.id,{version:1,outcome:'completed'})).state).toBe('unknown')
    await expect(f.connections.bind(f.agent.id,null,1)).rejects.toMatchObject({statusCode:409})
  })
  it('invalidates claimed work when consent changes and never starts it a second time',async()=>{
    const f=await nativeFixture(),task=await submit(f)
    await service().poll(f.node,{version:1,active:[]})
    await f.devices.revokeWorkspace(f.agent.id,f.grant.id,f.grant.version,f.grant.grant_id)
    const deliveries=await service().poll(f.node,{version:1,active:[task.id]})
    expect(deliveries[0]).toMatchObject({task:{state:'unknown'}});expect(deliveries[0].start).toBeUndefined()
    expect((await service().report(f.node,task.id,{version:1,outcome:'completed'})).state).toBe('unknown')
  })
  it('requires explicit owner review after lease expiry, preserves reports and releases the source lock',async()=>{
    const f=await nativeFixture(),task=await submit(f),review={version:1,process_stopped:true,files_checked:true}
    await expect(service().review(f.agent.id,f.session!.id,task.id,review)).rejects.toMatchObject({statusCode:409})
    await service().poll(f.node,{version:1,active:[]})
    await service().report(f.node,task.id,{version:1,outcome:'unknown'})
    expect((await request(f.path+'/'+task.id+'/review',{...review,files_checked:false})).status).toBe(422)
    await expect(service(bobScope).review(f.agent.id,f.session!.id,task.id,review)).rejects.toMatchObject({statusCode:404})
    await expect(service().review(f.agent.id,'another-session',task.id,review)).rejects.toMatchObject({statusCode:404})
    await expect(service().review(f.agent.id,f.session!.id,task.id,review)).rejects.toMatchObject({statusCode:409})
    await database.withScope(aliceScope,c=>c.query("UPDATE public.native_runtime_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[task.id]))
    const [first,second]=await Promise.all([request(f.path+'/'+task.id+'/review',review),request(f.path+'/'+task.id+'/review',review)])
    expect(first.status).toBe(200);expect(second.status).toBe(200)
    const closed=await first.json();expect(await second.json()).toEqual(closed)
    expect(closed).toMatchObject({state:'cancelled',requiresReview:false,reviewedAt:expect.any(String)})
    expect((await service().report(f.node,task.id,{version:1,outcome:'unknown'})).state).toBe('cancelled')
    await expect(service().report(f.node,task.id,{version:1,outcome:'completed'})).rejects.toMatchObject({statusCode:409})
    const row=(await database.withScope(aliceScope,c=>c.query('SELECT report_json,reviewed_at FROM public.native_runtime_tasks WHERE id=$1',[task.id]))).rows[0]
    expect(row.report_json).toEqual({version:1,outcome:'unknown'});expect(row.reviewed_at).toBeInstanceOf(Date)
    expect((await f.connections.bind(f.agent.id,null,1)).connection).toBeNull()
  })
  // What a result awaiting review holds follows one fact: whether the device confirmed
  // that the process tree stopped. A device that does not say so is read as before.
  it('holds only its own chat once the device confirms the process stopped',async()=>{
    const f=await nativeFixture(),task=await submit(f),other=await conversations().createSession(f.agent.id)
    await service().prepare(f.node,{...f.preparation,sessionId:other.id})
    const elsewhere=()=>service().submit(f.agent.id,other.id,{...f.body,request_id:randomUUID()})
    const again=()=>service().submit(f.agent.id,f.session!.id,{...f.body,request_id:randomUUID()})
    await service().poll(f.node,{version:1,active:[]})
    // Work in flight holds the agent and the folder.
    await expect(elsewhere()).rejects.toMatchObject({statusCode:409})
    // The device reports an uncertain result and confirms that the process tree stopped.
    expect((await service().report(f.node,task.id,{version:1,outcome:'unknown',stopped:true})).state).toBe('unknown')
    // Another chat of the same agent in the same folder is admitted. The chat whose turn
    // may have changed files waits for its owner.
    const otherTask=await elsewhere()
    expect(otherTask.state).toBe('queued')
    await service().cancel(f.agent.id,other.id,otherTask.id)
    await expect(again()).rejects.toMatchObject({statusCode:409})
    // Changing folders does not release the review lock on this chat.
    const project=await service().project(f.node,{agentId:f.agent.id,connectionId:f.connection.id,
      bindingRevision:f.preparation.bindingRevision,projectId:randomUUID(),restore:false})
    await service().prepare(f.node,{...f.preparation,workspaceGrantId:project.id})
    const switched=()=>service().submit(f.agent.id,f.session!.id,{...f.body,request_id:randomUUID(),workspace_grant_id:project.id})
    await expect(switched()).rejects.toMatchObject({statusCode:409})
    await database.withScope(aliceScope,c=>c.query("UPDATE public.native_runtime_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[task.id]))
    await service().review(f.agent.id,f.session!.id,task.id,{version:1,process_stopped:true,files_checked:true})
    const resumed=await switched()
    expect(resumed.state).toBe('queued')
    await service().cancel(f.agent.id,f.session!.id,resumed.id)
    expect((await again()).state).toBe('queued')
    // The report stands as sent: a different one is refused, even after review.
    await expect(service().report(f.node,task.id,{version:1,outcome:'unknown'})).rejects.toMatchObject({statusCode:409})
  })
  it('keeps holding the agent and the folder while the stop is not confirmed',async()=>{
    const f=await nativeFixture(),task=await submit(f),other=await conversations().createSession(f.agent.id)
    await service().prepare(f.node,{...f.preparation,sessionId:other.id})
    await service().poll(f.node,{version:1,active:[]})
    await service().report(f.node,task.id,{version:1,outcome:'unknown'})
    await expect(service().submit(f.agent.id,other.id,{...f.body,request_id:randomUUID()})).rejects.toMatchObject({statusCode:409})
    await expect(f.connections.bind(f.agent.id,null,1)).rejects.toMatchObject({statusCode:409})
    // Repeating the report changes nothing: the hold stays.
    await expect(service().report(f.node,task.id,{version:1,outcome:'unknown'})).resolves.toBeDefined()
    await expect(service().submit(f.agent.id,other.id,{...f.body,request_id:randomUUID()})).rejects.toMatchObject({statusCode:409})
  })
  it('accepts a stop confirmation only as true',async()=>{
    const f=await nativeFixture(),task=await submit(f)
    await service().poll(f.node,{version:1,active:[]})
    // Validation rejects before anything is read or written.
    expect(()=>service().report(f.node,task.id,{version:1,outcome:'unknown',stopped:'true'})).toThrow(expect.objectContaining({statusCode:422}))
    expect(()=>service().report(f.node,task.id,{version:1,outcome:'unknown',stopped:false})).toThrow(expect.objectContaining({statusCode:422}))
    expect((await service().report(f.node,task.id,{version:1,outcome:'unknown'})).state).toBe('unknown')
  })
  it('blocks old device credentials after reconnect and cancels an unclaimed old-epoch task',async()=>{
    const f=await nativeFixture(),task=await submit(f)
    const next=await f.devices.register(f.deviceId,'Reconnected',desktopNodeCapabilities(['pi'],'win32',true,true,true,true))
    await expect(service().poll(f.node,{version:1,active:[]})).rejects.toMatchObject({statusCode:403})
    expect(await service().poll(next,{version:1,active:[]})).toEqual([])
    expect((await service().get(f.agent.id,f.session!.id,task.id)).state).toBe('cancelled')
  })
  it('refuses changed startup configurations and different owners even when they know task identifiers',async()=>{
    const f=await nativeFixture(),task=await submit(f)
    await expect(service(bobScope).get(f.agent.id,f.session!.id,task.id)).rejects.toMatchObject({statusCode:404})
    await expect(service(bobScope).prepare(f.node,f.preparation)).rejects.toMatchObject({statusCode:403})
    await service().prepare(f.node,{...f.preparation,configuration:{...f.preparation.configuration,credentialGeneration:2}})
    expect((await service().get(f.agent.id,f.session!.id,task.id)).state).toBe('cancelled')
    await expect(service().submit(f.agent.id,f.session!.id,{...f.body,message:'rewrite request'})).rejects.toMatchObject({statusCode:409})
  })
  it('reserves request identities across managed and native sources and requires an explicit signer',async()=>{
    const f=await nativeFixture(),unsigned=new PostgresNativeTaskService(database,aliceScope,{NODE_ENV:'test'})
    await expect(unsigned.submit(f.agent.id,f.session!.id,f.body)).rejects.toMatchObject({statusCode:503})
    const task=await submit(f),managed=await settingsFixture()
    await expect(jobs().enqueue({requestId:f.body.request_id,prompt:'same identifier',target:{sessionId:managed.session!.id}})).rejects.toMatchObject({statusCode:409})
    await service().cancel(f.agent.id,f.session!.id,task.id)
    const managedRequest=(await database.withScope(aliceScope,c=>c.query('SELECT request_id FROM public.execution_jobs WHERE id=$1',[managed.job.id]))).rows[0].request_id
    await expect(service().submit(f.agent.id,f.session!.id,{...f.body,request_id:managedRequest})).rejects.toMatchObject({statusCode:409})
  })
})

describe('PostgreSQL retired Agent Home and routines',()=>{
  it('no longer exposes Home and Routine controls or injects Home state into private prompts',async()=>{
    const f=await fixture(false,false)
    await runtimeTools(f)
    expect(await new PostgresRuntimePreparationStore(database,aliceScope).load(f.claim.lease)).not.toHaveProperty('agentHomePrompt')
    for(const [path,body,method] of [
      ['/home',undefined,'GET'],['/home/sleep',{},'POST'],['/home/state',{state:{},expected_version:1},'PUT'],
      ['/routines',undefined,'GET'],['/routines',{name:'Removed'},'POST'],
    ] as const)expect((await request('/agents/'+f.agent.id+path,body,method)).status).not.toBe(200)
  })
})

describe('PostgreSQL runtime administration',()=>{
  it('lists exact device inventory and projected catalog receipts for administrators without exposing device tokens',async()=>{
    const f=await fixture(),devices=new PostgresDeviceStore(database,aliceScope)
    const node=await devices.register('desktop-'+randomUUID(),'Admin inventory host',desktopNodeCapabilities(['pi'],'win32',true,true))
    await devices.authorize(node,{agentId:f.agent.id,workspaceRef:'internal-disk-alias',workspaceName:'Shared label',readOnly:true,
      projectMemory:false,fileAccess:false,enabled:true,version:0})
    const runtime='/hub/runtime'
    const hosts=await request(runtime+'/hosts')
    expect(hosts.status).toBe(200)
    const listing=await hosts.json()
    expect(listing.items).toMatchObject([{runtime_host_id:node.nodeId,name:'Admin inventory host',agent_endpoint_count:1}])
    expect(JSON.stringify(listing)).not.toContain(node.token)
    const mounts=await (await request(runtime+'/hosts/'+node.nodeId+'/mounts')).json()
    expect(mounts.items).toMatchObject([{label:'Shared label',access_mode:'read'}])
    expect(JSON.stringify(mounts)).not.toContain('internal-disk-alias')
    expect((await (await request(runtime+'/agent-endpoints')).json()).items).toMatchObject([{local_agent_id:f.agent.id}])
    expect((await (await request('/hub/roster/workstations')).json()).items).toMatchObject([{workstation_id:node.nodeId}])
    expect((await (await request(runtime+'/runs/'+f.job.id+'/catalog-usage')).json()).items).toEqual([])
    expect((await request(runtime+'/hosts',undefined,'GET',bobToken)).status).toBe(403)
    expect((await (await request(runtime+'/hosts?organization_context=org-b')).json()).items).toEqual([])
  })
  it('keeps organization audit, alerts, runtime projections and expired delivery receipts independent of browser replay',async()=>{
    const f=await fixture()
    await jobs().fail(f.claim.lease,'test_failure')
    const audit='/hub/audit/events',runtime='/hub/runtime'
    expect((await request(audit,undefined,'GET',bobToken)).status).toBe(403)
    const auditResponse=await request(audit+'?limit=1&run_id='+f.job.id)
    expect(auditResponse.status).toBe(200)
    const page=await auditResponse.json()
    expect(page.items).toMatchObject([{action:'task.failed',object_id:f.job.id}])
    expect((await request(audit+'?cursor='+page.next_cursor)).status).toBe(200)
    expect(JSON.stringify(page)).not.toContain('a private task')
    expect((await request(audit+'/'+page.items[0].id+'?organization_context=org-b')).status).toBe(404)
    expect((await (await request(runtime+'/runs')).json()).items[0]).toMatchObject({run_id:f.job.id})
    expect(await (await request(runtime+'/runs/'+f.job.id+'/tool-calls')).json()).toMatchObject({items:[]})
    expect((await request(runtime+'/overview')).status).toBe(200)
    expect((await request(runtime+'/policy-decisions')).status).toBe(200)
    expect((await (await request(runtime+'/alerts')).json()).items).toMatchObject([{id:page.items[0].id,status:'open'}])
    expect(await (await request(runtime+'/alerts/'+page.items[0].id+'/acknowledge',{})).json()).toMatchObject({status:'acknowledged'})
    const [claimed,concurrent]=await Promise.all([maintenance.claimExternalEvents(),maintenance.claimExternalEvents()])
    const all=[...claimed,...concurrent]
    expect(all).not.toHaveLength(0)
    expect(new Set(all.map(row=>row.id)).size).toBe(all.length)
    expect(await maintenance.finishExternalEvent(all[0].id,randomUUID(),true)).toBe(false)
    expect(await maintenance.finishExternalEvent(all[0].id,all[0].lease_token,false)).toBe(true)
    expect((await (await request(runtime+'/outbox?status=failed')).json()).counts.failed).toBe(1)
    expect((await request(runtime+'/outbox/'+all[0].id+'/requeue',{})).status).toBe(200)
    const retry=(await maintenance.claimExternalEvents()).find(row=>row.id===all[0].id)!
    expect(retry.id).toBe(all[0].id)
    expect(retry.lease_token).not.toBe(all[0].lease_token)
    expect(await maintenance.finishExternalEvent(retry.id,retry.lease_token,true)).toBe(true)
  })
  it('recovers an aborted external delivery without replaying database changes or changing its idempotency key',async()=>{
    const f=await fixture(),controller=new AbortController()
    const aborted=vi.fn(async(_url:unknown,init?:RequestInit)=>{
      const event=JSON.parse(String(init!.body))
      expect(event).not.toHaveProperty('lease_token')
      expect(event.object_id).toBe(f.job.id)
      expect(event.payload_json).not.toContain('a private task')
      controller.abort()
      throw controller.signal.reason
    })
    await postgresExternalDelivery('https://events.example.test/hub',maintenance,aborted as typeof fetch)!(controller.signal)
    const pending=(await (await request('/hub/runtime/outbox?status=processing')).json()).items
    expect(pending.length).toBeGreaterThan(0)
    const headers=aborted.mock.calls.map(([,init])=>new Headers(init?.headers).get('Idempotency-Key'))
    const attempted=pending.find((item:{id:string})=>headers.includes(item.id))
    expect(attempted).toBeDefined()
    expect(aborted.mock.calls.every(([,init])=>init?.redirect==='error')).toBe(true)
    await owner.query("UPDATE public.runtime_external_events SET lease_until=clock_timestamp()-interval '1 second' WHERE status='processing'")
    const delivered=vi.fn(async()=>new Response(null,{status:204}))
    await postgresExternalDelivery('https://events.example.test/hub',maintenance,delivered as typeof fetch)!(new AbortController().signal)
    const result=(await (await request('/hub/runtime/outbox?status=delivered')).json()).items
    expect(result.map((item:{id:string})=>item.id)).toContain(attempted.id)
  })
})

describe('PostgreSQL private Agent memory',()=> {
  const memory=(scope=aliceScope)=>new PostgresAgentMemoryStore(database,scope)
  const ref=(f:Fixture)=>({jobId:f.job.id,attempt:f.claim.lease.attempt,grantDigest:f.grant.payloadDigest})
  it('paginates immutable memory history without repeating new revisions',async()=>{
    const f=await settingsFixture(),path='/agents/'+f.agent.id+'/memory'
    for(let version=0;version<4;version++)await memory().update(f.agent.id,`Preference ${version+1}`,version)
    const response=await request(path+'/versions?limit=2'),page=await response.json()
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(page.items.map((item:any)=>item.version)).toEqual([4,3]);expect(page.next_before).toBe(3)
    await memory().update(f.agent.id,'New preference',4)
    const next=await (await request(path+'/versions?limit=2&before='+page.next_before)).json()
    expect(next.items.map((item:any)=>item.version)).toEqual([2,1]);expect(next.next_before).toBeNull()
    expect(next.items[1]).toMatchObject({content:'Preference 1',change_summary:'owner edit'})
  })
  it('restores memory as a new revision while preserving the source and intervening history',async()=>{
    const f=await settingsFixture(),path='/agents/'+f.agent.id+'/memory'
    await memory().update(f.agent.id,'Original preference',0);await memory().update(f.agent.id,'New preference',1)
    const restored=await request(path+'/restore/1',{expected_version:2})
    expect(restored.status).toBe(200);expect(await restored.json()).toMatchObject({content:'Original preference',version:3,historySupported:true})
    expect((await memory().history(f.agent.id)).items.map(item=>[item.version,item.content,item.change_summary])).toEqual([
      [3,'Original preference','restore version 1'],[2,'New preference','owner edit'],[1,'Original preference','owner edit'],
    ])
    expect((await request(path+'/restore/1',{expected_version:2})).status).toBe(409)
    expect((await memory().restore(f.agent.id,1,3)).version).toBe(3)
    expect((await memory().history(f.agent.id)).items).toHaveLength(3)
  })
  it('serializes memory restore against a concurrent edit using the displayed version',async()=>{
    const f=await settingsFixture(),path='/agents/'+f.agent.id+'/memory'
    await memory().update(f.agent.id,'Original preference',0);await memory().update(f.agent.id,'Current preference',1)
    const results=await Promise.all([request(path+'/restore/1',{expected_version:2}),request(path,{content:'Concurrent change',expected_version:2},'PUT')])
    expect(results.map(result=>result.status).sort()).toEqual([200,409])
    expect((await memory().get(f.agent.id)).version).toBe(3)
    expect((await memory().history(f.agent.id)).items).toHaveLength(3)
  })
  it('protects memory history and restoration from other owners, tenants and invalid input',async()=>{
    const f=await settingsFixture(),path='/agents/'+f.agent.id+'/memory'
    await memory().update(f.agent.id,'Private preference',0)
    expect((await request(path+'/versions',undefined,'GET',bobToken)).status).toBe(404)
    expect((await request(path+'/restore/1',{expected_version:1},'POST',bobToken)).status).toBe(404)
    await expect(memory(otherScope).history(f.agent.id)).rejects.toMatchObject({statusCode:404})
    await expect(memory(otherScope).restore(f.agent.id,1,1)).rejects.toMatchObject({statusCode:404})
    expect((await fetch(origin+'/api'+path+'/versions')).status).toBe(401)
    for(const query of ['limit=21','limit=0','before=0','before=NaN'])expect((await request(path+'/versions?'+query)).status).toBe(422)
    expect((await request(path+'/restore/1',{})).status).toBe(422)
    expect((await request(path+'/restore/999',{expected_version:1})).status).toBe(404)
    expect((await memory().get(f.agent.id)).version).toBe(1)
    await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id=$1 AND user_id=$2",[aliceScope.organizationId,alice.id])
    expect((await request(path+'/versions')).status).toBe(403)
    expect((await request(path+'/restore/1',{expected_version:1})).status).toBe(403)
  })
  const count=()=>database.withScope(aliceScope,async c=>{
    const result:Record<string,number>={}
    for(const table of ['agent_memories','agent_memory_versions','memory_calls']) result[table]=(await c.query('SELECT count(*)::int AS n FROM public.'+table)).rows[0].n
    return result
  })
  it('uses owner-only HTTP, optimistic versions and durable memory across sessions and app recreation',async()=> {
    const f=await settingsFixture(),path='/agents/'+f.agent.id+'/memory'
    expect(await (await request(path)).json()).toMatchObject({agentId:f.agent.id,content:'',version:0})
    const edits=await Promise.all(['Prefer concise replies.','Prefer detailed replies.'].map(content=>request(path,{content,expected_version:0},'PUT')))
    expect(edits.map(r=>r.status).sort()).toEqual([200,409])
    const saved=await memory().get(f.agent.id);expect(saved.version).toBe(1)
    expect((await request(path,undefined,'GET',bobToken)).status).toBe(404)
    await expect(memory(otherScope).get(f.agent.id)).rejects.toMatchObject({statusCode:404})
    await conversations().createSession(f.agent.id);app=createApp()
    expect(await (await request(path)).json()).toEqual(saved)
    expect(await memory().update(f.agent.id,saved.content,1)).toEqual(saved)
    expect(await count()).toMatchObject({agent_memory_versions:1})
  })
  it('rejects secrets, NUL, oversized UTF-8 content, missing versions and forged owner fields',async()=> {
    const f=await settingsFixture(),path='/agents/'+f.agent.id+'/memory'
    for(const body of [{content:'password=unsafe-secret',expected_version:0},{content:'x\0y',expected_version:0},
      {content:'字'.repeat(64001),expected_version:0},{content:'fact'},{content:'fact',expected_version:0,user_id:bob.id}]) {
      expect((await request(path,body,'PUT')).status).toBe(422)
    }
    expect(await count()).toMatchObject({agent_memories:0,agent_memory_versions:0})
  })
  it('rolls back an owner edit when immutable version insertion fails',async()=> {
    const f=await settingsFixture(),path='/agents/'+f.agent.id+'/memory'
    await owner.query("CREATE FUNCTION public.memory_version_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER memory_version_failure BEFORE INSERT ON public.agent_memory_versions FOR EACH ROW EXECUTE FUNCTION public.memory_version_failure()")
    try {expect((await request(path,{content:'fact',expected_version:0},'PUT')).status).toBe(500);expect(await count()).toMatchObject({agent_memories:0,agent_memory_versions:0})}
    finally {await owner.query('DROP TRIGGER memory_version_failure ON public.agent_memory_versions; DROP FUNCTION public.memory_version_failure()')}
    expect((await request(path,{content:'fact',expected_version:0},'PUT')).status).toBe(200)
  })
  it('commits one version and exact receipt under duplicate concurrent tool calls',async()=> {
    const f=await fixture(),operation={scope:'agent',action:'remember',content:'Use PostgreSQL.'}
    const receipts=await Promise.all(Array.from({length:6},()=>memory().invoke(ref(f),'same-call',operation)))
    expect(receipts.every(r=>r.status==='saved'&&r.version===1)).toBe(true)
    expect(await count()).toEqual({agent_memories:1,agent_memory_versions:1,memory_calls:1})
    for(const table of ['agent_memories','agent_memory_versions','memory_calls']) {
      expect((await data.query('SELECT * FROM public.'+table)).rows).toEqual([])
      for(const scope of [bobScope,otherScope])expect(await database.withScope(scope,async c=>(await c.query('SELECT * FROM public.'+table)).rows)).toEqual([])
      const own=await database.withScope(aliceScope,async c=>(await c.query('SELECT * FROM public.'+table)).rows)
      expect(own).toHaveLength(1);expect(own[0]).toMatchObject({user_id:alice.id,organization_id:'org-a'})
    }
    await expect(memory().invoke(ref(f),'same-call',{...operation,content:'Changed fact.'})).rejects.toMatchObject({statusCode:409})
    expect(await memory().invoke(ref(f),'recall',{scope:'agent',action:'recall'})).toMatchObject({status:'recalled',version:1,content:expect.stringContaining('Use PostgreSQL.')})
    const snapshot=await memory().snapshot(f.claim.lease)
    expect(snapshot.prompt).toContain('Use PostgreSQL.');expect(snapshot.prompt).not.toContain('[source: run:')
  })
  it('requires the recalled version for correction and forgetting and preserves immutable audit history',async()=> {
    const f=await fixture()
    await memory().invoke(ref(f),'remember',{scope:'agent',action:'remember',content:'Old convention.'})
    await expect(memory().invoke(ref(f),'stale',{scope:'agent',action:'remember',content:'New convention.',old_text:'Old convention.',expected_version:0})).rejects.toMatchObject({statusCode:409})
    expect(await memory().invoke(ref(f),'correct',{scope:'agent',action:'remember',content:'New convention.',old_text:'Old convention.',expected_version:'1'})).toMatchObject({status:'saved',version:2})
    expect(await memory().invoke(ref(f),'forget',{scope:'agent',action:'forget',old_text:'New convention.',expected_version:2})).toMatchObject({status:'saved',version:3})
    expect((await memory().get(f.agent.id)).content).not.toContain('convention')
    expect(await count()).toMatchObject({agent_memory_versions:3,memory_calls:3})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.agent_memory_versions SET content='changed'"))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.memory_calls SET digest=repeat('a',64)"))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.agent_memories SET user_id=$1',[bob.id]))).rejects.toMatchObject({code:'42501'})
  })
  it('rolls back memory and audit when receipt insertion fails, then allows a safe exact retry',async()=> {
    const f=await fixture(),operation={scope:'agent',action:'remember',content:'One durable fact.'}
    await owner.query("CREATE FUNCTION public.memory_call_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER memory_call_failure BEFORE INSERT ON public.memory_calls FOR EACH ROW EXECUTE FUNCTION public.memory_call_failure()")
    try {await expect(memory().invoke(ref(f),'once',operation)).rejects.toThrow();expect(await count()).toEqual({agent_memories:0,agent_memory_versions:0,memory_calls:0})}
    finally {await owner.query('DROP TRIGGER memory_call_failure ON public.memory_calls; DROP FUNCTION public.memory_call_failure()')}
    expect(await memory().invoke(ref(f),'once',operation)).toMatchObject({status:'saved',version:1})
  })
  it('checks active signed execution, cancellation, tenant and model grant before a tool mutation',async()=> {
    const f=await fixture(false,false),operation={scope:'agent',action:'remember',content:'Authorized fact.'}
    await expect(memory().invoke(ref(f),'before-start',operation)).rejects.toMatchObject({statusCode:409})
    await jobs().start(f.claim.lease)
    await expect(memory().invoke({...ref(f),grantDigest:'0'.repeat(64)},'wrong-grant',operation)).rejects.toMatchObject({statusCode:409})
    await expect(memory(bobScope).invoke(ref(f),'foreign',operation)).rejects.toThrow()
    await jobs().cancel(f.job.id)
    await expect(memory().invoke(ref(f),'after-cancel',operation)).rejects.toMatchObject({statusCode:409})
    expect(await count()).toMatchObject({agent_memories:0,memory_calls:0})
  })
  it('allows recall but prevents writes under a read-only grant and never lets a group read private memory',async()=> {
    const readOnly=await fixture(false,true,{readOnly:true})
    await memory().update(readOnly.agent.id,'Private preference.',0)
    expect(await memory().invoke(ref(readOnly),'read',{scope:'agent',action:'recall'})).toMatchObject({status:'recalled',content:'Private preference.'})
    await expect(memory().invoke(ref(readOnly),'write',{scope:'agent',action:'remember',content:'Forbidden.'})).rejects.toMatchObject({statusCode:403})
    const group=await fixture(true)
    await memory(bobScope).update(group.agent.id,'Unshared owner fact.',0)
    expect(await memory().invoke(ref(group),'group-read',{scope:'agent',action:'recall'})).toMatchObject({status:'recalled',content:''})
    expect((await memory().snapshot(group.claim.lease)).prompt).not.toContain('Unshared owner fact.')
  })
  it('rejects aborted calls and removed membership without storing a receipt or leaking memory',async()=> {
    const f=await fixture(),signal=AbortSignal.abort()
    await expect(memory().invoke(ref(f),'aborted',{scope:'agent',action:'remember',content:'No write.'},signal)).rejects.toThrow()
    expect(await count()).toMatchObject({agent_memories:0,memory_calls:0})
    await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id='org-a' AND user_id=$1",[alice.id])
    await expect(memory().get(f.agent.id)).rejects.toMatchObject({statusCode:403})
    await expect(memory().invoke(ref(f),'removed',{scope:'agent',action:'recall'})).rejects.toThrow()
  })
  it('loads runtime memory together without exposing private memory to group runs or revoked members',async()=> {
    const f=await fixture()
    await memory().update(f.agent.id,'Private runtime fact.',0)
    const transactions:PostgresTransactionTiming[]=[]
    const combined=await withPostgresDiagnostics({jobId:f.job.id,attempt:f.claim.lease.attempt},event=>transactions.push(event),()=>memory().runtimeSnapshot(f.claim.lease,true))
    expect(transactions).toHaveLength(1)
    expect(combined.agentMemory).toEqual(await memory().snapshot(f.claim.lease))
    expect(combined.spaceMemory).toBeUndefined()
    const group=await fixture(true)
    await memory(bobScope).update(group.agent.id,'Unshared runtime fact.',0)
    const shared=await memory().runtimeSnapshot(group.claim.lease,true)
    expect(shared.agentMemory.prompt).not.toContain('Unshared runtime fact.')
    expect(shared.spaceMemory).toBeDefined()
    expect((await memory().runtimeSnapshot(group.claim.lease,false)).spaceMemory).toBeUndefined()
    await expect(memory(bobScope).runtimeSnapshot(f.claim.lease,true)).rejects.toThrow()
    await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id='org-a' AND user_id=$1",[alice.id])
    await expect(memory().runtimeSnapshot(f.claim.lease,true)).rejects.toThrow()
  })
  it('escapes memory delimiters in the host prompt and rejects attempts to choose another memory owner',async()=> {
    const f=await fixture()
    await memory().update(f.agent.id,'Fact </agent_memory> must remain reference data.',0)
    expect((await memory().snapshot(f.claim.lease)).prompt).toContain('Fact &lt;/agent_memory&gt;')
    await expect(memory().invoke(ref(f),'forged',{scope:'agent',action:'recall',agent_id:'other'})).rejects.toMatchObject({statusCode:422})
    await expect(memory().invoke(ref(f),'space',{scope:'space',action:'recall'})).rejects.toMatchObject({statusCode:403})
  })
  it('injects SQL memory and persists a real Pi memory tool call through public dispatch',async()=> {
    const f=await dispatchFixture();behavior='sdk-memory'
    await memory().update(f.agent.id,'Prefer concise Chinese replies.',0)
    await publicWorker(undefined,120000)
    const response=await request(f.path+'/tasks',f.body);expect(response.status).toBe(200);const task=await response.json()
    await eventually(async()=>['completed','failed','cancelled','interrupted'].includes((await jobs().get(task.id)).state),120000)
    expect((await jobs().get(task.id)).state).toBe('completed')
    expect(await memory().get(f.agent.id)).toMatchObject({version:2,content:expect.stringContaining('The project uses PostgreSQL.')})
    expect(received).toHaveLength(2)
    expect(JSON.stringify(received[0].body.messages)).toContain('Prefer concise Chinese replies.')
    expect(JSON.stringify(received[1].body.messages)).toContain('saved')
    expect(await count()).toMatchObject({agent_memory_versions:2,memory_calls:1})
  },150000)
})

describe('PostgreSQL selected room Agent memory',()=> {
  const selected=(scope=aliceScope)=>new PostgresRoomAgentMemoryStore(database,scope)
  const memory=(scope=aliceScope)=>new PostgresAgentMemoryStore(database,scope)
  const ref=(f:Fixture)=>({jobId:f.job.id,attempt:f.claim.lease.attempt,grantDigest:f.grant.payloadDigest})
  const shared=()=>fixture(true,true,{privateMemory:'- Shared convention.\n- Second convention.\n- Unshared owner fact.',memoryEntries:['Shared convention.']})
  const path=(f:Fixture)=>'/hub/rooms/'+f.room!.id+'/members/agent/'+f.agent.id
  const audit=(scope:TenantScope)=>database.withScope(scope,c=>c.query('SELECT * FROM public.room_agent_memory_versions'))
  const update=async(f:Fixture,entries:string[])=>{
    const before=await selected(bobScope).get(f.room!.id,f.agent.id)
    return selected(bobScope).update(f.room!.id,f.agent.id,entries,before.member_version,before.grant_id)
  }
  it('recalls only selected entries with durable idempotency and a shared tool-call namespace',async()=>{
    const f=await shared(),operation={scope:'agent',action:'recall'}
    const receipts=await Promise.all(Array.from({length:3},()=>memory().invoke(ref(f),'shared-once',operation)))
    expect(receipts[0]).toMatchObject({status:'recalled',content:'- Shared convention.'})
    expect(receipts).toEqual([receipts[0],receipts[0],receipts[0]])
    const snapshot=await memory().snapshot(f.claim.lease)
    expect(snapshot.prompt).toContain('Shared convention.');expect(snapshot.prompt).not.toContain('Unshared owner fact.')
    await expect(memory().invoke(ref(f),'shared-once',{scope:'space',action:'recall'})).rejects.toMatchObject({statusCode:409})
    expect((await database.withScope(aliceScope,c=>c.query('SELECT 1 FROM public.memory_calls'))).rowCount).toBe(1)
    expect((await memory(bobScope).get(f.agent.id)).content).toContain('Unshared owner fact.')
  })
  it('does not implicitly share later owner edits and never allows group writes to private memory',async()=>{
    const f=await shared(),before=await selected().get(f.room!.id,f.agent.id)
    await memory(bobScope).update(f.agent.id,'- New private fact.',1)
    expect(await selected().get(f.room!.id,f.agent.id)).toEqual(before)
    for(const operation of [{scope:'agent',action:'remember',content:'No write.'},{scope:'agent',action:'forget',old_text:'New private fact.',expected_version:2}])
      await expect(memory().invoke(ref(f),'denied',operation)).rejects.toMatchObject({statusCode:403})
    expect((await memory(bobScope).get(f.agent.id)).version).toBe(2)
    // Previously selected snapshots can be retained even after the owner's private edit.
    expect(await update(f,['Shared convention.'])).toEqual(before)
  })
  it('allows selected recall under a read-only grant and injects it into the actual Hub driver request',async()=>{
    const f=await fixture(true,false,{readOnly:true,privateMemory:'- Team convention.\n- Hidden fact.',memoryEntries:['Team convention.']})
    const {tools}=await runtimeTools(f),driver=runtimeFixtureDriver(),support=runtimeOptions(f,tools,driver.factory)
    const prepared=await createPostgresHubPreparer(support.options)(runtimeInput(f))
    try {
      await jobs().start(f.claim.lease)
      expect(await memory().invoke(ref(f),'read-only',{scope:'agent',action:'recall'})).toMatchObject({content:'- Team convention.'})
      const outcome=await collectRuntime(prepared.submit({query:'ignored'}))
      expect(outcome.result.error).toBeUndefined()
      expect(driver.request.systemPrompt).toContain('Team convention.');expect(driver.request.systemPrompt).not.toContain('Hidden fact.')
    }finally {await prepared.dispose?.()}
  })
  it('uses owner-only HTTP edits and protects against competing or missing grant revisions',async()=>{
    const f=await shared(),current=await (await request(path(f)+'/memory')).json()
    expect(current).toMatchObject({memory_entries:['Shared convention.'],member_version:1})
    const body={memory_entries:[],version:current.member_version,grant_id:current.grant_id}
    expect((await request(path(f)+'/assets',body,'PATCH')).status).toBe(403)
    expect((await request(path(f)+'/assets',{memory_entries:[]},'PATCH',bobToken)).status).toBe(422)
    expect((await request(path(f)+'/assets',{...body,portable_skill_ids:['not-migrated']},'PATCH',bobToken)).status).toBe(422)
    const edits=await Promise.all([[],['Second convention.']].map(memory_entries=>request(path(f)+'/assets',{...body,memory_entries},'PATCH',bobToken)))
    expect(edits.map(r=>r.status).sort()).toEqual([200,409])
    expect((await audit(bobScope)).rowCount).toBe(2)
    await expect(selected(otherScope).get(f.room!.id,f.agent.id)).rejects.toMatchObject({statusCode:404})
    expect((await request('/agents/'+f.agent.id+'/memory')).status).toBe(404)
  })
  it('invalidates the old execution on grant rotation and gives a new attempt only the new selection',async()=>{
    const f=await shared();await memory().invoke(ref(f),'before',{scope:'agent',action:'recall'})
    const saved=await update(f,['Second convention.']);expect(saved.member_version).toBe(2)
    await expect(memory().invoke(ref(f),'before',{scope:'agent',action:'recall'})).rejects.toMatchObject({statusCode:409})
    await expect(memory().snapshot(f.claim.lease)).rejects.toMatchObject({statusCode:409})
    expect(await jobs().heartbeat(f.claim.lease)).toMatchObject({continueExecution:false,job:{state:'interrupted'}})
    const next=await nextEnvironment(f)
    expect(await memory().invoke(ref(next),'after',{scope:'agent',action:'recall'})).toMatchObject({content:'- Second convention.'})
  })
  it('keeps current selection and its audit atomic when audit persistence fails',async()=>{
    const f=await shared(),before=await selected().get(f.room!.id,f.agent.id)
    await owner.query("CREATE FUNCTION public.shared_memory_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER shared_memory_failure BEFORE INSERT ON public.room_agent_memory_versions FOR EACH ROW EXECUTE FUNCTION public.shared_memory_failure()")
    try {
      await expect(update(f,[])).rejects.toThrow()
      expect(await selected().get(f.room!.id,f.agent.id)).toEqual(before)
      expect((await audit(bobScope)).rowCount).toBe(1)
      expect(await memory().invoke(ref(f),'still-live',{scope:'agent',action:'recall'})).toMatchObject({content:'- Shared convention.'})
    }finally {await owner.query('DROP TRIGGER shared_memory_failure ON public.room_agent_memory_versions; DROP FUNCTION public.shared_memory_failure()')}
  })
  it('rejects invented or secret-bearing selections and rolls back failed initial membership',async()=>{
    const room=await rooms().createRoom({name:'Atomic group',userIds:[bob.id]}),agent=await conversations(bobScope).createAgent({name:'New Agent',harnessKind:'pi'})
    await memory(bobScope).update(agent.id,'- Valid fact.',0)
    const base='/hub/rooms/'+room.id+'/members',body={subject_type:'agent',subject_id:agent.id,portable_skill_ids:[]}
    expect((await request(base,{...body,memory_entries:['Invented fact.']},'POST',bobToken)).status).toBe(409)
    expect(await rooms().agents(room.id)).toEqual([]);expect((await audit(bobScope)).rowCount).toBe(0)
    await owner.query("CREATE FUNCTION public.initial_share_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER initial_share_failure BEFORE INSERT ON public.room_agent_memory_versions FOR EACH ROW EXECUTE FUNCTION public.initial_share_failure()")
    try {
      expect((await request(base,{...body,memory_entries:['Valid fact.']},'POST',bobToken)).status).toBe(500)
      expect(await rooms().agents(room.id)).toEqual([]);expect((await audit(bobScope)).rowCount).toBe(0)
    }finally {await owner.query('DROP TRIGGER initial_share_failure ON public.room_agent_memory_versions; DROP FUNCTION public.initial_share_failure()')}
    expect((await request(base,{...body,memory_entries:['Valid fact.']},'POST',bobToken)).status).toBe(201)
    const current=await selected().get(room.id,agent.id)
    await expect(async()=>selected(bobScope).update(room.id,agent.id,['api_key=sk-secret-value-1234567890'],current.member_version,current.grant_id)).rejects.toMatchObject({statusCode:422})
    expect((await selected().get(room.id,agent.id)).memory_entries).toEqual(['Valid fact.'])
  })
  it('does not let stale edit or delete revisions act on a removed and re-added Agent',async()=>{
    const f=await shared(),before=await selected().get(f.room!.id,f.agent.id)
    await rooms(bobScope).removeAgent(f.room!.id,f.agent.id,1,before.grant_id)
    await rooms(bobScope).addAgent(f.room!.id,f.agent.id,['Second convention.'])
    const current=await selected().get(f.room!.id,f.agent.id)
    expect(current.member_version).toBe(1);expect(current.grant_id).not.toBe(before.grant_id)
    await expect(selected(bobScope).update(f.room!.id,f.agent.id,[],1,before.grant_id)).rejects.toMatchObject({statusCode:409})
    expect((await request(path(f)+'?version=1&grant_id='+before.grant_id,undefined,'DELETE',bobToken)).status).toBe(409)
    expect((await audit(bobScope)).rowCount).toBe(2);expect((await audit(aliceScope)).rowCount).toBe(0)
    await expect(database.withScope(bobScope,c=>c.query('DELETE FROM public.room_agent_memory_versions'))).rejects.toMatchObject({code:'42501'})
  })
  it('hides revoked owner memory even from scoped raw SQL and never revives it when membership returns',async()=>{
    const f=await shared()
    const raw=()=>database.withScope(aliceScope,async c=>{
      await c.query("SELECT set_config('synbeat.workspace_id',$1,true)",[f.room!.workspace_id])
      return c.query('SELECT memory_entries FROM public.room_agent_memories')
    })
    expect((await raw()).rowCount).toBe(1)
    await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id='org-a' AND user_id=$1",[bob.id])
    expect((await raw()).rowCount).toBe(0)
    await expect(selected().get(f.room!.id,f.agent.id)).rejects.toThrow()
    await owner.query("UPDATE public.memberships SET status='active' WHERE organization_id='org-a' AND user_id=$1",[bob.id])
    expect((await raw()).rowCount).toBe(0)
    await rooms().addMember(f.room!.workspace_id,bob.id)
    expect((await raw()).rowCount).toBe(0);expect(await rooms().agents(f.room!.id)).toEqual([])
  })
  it('serves readable member summaries and current shared memory to viewers without exposing private fields',async()=>{
    const f=await shared(),response=await request('/hub/rooms/'+f.room!.id+'/members'),roster=await response.json()
    const entry=roster.items.find((m:any)=>m.subject_type==='agent')
    expect(entry).toMatchObject({subject_id:f.agent.id,version:1,grant_id:expect.any(String),agent:{name:f.agent.name,harnessKind:'pi',createdBy:bob.username}})
    expect(JSON.stringify(roster)).not.toContain('private-prompt');expect(JSON.stringify(roster)).not.toContain('Unshared owner fact.')
    expect(roster.items.find((m:any)=>m.subject_id===bob.publicId).user.numeric_user_id).toBe(bob.id)
    await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'owner'})
    await rooms().changeMember(f.room!.workspace_id,alice.id,1,{role:'viewer'})
    expect((await request(path(f)+'/memory')).status).toBe(200)
    const room=await rooms(bobScope).getRoom(f.room!.id);await rooms(bobScope).updateRoom(room.id,room.version,{archive:true})
    expect((await selected().get(room.id,f.agent.id)).memory_entries).toEqual(['Shared convention.'])
    await expect(update(f,[])).rejects.toMatchObject({statusCode:409})
  })
})

describe('PostgreSQL space memory',()=> {
  const spaces=(scope=aliceScope)=>new PostgresSpaceMemoryStore(database,scope)
  const ref=(f:Fixture)=>({jobId:f.job.id,attempt:f.claim.lease.attempt,grantDigest:f.grant.payloadDigest})
  const operation={scope:'space',action:'remember',content:'Use PostgreSQL for shared storage.'}
  const propose=(room:string,content:string,expected='')=>spaces().createProposal(room,{request_id:randomBytes(8).toString('hex'),proposed_content:content,expected_content:expected})
  async function configured(readOnly=false,projectMemory=true) {
    const f=await settingsFixture()
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly,projectMemory})
    const next=await selectedJob(f),payload:RunGrantV1={...f.payload,runId:next.job.id,attempt:next.claim.lease.attempt,permissionMode:readOnly?'read-only':'workspace-write',workspace:{access:readOnly?'read':'write',mountPath:'/workspace'}}
    const grant=await authorization.issue(aliceScope,next.claim.lease,payload);await jobs().start(next.claim.lease)
    return {...next,grant,payload}
  }
  it('stores private space memory with CAS, survives app recreation and never shares it with another owner',async()=> {
    const f=await settingsFixture(),workspace=f.context.workspaceId,path='/workspace/workspaces/'+workspace+'/memory'
    const initial=await (await request(path)).json();expect(initial).toMatchObject({content:'',revision:0})
    const results=await Promise.all(['First preference','Second preference'].map(content=>request(path,{content,expected_version:initial.version},'PUT')))
    expect(results.map(r=>r.status).sort()).toEqual([200,409])
    const saved=await spaces().get(workspace);app=createApp()
    expect(await (await request(path)).json()).toEqual(saved)
    expect((await request(path,undefined,'GET',bobToken)).status).toBe(404)
    await expect(spaces(otherScope).get(workspace)).rejects.toMatchObject({statusCode:404})
    expect((await database.withScope(aliceScope,c=>c.query('SELECT version,content FROM public.workspace_memory_versions'))).rows).toEqual([{version:1,content:saved.content}])
    expect(()=>getDatabase()).toThrow()
  })
  it('preserves the legacy 64,000-character Agent memory budget for CJK text',async()=> {
    const f=await settingsFixture(),memory=new PostgresAgentMemoryStore(database,aliceScope),content='字'.repeat(64000)
    expect(await memory.update(f.agent.id,content,0)).toMatchObject({content,version:1})
    await expect(async()=>memory.update(f.agent.id,content+'字',1)).rejects.toMatchObject({statusCode:422})
    expect((await database.withScope(aliceScope,c=>c.query('SELECT id FROM public.agent_memory_versions'))).rows[0].id).toBeTruthy()
  })
  it('requires group review and current manager permission, and protects proposal editing with versions',async()=> {
    const f=await fixture(true),room=f.room!,path='/hub/rooms/'+room.id
    expect((await request(path+'/memory')).status).toBe(200)
    expect((await request(path+'/memory-proposals',{request_id:'bad-member',proposed_content:'x',expected_content:''},'POST',bobToken)).status).toBe(403)
    const body={request_id:'manual-once',proposed_content:'Team fact',expected_content:''}
    const response=await request(path+'/memory-proposals',body);expect(response.status).toBe(201);const proposal=await response.json()
    expect((await (await request(path+'/memory-proposals',body)).json()).id).toBe(proposal.id)
    expect((await request(path+'/memory-proposals',{...body,proposed_content:'Changed'})).status).toBe(409)
    expect((await spaces().getRoom(room.id)).content).toBe('')
    const edited=await spaces().editProposal(room.id,proposal.id,'Reviewed team fact',proposal.version)
    expect((await request(path+'/memory-proposals/'+proposal.id+'/apply',{version:proposal.version})).status).toBe(409)
    expect((await request(path+'/memory-proposals/'+proposal.id+'/apply',{version:edited.version})).status).toBe(200)
    expect(await spaces(bobScope).getRoom(room.id)).toMatchObject({content:'Reviewed team fact',revision:1})
    await expect(spaces().update(room.workspace_id,'bypass',hashForTest('Reviewed team fact'))).rejects.toMatchObject({statusCode:409})
  })
  it('commits one concurrent review and rejects stale proposals without overwriting newer memory',async()=> {
    const f=await fixture(true),room=f.room!.id,a=await propose(room,'First'),b=await propose(room,'Second')
    const results=await Promise.allSettled([spaces().review(room,a.id,'apply',a.version),spaces().review(room,b.id,'apply',b.version)])
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    expect(results.find(r=>r.status==='rejected')).toMatchObject({reason:{statusCode:409}})
    expect((await spaces().proposals(room)).map(p=>p.status).sort()).toEqual(['applied','superseded'])
    const current=await spaces().getRoom(room),c=await propose(room,'Third',current.content)
    const other=await rooms().createRoom({name:'Another room'})
    await expect(spaces().review(other.id,c.id,'apply',c.version)).rejects.toMatchObject({statusCode:404})
    const rejected=await spaces().review(room,c.id,'reject',c.version)
    expect(rejected.status).toBe('rejected');expect(await spaces().getRoom(room)).toEqual(current)
  })
  it('rolls back content and review status together when immutable audit insertion fails',async()=> {
    const f=await fixture(true),room=f.room!.id,proposal=await propose(room,'Atomic memory')
    await owner.query("CREATE FUNCTION public.space_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER space_audit_failure BEFORE INSERT ON public.workspace_memory_versions FOR EACH ROW EXECUTE FUNCTION public.space_audit_failure()")
    try {await expect(spaces().review(room,proposal.id,'apply',proposal.version)).rejects.toThrow();expect((await spaces().getRoom(room)).content).toBe('');expect((await spaces().proposals(room))[0].status).toBe('draft')}
    finally {await owner.query('DROP TRIGGER space_audit_failure ON public.workspace_memory_versions; DROP FUNCTION public.space_audit_failure()')}
    expect((await spaces().review(room,proposal.id,'apply',proposal.version)).status).toBe('applied')
  })
  it('keeps exact group tool receipts, stages edits for review and exposes only approved memory',async()=> {
    const f=await fixture(true),room=f.room!.id,memory=new PostgresAgentMemoryStore(database,aliceScope)
    const receipts=await Promise.all(Array.from({length:5},()=>memory.invoke(ref(f),'group-once',operation)))
    expect(receipts.every(r=>r.status==='pending_review'&&r.proposal_id===receipts[0].proposal_id)).toBe(true)
    const proposals=await spaces().proposals(room);expect(proposals).toHaveLength(1)
    expect((await spaces().getRoom(room)).content).toBe('')
    expect((await spaces().snapshot(f.claim.lease))!.prompt).not.toContain('Use PostgreSQL')
    await expect(memory.invoke(ref(f),'group-once',{...operation,content:'Different'})).rejects.toMatchObject({statusCode:409})
    await spaces().review(room,proposals[0].id,'apply',proposals[0].version)
    expect(await memory.invoke(ref(f),'read-approved',{scope:'space',action:'recall'})).toMatchObject({status:'recalled',content:expect.stringContaining('Use PostgreSQL')})
    expect((await spaces().snapshot(f.claim.lease))!.prompt).toContain('Use PostgreSQL')
    const combined=await memory.runtimeSnapshot(f.claim.lease,true)
    expect(combined.spaceMemory).toEqual(await spaces().snapshot(f.claim.lease))
    expect(combined.agentMemory).toEqual(await memory.snapshot(f.claim.lease))
    expect((await database.withScope(aliceScope,c=>c.query('SELECT 1 FROM public.memory_calls'))).rowCount).toBe(2)
  })
  it('rolls back a group proposal if the durable receipt cannot be saved',async()=> {
    const f=await fixture(true)
    await owner.query("CREATE FUNCTION public.space_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER space_receipt_failure BEFORE INSERT ON public.memory_calls FOR EACH ROW EXECUTE FUNCTION public.space_receipt_failure()")
    try {await expect(spaces().invoke(ref(f),'receipt',operation)).rejects.toThrow();expect(await spaces().proposals(f.room!.id)).toEqual([])}
    finally {await owner.query('DROP TRIGGER space_receipt_failure ON public.memory_calls; DROP FUNCTION public.space_receipt_failure()')}
    expect((await spaces().invoke(ref(f),'receipt',operation)).status).toBe('pending_review')
  })
  it('uses explicit private consent and one call namespace for Agent and space memory',async()=> {
    const f=await configured(),memory=new PostgresAgentMemoryStore(database,aliceScope)
    expect((await memory.invoke(ref(f),'space-save',operation)).status).toBe('saved')
    const current=await spaces().get(f.context.workspaceId)
    expect(current.content).toContain('Use PostgreSQL')
    expect((await spaces().snapshot(f.claim.lease))!.prompt).toContain('Use PostgreSQL')
    await expect(memory.invoke(ref(f),'space-save',{scope:'agent',action:'remember',content:'private'})).rejects.toMatchObject({statusCode:409})
    await expect(memory.invoke(ref(f),'stale',{scope:'space',action:'remember',content:'new',expected_version:'0'.repeat(64)})).rejects.toMatchObject({statusCode:409})
    await jobs().cancel(f.job.id)
    await expect(memory.invoke(ref(f),'cancelled',operation)).rejects.toThrow()
    expect(await spaces().get(f.context.workspaceId)).toEqual(current)
  })
  it('denies disabled space memory and read-only writes without creating proposals or history',async()=> {
    const disabled=await configured(false,false)
    expect(await spaces().snapshot(disabled.claim.lease)).toBeUndefined()
    await expect(spaces().invoke(ref(disabled),'disabled',{scope:'space',action:'recall'})).rejects.toMatchObject({statusCode:403})
    const readOnly=await configured(true)
    expect((await spaces().invoke(ref(readOnly),'read',{scope:'space',action:'recall'})).status).toBe('recalled')
    await expect(spaces().invoke(ref(readOnly),'write',operation)).rejects.toMatchObject({statusCode:403})
    const group=await fixture(true,true,{readOnly:true})
    await expect(spaces().invoke(ref(group),'group-write',operation)).rejects.toMatchObject({statusCode:403})
    expect((await database.withScope(aliceScope,c=>c.query('SELECT 1 FROM public.workspace_memory_versions'))).rowCount).toBe(0)
    expect((await database.withScope(aliceScope,c=>c.query('SELECT 1 FROM public.team_room_memory_proposals'))).rowCount).toBe(0)
  })
  it('rechecks active membership and keeps all new tables tenant-scoped with immutable history',async()=> {
    const f=await fixture(true),room=f.room!,receipt=await spaces().invoke(ref(f),'propose',operation),proposal=(await spaces().proposals(room.id))[0]
    await spaces().review(room.id,receipt.proposal_id!,'apply',proposal.version)
    for(const table of ['workspace_memories','workspace_memory_versions','team_room_memory_proposals']) {
      expect((await data.query('SELECT * FROM public.'+table)).rows).toEqual([])
      expect((await database.withScope(otherScope,c=>c.query('SELECT * FROM public.'+table))).rows).toEqual([])
      expect((await database.withScope(bobScope,c=>c.query('SELECT * FROM public.'+table))).rows).toHaveLength(1)
    }
    await expect(data.query('UPDATE public.workspace_memory_versions SET content=\'forged\'')).rejects.toMatchObject({code:'42501'})
    await expect(data.query('DELETE FROM public.workspace_memories')).rejects.toMatchObject({code:'42501'})
    const member=(await rooms().members(room.workspace_id)).find(m=>m.user_id===bob.id)!
    await rooms().changeMember(room.workspace_id,bob.id,member.version,{remove:true})
    await expect(spaces(bobScope).getRoom(room.id)).rejects.toMatchObject({statusCode:404})
    await expect(spaces().invoke(ref(f),'owner-removed',{scope:'space',action:'recall'})).rejects.toThrow()
  })
  it('keeps archived memory readable while refusing edits and review',async()=> {
    const f=await fixture(true),room=f.room!,proposal=await propose(room.id,'Archived fact')
    await rooms().updateRoom(room.id,room.version,{archive:true})
    expect((await spaces(bobScope).getRoom(room.id)).content).toBe('')
    await expect(spaces().review(room.id,proposal.id,'apply',proposal.version)).rejects.toMatchObject({statusCode:409})
    await expect(spaces().invoke(ref(f),'archived',operation)).rejects.toThrow()
  })
  it('rechecks grant expiry after waiting on another memory transaction',async()=> {
    const f=await fixture(true),held=await owner.connect();let pending:Promise<any>|undefined
    try {
      await held.query('BEGIN');await held.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337963))',['org-a:'+f.context.workspaceId])
      pending=spaces().invoke(ref(f),'expired',operation).then(value=>({value}),error=>({error}))
      await eventually(async()=>(await control.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event='advisory') AS waiting",[dataRole])).rows[0].waiting)
      await owner.query("UPDATE public.execution_grants SET issued_at=clock_timestamp()-interval '2 seconds',expires_at=clock_timestamp()-interval '1 second' WHERE job_id=$1",[f.job.id])
      await held.query('COMMIT')
      expect(await pending).toMatchObject({error:{statusCode:409}})
      expect(await spaces().proposals(f.room!.id)).toEqual([])
      expect((await database.withScope(aliceScope,c=>c.query('SELECT 1 FROM public.memory_calls'))).rowCount).toBe(0)
    }finally{await held.query('ROLLBACK');held.release();await pending}
  })
  it('creates reviewable rollback proposals without deleting previous versions',async()=> {
    const f=await fixture(true),room=f.room!.id,a=await propose(room,'Version A')
    await spaces().review(room,a.id,'apply',a.version)
    const b=await propose(room,'Version B','Version A');await spaces().review(room,b.id,'apply',b.version)
    const rollback=await spaces().rollback(room,a.id,'rollback-once')
    expect((await spaces().rollback(room,a.id,'rollback-once')).id).toBe(rollback.id)
    expect((await spaces().getRoom(room)).content).toBe('Version B')
    await spaces().review(room,rollback.id,'apply',rollback.version)
    expect(await spaces().getRoom(room)).toMatchObject({content:'Version A',revision:3})
    expect((await database.withScope(aliceScope,c=>c.query('SELECT version FROM public.workspace_memory_versions ORDER BY version'))).rows).toEqual([{version:1},{version:2},{version:3}])
  })
  it('extracts review candidates from bounded SQL messages and retains human-readable attribution',async()=> {
    const f=await fixture(true),room=f.room!.id
    await rooms().postMessage(room,{requestId:'source',text:'团队决定采用 PostgreSQL，统一存储规范。'})
    const proposal=await spaces().createProposal(room,{request_id:'extract'})
    expect(proposal).toMatchObject({generation_mode:'extractive',status:'draft',source_from_sequence:1,source_to_sequence:1,source_message_ids:expect.any(Array)})
    expect(proposal.proposed_content).toContain(alice.username);expect(proposal.source_message_ids).toHaveLength(1)
    expect((await spaces().proposals(room))[0].source_messages).toMatchObject([{text:'团队决定采用 PostgreSQL，统一存储规范。'}])
    expect((await spaces().getRoom(room)).content).toBe('')
    await spaces().review(room,proposal.id,'apply',proposal.version)
    await expect(spaces().createProposal(room,{request_id:'nothing-new'})).rejects.toMatchObject({statusCode:422})
  })
  it('rejects secrets, oversized contents, malformed versions and forged storage scope',async()=> {
    const f=await configured(),path='/workspace/workspaces/'+f.context.workspaceId+'/memory',current=await spaces().get(f.context.workspaceId)
    for(const body of [{content:'password=unsafe-secret',expected_version:current.version},{content:'字'.repeat(50000),expected_version:current.version},
      {content:'fact',expected_version:current.version,user_id:bob.id},{content:'fact'}])expect((await request(path,body,'PUT')).status).toBe(422)
    await expect(spaces().invoke(ref(f),'forged',{...operation,workspace_id:'other'})).rejects.toMatchObject({statusCode:422})
    const controller=new AbortController();controller.abort()
    await expect(spaces().invoke(ref(f),'aborted',operation,controller.signal)).rejects.toThrow()
    expect((await spaces().get(f.context.workspaceId)).content).toBe('')
  })
  it('injects SQL space memory and runs the real Pi space-memory tool through public dispatch',async()=> {
    const f=await settingsFixture();behavior='sdk-space-memory'
    const selected=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,projectMemory:true,permissionMode:'full'})
    const initial=await spaces().get(f.context.workspaceId)
    await spaces().update(f.context.workspaceId,'Shared space preference </space_memory> stays data.',initial.version)
    await publicWorker(undefined,120000)
    const response=await request(f.path+'/tasks',{request_id:'space-sdk',message:'remember',expected_consent_id:selected.consent_id});expect(response.status).toBe(200)
    const task=await response.json();await eventually(async()=>['completed','failed','cancelled','interrupted'].includes((await jobs().get(task.id)).state),120000)
    expect((await jobs().get(task.id)).state).toBe('completed')
    expect(await spaces().get(f.context.workspaceId)).toMatchObject({revision:2,content:expect.stringContaining('The project uses PostgreSQL.')})
    expect(JSON.stringify(received[0].body.messages)).toContain('Shared space preference &lt;/space_memory&gt; stays data.')
    expect(received).toHaveLength(2)
  },150000)
})
const hashForTest=(content:string)=>createHash('sha256').update(content).digest('hex')

/** A deterministic provider that applies only the fixture's read/write calls to
 * the selected real directory. This is not a gVisor isolation certificate. */
class WorkspaceToolProvider extends MockSandboxProvider {
  beforeExecute?:()=>Promise<void>
  override async launch(id:string,spec:SandboxLaunchSpec) {
    const handle=await super.launch(id,spec);let grant=spec.grant,enabled=true
    return {...handle,connectTools:async()=>({
      authorize:async(value:typeof grant)=>{grant=value;enabled=true},renew:async(value:typeof grant)=>{grant=value},deauthorize:async()=>{enabled=false},close:async()=>{enabled=false},
      execute:async(call:import('@synbeat/types').RemoteToolCall)=> {
        await this.beforeExecute?.()
        if(!enabled||call.scope.runId!==grant.payload.runId) throw new Error('Fixture tool scope expired')
        const op=call.operation
        if(op.operation==='command'&&op.command==='fixture-long-command'){
          return {version:1 as const,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed' as const,output:'finished once'}
        }
        if(op.operation==='read'&&/^\/inputs\/[a-zA-Z0-9_-]+\/report[.]txt$/.test(op.path)){
          if(!spec.workInputSource||grant.payload.workInputs?.sha256!==spec.workInputSource.sha256)throw new Error('Unapproved fixture input mount')
          return {version:1 as const,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed' as const,
            output:readFileSync(join(spec.workInputSource.source,...op.path.slice('/inputs/'.length).split('/')),'utf8')}
        }
        if(op.operation==='read'&&op.path.startsWith('/opt/synbeat/skills/')){
          const match=op.path.match(/^\/opt\/synbeat\/skills\/([a-f0-9]{64})\/(SKILL\.md|references\/guide\.txt)$/),source=spec.skillSources.find(s=>s.sha256===match?.[1])
          if(!match||!source||!grant.payload.skills.some(s=>s.sha256===source.sha256))throw new Error('Unapproved fixture skill mount')
          return {version:1 as const,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed' as const,output:readFileSync(join(source.source,...match[2].split('/')),'utf8')}
        }
        if(op.operation==='read'&&/^\/team\/attachments\/[a-f0-9-]{36}\/1\/资料\.txt$/.test(op.path)){
          if(!spec.teamWorkspaceSource)throw new Error('No shared fixture mount')
          return {version:1 as const,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed' as const,
            output:readFileSync(join(spec.teamWorkspaceSource,op.path.slice('/team/'.length)),'utf8')}
        }
        if(!('path' in op)||!['read','write'].includes(op.operation)||!(['report.txt','/team/report.txt'].includes(op.path)||/^\/team\/[a-f0-9-]{36}\.txt$/.test(op.path))) throw new Error('Unexpected fixture operation')
        if(op.path.startsWith('/team/')&&!spec.teamWorkspaceSource)throw new Error('No shared fixture mount')
        const target=join(op.path.startsWith('/team/')?spec.teamWorkspaceSource!:spec.workspaceSource,op.path.startsWith('/team/')?op.path.slice('/team/'.length):'report.txt')
        if(op.operation==='write') writeFileSync(target,op.content)
        return {version:1 as const,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed' as const,
          output:op.operation==='read'?readFileSync(target,'utf8'):'written'}
      },
    })}
  }
}
describe('PostgreSQL workflow drafts',()=>{
  async function setup(shared=true){
    const room=await rooms().createRoom({name:'Planning',userIds:[bob.id]})
    const agent=await conversations().createAgent({name:'Researcher',harnessKind:'pi'})
    await rooms().addAgent(room.id,agent.id)
    const provider=shared?await models.forScope(aliceScope).create({name:'Shared planner',shared:true,baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret}):undefined
    const graph={stations:[{id:'start',name:'Start',type:'start'},{id:'produce',name:'Research',type:'agent_task',actor_agent:agent.id,hint:'Research and report.'},
      {id:'review',name:'Review',type:'approval_task',actor_user:alice.username,hint:'Check evidence.'},{id:'end',name:'End',type:'end'}],
      edges:[{from:'start',to:'produce'},{from:'produce',to:'review'},{from:'review',to:'end'}]}
    reply={model:'planner-alias',choices:[{message:{content:JSON.stringify(graph)}}],usage:{prompt_tokens:11,completion_tokens:7}}
    return {room,agent,provider,graph,path:'/hub/rooms/'+room.id+'/workflows/draft'}
  }
  const generate=(room:string,options:Parameters<typeof draftPostgresRoomWorkflow>[5]={})=>draftPostgresRoomWorkflow(database,models,aliceScope,room,'Prepare the launch report',options)
  it('generates a validated editable draft with scoped shared credentials and usage but no execution or SQLite',async()=>{
    const f=await setup(),response=await request(f.path,{instruction:'Prepare the launch report'})
    expect(response.status).toBe(200);const body=await response.json()
    expect(body.graph.stations[1]).toMatchObject({actor_agent:f.agent.id,actor_user:alice.username})
    expect(JSON.stringify(body)).not.toContain(secret);expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({path:'/v1/chat/completions',authorization:'Bearer '+secret,body:{model:'model-a',max_tokens:5000,stream:false}})
    const input=JSON.parse(received[0].body.messages[1].content)
    expect(input.agents).toEqual([{id:f.agent.id,name:'Researcher'}]);expect(input.humans).toContainEqual({username:alice.username})
    expect(Object.keys(input.humans[0])).toEqual(['username'])
    expect((await owner.query('SELECT purpose,job_id,agent_id,status,input_tokens,output_tokens FROM public.model_usage')).rows).toEqual([
      {purpose:'workflow_draft',job_id:null,agent_id:null,status:'completed',input_tokens:'11',output_tokens:'7'}])
    const report=await usage().report(usageRange());expect(report.summary.total).toBe(18);expect(report.agents).toEqual([])
    expect((await owner.query('SELECT (SELECT count(*) FROM public.execution_jobs) AS jobs,(SELECT count(*) FROM public.workflow_runs) AS runs')).rows[0]).toEqual({jobs:'0',runs:'0'})
    expect(()=>getDatabase()).toThrow()
  })
  it('uses the Anthropic request family and normalizes cache usage',async()=>{
    const f=await setup();await models.forScope(aliceScope).update(f.provider!.id,1,{kind:'anthropic'})
    reply={model:'planner-alias',content:[{type:'text',text:'```json\n'+JSON.stringify(f.graph)+'\n```'}],usage:{input_tokens:11,output_tokens:7,cache_read_input_tokens:5}}
    expect((await request(f.path,{instruction:'Plan it'})).status).toBe(200)
    expect(received[0]).toMatchObject({path:'/v1/messages',apiKey:secret,body:{model:'model-a',max_tokens:5000}})
    expect(received[0].body.system).toContain('Team');expect(received[0].body.response_format).toBeUndefined()
    expect((await usage().report(usageRange())).summary).toMatchObject({total:23,cache_read:5})
  })
  it('does not fall back to private, disabled or another organization shared provider',async()=>{
    const f=await setup(false)
    await models.forScope(aliceScope).create({name:'Private',baseUrl:upstreamOrigin,models:['model-a'],apiKey:secret})
    await models.forScope(otherScope).create({name:'Other organization',shared:true,baseUrl:upstreamOrigin,models:['model-a'],apiKey:secret})
    await models.forScope(aliceScope).create({name:'Disabled shared',shared:true,enabled:false,baseUrl:upstreamOrigin,models:['model-a'],apiKey:secret})
    expect((await request(f.path,{instruction:'Plan'})).status).toBe(409);expect(received).toEqual([])
  })
  it('rejects forged input and organization, missing authentication and viewers before any model request',async()=>{
    const f=await setup()
    expect((await request(f.path,{instruction:'Plan',provider_id:f.provider!.id})).status).toBe(422)
    expect((await request(f.path,{instruction:'Plan',organization_id:otherScope.organizationId})).status).toBe(422)
    expect((await request(f.path,{instruction:'x'.repeat(8001)})).status).toBe(422)
    expect((await request(f.path,{instruction:'Plan'},'POST','')).status).toBe(401)
    const token=await createAccessToken({sub:alice.username,uid:alice.publicId,org_id:otherScope.organizationId,ver:0})
    expect((await request(f.path,{instruction:'Plan'},'POST',token)).status).toBe(404)
    await rooms().changeMember(f.room.workspace_id,bob.id,1,{role:'viewer'})
    expect([403,409]).toContain((await request(f.path,{instruction:'Plan'},'POST',bobToken)).status)
    expect(received).toEqual([])
  })
  it.each(['invalid-json','unknown-agent','cycle','unsafe-config','no-review','nul-text'])('rejects %s model output without starting a workflow',async kind=>{
    const f=await setup(),graph:any=structuredClone(f.graph)
    if(kind==='unknown-agent')graph.stations[1].actor_agent='invented-agent'
    if(kind==='cycle')graph.edges.push({from:'review',to:'produce'})
    if(kind==='unsafe-config')graph.stations[1].command='run-arbitrary-code'
    if(kind==='nul-text')graph.stations[1].hint='Invalid\0text'
    if(kind==='no-review'){graph.stations=graph.stations.filter((s:any)=>s.id!=='review');graph.edges=[{from:'start',to:'produce'},{from:'produce',to:'end'}]}
    reply={choices:[{message:{content:kind==='invalid-json'?'not json':JSON.stringify(graph)}}]}
    expect((await request(f.path,{instruction:'Plan'})).status).toBe(422)
    expect((await owner.query('SELECT status,input_tokens FROM public.model_usage')).rows).toEqual([{status:'completed',input_tokens:null}])
    expect((await new PostgresWorkflowStore(database,aliceScope).list(f.room.id)).items).toEqual([])
  })
  it.each(['agent-removed','actor-removed','archived'])('rechecks %s after generation while retaining its accounting receipt',async change=>{
    const f=await setup()
    const transport:typeof fetch=async(input,init)=>{
      if(change==='agent-removed')await rooms().removeAgent(f.room.id,f.agent.id,1)
      if(change==='actor-removed'){
        await rooms().changeMember(f.room.workspace_id,bob.id,1,{role:'owner'})
        await rooms(bobScope).changeMember(f.room.workspace_id,alice.id,1,{remove:true})
      }
      if(change==='archived')await rooms().updateRoom(f.room.id,1,{archive:true})
      return fetch(input,init)
    }
    await expect(generate(f.room.id,{fetch:transport})).rejects.toMatchObject({statusCode:change==='agent-removed'?422:change==='archived'?409:404})
    expect((await owner.query('SELECT status FROM public.model_usage')).rows).toEqual([{status:'completed'}])
  })
  it('atomically limits concurrent drafts across callers and rejects changed or private provider admission',async()=>{
    const f=await setup(),ref={id:f.provider!.id,version:1,model:'model-a'}
    const results=await Promise.allSettled(Array.from({length:5},()=>usage().beginWorkflowDraft(f.room.id,ref)))
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(2)
    expect(results.filter(r=>r.status==='rejected').every(r=>(r as PromiseRejectedResult).reason.statusCode===429)).toBe(true)
    for(const result of results)if(result.status==='fulfilled')await usage().finish(result.value,'cancelled')
    await models.forScope(aliceScope).update(f.provider!.id,1,{name:'Renamed'})
    await expect(usage().beginWorkflowDraft(f.room.id,ref)).rejects.toMatchObject({statusCode:403})
    const personal=await models.forScope(aliceScope).create({name:'Private',baseUrl:upstreamOrigin,models:['model-a'],apiKey:secret})
    await expect(usage().beginWorkflowDraft(f.room.id,{...ref,id:personal.id})).rejects.toMatchObject({statusCode:403})
    const receipt=await usage().beginWorkflowDraft(f.room.id,{...ref,version:2});await usage().finish(receipt,'cancelled')
    expect(received).toEqual([])
  })
  it('shares beta budgets with agent execution, selects the configured model and caps output',async()=>{
    const f=await setup(false),provider=await officialFixture({user_daily_requests:1})
    await official().configure({provider_id:provider.id,model:'model-b',version:1,...limits,user_daily_requests:1})
    expect((await request(f.path,{instruction:'Plan'})).status).toBe(200)
    expect(received[0].body).toMatchObject({model:'model-b',max_tokens:8192})
    expect((await official().view()).used_requests).toBe(1)
    expect((await request(f.path,{instruction:'Again'})).status).toBe(429)
    const execution=await fixture(false,true,{provider,model:'model-b'})
    expect((await modelCall(execution,{model:'model-b'})).status).toBe(429);expect(received).toHaveLength(1)
  })
  it('reports a draft cut off by the beta output budget instead of an unusable plan',async()=>{
    const f=await setup(false),provider=await officialFixture({user_daily_requests:2})
    await official().configure({provider_id:provider.id,model:'model-b',version:1,...limits,user_daily_requests:2,max_output_tokens:2048})
    reply={choices:[{message:{content:'{"stations":[{"id":"start"'},finish_reason:'length'}]}
    const response=await request(f.path,{instruction:'Plan a very large workflow'})
    expect(response.status).toBe(422)
    expect(await response.text()).toContain('内测模型单次输出上限（2048 tokens）内没有完成流程生成')
    expect(received[0].body.max_tokens).toBe(2048)
    expect((await owner.query('SELECT status FROM public.model_usage')).rows).toEqual([{status:'completed'}])
  })
  it('keeps the hourly draft budget after completion and uses database time to expire it',async()=>{
    const f=await setup(),ref={id:f.provider!.id,version:1,model:'model-a'}
    for(let n=0;n<60;n++){const receipt=await usage().beginWorkflowDraft(f.room.id,ref);await usage().finish(receipt,'failed')}
    await expect(usage().beginWorkflowDraft(f.room.id,ref)).rejects.toMatchObject({statusCode:429})
    await owner.query("UPDATE public.model_usage SET created_at=clock_timestamp()-interval '61 minutes'")
    const receipt=await usage().beginWorkflowDraft(f.room.id,ref);await usage().finish(receipt,'cancelled')
  })
  it('shares the beta concurrency slot with execution and releases it when a draft finishes',async()=>{
    const f=await setup(false),provider=await officialFixture({concurrent_requests:1})
    const receipt=await usage().beginWorkflowDraft(f.room.id,{id:provider.id,version:1,model:'model-a'})
    const execution=await fixture(false,true,{provider})
    expect((await modelCall(execution)).status).toBe(429);expect(received).toHaveLength(0)
    await usage().finish(receipt,'cancelled');expect((await modelCall(execution)).status).toBe(200)
  })
  it('does not send a model request when accounting cannot commit',async()=>{
    const f=await setup();await owner.query(`REVOKE INSERT ON public.model_usage FROM "${dataRole}"`)
    try {expect((await request(f.path,{instruction:'Plan'})).status).toBe(403);expect(received).toHaveLength(0)}
    finally {await owner.query(`GRANT INSERT ON public.model_usage TO "${dataRole}"`)}
  })
  it('excludes an agent whose owner has lost group participation even if an old projection remains',async()=>{
    const f=await setup(),agent=await conversations(bobScope).createAgent({name:'Former member agent',harnessKind:'pi'})
    await rooms(bobScope).addAgent(f.room.id,agent.id)
    await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id='org-a' AND user_id=$1",[bob.id])
    await generate(f.room.id)
    expect(JSON.parse(received[0].body.messages[1].content).agents).toEqual([{id:f.agent.id,name:'Researcher'}])
  })
  it('reaps abandoned drafts in bounded batches and accepts an identical late receipt without inventing success',async()=>{
    const f=await setup(),receipt=await usage().beginWorkflowDraft(f.room.id,{id:f.provider!.id,version:1,model:'model-a'})
    expect(await maintenance.recoverModelUsage(1)).toBe(0)
    await owner.query("UPDATE public.model_usage SET deadline_at=clock_timestamp()-interval '1 second' WHERE id=$1",[receipt.id])
    expect(await maintenance.recoverModelUsage(1)).toBe(1);expect(await maintenance.recoverModelUsage(1)).toBe(0)
    const counts={inputTokens:4,outputTokens:2,cacheReadTokens:null,cacheWriteTokens:null}
    await usage().finish(receipt,'completed',counts);await usage().finish(receipt,'completed',counts)
    expect((await owner.query('SELECT status,input_tokens,output_tokens FROM public.model_usage')).rows).toEqual([{status:'interrupted',input_tokens:'4',output_tokens:'2'}])
    await expect(usage().finish({...receipt,token:'0'.repeat(64)},'completed',counts)).rejects.toMatchObject({statusCode:409})
  })
  it('enforces RLS and append-only accounting without weakening execution-grant admission',async()=>{
    const f=await setup(),receipt=await usage().beginWorkflowDraft(f.room.id,{id:f.provider!.id,version:1,model:'model-a'})
    expect((await database.withScope(otherScope,c=>c.query('SELECT id FROM public.model_usage WHERE id=$1',[receipt.id]))).rows).toEqual([])
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.model_usage SET purpose='execution' WHERE id=$1",[receipt.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query('DELETE FROM public.model_usage WHERE id=$1',[receipt.id]))).rejects.toMatchObject({code:'42501'})
    await expect(usage(bobScope).beginWorkflowDraft(f.room.id,{id:f.provider!.id,version:2,model:'model-a'})).rejects.toMatchObject({statusCode:403})
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.model_usage(id,organization_id,user_id,job_id,attempt,agent_id,provider_id,provider_version,model,funding,funding_organization_id,completion_token_hash,deadline_at)
      VALUES('forged',$1,$2,'fake',1,$3,$4,1,'model-a','shared',$1,$5,clock_timestamp()+interval '1 minute')`,[aliceScope.organizationId,alice.id,f.agent.id,f.provider!.id,'a'.repeat(64)]))).rejects.toMatchObject({code:'42501'})
    await usage().finish(receipt,'cancelled')
  })
  it('denies unapproved hosts before accounting and does not follow upstream redirects',async()=>{
    const f=await setup()
    await expect(generate(f.room.id,{env:{NODE_ENV:'production',SYNBEAT_MODEL_PROVIDER_ALLOWED_HOSTS:''}})).rejects.toMatchObject({statusCode:403})
    expect((await owner.query('SELECT count(*) AS n FROM public.model_usage')).rows[0].n).toBe('0')
    behavior='redirect';const response=await request(f.path,{instruction:'Plan'})
    expect(response.status).toBe(502);expect(JSON.stringify(await response.json())).not.toContain(secret)
    expect(received).toHaveLength(1);expect((await owner.query('SELECT status FROM public.model_usage')).rows).toEqual([{status:'failed'}])
  })
  it.each(['oversized','timeout','cancelled'])('bounds %s responses and finalizes usage without an automatic retry',async kind=>{
    const f=await setup(),controller=new AbortController()
    if(kind==='oversized')reply={choices:[{message:{content:'x'.repeat(300*1024)}}]}
    if(kind==='timeout')behavior='stream'
    const transport:typeof fetch=async(input,init)=>{if(kind==='cancelled')controller.abort();return fetch(input,init)}
    await expect(generate(f.room.id,{fetch:transport,signal:controller.signal,timeoutMs:kind==='timeout'?500:60000})).rejects.toMatchObject({statusCode:502})
    expect((await owner.query('SELECT status FROM public.model_usage')).rows).toEqual([{status:kind==='oversized'?'failed':kind==='timeout'?'interrupted':'cancelled'}])
    expect(received.length).toBeLessThanOrEqual(1)
  })
})

describe('PostgreSQL workflow waits forms and branches',()=>{
  const flows=(scope=aliceScope)=>new PostgresWorkflowStore(database,scope)
  const tasks=(scope=aliceScope)=>new PostgresPipelineTaskStore(database,scope)
  const start={id:'start',type:'start',name:'Start'},end={id:'end',type:'end',name:'End'}
  const human=(id:string,actor=bob.username)=>({id,type:'human_task',name:id,actor_user:actor,hint:'Provide '+id})
  const edge=(from:string,to:string)=>({from,to})
  async function setup(){const f=await fixture(true,false);await jobs().cancel(f.job.id);return f}
  async function create(graph:unknown,f?:Fixture){const value=f??await setup(),made=await flows().create(value.room!.id,{title:'Advanced flow',graph,request_id:randomBytes(12).toString('hex')});return {...value,...made}}
  async function tick(id:string){await database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET next_check_at=clock_timestamp() WHERE id=$1',[id]));await flows().reconcile(8,false)}
  const node=async(id:string,station:string)=>(await flows().get(id)).nodes.filter(n=>n.station_id===station).at(-1)!
  const submit=async(id:string,station:string,form?:unknown,scope=bobScope)=>{
    const n=await node(id,station);return flows(scope).complete(id,n.id,{version:n.version,action:'complete',message:'Completed '+station,...(form!==undefined?{form_data:form}:{})})
  }
  function waitGraph(mode:'manual'|'timer'){
    return {stations:[start,{id:'wait',name:'Wait',type:'wait_task',hint:'Wait for a response',wait_policy:mode==='manual'?{mode}:{mode,delay_seconds:1},...(mode==='manual'?{actor_user:bob.username}:{})},human('final',alice.username),end],
      edges:[edge('start','wait'),edge('wait','final'),edge('final','end')]}
  }
  function branchGraph(){return {variables:{threshold:10},stations:[start,{...human('input'),form_schema:[{key:'amount',type:'number',required:true},{key:'route',type:'select',options:['high','low']}]},
    {id:'choose',name:'Choose',type:'exclusive_gateway'},human('high'),human('low'),{id:'merge',name:'Merge',type:'exclusive_gateway'},human('final',alice.username),end],
    edges:[edge('start','input'),edge('input','choose'),{...edge('choose','high'),condition:'variables.tasks.input.amount >= variables.threshold'},
      {...edge('choose','low'),default:true},edge('high','merge'),edge('low','merge'),edge('merge','final'),edge('final','end')]}}
  it('persists a timer deadline once and wakes it using database time after a new connection pool',async()=>{
    const graph=waitGraph('timer');graph.stations=graph.stations.map(s=>s.id==='wait'?{...s,wait_policy:{mode:'timer',delay_seconds:3}}:s)
    const f=await create(graph);await Promise.all([tick(f.run_id),tick(f.run_id)])
    const first=await node(f.run_id,'wait');expect(first).toMatchObject({state:'ready',can_wake:false,can_complete:false});expect(first.wait_until).not.toBeNull()
    const skew=vi.spyOn(Date,'now').mockReturnValue(Date.now()+86400_000)
    try{await tick(f.run_id);expect((await node(f.run_id,'wait')).state).toBe('ready')}finally{skew.mockRestore()}
    const pool=createPostgresPool(runtimeUrl,{max:1})
    try{
      const reopened=await PostgresDatabase.connect(pool),store=new PostgresWorkflowStore(reopened,aliceScope)
      expect((await store.get(f.run_id)).nodes.find(n=>n.station_id==='wait')!.wait_until).toBe(first.wait_until)
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,Date.parse(first.wait_until!)-Date.now())+100));await tick(f.run_id)
      expect((await store.get(f.run_id)).nodes.find(n=>n.station_id==='wait')!.state).toBe('completed')
      await tick(f.run_id);expect((await flows().history(f.run_id)).items.filter(e=>e.kind==='timer_elapsed')).toHaveLength(1)
    }finally{await pool.end()}
    expect((await node(f.run_id,'final')).can_complete).toBe(true)
  })
  it('uses assigned manual wake with CAS and projects it as actionable work',async()=>{
    const f=await create(waitGraph('manual'));await tick(f.run_id);const wait=await node(f.run_id,'wait')
    expect((await tasks(bobScope).get(wait.id))).toMatchObject({can_wake:true,can_submit:false,wait_until:null})
    expect((await new PostgresWorkItemStore(database,bobScope).get(f.work_item_id)).requires_my_action).toBe(true)
    expect((await request('/hub/tasks/'+wait.id+'/wake',{version:wait.version})).status).toBe(404)
    const replies=await Promise.all([request('/hub/tasks/'+wait.id+'/wake',{version:wait.version},'POST',bobToken),request('/hub/tasks/'+wait.id+'/wake',{version:wait.version},'POST',bobToken)])
    expect(replies.map(r=>r.status).sort()).toEqual([200,409]);await tick(f.run_id)
    expect((await node(f.run_id,'final')).state).toBe('ready')
    expect((await flows().history(f.run_id)).items.filter(e=>e.kind==='wake')).toHaveLength(1)
  })
  it('refuses human completion or manual wake of a timer node',async()=>{
    const f=await create(waitGraph('timer'));await tick(f.run_id);const n=await node(f.run_id,'wait')
    for(const action of ['wake','complete'])expect((await request('/hub/rooms/'+f.room!.id+'/workflows/'+f.run_id+'/nodes/'+n.id,{action,version:n.version,message:'forged'})).status).toBe(404)
    expect((await tasks().get(n.id)).can_wake).toBe(false)
  })
  it('keeps an absolute deadline during pause and resumes an overdue wait once',async()=>{
    const f=await create(waitGraph('timer'));await tick(f.run_id);const deadline=(await node(f.run_id,'wait')).wait_until
    await flows().control(f.run_id,'pause',(await flows().get(f.run_id)).version)
    await new Promise(resolve=>setTimeout(resolve,1100));await tick(f.run_id)
    expect((await node(f.run_id,'wait')).state).toBe('ready')
    await flows().control(f.run_id,'resume',(await flows().get(f.run_id)).version);await tick(f.run_id)
    expect(await node(f.run_id,'wait')).toMatchObject({state:'completed',wait_until:deadline})
  })
  it('cancels pending waits and does not wake them after their deadline',async()=>{
    const f=await create(waitGraph('timer'));await tick(f.run_id)
    await flows().control(f.run_id,'cancel',(await flows().get(f.run_id)).version)
    await new Promise(resolve=>setTimeout(resolve,1100));await tick(f.run_id)
    expect((await node(f.run_id,'wait')).state).toBe('cancelled')
    expect((await flows().history(f.run_id)).items.some(e=>e.kind==='timer_elapsed')).toBe(false)
  })
  it('blocks a revoked wait assignee and pauses the workflow before advancing',async()=>{
    const f=await create(waitGraph('manual'));await tick(f.run_id);const n=await node(f.run_id,'wait')
    const member=(await rooms().roomMembers(f.room!.id)).items.find(m=>m.subject_type==='user'&&m.user?.numeric_user_id===bob.id)!
    await rooms().changeMember(f.room!.workspace_id,bob.id,member.version,{role:'viewer'})
    expect((await tasks(bobScope).get(n.id)).can_wake).toBe(false)
    expect((await request('/hub/tasks/'+n.id+'/wake',{version:n.version},'POST',bobToken)).status).toBe(404)
    await tick(f.run_id);expect((await flows().get(f.run_id))).toMatchObject({state:'paused',blocked_reason:'authorization_changed'})
  })
  it('validates typed form values without truncating invalid numbers and preserves accepted values',async()=>{
    const graph=branchGraph(),f=await create(graph);await tick(f.run_id);const n=await node(f.run_id,'input'),path='/hub/tasks/'+n.id+'/submit'
    for(const form_data of [{},{amount:'12abc'},{amount:'0x20'},{amount:true},{amount:'Infinity'},{amount:20,extra:'unexpected'},{amount:20,route:'not-an-option'},Object.fromEntries([['__proto__','bad'],['amount',20]])]){
      expect((await request(path,{version:n.version,message:'Report',form_data},'POST',bobToken)).status).toBe(422)
    }
    expect((await request(path,{version:n.version,message:'Report',form_data:{amount:'12.5',route:'high'}},'POST',bobToken)).status).toBe(200)
    expect((await node(f.run_id,'input')).form_data).toEqual({amount:12.5,route:'high'})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.workflow_nodes SET form_data='{}'::jsonb WHERE id=$1",[n.id]))).rejects.toMatchObject({code:'23514'})
  })
  it.each([20,5])('chooses one conditional path for amount %s and skips the other through the merge',async amount=>{
    const f=await create(branchGraph());await tick(f.run_id);await submit(f.run_id,'input',{amount});await Promise.all([tick(f.run_id),tick(f.run_id)])
    const chosen=amount>=10?'high':'low',unused=chosen==='high'?'low':'high'
    expect(await node(f.run_id,'choose')).toMatchObject({state:'completed',chosen_to:chosen})
    expect((await node(f.run_id,unused))).toMatchObject({state:'skipped',can_complete:false})
    expect((await node(f.run_id,chosen)).state).toBe('ready')
    expect((await node(f.run_id,'merge')).state).toBe('waiting')
    await submit(f.run_id,chosen);await tick(f.run_id);await submit(f.run_id,'final',undefined,aliceScope);await tick(f.run_id)
    expect((await flows().get(f.run_id)).state).toBe('done')
    expect((await flows().history(f.run_id)).items.filter(e=>e.kind==='branch_selected')).toHaveLength(2)
    expect((await tasks().list({runId:f.run_id,mine:false,status:'skipped'})).items.map(t=>t.station_id)).toEqual([unused])
  })
  it('persists branch choices and rejects changes even when a new worker reconciles',async()=>{
    const f=await create(branchGraph());await tick(f.run_id);await submit(f.run_id,'input',{amount:20});await tick(f.run_id)
    const n=await node(f.run_id,'choose')
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.workflow_nodes SET chosen_to='low' WHERE id=$1",[n.id]))).rejects.toMatchObject({code:'23514'})
    const pool=createPostgresPool(runtimeUrl,{max:1})
    try{const reopened=await PostgresDatabase.connect(pool);await new PostgresWorkflowStore(reopened,aliceScope).reconcile(8,false)
      expect((await new PostgresWorkflowStore(reopened,aliceScope).get(f.run_id)).nodes.find(v=>v.id===n.id)!.chosen_to).toBe('high')
    }finally{await pool.end()}
  })
  it('supports declared route form choices without treating them as executable expressions',async()=>{
    const graph=branchGraph();graph.edges[2]={...edge('choose','high'),condition:'high'}
    const f=await create(graph);await tick(f.run_id);await submit(f.run_id,'input',{amount:1,route:'high'});await tick(f.run_id)
    expect((await node(f.run_id,'choose')).chosen_to).toBe('high')
  })
  it('keeps same-name parallel form fields separate when choosing a branch',async()=>{
    const graph={stations:[start,{id:'fork',name:'Fork',type:'parallel_gateway'},
      {...human('a'),form_schema:[{key:'score',type:'number',required:true}]},{...human('b'),form_schema:[{key:'score',type:'number',required:true}]},
      {id:'join',name:'Join',type:'parallel_gateway'},{id:'choose',name:'Choose',type:'exclusive_gateway'},human('high'),human('low'),{id:'merge',name:'Merge',type:'exclusive_gateway'},human('final',alice.username),end],
      edges:[edge('start','fork'),edge('fork','a'),edge('fork','b'),edge('a','join'),edge('b','join'),edge('join','choose'),
        {...edge('choose','high'),condition:'variables.tasks.a.score > variables.tasks.b.score'},{...edge('choose','low'),default:true},edge('high','merge'),edge('low','merge'),edge('merge','final'),edge('final','end')]}
    const f=await create(graph);await tick(f.run_id);await Promise.all([submit(f.run_id,'a',{score:20}),submit(f.run_id,'b',{score:10})]);await tick(f.run_id)
    expect((await node(f.run_id,'choose')).chosen_to).toBe('high')
    expect((await node(f.run_id,'a')).form_data.score).toBe(20);expect((await node(f.run_id,'b')).form_data.score).toBe(10)
  })
  it.each([false,true])('handles conflicting parallel route choices with explicit field selection %s',async explicit=>{
    const graph={stations:[start,{id:'fork',name:'Fork',type:'parallel_gateway'},
      {...human('a'),form_schema:[{key:'route',type:'text',required:true}]},{...human('b'),form_schema:[{key:'route',type:'text',required:true}]},
      {id:'join',name:'Join',type:'parallel_gateway'},{id:'choose',name:'Choose',type:'exclusive_gateway'},human('high'),human('low'),{id:'merge',name:'Merge',type:'exclusive_gateway'},human('final',alice.username),end],
      edges:[edge('start','fork'),edge('fork','a'),edge('fork','b'),edge('a','join'),edge('b','join'),edge('join','choose'),
        {...edge('choose','high'),condition:explicit?'variables.tasks.a.route == "high"':'high'},{...edge('choose','low'),default:true},edge('high','merge'),edge('low','merge'),edge('merge','final'),edge('final','end')]}
    const f=await create(graph);await tick(f.run_id);await submit(f.run_id,'a',{route:'high'});await submit(f.run_id,'b',{route:'low'});await tick(f.run_id)
    expect((await flows().get(f.run_id))).toMatchObject({state:explicit?'running':'paused',blocked_reason:explicit?null:'branch_input_conflict'})
    expect((await node(f.run_id,'choose')).chosen_to).toBe(explicit?'high':null)
  })
  it('never admits an agent job on an unselected path',async()=>{
    const f=await setup(),settings=new PostgresRoomExecutionSettingsStore(database,bobScope,models),current=await settings.get(f.room!.id,f.agent.id)
    await settings.update(f.room!.id,f.agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    const graph=branchGraph();graph.stations=graph.stations.map(s=>s.id==='low'?{id:'low',name:'Unused agent',type:'agent_task',actor_agent:f.agent.id,hint:'Must never execute'}:s)
    const run=await create(graph,f);await tick(run.run_id);await submit(run.run_id,'input',{amount:20})
    await database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET next_check_at=clock_timestamp() WHERE id=$1',[run.run_id]));await flows().reconcile()
    expect(await node(run.run_id,'low')).toMatchObject({state:'skipped',job_id:null})
    expect((await flows().history(run.run_id)).items.filter(e=>e.kind==='node_dispatched')).toHaveLength(0)
    expect(await jobs().claim('unused-branch',60000,'room-cloud')).toBeNull()
  })
  it('rolls back a branch decision with its audit event and retries it once',async()=>{
    const f=await create(branchGraph());await tick(f.run_id);await submit(f.run_id,'input',{amount:20})
    await owner.query(`REVOKE INSERT ON public.workflow_events FROM "${dataRole}"`)
    try{await expect(tick(f.run_id)).rejects.toMatchObject({code:'42501'})}finally{await owner.query(`GRANT INSERT ON public.workflow_events TO "${dataRole}"`)}
    expect((await node(f.run_id,'choose'))).toMatchObject({state:'waiting',chosen_to:null})
    await tick(f.run_id);expect((await flows().history(f.run_id)).items.filter(e=>e.kind==='branch_selected')).toHaveLength(1)
  })
  it('preserves previous forms on rejection and requires a fresh submission for the new round',async()=>{
    const graph={stations:[start,{...human('work'),form_schema:[{key:'count',type:'number',required:true}]},
      {...human('review',alice.username),type:'approval_task'},end],edges:[edge('start','work'),edge('work','review'),edge('review','end')]}
    const f=await create(graph);await tick(f.run_id);await submit(f.run_id,'work',{count:1});await tick(f.run_id)
    const old=await node(f.run_id,'work'),review=await node(f.run_id,'review')
    await flows().complete(f.run_id,review.id,{version:review.version,action:'reject',message:'Please revise'});await tick(f.run_id)
    expect((await tasks().get(old.id)).form_data).toEqual({count:1});expect((await node(f.run_id,'work')).form_data).toEqual({})
    await expect(submit(f.run_id,'work')).rejects.toMatchObject({statusCode:422});await submit(f.run_id,'work',{count:2})
    expect((await node(f.run_id,'work')).round).toBe(2)
  })
  it('applies advanced snapshots from versioned templates only after explicit start',async()=>{
    const f=await setup(),defs=new PostgresPipelineDefinitionStore(database,aliceScope)
    const definition=await defs.create({name:'Wait template',stations_graph:waitGraph('manual'),request_id:randomBytes(12).toString('hex')})
    const run=await defs.createRun(definition.id,{definition_version:1,workspace_id:f.room!.workspace_id,request_id:randomBytes(12).toString('hex')})
    await tick(run.run_id);expect((await node(run.run_id,'wait')).state).toBe('waiting')
    await flows().start(run.run_id,1);await tick(run.run_id);expect((await tasks(bobScope).get((await node(run.run_id,'wait')).id)).can_wake).toBe(true)
  })
  it('rejects unsafe waits, invalid form configuration, undeclared variables and unsupported cycles without partial work',async()=>{
    const f=await setup(),base=branchGraph(),wait=waitGraph('timer')
    const graphs=[{...wait,stations:wait.stations.map(s=>s.id==='wait'?{...s,wait_policy:{mode:'timer',delay_seconds:0}}:s)},
      {...wait,stations:wait.stations.map(s=>s.id==='wait'?{...s,actor_user:bob.username}:s)},
      {...base,stations:base.stations.map(s=>s.id==='input'?{...s,form_schema:[{key:'__proto__',type:'text'}]}:s)},
      {...base,stations:base.stations.map(s=>s.id==='input'?{...s,form_schema:[{key:'route',type:'number'}]}:s)},
      {...base,stations:base.stations.map(s=>s.id==='input'?{...s,id:'__proto__'}:s),edges:base.edges.map(e=>({...e,from:e.from==='input'?'__proto__':e.from,to:e.to==='input'?'__proto__':e.to}))},
      {...base,edges:base.edges.map(e=>e.from==='choose'&&e.to==='high'?{...e,condition:'amount > 10'}:e)},
      {...base,edges:base.edges.map(e=>e.from==='choose'&&e.to==='high'?{...e,condition:'variables.tasks.future.count > 1'}:e)},
      {...base,variables:{tasks:{input:{amount:99}}}},
      {...base,loop_policy:{max_rounds:3},edges:[...base.edges,edge('high','input')]}]
    for(const graph of graphs)await expect(create(graph,f)).rejects.toMatchObject({statusCode:422})
    expect((await tasks().runs()).items).toHaveLength(0)
  })
  it('rejects XOR merge of concurrent paths instead of losing a parallel arrival',async()=>{
    const f=await setup(),graph={stations:[start,{id:'fork',name:'Fork',type:'parallel_gateway'},human('a'),human('b'),{id:'merge',name:'Merge',type:'exclusive_gateway'},human('final',alice.username),end],
      edges:[edge('start','fork'),edge('fork','a'),edge('fork','b'),edge('a','merge'),edge('b','merge'),edge('merge','final'),edge('final','end')]}
    await expect(create(graph,f)).rejects.toMatchObject({statusCode:422})
  })
  it('isolates form submissions, deadlines and branch history across organizations',async()=>{
    const f=await create(branchGraph());await tick(f.run_id);await submit(f.run_id,'input',{amount:20});await tick(f.run_id)
    await expect(flows(otherScope).get(f.run_id)).rejects.toMatchObject({statusCode:404})
    expect((await tasks(otherScope).list({mine:false,runId:f.run_id})).items).toEqual([])
    const input=await node(f.run_id,'input')
    await expect(flows(otherScope).complete(f.run_id,input.id,{action:'complete',version:input.version,message:'forged',form_data:{amount:50}})).rejects.toMatchObject({statusCode:404})
  })
})

describe('PostgreSQL private work delegations',()=>{
  const flows=(scope=aliceScope)=>new PostgresWorkflowStore(database,scope)
  const delegates=(scope=bobScope)=>new PostgresWorkDelegationStore(database,scope)
  const rid=()=>randomBytes(12).toString('hex')
  async function tick(id:string){await database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET next_check_at=clock_timestamp() WHERE id=$1',[id]));await flows().reconcile()}
  const node=async(id:string,station='work')=>(await flows().get(id)).nodes.filter(n=>n.station_id===station).at(-1)!
  async function setup(options:{form?:boolean;timeout?:number;harness?:string}={}){
    const room=await rooms().createRoom({name:'Delegation source',userIds:[bob.id]})
    const agent=await conversations(bobScope).createAgent({name:'Private assistant',harnessKind:options.harness??'pi'})
    const graph={stations:[{id:'start',name:'Start',type:'start'},
      {id:'work',name:'Draft report',type:'human_task',actor_user:bob.username,hint:'Use evidence',
        ...(options.form?{form_schema:[{key:'score',type:'number',required:true}]}:{}),...(options.timeout?{execution_policy:{timeout_seconds:options.timeout}}:{})},
      {id:'review',name:'Review',type:'approval_task',actor_user:alice.username,hint:'Check the submitted report'},{id:'end',name:'End',type:'end'}],
      edges:[{from:'start',to:'work'},{from:'work',to:'review'},{from:'review',to:'end'}]}
    const run=await flows().create(room.id,{title:'Shared report',description:'Verify the facts',graph,request_id:rid()});await tick(run.run_id)
    const task=await node(run.run_id),input={task_id:task.id,node_version:task.version,room_id:room.id,agent_id:agent.id,request_id:rid()}
    return {room,agent,task,input,...run,path:'/hub/work-items/'+run.work_item_id+'/assistant-delegations'}
  }
  it.each(['pi',...(process.env.SYNBEAT_HERMES_PYTHON?['hermes']:[])])('opens a delegated private session with the agent environment and admits the initial prompt exactly once (%s)',async harness=>{
    const f=await setup({harness})
    const provider=await models.forScope(bobScope).create({name:'Assistant model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await bindings(bobScope).bind(f.agent.id,0,provider.id,'model-a')
    const response=await request(f.path,{...f.input,execution_kind:'hub-private'},'POST',bobToken)
    expect(response.status).toBe(201)
    const {delegation,session}=await response.json()
    taskAdmissionAvailable=true
    const path='/agents/'+f.agent.id+'/sessions/'+session.id+'/execution'
    const open=async()=>{const r=await request(path,undefined,'GET',bobToken);expect(r.status).toBe(200);return r.json()}
    const [first,reopened]=await Promise.all([open(),open()])
    expect(first.binding,JSON.stringify({reason:first.cloud_sandbox?.reason})).toMatchObject({enabled:true,online:true,execution_target:'cloud_sandbox',workspace_ref:session.workspace_id})
    expect(first.binding.workspace_ref).not.toBe(f.room.workspace_id)
    expect(reopened.binding.consent_id).toBe(first.binding.consent_id)
    const body={request_id:'work-start:'+delegation.id,message:delegation.prompt,expected_consent_id:first.binding.consent_id}
    const start=async()=>{const r=await request(path+'/tasks',body,'POST',bobToken);expect(r.status,await r.clone().text()).toBe(200);return r.json()}
    const task=await start()
    expect(task).toMatchObject({message:delegation.prompt,state:'queued'})
    expect((await start()).id).toBe(task.id)
    await settings(bobScope).update(f.agent.id,session.id,first.settings_version,{enabled:false})
    expect((await open()).binding).toBeUndefined()
  })
  async function teamSource(){
    const f=await setup(),second=await conversations(bobScope).createAgent({name:'Team researcher',harnessKind:'pi'})
    const provider=await models.forScope(bobScope).create({name:'Team model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    for(const agent of [f.agent,second])await bindings(bobScope).bind(agent.id,0,provider.id,'model-a')
    const team=await rooms(bobScope).createRoom({name:'My team',conversationKind:'agent_team',agentIds:[f.agent.id,second.id],stewardAgentId:f.agent.id})
    const settings=new PostgresRoomExecutionSettingsStore(database,bobScope,models)
    for(const agent of [f.agent,second]){
      const current=await settings.get(team.id,agent.id)
      await settings.update(team.id,agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    }
    return {...f,team,second,body:{...f.input,agent_id:'',team_id:team.id,execution_kind:'hub-team',file_paths:[] as string[]}}
  }
  it('creates a SQL team delegation once, carries its source through handoff and delivers selected results',async()=>{
    const f=await teamSource(),access=new PostgresWorkspaceFileAccess(database,bobScope)
    await access.use(f.room.workspace_id,'write',context=>workspaceFiles.upload(context,'evidence.txt',Buffer.from('Selected evidence')))
    f.body.file_paths=['evidence.txt']
    const responses=await Promise.all([request(f.path,f.body,'POST',bobToken),request(f.path,f.body,'POST',bobToken)])
    const values=await Promise.all(responses.map(r=>r.json()))
    expect(responses.map(r=>r.status).sort(),JSON.stringify(values)).toEqual([200,201])
    const link=values[0].delegation
    expect(values[1].delegation.id).toBe(link.id)
    expect(link).toMatchObject({execution_kind:'hub-team',target_team_id:f.team.id,session_id:null,active:true,files:[{name:'evidence.txt'}]})
    expect(await conversations(bobScope).sessions(f.agent.id)).toHaveLength(0)
    const listed=await request('/hub/rooms/'+f.team.id+'/assistant-delegations',undefined,'GET',bobToken)
    expect((await listed.json()).items[0].id).toBe(link.id)
    const claim=(await jobs(bobScope).claim('team-delegation',60000))!
    await jobs(bobScope).start(claim.lease)
    expect(await jobs(bobScope).withAuthorizedAttempt(claim.lease,async(_c,ctx)=>ctx.workInputDigest)).toBe(link.input_digest)
    const handoff=await jobs(bobScope).sendToAgent(claim.lease,{toolCallId:'handoff',toAgentRef:f.second.id,intent:'request',content:'Research this work'})
    expect(handoff).toMatchObject({ok:true,jobQueued:true})
    await expect(delegates().deliver(f.work_item_id,link.id,{message:'Too early'})).rejects.toMatchObject({statusCode:409})
    await jobs(bobScope).publish(claim.lease,{state:'completed',roomText:'Handed off',messages:[{role:'assistant',content:'Handed off'}]})
    const child=(await jobs(bobScope).claim('team-delegation',60000))!
    expect(child.job.agent_id).toBe(f.second.id)
    await jobs(bobScope).start(child.lease)
    expect(await jobs(bobScope).withAuthorizedAttempt(child.lease,async(_c,ctx)=>ctx.workInputDigest)).toBe(link.input_digest)
    await jobs(bobScope).publish(child.lease,{state:'completed',roomText:'PRIVATE TEAM DISCUSSION',messages:[{role:'assistant',content:'PRIVATE TEAM DISCUSSION'}]})
    await access.use(f.team.workspace_id,'write',context=>workspaceFiles.upload(context,'shared/result.txt',Buffer.from('Chosen result')))
    const delivery=await request(f.path+'/'+link.id+'/deliver',{message:'Chosen report',file_paths:['shared/result.txt']},'POST',bobToken)
    expect(delivery.status,await delivery.clone().text()).toBe(200)
    expect((await node(f.run_id)).files).toMatchObject([{name:'shared/result.txt'}])
    expect((await node(f.run_id)).result).toBe('Chosen report')
    await expect(rooms(bobScope).postMessage(f.team.id,{requestId:rid(),text:'Old source',workDelegationId:link.id},()=>true)).rejects.toMatchObject({statusCode:409})
    expect((await delegates().get(f.work_item_id,link.id)).active).toBe(false)
  },30000)
  it('continues SQL team delegation chat with pinned inputs and retries a failed handoff under its original work',async()=>{
    taskAdmissionAvailable=true
    const f=await teamSource(),access=new PostgresWorkspaceFileAccess(database,bobScope)
    await access.use(f.room.workspace_id,'write',context=>workspaceFiles.upload(context,'evidence.txt',Buffer.from('Pinned team evidence')))
    f.body.file_paths=['evidence.txt']
    const response=await request(f.path,f.body,'POST',bobToken)
    expect(response.status,await response.clone().text()).toBe(201)
    const link=(await response.json()).delegation,root=(await jobs(bobScope).claim('team-chat',60000))!
    await jobs(bobScope).start(root.lease)
    await jobs(bobScope).sendToAgent(root.lease,{toolCallId:'handoff',toAgentRef:f.second.id,intent:'request',content:'Research this work'})
    await jobs(bobScope).publish(root.lease,{state:'completed',roomText:'Handed off',messages:[]})
    const child=(await jobs(bobScope).claim('team-chat',60000))!
    await jobs(bobScope).start(child.lease)
    await jobs(bobScope).publish(child.lease,{state:'failed',roomText:'Failed',messages:[]})
    const repo=new PostgresRoomTaskStore(database,bobScope),current=await repo.get(f.team.id,child.job.id)
    expect(current).toMatchObject({can_retry:true,work_delegation_id:link.id})
    const consent=await new PostgresRoomExecutionSettingsStore(database,bobScope,models).get(f.team.id,f.second.id)
    const retry=await repo.retry(f.team.id,child.job.id,{request_id:rid(),expected_consent_id:consent.consent_id!})
    expect(retry).toMatchObject({work_delegation_id:link.id,request_message_id:current.request_message_id})
    await repo.control(f.team.id,retry.id,'cancel')
    const path='/hub/rooms/'+f.team.id+'/messages',body={request_id:rid(),message:'Follow up on this work',work_delegation_id:link.id}
    const posted=await request(path,body,'POST',bobToken)
    expect(posted.status,await posted.clone().text()).toBe(201)
    expect((await posted.json()).metadata.work_delegation_id).toBe(link.id)
    expect((await request(path,body,'POST',bobToken)).status).toBe(201)
    const next=(await jobs(bobScope).claim('team-chat',60000))!
    await expect(database.withScope(bobScope,c=>c.query('UPDATE public.execution_jobs SET work_delegation_id=NULL WHERE id=$1',[next.job.id]))).rejects.toMatchObject({code:'23503'})
    const driver=runtimeFixtureDriver(),prepare=createPostgresCloudPreparer({database,scope:bobScope,models,authorization,
      toolAuthorization:new PostgresToolAuthorizationService(database),driverFactory:driver.factory,cloudAvailable:()=>true,
      workInputs:new PostgresWorkInputs(join(fileRoot,'team-input-cache'),appBlobs),
      openTools:async()=>({execute:async()=>{throw new Error('unused')},release:async()=>{},close:async()=>{}})})
    const prepared=await prepare({...next,signal:new AbortController().signal,deadlineAt:Date.now()+120000})
    try{
      const snapshot=await new PostgresRuntimePreparationStore(database,bobScope).load(next.lease)
      expect(snapshot.prompt).toContain('Verify the facts');expect(snapshot.prompt).toContain(body.message)
      expect(snapshot.workInputs).toMatchObject([{name:'evidence.txt'}])
      expect(snapshot.modelGrant.payload.workInputs?.sha256).toBe(link.input_digest)
      expect(snapshot.toolGrant.payload.workInputs?.sha256).toBe(link.input_digest)
      expect(snapshot.modelGrant.payload.workInputs?.delegationId).toBe(link.id)
      await expect(authorization.issue(bobScope,next.lease,{...snapshot.modelGrant.payload,workInputs:{...snapshot.modelGrant.payload.workInputs!,delegationId:'wrong-work'}})).rejects.toMatchObject({statusCode:409})
    }finally{await prepared.dispose?.()}
  },30000)
  it('fences SQL team delegation work when the source changes and keeps ordinary team chat available',async()=>{
    const f=await teamSource(),response=await request(f.path,f.body,'POST',bobToken)
    expect(response.status,await response.clone().text()).toBe(201)
    const link=(await response.json()).delegation,claim=(await jobs(bobScope).claim('team-source',60000))!
    await jobs(bobScope).start(claim.lease)
    const run=await flows().get(f.run_id);await flows().control(f.run_id,'cancel',run.version)
    await expect(jobs(bobScope).withAuthorizedAttempt(claim.lease,async()=>true)).rejects.toMatchObject({statusCode:409})
    await expect(delegates().deliver(f.work_item_id,link.id,{message:'Late'})).rejects.toMatchObject({statusCode:409})
    expect((await delegates().get(f.work_item_id,link.id)).active).toBe(false)
    await jobs(bobScope).cancel(claim.job.id)
    await jobs(bobScope).acknowledgeCancelled(claim.lease)
    const chat=await rooms(bobScope).postMessage(f.team.id,{requestId:rid(),text:'Ordinary team chat'},()=>true)
    expect(chat.text).toBe('Ordinary team chat')
    expect((await request(f.path,{...f.body,request_id:rid()},'POST',aliceToken)).status).not.toBe(201)
  })
  describe('direct human deliveries',()=>{
    type Source=Awaited<ReturnType<typeof setup>>
    const route=(f:Source,room=false)=>room?'/hub/rooms/'+f.room.id+'/workflows/'+f.run_id+'/nodes/'+f.task.id:'/hub/tasks/'+f.task.id+'/submit'
    const upload=(f:Source,files:Array<{name:string;text:string}>,body:Record<string,unknown>={},room=false,token=bobToken)=>{
      const form=new FormData();form.set('payload',JSON.stringify({version:f.task.version,message:'Report',...(room?{action:'complete'}:{}),...body,upload_names:files.map(f=>f.name)}))
      for(const file of files)form.append('files',new File([file.text],file.name.split('/').at(-1)!))
      return fetch(origin+'/api'+route(f,room),{method:'POST',headers:{Authorization:'Bearer '+token},body:form})
    }
    const download=(f:Source,id:string,token=aliceToken)=>request('/hub/work-items/'+f.work_item_id+'/files/'+id,undefined,'GET',token)
    const manifest=async(f:Source)=>(await node(f.run_id)).files
    it.each([false,true])('commits a file-only human delivery through room=%s and advances its reviewer',async room=>{
      const f=await setup({form:true}),response=await upload(f,[{name:'reports/result.txt',text:'Evidence'},{name:'empty.txt',text:''}],{message:'',form_data:{score:'42'}},room)
      expect(response.status).toBe(200)
      const task=await node(f.run_id);expect(task).toMatchObject({state:'completed',result:'',form_data:{score:42}})
      expect(task.files.map(f=>f.name)).toEqual(['empty.txt','reports/result.txt'])
      expect(JSON.stringify(await response.json())).not.toContain('work-delivery/')
      expect(await (await download(f,task.files[1].id)).text()).toBe('Evidence')
      expect((await delegates().list(f.work_item_id)).items).toEqual([])
      await tick(f.run_id);expect((await node(f.run_id,'review')).state).toBe('ready')
      const history=await flows().nodeHistory(f.run_id,'work');expect(history.items[0].files).toEqual(task.files)
    })
    it('replays concurrent and cross-endpoint requests once using normalized forms and content',async()=>{
      const f=await setup({form:true}),files=[{name:'b.txt',text:'B'},{name:'a.txt',text:'A'}]
      const results=await Promise.all([upload(f,files,{form_data:{score:'42'}}),upload(f,[...files].reverse(),{form_data:{score:42}},true)])
      expect(results.map(r=>r.status)).toEqual([200,200]);expect(await manifest(f)).toHaveLength(2)
      const events=await database.withScope(bobScope,c=>c.query("SELECT id FROM public.workflow_events WHERE node_id=$1 AND kind='complete'",[f.task.id]))
      expect(events.rowCount).toBe(1)
      expect((await upload(f,files,{form_data:{score:42},message:'Different'})).status).toBe(409)
      expect((await upload(f,[{name:'b.txt',text:'changed'},{name:'a.txt',text:'A'}],{form_data:{score:42}})).status).toBe(409)
      expect((await upload(f,files,{form_data:{score:43}})).status).toBe(409)
    })
    it('keeps text-only JSON submissions and exact replay compatible',async()=>{
      const f=await setup(),body={version:f.task.version,message:'Written result'}
      expect((await request(route(f),body,'POST',bobToken)).status).toBe(200)
      expect((await request(route(f,true),{...body,action:'complete'},'POST',bobToken)).status).toBe(200)
      expect(await manifest(f)).toEqual([])
    })
    it('snapshots only selected group files and retains them after editing the originals',async()=>{
      const f=await setup(),access=new PostgresWorkspaceFileAccess(database,bobScope)
      await access.use(f.room.workspace_id,'write',context=>{workspaceFiles.upload(context,'report.txt',Buffer.from('Original'));workspaceFiles.upload(context,'unselected.txt',Buffer.from('Do not publish'))})
      const body={version:f.task.version,message:'',file_paths:['report.txt']}
      expect((await request(route(f),body,'POST',bobToken)).status).toBe(200)
      const files=await manifest(f);expect(files.map(f=>f.name)).toEqual(['report.txt'])
      await access.use(f.room.workspace_id,'write',context=>workspaceFiles.update(context,'report.txt','Changed','Original'))
      expect(await (await download(f,files[0].id)).text()).toBe('Original')
      expect((await request(route(f),body,'POST',bobToken)).status).toBe(409)
      expect([...deliveryBlobs.values()].some(b=>b.toString()==='Do not publish')).toBe(false)
    })
    it.each(['cancel','assignee','creator','creatorWorkspace'])('rechecks %s after blob IO without publishing a partial manifest',async change=>{
      const f=await setup()
      afterDeliveryPut=async()=>{
        if(change==='cancel'){const run=await flows().get(f.run_id);await flows().control(f.run_id,'cancel',run.version)}
        else if(change==='assignee'){await rooms().changeMember(f.room.workspace_id,bob.id,1,{role:'viewer'});await rooms().changeMember(f.room.workspace_id,bob.id,2,{role:'member'})}
        else if(change==='creator')await owner.query('UPDATE public.memberships SET access_version=access_version+1 WHERE organization_id=$1 AND user_id=$2',[aliceScope.organizationId,alice.id])
        else await rooms().changeMember(f.room.workspace_id,alice.id,1,{role:'owner'})
      }
      const response=await upload(f,[{name:'report.txt',text:'No partial publication'}])
      expect([403,404,409]).toContain(response.status)
      expect((await database.withScope(bobScope,c=>c.query('SELECT id FROM public.workflow_delivery_files WHERE node_id=$1',[f.task.id]))).rows).toEqual([])
      expect(deliveryBlobs.size).toBe(1)
    })
    it('rejects invalid forms atomically and unauthorized uploaders before blob IO',async()=>{
      const f=await setup({form:true})
      expect((await upload(f,[{name:'report.txt',text:'forged'}],{form_data:{score:1}},false,aliceToken)).status).toBe(404)
      expect(deliveryBlobs.size).toBe(0)
      expect((await upload(f,[{name:'report.txt',text:'missing required form'}])).status).toBe(422)
      expect(await manifest(f)).toEqual([]);expect((await node(f.run_id)).state).toBe('ready')
    })
    it('serializes against creator revocation even when the creator has no assigned node',async()=>{
      const base=await setup(),run=await flows().create(base.room.id,{title:'Without creator node',request_id:rid(),graph:{
        stations:[{id:'start',name:'Start',type:'start'},{id:'work',name:'Work',type:'human_task',actor_user:bob.username,hint:'Prepare a report'},{id:'end',name:'End',type:'end'}],
        edges:[{from:'start',to:'work'},{from:'work',to:'end'}]}})
      await tick(run.run_id);const f={...base,...run,task:await node(run.run_id)},lock=await owner.connect()
      let pending:Promise<Response>|undefined
      try{
        await lock.query('BEGIN')
        await lock.query('UPDATE public.memberships SET access_version=access_version+1 WHERE organization_id=$1 AND user_id=$2',[aliceScope.organizationId,alice.id])
        pending=upload(f,[{name:'report.txt',text:'Must wait for creator revocation'}])
        await until(async()=>(await control.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND wait_event_type='Lock'",[dbName,dataRole])).rowCount!>0)
        expect(deliveryBlobs.size).toBe(0)
        await lock.query('COMMIT')
        expect([403,404,409]).toContain((await pending).status)
        expect((await database.withScope(bobScope,c=>c.query('SELECT id FROM public.workflow_delivery_files WHERE node_id=$1',[f.task.id]))).rows).toEqual([])
      }finally{await lock.query('ROLLBACK');lock.release();await pending?.catch(()=>{})}
    })
    it('rejects path collisions, forged receipts, stale activations and missing files',async()=>{
      const f=await setup()
      for(const names of [['../secret'],['a.txt','A.txt'],['folder','folder/report.txt']])
        expect((await upload(f,names.map(name=>({name,text:'invalid'})))).status).toBe(422)
      expect((await upload(f,[{name:'report.txt',text:'stale'}],{version:99})).status).toBe(409)
      expect((await request(route(f),{version:f.task.version,message:'forged',files:[{ref:'work-delivery/forged.bin'}]},'POST',bobToken)).status).toBe(422)
      expect((await request(route(f),{version:f.task.version,message:'missing',file_paths:['missing.txt']},'POST',bobToken)).status).toBe(404)
      expect(deliveryBlobs.size).toBe(0)
    })
    it('bounds JSON and multipart metadata independently of uploaded file bytes',async()=>{
      const f=await setup(),message='x'.repeat(270000)
      // The HTTP adapter can close an oversized incoming socket before fetch
      // finishes writing; verify the middleware response without that transport race.
      expect((await app.request('/api'+route(f),{method:'POST',headers:{Authorization:'Bearer '+bobToken,'Content-Type':'application/json'},body:JSON.stringify({version:f.task.version,message})})).status).toBe(413)
      expect((await upload(f,[{name:'report.txt',text:'small'}],{message})).status).toBe(413)
      const form=new FormData();form.append('payload','{}');form.append('payload','{}')
      expect((await fetch(origin+'/api'+route(f),{method:'POST',headers:{Authorization:'Bearer '+bobToken},body:form})).status).toBe(422)
      expect(deliveryBlobs.size).toBe(0);expect((await node(f.run_id)).state).toBe('ready')
    })
    it('rejects files on review nodes and a node belonging to another workflow',async()=>{
      const f=await setup(),other=await flows().create(f.room.id,{title:'Other workflow',graph:(await flows().get(f.run_id)).graph,request_id:rid()})
      await tick(other.run_id)
      const wrong={...f,task:await node(other.run_id)};expect((await upload(wrong,[{name:'x',text:'wrong'}],{},true)).status).toBe(404)
      await flows(bobScope).complete(f.run_id,f.task.id,{version:f.task.version,action:'complete',message:'Ready'});await tick(f.run_id)
      const review=await node(f.run_id,'review'),reviewSource={...f,task:review}
      expect((await upload(reviewSource,[{name:'x',text:'invalid'}],{},true,aliceToken)).status).toBe(422)
      expect(deliveryBlobs.size).toBe(0)
    })
    it('keeps distinct manifests for rework activations and blocks late overwrites',async()=>{
      const f=await setup();expect((await upload(f,[{name:'report.txt',text:'V1'}])).status).toBe(200)
      const original=(await manifest(f))[0];await tick(f.run_id)
      const review=await node(f.run_id,'review');await flows().complete(f.run_id,review.id,{version:review.version,action:'reject',message:'Revise'})
      const task=await node(f.run_id);expect(task.id).not.toBe(f.task.id)
      expect((await upload({...f,task},[{name:'report.txt',text:'V2'}])).status).toBe(200)
      expect((await upload(f,[{name:'report.txt',text:'Late replacement'}])).status).toBe(409)
      expect(await (await download(f,original.id)).text()).toBe('V1')
      expect((await flows().nodeHistory(f.run_id,'work')).items.map(n=>n.files.length)).toEqual([1,1])
    })
    it('does not reinterpret an assistant delivery as a direct human receipt',async()=>{
      const f=await setup(),link=await delegates().create(f.work_item_id,f.input)
      await delegates().deliver(f.work_item_id,link.delegation.id,{message:'Assistant result'})
      expect((await request(route(f),{version:f.task.version,message:'Assistant result'},'POST',bobToken)).status).toBe(409)
    })
  })
  async function created(options:{form?:boolean;timeout?:number}={}){const f=await setup(options);return {...f,...await delegates().create(f.work_item_id,f.input)}}
  async function execute(f:Awaited<ReturnType<typeof created>>,start=true){
    const job=await jobs(bobScope).enqueue({target:{sessionId:f.delegation.session_id!},requestId:rid(),prompt:'Private draft discussion'})
    const claim=(await jobs(bobScope).claim('delegate-worker',60_000))!;expect(claim.job.id).toBe(job.id)
    if(start)await jobs(bobScope).start(claim.lease)
    return claim
  }
  const deliverFiles=(f:Awaited<ReturnType<typeof created>>,files:Array<{name:string;text:string}>,body:Record<string,unknown>={message:'Selected report'},token=bobToken)=>{
    const form=new FormData();form.set('payload',JSON.stringify({...body,upload_names:files.map(f=>f.name)}))
    for(const file of files)form.append('files',new File([file.text],file.name.split('/').at(-1)!))
    return fetch(origin+'/api'+f.path+'/'+f.delegation.id+'/deliver',{method:'POST',headers:{Authorization:'Bearer '+token},body:form})
  }
  const delivered=async(f:Awaited<ReturnType<typeof created>>)=>(await node(f.run_id)).files
  const download=(f:Awaited<ReturnType<typeof created>>,id:string,token=aliceToken)=>request('/hub/work-items/'+f.work_item_id+'/files/'+id,undefined,'GET',token)
  async function inputFiles(){
    const f=await setup(),access=new PostgresWorkspaceFileAccess(database,bobScope)
    await access.use(f.room.workspace_id,'write',context=>{
      workspaceFiles.upload(context,'evidence.txt',Buffer.from('Original evidence'))
      workspaceFiles.upload(context,'unselected.txt',Buffer.from('Unselected private material'))
    })
    return {...f,access,body:{...f.input,execution_kind:'hub-private',file_paths:['evidence.txt']}}
  }
  it('captures selected input versions once and replays without rereading changed or deleted source files',async()=>{
    const f=await inputFiles(),response=await request(f.path,f.body,'POST',bobToken)
    expect(response.status).toBe(201);const first=await response.json()
    expect(first.delegation.files).toMatchObject([{name:'evidence.txt',path:'/inputs/evidence.txt',size:17}])
    expect(JSON.stringify(first)).not.toContain('work-input/');expect(first.delegation.prompt).not.toContain('Unselected')
    await f.access.use(f.room.workspace_id,'write',context=>workspaceFiles.remove(context,'evidence.txt'))
    const retry=await request(f.path,f.body,'POST',bobToken);expect(retry.status).toBe(200)
    expect((await retry.json()).delegation).toEqual(first.delegation)
    expect([...deliveryBlobs.values()].map(b=>b.toString())).toEqual(['Original evidence'])
    const session=await conversations(bobScope).session(f.agent.id,first.delegation.session_id)
    expect(await f.access.use(session.workspaceId,'read',context=>workspaceFiles.list(context),session.id)).toEqual([])
    expect((await request(f.path,{...f.body,file_paths:['unselected.txt']},'POST',bobToken)).status).toBe(409)
  })
  it('deduplicates concurrent input requests without publishing private source paths to the group',async()=>{
    const f=await inputFiles(),responses=await Promise.all([request(f.path,f.body,'POST',bobToken),request(f.path,f.body,'POST',bobToken)])
    expect(responses.map(r=>r.status).sort()).toEqual([200,201])
    const records=await Promise.all(responses.map(r=>r.json()));expect(records[0].delegation.id).toBe(records[1].delegation.id)
    expect(await conversations(bobScope).sessions(f.agent.id)).toHaveLength(1)
    const events=(await database.withScope(aliceScope,c=>c.query("SELECT payload FROM public.workflow_events WHERE workflow_id=$1 AND kind='work_delegated'",[f.run_id]))).rows
    expect(events).toEqual([{payload:{}}])
    expect((await request(f.path,f.body,'POST',aliceToken)).status).toBe(409)
  })
  it.each(['cancel','membership'])('rechecks %s after input blob IO and commits no partial delegation',async change=>{
    const f=await inputFiles()
    afterDeliveryPut=async()=>{
      if(change==='cancel'){const run=await flows().get(f.run_id);await flows().control(f.run_id,'cancel',run.version)}
      else{await rooms().changeMember(f.room.workspace_id,bob.id,1,{role:'viewer'});await rooms().changeMember(f.room.workspace_id,bob.id,2,{role:'member'})}
    }
    expect((await request(f.path,f.body,'POST',bobToken)).status).toBe(409)
    expect(await conversations(bobScope).sessions(f.agent.id)).toEqual([])
    expect((await delegates().list(f.work_item_id)).items).toEqual([])
    expect(deliveryBlobs.size).toBe(1) // Unreferenced immutable bytes, never a committed authority.
  })
  it('rejects missing, linked, oversized and forged input selections before committing a session',async()=>{
    const f=await inputFiles()
    for(const extra of [{file_paths:['../outside']},{file_paths:['evidence.txt','evidence.txt']},{file_paths:Array(101).fill('evidence.txt')},{files:[{ref:'work-input/forged'}]}])
      expect((await request(f.path,{...f.body,...extra},'POST',bobToken)).status).toBe(422)
    expect((await request(f.path,{...f.body,file_paths:['missing.txt']},'POST',bobToken)).status).toBe(404)
    await f.access.use(f.room.workspace_id,'write',context=>{
      const root=workspaceFiles.source(context);linkSync(join(root,'evidence.txt'),join(root,'linked.txt'))
      writeFileSync(join(root,'oversized.bin'),Buffer.alloc(20*1024*1024+1))
    })
    expect((await request(f.path,{...f.body,file_paths:['linked.txt']},'POST',bobToken)).status).toBe(403)
    expect((await request(f.path,{...f.body,file_paths:['oversized.bin']},'POST',bobToken)).status).toBe(413)
    expect(await conversations(bobScope).sessions(f.agent.id)).toEqual([])
  })
  async function inputRuntime(){
    const f=await inputFiles(),response=await request(f.path,f.body,'POST',bobToken);expect(response.status).toBe(201)
    const {delegation}=await response.json(),sessionId=delegation.session_id as string
    const provider=await models.forScope(bobScope).create({name:'Delegated model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await bindings(bobScope).bind(f.agent.id,0,provider.id,'model-a')
    await settings(bobScope).update(f.agent.id,sessionId,0,{enabled:true,readOnly:false,permissionMode:'full'})
    const job=await jobs(bobScope).enqueue({target:{sessionId},requestId:rid(),prompt:delegation.prompt})
    const claim=(await jobs(bobScope).claim('input-runtime',60000))!;expect(claim.job.id).toBe(job.id)
    const tools=new PostgresToolAuthorizationService(database),mounts:SandboxLaunchSpec['workInputSource'][]=[]
    const driver=runtimeFixtureDriver(async input=>{
      const result=await input.execute({sessionId,runId:input.runId,toolCallId:'selected-evidence',operation:{operation:'read',path:'/inputs/evidence.txt'}})
      expect(result.output).toBe('Original evidence')
    })
    const openTools=async(snapshot:import('@synbeat/core/postgres').PostgresRuntimePreparationSnapshot,_skills:unknown,inputs:SandboxLaunchSpec['workInputSource'])=>{
      mounts.push(inputs)
      expect(snapshot.toolGrant.payload.workInputs?.sha256).toBe(inputs!.sha256)
      return {execute:async(call:import('@synbeat/types').RemoteToolCall)=>{
        expect(call.operation).toEqual({operation:'read',path:'/inputs/evidence.txt'})
        return {version:1 as const,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed' as const,
          output:readFileSync(join(inputs!.source,'evidence.txt'),'utf8')}
      },release:async()=>{},close:async()=>{}}
    }
    const prepare=createPostgresCloudPreparer({database,scope:bobScope,models,authorization,toolAuthorization:tools,openTools,
      workInputs:new PostgresWorkInputs(join(fileRoot,'work-input-cache'),appBlobs),driverFactory:driver.factory,cloudAvailable:()=>true})
    const input={...claim,signal:new AbortController().signal,deadlineAt:Date.now()+120000}
    return {...f,delegation,sessionId,job,claim,tools,mounts,driver,prepare,input}
  }
  it('pins the input digest in both grants and reads the selected version through authorized tools',async()=>{
    const f=await inputRuntime()
    await f.access.use(f.room.workspace_id,'write',c=>workspaceFiles.update(c,'evidence.txt','Changed after selection','Original evidence'))
    const prepared=await f.prepare(f.input)
    try{
      const snapshot=await new PostgresRuntimePreparationStore(database,bobScope).load(f.claim.lease)
      for(const grant of [snapshot.modelGrant,snapshot.toolGrant])expect(grant.payload.workInputs).toEqual({sha256:f.delegation.input_digest,mountPath:'/inputs'})
      await expect(authorization.issue(bobScope,f.claim.lease,{...snapshot.modelGrant.payload,workInputs:undefined})).rejects.toMatchObject({statusCode:409})
      await jobs(bobScope).start(f.claim.lease)
      expect((await prepared.submit({query:f.input.prompt}).result).error).toBeUndefined()
      expect(f.mounts).toHaveLength(1);expect(f.mounts[0]?.sha256).toBe(f.delegation.input_digest)
      expect(f.driver.request.systemPrompt).toContain('/inputs/evidence.txt');expect(f.driver.request.systemPrompt).not.toContain(fileRoot)
    }finally{await prepared.dispose?.()}
  })
  it('does not start a driver if source membership changes during input materialization',async()=>{
    const f=await inputRuntime()
    afterDeliveryGet=async()=>{await rooms().changeMember(f.room.workspace_id,bob.id,1,{role:'viewer'});await rooms().changeMember(f.room.workspace_id,bob.id,2,{role:'member'})}
    await expect(f.prepare(f.input)).rejects.toThrow()
    expect(f.driver.submit).not.toHaveBeenCalled();expect(f.mounts).toEqual([])
    expect((await delegates().get(f.work_item_id,f.delegation.id)).active).toBe(false)
  })
  it('rejects corrupt stored input bytes before a driver or sandbox receives them',async()=>{
    const f=await inputRuntime();deliveryBlobs.set([...deliveryBlobs.keys()][0],Buffer.from('Corrupted'))
    await expect(f.prepare(f.input)).rejects.toThrow('missing or changed')
    expect(f.driver.submit).not.toHaveBeenCalled();expect(f.mounts).toEqual([])
  })
  it('enforces input manifest bounds even for direct runtime-role SQL inserts',async()=>{
    const f=await created(),session=await conversations(bobScope).createSession(f.agent.id)
    const file={name:'evidence.txt',ref:'work-input/'+'a'.repeat(64)+'.bin',sha256:'a'.repeat(64),size:1}
    for(const files of [[{...file,name:'../outside'}],[file,{...file,name:'EVIDENCE.txt'}],[{...file,ref:'work-delivery/'+'a'.repeat(64)+'.bin'}],Array(101).fill(file),Array.from({length:6},(_,i)=>({...file,name:String(i),size:20*1024*1024}))]){
      await expect(database.withScope(bobScope,c=>c.query(`INSERT INTO public.work_assistant_delegations
        (id,organization_id,user_id,workspace_id,source_user_id,workflow_id,work_item_id,node_id,node_version,room_id,agent_id,session_id,request_id,input_snapshot,input_digest,membership_version)
        SELECT $2,organization_id,user_id,workspace_id,source_user_id,workflow_id,work_item_id,node_id,node_version,room_id,agent_id,$3,$2,jsonb_set(input_snapshot,'{files}',$4::jsonb),input_digest,membership_version
        FROM public.work_assistant_delegations WHERE id=$1`,[f.delegation.id,rid(),session.id,JSON.stringify(files)]))).rejects.toMatchObject({code:'23514'})
    }
  })
  it('commits selected uploaded files and form with the node and exposes only public receipts',async()=>{
    const f=await created({form:true}),response=await deliverFiles(f,[{name:'reports/报告.txt',text:'Public evidence'}],{message:'Report',form_data:{score:'12.5'}})
    expect(response.status).toBe(200)
    const files=await delivered(f);expect(files).toHaveLength(1);expect(files[0]).toMatchObject({name:'reports/报告.txt',size:15,node_id:f.task.id})
    expect(JSON.stringify(files)).not.toMatch(/blob_ref|session_id|agent_id|work-delivery/)
    const file=await download(f,files[0].id);expect(file.status).toBe(200);expect(await file.text()).toBe('Public evidence')
    expect(file.headers.get('Content-Disposition')).toContain('attachment');expect(file.headers.get('Cache-Control')).toContain('no-store')
    const history=await flows().nodeHistory(f.run_id,'work');expect(history.items[0].files).toEqual(files)
    const task=await new PostgresPipelineTaskStore(database,aliceScope).get(f.task.id);expect(task.files).toEqual(files)
    expect((await new PostgresPipelineTaskStore(database,aliceScope).run(f.run_id)).tasks.find(n=>n.id===f.task.id)?.files).toEqual(files)
  })
  it('replays a committed delivery even if its initial display projection overlaps another commit',async()=>{
    const f=await created(),files=[{name:'report.txt',text:'Selected result'}]
    expect((await deliverFiles(f,files)).status).toBe(200)
    const projection=vi.spyOn(PostgresWorkDelegationStore.prototype,'get').mockResolvedValueOnce({...f.delegation,active:false,submitted_at:null})
    try{
      const retry=await deliverFiles(f,files);expect(retry.status).toBe(200);expect((await retry.json()).submitted_at).toBeTruthy()
      expect(await delivered(f)).toHaveLength(1)
    }finally{projection.mockRestore()}
  })
  it('snapshots only selected private workspace bytes and accepts file-only delivery',async()=>{
    const f=await created(),session=await conversations(bobScope).session(f.agent.id,f.delegation.session_id!),access=new PostgresWorkspaceFileAccess(database,bobScope)
    await access.use(session.workspaceId,'write',context=>{workspaceFiles.create(context,'outputs/report.txt','Selected');workspaceFiles.create(context,'private-notes.txt','DO NOT PUBLISH')},session.id)
    const response=await request(f.path+'/'+f.delegation.id+'/deliver',{message:'',file_paths:['outputs/report.txt']},'POST',bobToken)
    expect(response.status).toBe(200);expect((await node(f.run_id)).result).toBe('')
    const files=await delivered(f);expect(files.map(f=>f.name)).toEqual(['outputs/report.txt'])
    await access.use(session.workspaceId,'write',context=>workspaceFiles.update(context,'outputs/report.txt','Edited later','Selected'),session.id)
    expect(await (await download(f,files[0].id)).text()).toBe('Selected')
    expect([...deliveryBlobs.values()].some(b=>b.toString().includes('DO NOT PUBLISH'))).toBe(false)
  })
  it('deduplicates concurrent deliveries regardless of file order and rejects changed bytes or omissions',async()=>{
    const f=await created(),files=[{name:'a.txt',text:'A'},{name:'b.txt',text:'B'}]
    const responses=await Promise.all([deliverFiles(f,files),deliverFiles(f,[...files].reverse())]);expect(responses.map(r=>r.status)).toEqual([200,200])
    expect(await delivered(f)).toHaveLength(2)
    expect((await deliverFiles(f,[{name:'a.txt',text:'Changed'},files[1]])).status).toBe(409)
    expect((await deliverFiles(f,[files[0]])).status).toBe(409)
    expect((await deliverFiles(f,files)).status).toBe(200)
    const events=await database.withScope(aliceScope,c=>c.query("SELECT id FROM public.workflow_events WHERE workflow_id=$1 AND kind='complete'",[f.run_id]))
    expect(events.rows).toHaveLength(1)
  })
  it('does not publish files or a receipt when form validation fails after blob storage',async()=>{
    const f=await created({form:true});expect((await deliverFiles(f,[{name:'report.txt',text:'Draft'}])).status).toBe(422)
    expect(deliveryBlobs.size).toBe(1);expect(await delivered(f)).toEqual([])
    expect((await delegates().get(f.work_item_id,f.delegation.id)).submitted_at).toBeNull();expect((await node(f.run_id)).state).toBe('ready')
  })
  it('rechecks source authority after asynchronous blob storage',async()=>{
    const f=await created()
    afterDeliveryPut=async()=>{const run=await flows().get(f.run_id);await flows().control(f.run_id,'cancel',run.version)}
    expect((await deliverFiles(f,[{name:'report.txt',text:'Late'}])).status).toBe(409)
    expect(await delivered(f)).toEqual([]);expect((await delegates().get(f.work_item_id,f.delegation.id)).submitted_at).toBeNull()
  })
  it('does not publish a file while a private execution starts during storage',async()=>{
    const f=await created();afterDeliveryPut=async()=>{await execute(f)}
    expect((await deliverFiles(f,[{name:'report.txt',text:'Unsettled'}])).status).toBe(409)
    expect(await delivered(f)).toEqual([]);expect((await node(f.run_id)).state).toBe('ready')
  })
  it('requires current room membership and an exact work/file binding for downloads',async()=>{
    const f=await created();expect((await deliverFiles(f,[{name:'report.txt',text:'Allowed'}])).status).toBe(200)
    const file=(await delivered(f))[0],other=await new PostgresWorkItemStore(database,aliceScope).create(f.room.id,{title:'Another work',actor_user:bob.username,request_id:rid()})
    expect((await download({...f,work_item_id:other.work_item_id},file.id)).status).toBe(404)
    await expect(new PostgresWorkItemStore(database,otherScope).file(f.work_item_id,file.id)).rejects.toMatchObject({statusCode:404})
    await rooms().changeMember(f.room.workspace_id,bob.id,1,{remove:true})
    expect((await download(f,file.id,bobToken)).status).toBe(404)
    expect((await download(f,file.id)).status).toBe(200)
  })
  it('rechecks membership after blob retrieval and refuses corrupted or missing bytes',async()=>{
    const f=await created();await deliverFiles(f,[{name:'report.txt',text:'Original'}]);const file=(await delivered(f))[0]
    const ref=[...deliveryBlobs.keys()][0],bytes=deliveryBlobs.get(ref)!
    deliveryBlobs.set(ref,Buffer.from('Tampered'));expect((await download(f,file.id)).status).toBe(503)
    deliveryBlobs.delete(ref);expect((await download(f,file.id)).status).toBe(503);deliveryBlobs.set(ref,bytes)
    afterDeliveryGet=async()=>{await rooms().changeMember(f.room.workspace_id,bob.id,1,{remove:true})}
    expect((await download(f,file.id,bobToken)).status).toBe(404)
  })
  it('preserves prior file versions after rejection and exposes them in node history',async()=>{
    const f=await created();await deliverFiles(f,[{name:'report.txt',text:'Version one'}]);const first=(await delivered(f))[0]
    await tick(f.run_id);const review=await node(f.run_id,'review');await flows().complete(f.run_id,review.id,{version:review.version,action:'reject',message:'Revise'})
    const next=await node(f.run_id),link=await delegates().create(f.work_item_id,{...f.input,task_id:next.id,node_version:next.version,request_id:rid()})
    expect((await deliverFiles({...f,...link},[{name:'report.txt',text:'Version two'}])).status).toBe(200)
    const history=await flows().nodeHistory(f.run_id,'work');expect(history.items.map(n=>n.files.length)).toEqual([1,1])
    expect(await (await download(f,first.id)).text()).toBe('Version one')
    expect(await (await download(f,history.items[0].files[0].id)).text()).toBe('Version two')
  })
  it('rejects traversal, duplicate names, foreign references and empty selections before publication',async()=>{
    const f=await created()
    for(const files of [[{name:'../secret',text:'bad'}],[{name:'a.txt',text:'A'},{name:'A.txt',text:'B'}]])
      expect((await deliverFiles(f,files)).status).toBe(422)
    expect((await request(f.path+'/'+f.delegation.id+'/deliver',{message:'',file_paths:[]},'POST',bobToken)).status).toBe(422)
    expect((await request(f.path+'/'+f.delegation.id+'/deliver',{message:'Forge',files:[{ref:'work-delivery/forged.bin'}]},'POST',bobToken)).status).toBe(422)
    expect((await deliverFiles(f,[{name:'report.txt',text:'Other owner'}],undefined,aliceToken)).status).toBe(404)
    expect(deliveryBlobs.size).toBe(0);expect(await delivered(f)).toEqual([])
  })
  it('rejects missing or linked private files without partially publishing any selection',async()=>{
    const f=await created(),session=await conversations(bobScope).session(f.agent.id,f.delegation.session_id!),access=new PostgresWorkspaceFileAccess(database,bobScope)
    await access.use(session.workspaceId,'write',context=>{workspaceFiles.create(context,'report.txt','Original');linkSync(join(workspaceFiles.source(context),'report.txt'),join(workspaceFiles.source(context),'linked.txt'))},session.id)
    expect((await request(f.path+'/'+f.delegation.id+'/deliver',{message:'Selected',file_paths:['missing.txt']},'POST',bobToken)).status).toBe(404)
    expect((await request(f.path+'/'+f.delegation.id+'/deliver',{message:'Selected',file_paths:['linked.txt']},'POST',bobToken)).status).toBe(403)
    expect(deliveryBlobs.size).toBe(0);expect(await delivered(f)).toEqual([])
  })
  it('bounds file count and per-file size while preserving an intentionally empty file',async()=>{
    const f=await created()
    expect((await deliverFiles(f,Array.from({length:101},(_,i)=>({name:i+'.txt',text:'x'})))).status).toBe(422)
    const oversized=new FormData();oversized.set('payload',JSON.stringify({message:'Too large',upload_names:['large.bin']}))
    oversized.append('files',new File([new Uint8Array(20*1024*1024+1)],'large.bin'))
    expect((await fetch(origin+'/api'+f.path+'/'+f.delegation.id+'/deliver',{method:'POST',headers:{Authorization:'Bearer '+bobToken},body:oversized})).status).toBe(422)
    expect(deliveryBlobs.size).toBe(0)
    expect((await deliverFiles(f,[{name:'empty.txt',text:''}],{message:''})).status).toBe(200)
    const file=(await delivered(f))[0];expect(file.size).toBe(0);expect(await (await download(f,file.id)).text()).toBe('')
  })
  it('denies raw receipt mutation and rolls back files without a matching completed node',async()=>{
    const f=await created(),sha='a'.repeat(64),insert=`INSERT INTO public.workflow_delivery_files(id,organization_id,workspace_id,workflow_id,node_id,node_version,user_id,ordinal,name,blob_ref,sha256,size)
      VALUES('orphan-file',$1,$2,$3,$4,$5,$6,0,'report.txt',$7,$8,1)`
    await expect(database.withScope(bobScope,c=>c.query(insert,[bobScope.organizationId,f.room.workspace_id,f.run_id,f.task.id,f.task.version,bob.id,'work-delivery/'+sha+'.bin',sha]))).rejects.toMatchObject({code:'23514'})
    expect(await delivered(f)).toEqual([])
    await deliverFiles(f,[{name:'report.txt',text:'Final'}]);const file=(await delivered(f))[0]
    await expect(database.withScope(bobScope,c=>c.query("UPDATE public.workflow_delivery_files SET name='changed' WHERE id=$1",[file.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(bobScope,c=>c.query('DELETE FROM public.workflow_delivery_files WHERE id=$1',[file.id]))).rejects.toMatchObject({code:'42501'})
  })
  it('atomically creates an owner-only session and deduplicates concurrent HTTP retries',async()=>{
    const f=await setup(),body={...f.input,execution_kind:'hub-private',file_paths:[]}
    const responses=await Promise.all(Array.from({length:3},()=>request(f.path,body,'POST',bobToken)))
    expect(responses.map(r=>r.status).sort()).toEqual([200,200,201])
    const values=await Promise.all(responses.map(r=>r.json())),link=values[0].delegation
    expect(new Set(values.map(v=>v.delegation.id)).size).toBe(1)
    expect(link).toMatchObject({task_id:f.task.id,node_version:f.task.version,active:true,files:[],storage_backend:'postgres'})
    expect(link.prompt).toContain('Use evidence');expect(link.prompt).toContain('Verify the facts')
    expect(values[0].session).toMatchObject({id:link.session_id,scope:'private',work_delegation:{id:link.id}})
    const sessions=await (await request('/agents/'+f.agent.id+'/sessions',undefined,'GET',bobToken)).json()
    expect(sessions.items).toHaveLength(1);expect(sessions.items[0].work_delegation.id).toBe(link.id)
    expect((await request(f.path,{...body,agent_id:'different'},'POST',bobToken)).status).toBe(409)
  })
  it('requires the current human assignee, correct node version, own agent and exact source',async()=>{
    const f=await setup(),other=await conversations().createAgent({name:'Other owner',harnessKind:'pi'})
    await expect(delegates(aliceScope).create(f.work_item_id,{...f.input,agent_id:other.id})).rejects.toMatchObject({statusCode:409})
    await expect(delegates().create(f.work_item_id,{...f.input,node_version:f.task.version+1})).rejects.toMatchObject({statusCode:409})
    await expect(delegates().create(f.work_item_id,{...f.input,agent_id:other.id})).rejects.toMatchObject({statusCode:404})
    await expect(delegates().create(f.work_item_id,{...f.input,room_id:'missing'})).rejects.toMatchObject({statusCode:404})
    expect((await conversations(bobScope).sessions(f.agent.id))).toHaveLength(0)
  })
  it('keeps the source, private prompt and session invisible to other members and organizations',async()=>{
    const f=await created()
    for(const scope of [aliceScope,otherScope]){
      expect((await delegates(scope).list(f.work_item_id)).items).toEqual([])
      await expect(delegates(scope).get(f.work_item_id,f.delegation.id)).rejects.toMatchObject({statusCode:404})
      expect((await database.withScope(scope,c=>c.query('SELECT id FROM public.work_assistant_delegations'))).rows).toEqual([])
      await expect(conversations(scope).session(f.agent.id,f.delegation.session_id!)).rejects.toMatchObject({statusCode:404})
    }
    const history=(await database.withScope(aliceScope,c=>c.query("SELECT payload FROM public.workflow_events WHERE workflow_id=$1 AND kind='work_delegated'",[f.run_id]))).rows
    expect(history).toEqual([{payload:{}}])
    await database.withScope(bobScope,async c=>{
      expect((await c.query('SELECT public.synbeat_delegation_session_active($1) AS active',[f.delegation.session_id])).rows[0].active).toBe(true)
      expect((await c.query("SELECT coalesce(current_setting('synbeat.workspace_id',true),'') AS workspace")).rows[0].workspace).toBe('')
      expect((await c.query('SELECT user_id FROM public.workspace_members WHERE workspace_id=$1 AND user_id=$2',[f.room.workspace_id,alice.id])).rows).toEqual([])
    })
  })
  it('commits selected text and normalized form once while leaving private discussion private',async()=>{
    const f=await created({form:true}),claim=await execute(f)
    await jobs(bobScope).publish(claim.lease,{state:'completed',messages:[{role:'assistant',content:'PRIVATE DISCUSSION'}]})
    const input={message:'  Public report  ',form_data:{score:'12.5'}}
    const results=await Promise.all([delegates().deliver(f.work_item_id,f.delegation.id,input),delegates().deliver(f.work_item_id,f.delegation.id,input)])
    expect(results[0].submitted_at).toBe(results[1].submitted_at);expect(results[0].active).toBe(false)
    expect(await node(f.run_id)).toMatchObject({state:'completed',result:'Public report',form_data:{score:12.5}})
    const events=(await database.withScope(aliceScope,c=>c.query('SELECT * FROM public.workflow_events WHERE workflow_id=$1',[f.run_id]))).rows
    expect(events.filter(e=>e.kind==='complete')).toHaveLength(1);expect(JSON.stringify(events)).not.toContain('PRIVATE DISCUSSION')
    expect((await conversations(bobScope).history(f.agent.id,f.delegation.session_id!)).items.some(m=>m.content==='PRIVATE DISCUSSION')).toBe(true)
    await expect(delegates().deliver(f.work_item_id,f.delegation.id,{message:'Changed report',form_data:{score:12.5}})).rejects.toMatchObject({statusCode:409})
  })
  it('rolls back the receipt when required form validation fails',async()=>{
    const f=await created({form:true})
    const response=await request(f.path+'/'+f.delegation.id+'/deliver',{message:'Incomplete'},'POST',bobToken)
    expect(response.status).toBe(422)
    expect(await delegates().get(f.work_item_id,f.delegation.id)).toMatchObject({submitted_at:null,active:true})
    expect((await node(f.run_id)).state).toBe('ready')
  })
  it('does not accept selected delivery while a queued, running or stopping turn exists',async()=>{
    const f=await created(),claim=await execute(f)
    await expect(delegates().deliver(f.work_item_id,f.delegation.id,{message:'Early'})).rejects.toMatchObject({statusCode:409})
    await jobs(bobScope).cancel(claim.job.id)
    await expect(delegates().deliver(f.work_item_id,f.delegation.id,{message:'Still stopping'})).rejects.toMatchObject({statusCode:409})
    await jobs(bobScope).acknowledgeCancelled(claim.lease)
    expect((await delegates().deliver(f.work_item_id,f.delegation.id,{message:'Confirmed by owner'})).submitted_at).toBeTruthy()
  })
  it('revokes live capabilities and suppresses late output after the human node is completed elsewhere',async()=>{
    const f=await created(),claim=await execute(f)
    expect(await jobs(bobScope).withAuthorizedAttempt(claim.lease,async()=>true)).toBe(true)
    await flows(bobScope).complete(f.run_id,f.task.id,{version:f.task.version,action:'complete',message:'Done directly'})
    await expect(jobs(bobScope).withAuthorizedAttempt(claim.lease,async()=>true)).rejects.toMatchObject({statusCode:409})
    expect((await jobs(bobScope).publish(claim.lease,{state:'completed',messages:[{role:'assistant',content:'Too late'}]})).state).toBe('interrupted')
    expect((await conversations(bobScope).history(f.agent.id,f.delegation.session_id!)).items).toEqual([])
    await expect(delegates().deliver(f.work_item_id,f.delegation.id,{message:'Late delivery'})).rejects.toMatchObject({statusCode:409})
    expect((await request(f.path+'/'+f.delegation.id+'/active',undefined,'GET',bobToken)).status).toBe(409)
  })
  it('never resurrects an old session when review creates a new node round',async()=>{
    const f=await created();await delegates().deliver(f.work_item_id,f.delegation.id,{message:'First report'});await tick(f.run_id)
    const review=await node(f.run_id,'review');await flows().complete(f.run_id,review.id,{version:review.version,action:'reject',message:'Add citations'})
    const next=await node(f.run_id);expect(next.id).not.toBe(f.task.id)
    await expect(delegates().create(f.work_item_id,{...f.input,request_id:rid()})).rejects.toMatchObject({statusCode:409})
    const fresh=await delegates().create(f.work_item_id,{...f.input,task_id:next.id,node_version:next.version,request_id:rid()})
    expect(fresh.delegation.session_id).not.toBe(f.delegation.session_id);expect(fresh.delegation.prompt).toContain('Add citations')
    await expect(jobs(bobScope).enqueue({target:{sessionId:f.delegation.session_id!},requestId:rid(),prompt:'Old round'})).rejects.toMatchObject({statusCode:404})
  })
  it('pauses and cancels delegated execution with its source workflow',async()=>{
    const f=await created(),claim=await execute(f),run=await flows().get(f.run_id)
    const paused=await flows().control(f.run_id,'pause',run.version)
    expect((await jobs(bobScope).heartbeat(claim.lease)).continueExecution).toBe(false)
    expect((await delegates().get(f.work_item_id,f.delegation.id)).active).toBe(false)
    const resumed=await flows().control(f.run_id,'resume',paused.version)
    expect((await delegates().get(f.work_item_id,f.delegation.id)).active).toBe(true)
    await flows().control(f.run_id,'cancel',resumed.version)
    await expect(jobs(bobScope).enqueue({target:{sessionId:f.delegation.session_id!},requestId:rid(),prompt:'Cancelled'})).rejects.toMatchObject({statusCode:404})
  })
  it('invalidates the old delegation after member downgrade even if membership is restored',async()=>{
    const f=await created();await rooms().changeMember(f.room.workspace_id,bob.id,1,{role:'viewer'})
    expect((await delegates().get(f.work_item_id,f.delegation.id)).active).toBe(false)
    await rooms().changeMember(f.room.workspace_id,bob.id,2,{role:'member'})
    expect((await delegates().get(f.work_item_id,f.delegation.id)).active).toBe(false)
    const fresh=await delegates().create(f.work_item_id,{...f.input,request_id:rid()});expect(fresh.delegation.active).toBe(true)
  })
  it('enforces database deadlines without waiting for workflow reconciliation',async()=>{
    const f=await created({timeout:2}),claim=await execute(f)
    await database.withScope(bobScope,c=>c.query('SELECT pg_sleep(greatest(0,extract(epoch FROM deadline_at-clock_timestamp()))+0.03) FROM public.workflow_nodes WHERE id=$1',[f.task.id]))
    expect((await delegates().get(f.work_item_id,f.delegation.id)).active).toBe(false)
    await expect(jobs(bobScope).withAuthorizedAttempt(claim.lease,async()=>true)).rejects.toMatchObject({statusCode:409})
    await expect(delegates().deliver(f.work_item_id,f.delegation.id,{message:'Late'})).rejects.toMatchObject({statusCode:409})
  })
  it('closes a delegated session without deleting provenance and allows a new explicit session',async()=>{
    const f=await created(),session=await conversations(bobScope).session(f.agent.id,f.delegation.session_id!)
    await conversations(bobScope).closeSession(f.agent.id,session.id,session.version)
    expect((await delegates().get(f.work_item_id,f.delegation.id)).active).toBe(false)
    await expect(delegates().deliver(f.work_item_id,f.delegation.id,{message:'Closed'})).rejects.toMatchObject({statusCode:409})
    expect((await delegates().create(f.work_item_id,{...f.input,request_id:rid()})).delegation.session_id).not.toBe(session.id)
    await expect(conversations(bobScope).removeSession(f.agent.id,session.id,session.version+1)).resolves.toBeUndefined()
    expect((await delegates().get(f.work_item_id,f.delegation.id)).active).toBe(false)
    await expect(conversations(bobScope).session(f.agent.id,session.id)).rejects.toMatchObject({statusCode:404})
  })
  it('rejects missing input files and unsupported team payloads instead of silently losing inputs',async()=>{
    const f=await setup()
    expect((await request(f.path,{...f.input,execution_kind:'hub-private',file_paths:['shared/evidence.txt']},'POST',bobToken)).status).toBe(404)
    expect((await request(f.path,{...f.input,execution_kind:'hub-team',team_id:'team'},'POST',bobToken)).status).toBe(422)
    expect(await conversations(bobScope).sessions(f.agent.id)).toEqual([])
  })
  it('protects provenance and prevents a receipt from committing without node completion',async()=>{
    const f=await created()
    await expect(database.withScope(bobScope,c=>c.query("UPDATE public.work_assistant_delegations SET node_id='forged' WHERE id=$1",[f.delegation.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(bobScope,c=>c.query('DELETE FROM public.work_assistant_delegations WHERE id=$1',[f.delegation.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(bobScope,c=>c.query("UPDATE public.work_assistant_delegations SET submitted_at=clock_timestamp(),delivery_digest=repeat('a',64) WHERE id=$1",[f.delegation.id]))).rejects.toMatchObject({code:'23514'})
    expect((await delegates().get(f.work_item_id,f.delegation.id)).submitted_at).toBeNull()
  })
})

describe('PostgreSQL workflow execution policies',()=>{
  const flows=(scope=aliceScope)=>new PostgresWorkflowStore(database,scope)
  const edge=(from:string,to:string)=>({from,to})
  const policy={retry:{max_attempts:3,delay_seconds:1}}
  async function setup(p:any=policy,human=false,outcome?:'failure'|'timeout'){
    const f=await fixture(true,false);await jobs().cancel(f.job.id)
    const settings=new PostgresRoomExecutionSettingsStore(database,bobScope,models),current=await settings.get(f.room!.id,f.agent.id)
    await settings.update(f.room!.id,f.agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    const graph={stations:[{id:'start',name:'Start',type:'start'},
      {id:'work',name:'Work',type:human?'human_task':'agent_task',hint:'Produce a result',...(human?{actor_user:bob.username}:{actor_agent:f.agent.id}),execution_policy:p},
      {id:'final',name:'Accept',type:'human_task',actor_user:alice.username,hint:'Check results'},{id:'end',name:'End',type:'end'}],
      edges:[edge('start','work'),edge('work','final'),edge('final','end')] as Array<ReturnType<typeof edge>&{outcome?:'failure'|'timeout'}>}
    if(outcome){
      graph.stations.push({id:'recover',name:'Recover',type:'human_task',hint:'Check the failed work',actor_user:alice.username},
        {id:'join',name:'Join',type:'exclusive_gateway'},{id:'close',name:'Close',type:'human_task',hint:'Confirm the result',actor_user:alice.username})
      graph.edges=[edge('start','work'),edge('work','final'),{...edge('work','recover'),outcome},edge('final','join'),edge('recover','join'),edge('join','close'),edge('close','end')]
    }
    const made=await flows().create(f.room!.id,{title:'Execution policy',graph,request_id:randomBytes(12).toString('hex')})
    return {...f,...made,graph}
  }
  const node=async(id:string,station='work')=>(await flows().get(id)).nodes.filter(n=>n.station_id===station).at(-1)!
  const due=(id:string)=>database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET next_check_at=clock_timestamp() WHERE id=$1',[id]))
  async function tick(id:string,dispatch=true){await due(id);await flows().reconcile(8,dispatch)}
  const after=async(date:string)=>{await new Promise(resolve=>setTimeout(resolve,Math.max(0,Date.parse(date)-Date.now())+50))}
  async function claim(){const c=(await jobs().claim('policy-worker',60000,'room-cloud'))!;expect(c).not.toBeNull();await jobs().start(c.lease);return c}
  async function finish(state:'completed'|'failed'='failed'){const c=await claim();await jobs().publish(c.lease,{state,messages:[{role:'assistant',content:'Delivery'}],roomText:'Delivery',...(state==='failed'?{failureCode:'runtime_failed'}:{})});return c}
  it('routes an exhausted workflow failure once and completes through the exception branch',async()=>{
    const f=await setup({retry:{max_attempts:2,delay_seconds:0}},false,'failure')
    await tick(f.run_id);await finish();await tick(f.run_id)
    expect(await node(f.run_id,'recover')).toMatchObject({state:'waiting'})
    await tick(f.run_id);await finish();await tick(f.run_id);await tick(f.run_id)
    expect(await node(f.run_id)).toMatchObject({attempt:2,state:'failed',failure_kind:'failure',failure_routed:true})
    expect(await node(f.run_id,'final')).toMatchObject({state:'skipped'})
    const recovery=await node(f.run_id,'recover');expect(recovery).toMatchObject({state:'ready',result:expect.stringContaining('runtime_failed')})
    expect((await flows().history(f.run_id)).items.filter(event=>event.kind==='exception_routed')).toHaveLength(1)
    await flows().complete(f.run_id,recovery.id,{version:recovery.version,action:'complete',message:'Recovered'})
    await tick(f.run_id);const close=await node(f.run_id,'close')
    await flows().complete(f.run_id,close.id,{version:close.version,action:'complete',message:'Reviewed'})
    await tick(f.run_id);expect((await flows().get(f.run_id)).state).toBe('done')
  })
  it('takes only the normal path on workflow success and only the timeout path after a deadline',async()=>{
    const success=await setup({timeout_seconds:60},false,'timeout')
    await tick(success.run_id);await finish('completed');await tick(success.run_id)
    expect(await node(success.run_id,'recover')).toMatchObject({state:'skipped'})
    expect(await node(success.run_id,'final')).toMatchObject({state:'ready'})
    const timeout=await setup({timeout_seconds:1},true,'timeout')
    await tick(timeout.run_id);await after((await node(timeout.run_id)).deadline_at!);await tick(timeout.run_id)
    expect(await node(timeout.run_id)).toMatchObject({failure_kind:'timeout',failure_routed:true})
    expect(await node(timeout.run_id,'recover')).toMatchObject({state:'ready'})
    expect(await node(timeout.run_id,'final')).toMatchObject({state:'skipped'})
  })
  it('persists a fixed retry date and a new attempt without enabling hidden preparation retries',async()=>{
    const f=await setup({retry:{max_attempts:3,delay_seconds:60}});await tick(f.run_id);const first=await node(f.run_id)
    expect((await jobs().get(first.job_id!)).max_attempts).toBe(1);await finish();await tick(f.run_id)
    const next=await node(f.run_id);expect(next).toMatchObject({iteration:1,attempt:2,state:'ready',job_id:null,retry_of_node_id:first.id,deadline_at:null})
    const old=await database.withScope(aliceScope,async c=>(await c.query('SELECT updated_at FROM public.workflow_nodes WHERE id=$1',[first.id])).rows[0])
    expect(Date.parse(next.retry_at!)-old.updated_at.getTime()).toBe(60000)
    await tick(f.run_id);expect((await node(f.run_id)).id).toBe(next.id);expect((await node(f.run_id)).job_id).toBeNull()
    expect((await flows().nodeHistory(f.run_id,'work')).items.find(n=>n.id===first.id)).toMatchObject({failure_kind:'failure',failure_code:'runtime_failed'})
  })
  it('restarts from a persisted retry date and dispatches only once after it is due',async()=>{
    const f=await setup();await tick(f.run_id);await finish();await tick(f.run_id);const next=await node(f.run_id)
    await after(next.retry_at!);await due(f.run_id)
    const pool=createPostgresPool(runtimeUrl,{max:1})
    try{const db=await PostgresDatabase.connect(pool);await new PostgresWorkflowStore(db,aliceScope).reconcile(8,true)}finally{await pool.end()}
    const running=await node(f.run_id);expect(running).toMatchObject({id:next.id,state:'running',attempt:2});await tick(f.run_id)
    expect((await node(f.run_id)).job_id).toBe(running.job_id)
  })
  it('serializes concurrent retry scheduling without duplicate nodes or events',async()=>{
    const f=await setup();await tick(f.run_id);const first=await node(f.run_id);await finish();await due(f.run_id)
    await Promise.all([flows().reconcile(8,true),flows().reconcile(8,true)])
    expect((await flows().nodeHistory(f.run_id,'work')).items).toHaveLength(2)
    expect((await flows().history(f.run_id)).items.filter(e=>e.kind==='retry_scheduled'&&e.node_id===first.id)).toHaveLength(1)
  })
  it('caps automatic attempts and permits a distinct explicit human retry',async()=>{
    const f=await setup({retry:{max_attempts:2,delay_seconds:0}});await tick(f.run_id);await finish();await tick(f.run_id);await tick(f.run_id)
    await finish();await tick(f.run_id);const paused=await flows().get(f.run_id)
    expect(paused).toMatchObject({state:'paused',blocked_reason:'node_failed'});expect(await node(f.run_id)).toMatchObject({attempt:2,state:'failed'})
    await flows().control(f.run_id,'retry',paused.version);expect(await node(f.run_id)).toMatchObject({attempt:3,retry_of_node_id:null})
  })
  it('uses bounded exponential delays from the failed attempt database timestamp',async()=>{
    const f=await setup({retry:{max_attempts:4,strategy:'exponential',delay_seconds:1,max_delay_seconds:2}});await tick(f.run_id)
    for(const seconds of [1,2,2]){
      const first=await node(f.run_id);await finish();await tick(f.run_id);const next=await node(f.run_id)
      const old=await database.withScope(aliceScope,async c=>(await c.query('SELECT updated_at FROM public.workflow_nodes WHERE id=$1',[first.id])).rows[0])
      expect(Date.parse(next.retry_at!)-old.updated_at.getTime()).toBe(seconds*1000)
      await after(next.retry_at!);await tick(f.run_id)
    }
  })
  it('counts a preparation failure as one visible attempt',async()=>{
    const f=await setup();await tick(f.run_id);const c=(await jobs().claim('prepare-fail',60000,'room-cloud'))!
    expect((await jobs().fail(c.lease,'prepare_failed')).job.state).toBe('failed');await tick(f.run_id)
    expect(await node(f.run_id)).toMatchObject({attempt:2,state:'ready'});expect((await jobs().attempts(c.job.id))).toHaveLength(1)
  })
  it('does not automatically undo an explicit user cancellation',async()=>{
    const f=await setup();await tick(f.run_id);const c=await claim();await jobs().cancel(c.job.id);await jobs().acknowledgeCancelled(c.lease);await tick(f.run_id)
    expect(await node(f.run_id)).toMatchObject({attempt:1,state:'failed',failure_kind:'stopped'});expect((await flows().get(f.run_id)).state).toBe('paused')
  })
  it('does not automatically replay an execution whose running lease was lost',async()=>{
    const f=await setup();await tick(f.run_id);const c=await claim()
    await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[c.job.id]);await maintenance.recoverExpired();await tick(f.run_id)
    expect(await node(f.run_id)).toMatchObject({attempt:1,failure_kind:'stopped'});expect((await flows().get(f.run_id)).state).toBe('paused')
  })
  it('waits for timeout cancellation acknowledgement before creating a retry',async()=>{
    const f=await setup({timeout_seconds:5,retry:{max_attempts:2,delay_seconds:60}});await tick(f.run_id);const c=await claim(),first=await node(f.run_id)
    await after(first.deadline_at!);await tick(f.run_id)
    expect((await jobs().get(c.job.id)).state).toBe('cancel_requested');expect(await node(f.run_id)).toMatchObject({id:first.id,state:'failed',failure_kind:'timeout'})
    expect((await flows().get(f.run_id)).state).toBe('running')
    await expect(jobs().withAuthorizedAttempt(c.lease,async()=>true)).rejects.toMatchObject({statusCode:409})
    await jobs().acknowledgeCancelled(c.lease);await tick(f.run_id)
    expect(await node(f.run_id)).toMatchObject({attempt:2,state:'ready',deadline_at:null,retry_of_node_id:first.id})
    expect((await jobs().get(c.job.id)).failure_code).toBe('workflow_timeout')
  })
  it('fences tools and late publication even before the workflow scheduler observes expiry',async()=>{
    const f=await setup({timeout_seconds:5});await tick(f.run_id);const c=await claim(),first=await node(f.run_id)
    await after(first.deadline_at!)
    await expect(jobs().withAuthorizedAttempt(c.lease,async()=>true)).rejects.toMatchObject({statusCode:409})
    expect(await jobs().publish(c.lease,{state:'completed',messages:[{role:'assistant',content:'late'}],roomText:'late'})).toMatchObject({state:'cancelled',failure_code:'workflow_timeout'})
    expect((await database.withScope(aliceScope,c=>c.query('SELECT id FROM public.team_room_messages WHERE execution_job_id=$1',[first.job_id]))).rowCount).toBe(0)
    await tick(f.run_id);expect(await node(f.run_id)).toMatchObject({failure_kind:'timeout',attempt:1});expect((await flows().get(f.run_id)).state).toBe('paused')
  })
  it('expires queued work before claim without submitting a runtime',async()=>{
    const f=await setup({timeout_seconds:1});await tick(f.run_id);const first=await node(f.run_id);await after(first.deadline_at!)
    expect(await jobs().claim('late-claim',60000,'room-cloud')).toBeNull();expect(await jobs().get(first.job_id!)).toMatchObject({state:'cancelled',attempt:0,failure_code:'workflow_timeout'})
    await tick(f.run_id);expect((await node(f.run_id)).failure_kind).toBe('timeout')
  })
  it('accepts an on-time published result observed by the scheduler after the deadline',async()=>{
    const f=await setup({timeout_seconds:5});await tick(f.run_id);const first=await node(f.run_id);await finish('completed');await after(first.deadline_at!);await tick(f.run_id)
    expect(await node(f.run_id)).toMatchObject({state:'completed',failure_kind:null});expect((await node(f.run_id,'final')).state).toBe('ready')
  })
  it('rejects late human submission and gives an explicit retry a fresh deadline',async()=>{
    const f=await setup({timeout_seconds:1},true);await tick(f.run_id);const first=await node(f.run_id);await after(first.deadline_at!)
    await expect(flows(bobScope).complete(f.run_id,first.id,{version:first.version,action:'complete',message:'late'})).rejects.toMatchObject({statusCode:409})
    expect((await new PostgresPipelineTaskStore(database,bobScope).get(first.id)).can_submit).toBe(false)
    expect((await flows(bobScope).get(f.run_id)).nodes.find(n=>n.id===first.id)?.can_complete).toBe(false)
    await tick(f.run_id);const paused=await flows().get(f.run_id);expect(paused.state).toBe('paused')
    await flows().control(f.run_id,'retry',paused.version);const next=await node(f.run_id)
    expect(next).toMatchObject({attempt:2,state:'ready'});expect(Date.parse(next.deadline_at!)).toBeGreaterThan(Date.parse(first.deadline_at!))
  })
  it('preserves retry dates across pause and does not dispatch until resumed',async()=>{
    const f=await setup();await tick(f.run_id);await finish();await tick(f.run_id);const next=await node(f.run_id),run=await flows().get(f.run_id)
    await flows().control(f.run_id,'pause',run.version);await after(next.retry_at!);await tick(f.run_id)
    expect(await node(f.run_id)).toMatchObject({id:next.id,state:'ready',retry_at:next.retry_at})
    const paused=await flows().get(f.run_id);await flows().control(f.run_id,'resume',paused.version);await tick(f.run_id)
    expect((await node(f.run_id)).state).toBe('running')
  })
  it('cancels a waiting retry and never creates its job',async()=>{
    const f=await setup();await tick(f.run_id);await finish();await tick(f.run_id);const next=await node(f.run_id),run=await flows().get(f.run_id)
    await flows().control(f.run_id,'cancel',run.version);await after(next.retry_at!);await tick(f.run_id)
    expect(await node(f.run_id)).toMatchObject({id:next.id,state:'cancelled',job_id:null})
  })
  it('rechecks frozen authority before a scheduled retry',async()=>{
    const f=await setup();await tick(f.run_id);await finish();await tick(f.run_id);const next=await node(f.run_id)
    await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'viewer'});await after(next.retry_at!);await tick(f.run_id)
    expect((await flows().get(f.run_id)).blocked_reason).toBe('authorization_changed');expect((await node(f.run_id)).job_id).toBeNull()
  })
  it('rolls back failure and retry scheduling together when audit insertion is unavailable',async()=>{
    const f=await setup();await tick(f.run_id);await finish();await due(f.run_id)
    await owner.query(`REVOKE INSERT ON public.workflow_events FROM "${dataRole}"`)
    try{await expect(flows().reconcile(8,true)).rejects.toMatchObject({code:'42501'})}finally{await owner.query(`GRANT INSERT ON public.workflow_events TO "${dataRole}"`)}
    expect(await node(f.run_id)).toMatchObject({attempt:1,state:'running',failure_kind:null});await tick(f.run_id);expect((await node(f.run_id)).attempt).toBe(2)
  })
  it('blocks automatic replay after an uncertain modifying tool call',async()=>{
    const f=await setup();await tick(f.run_id);const c=await claim()
    const {tools,grant}=await runtimeTools({...f,job:c.job,claim:c,payload:{...f.payload,runId:c.job.id,attempt:c.lease.attempt}})
    const active=await tools.checkActive(encodeRunGrantCapability(grant)),ref={jobId:c.job.id,attempt:c.lease.attempt,toolGrantDigest:grant.payloadDigest}
    const reservation=await active.store.reserve(ref,{version:1,id:'policy-uncertain',scope:grant.payload.toolExecution!.scope,deadlineAt:Date.parse(grant.payload.expiresAt),operation:{operation:'write',path:'report.txt',content:'possibly written'}})
    if(reservation.kind!=='reserved')throw new Error('Expected reserved write')
    await active.store.dispatch(ref,reservation.receipt);await active.store.interrupt(reservation.receipt)
    await jobs().publish(c.lease,{state:'failed',messages:[],roomText:'Needs review',failureCode:'runtime_failed'});await tick(f.run_id)
    expect(await node(f.run_id)).toMatchObject({attempt:1,state:'failed'});expect((await flows().get(f.run_id)).state).toBe('paused')
    expect((await flows().nodeHistory(f.run_id,'work')).items).toHaveLength(1)
  })
  it('shares the root deadline with delegated agents and refuses late handoff delivery',async()=>{
    const f=await setup({timeout_seconds:5}),target=await conversations().createAgent({name:'Policy helper',harnessKind:'pi'})
    const provider=await models.forScope(aliceScope).create({name:'Policy helper model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await bindings().bind(target.id,0,provider.id,'model-a');await rooms().addAgent(f.room!.id,target.id)
    const settings=new PostgresRoomExecutionSettingsStore(database,aliceScope,models),current=await settings.get(f.room!.id,target.id)
    await settings.update(f.room!.id,target.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    await tick(f.run_id);const root=await claim(),first=await node(f.run_id)
    await jobs().sendToAgent(root.lease,{toolCallId:'policy-handoff',toAgentRef:target.id,intent:'request',content:'Verify result'})
    await jobs().publish(root.lease,{state:'completed',messages:[],roomText:'Waiting for helper'})
    const child=await claim();await after(first.deadline_at!)
    expect((await jobs().heartbeat(child.lease)).continueExecution).toBe(false)
    await jobs().acknowledgeCancelled(child.lease);await tick(f.run_id)
    expect(await node(f.run_id)).toMatchObject({failure_kind:'timeout',state:'failed'});expect((await node(f.run_id,'final')).state).toBe('waiting')
  })
  it('keeps partial reviews immutable while refusing late approvals',async()=>{
    const f=await setup({timeout_seconds:60},true);await flows().control(f.run_id,'cancel',(await flows().get(f.run_id)).version)
    const g={...f.graph,stations:f.graph.stations.map(s=>s.id==='final'?{...s,type:'approval_task',execution_policy:{timeout_seconds:2},approval_policy:{mode:'all',approvers:[alice.username,bob.username]}}:s)}
    const run=await flows().create(f.room!.id,{title:'Review deadline',graph:g,request_id:randomBytes(12).toString('hex')});await tick(run.run_id)
    const work=await node(run.run_id);await flows(bobScope).complete(run.run_id,work.id,{version:work.version,action:'complete',message:'Ready'});await tick(run.run_id)
    const review=await node(run.run_id,'final');await flows().complete(run.run_id,review.id,{version:review.version,action:'complete',message:'First approval'});await after(review.deadline_at!)
    await expect(flows(bobScope).complete(run.run_id,review.id,{version:review.version,action:'complete',message:'Late approval'})).rejects.toMatchObject({statusCode:409})
    await expect(database.withScope(bobScope,c=>c.query(`INSERT INTO public.workflow_reviews(organization_id,workspace_id,workflow_id,node_id,reviewer_user_id,reviewer_name,node_version,decision,message,form_data)
      VALUES($1,$2,$3,$4,$5,$6,$7,'approved','Late SQL approval','{}'::jsonb)`,[bobScope.organizationId,f.room!.workspace_id,run.run_id,review.id,bob.id,bob.username,review.version]))).rejects.toMatchObject({code:'23514'})
    await tick(run.run_id);expect((await node(run.run_id,'final')).failure_kind).toBe('timeout')
    expect((await new PostgresPipelineTaskStore(database,aliceScope).get(review.id)).decisions).toHaveLength(1)
  })
  it('starts a new iteration with a fresh automatic retry budget and deadline',async()=>{
    const f=await setup({timeout_seconds:60,retry:{max_attempts:2,delay_seconds:0}});await flows().control(f.run_id,'cancel',(await flows().get(f.run_id)).version)
    const g={loop_policy:{max_rounds:2},stations:[...f.graph.stations.filter(s=>s.id!=='end'),
      {id:'check',type:'exclusive_gateway',name:'Check'}, {id:'accept',type:'human_task',name:'Accept',hint:'Accept',actor_user:alice.username},{id:'end',type:'end',name:'End'}],
      edges:[edge('start','work'),edge('work','final'),edge('final','check'),{...edge('check','work'),condition:'variables.tasks.final.again == "yes"'},{...edge('check','accept'),default:true},edge('accept','end')]}
    g.stations=g.stations.map(s=>s.id==='final'?{...s,form_schema:[{key:'again',type:'select',options:['yes','no'],required:true}]}:s)
    const run=await flows().create(f.room!.id,{title:'Loop policy',graph:g,request_id:randomBytes(12).toString('hex')});await tick(run.run_id);await finish();await tick(run.run_id);await tick(run.run_id)
    const retried=await node(run.run_id);expect(retried.attempt).toBe(2);await finish('completed');await tick(run.run_id)
    const decide=await node(run.run_id,'final');await flows().complete(run.run_id,decide.id,{version:decide.version,action:'complete',message:'Again',form_data:{again:'yes'}});await tick(run.run_id);await tick(run.run_id)
    const next=await node(run.run_id);expect(next).toMatchObject({iteration:2,attempt:1,retry_at:null,retry_of_node_id:null,state:'running'})
    expect(Date.parse(next.deadline_at!)).toBeGreaterThan(Date.parse(retried.deadline_at!))
  })
  it('rechecks an approval deadline after waiting for the node lock',async()=>{
    const f=await setup({timeout_seconds:60},true);await flows().control(f.run_id,'cancel',(await flows().get(f.run_id)).version)
    const g={...f.graph,stations:f.graph.stations.map(s=>s.id==='final'?{...s,type:'approval_task',execution_policy:{timeout_seconds:3},approval_policy:{mode:'all',approvers:[alice.username,bob.username]}}:s)}
    const run=await flows().create(f.room!.id,{title:'Locked approval',graph:g,request_id:randomBytes(12).toString('hex')});await tick(run.run_id)
    const work=await node(run.run_id);await flows(bobScope).complete(run.run_id,work.id,{version:work.version,action:'complete',message:'Ready'});await tick(run.run_id)
    const review=await node(run.run_id,'final');let release!:()=>void,locked!:()=>void
    const gate=new Promise<void>(resolve=>{release=resolve}),ready=new Promise<void>(resolve=>{locked=resolve})
    const holder=database.withScope(aliceScope,async c=>{await c.query('SELECT id FROM public.workflow_nodes WHERE id=$1 FOR UPDATE',[review.id]);locked();await gate})
    await ready
    const pending=database.withScope(bobScope,c=>c.query(`INSERT INTO public.workflow_reviews(organization_id,workspace_id,workflow_id,node_id,reviewer_user_id,reviewer_name,node_version,decision,message,form_data)
      VALUES($1,$2,$3,$4,$5,$6,$7,'approved','Waited on lock','{}'::jsonb)`,[bobScope.organizationId,f.room!.workspace_id,run.run_id,review.id,bob.id,bob.username,review.version])).then(()=>null,error=>error)
    try{await after(review.deadline_at!)}finally{release();await holder}
    expect(await pending).toMatchObject({code:'23514'});expect((await new PostgresPipelineTaskStore(database,aliceScope).get(review.id)).decisions).toHaveLength(0)
  })
  it('uses database time for deadlines even when the host clock is behind',async()=>{
    const f=await setup({timeout_seconds:60},true),hostTime=Date.now();vi.spyOn(Date,'now').mockReturnValue(hostTime-600000)
    try{
      await tick(f.run_id);const n=await node(f.run_id)
      const seconds=await database.withScope(aliceScope,async c=>(await c.query('SELECT extract(epoch FROM deadline_at-clock_timestamp())::float AS seconds FROM public.workflow_nodes WHERE id=$1',[n.id])).rows[0].seconds)
      expect(seconds).toBeGreaterThan(50);expect(seconds).toBeLessThanOrEqual(60)
    }finally{vi.restoreAllMocks()}
  })
  it('prevents changing deadlines or inserting a forged automatic retry and hides other organizations',async()=>{
    const f=await setup({timeout_seconds:60,retry:{max_attempts:2,delay_seconds:60}});await tick(f.run_id);const first=await node(f.run_id)
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.workflow_nodes SET deadline_at=clock_timestamp()+interval '1 day' WHERE id=$1",[first.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.workflow_nodes(id,organization_id,workspace_id,workflow_id,station_id,round,user_id,state,iteration,attempt,loop_entry,retry_of_node_id)
      SELECT 'forged',organization_id,workspace_id,workflow_id,station_id,2,user_id,'ready',iteration,2,loop_entry,id FROM public.workflow_nodes WHERE id=$1`,[first.id]))).rejects.toMatchObject({code:'23514'})
    await expect(flows(otherScope).get(f.run_id)).rejects.toMatchObject({statusCode:404})
  })
  it('validates policies strictly before creating workflow state',async()=>{
    const f=await setup(),bad=[null,{}, {timeout_seconds:0},{timeout_seconds:'5'},{timeout_seconds:604801},{extra:1},
      {retry:{max_attempts:0}},{retry:{max_attempts:11}},{retry:{max_attempts:2,strategy:'random'}},{retry:{max_attempts:2,delay_seconds:3,max_delay_seconds:2}},
      {retry:{max_attempts:2,delay_seconds:-1}},{retry:{max_attempts:2,extra:1}}]
    for(const p of bad)await expect(flows().create(f.room!.id,{title:'Invalid policy',request_id:randomBytes(12).toString('hex'),graph:{...f.graph,stations:f.graph.stations.map(s=>s.id==='work'?{...s,execution_policy:p}:s)}})).rejects.toMatchObject({statusCode:422})
    await expect(flows().create(f.room!.id,{title:'Human retry',request_id:randomBytes(12).toString('hex'),graph:{...f.graph,stations:f.graph.stations.map(s=>s.id==='work'?{...s,type:'human_task',actor_user:bob.username}:s)}})).rejects.toMatchObject({statusCode:422})
  })
})

describe('PostgreSQL workflow loop iterations',()=>{
  const flows=(scope=aliceScope)=>new PostgresWorkflowStore(database,scope)
  const tasks=(scope=aliceScope)=>new PostgresPipelineTaskStore(database,scope)
  const edge=(from:string,to:string)=>({from,to})
  const start={id:'start',type:'start',name:'Start'},end={id:'end',type:'end',name:'End'}
  const human=(id:string,actor=bob.username)=>({id,type:'human_task',name:id,actor_user:actor,hint:'Complete '+id})
  const form=[{key:'again',type:'select',options:['yes','no'],required:true}]
  function graph(max=3):any{return {loop_policy:{max_rounds:max},stations:[start,{...human('work'),form_schema:form},
    {id:'check',type:'exclusive_gateway',name:'Continue?'},human('final',alice.username),end],
    edges:[edge('start','work'),edge('work','check'),{...edge('check','work'),condition:'variables.tasks.work.again == "yes"'},
      {...edge('check','final'),default:true},edge('final','end')]}}
  async function setup(){const f=await fixture(true,false);await jobs().cancel(f.job.id);return f}
  async function create(g=graph(),f?:Fixture){const value=f??await setup(),made=await flows().create(value.room!.id,{title:'Bounded loop',graph:g,request_id:randomBytes(12).toString('hex')});return {...value,...made}}
  const node=async(id:string,station='work')=>(await flows().get(id)).nodes.filter(n=>n.station_id===station).at(-1)!
  const due=(id:string)=>database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET next_check_at=clock_timestamp() WHERE id=$1',[id]))
  async function tick(id:string,dispatch=false){await due(id);return flows().reconcile(8,dispatch)}
  async function submit(id:string,station='work',again='yes',scope=bobScope){const n=await node(id,station);return flows(scope).complete(id,n.id,{version:n.version,action:'complete',message:'Delivery '+station+' '+again,...(n.form_schema.length?{form_data:{again}}:{})})}
  const turns=(id:string)=>database.withScope(aliceScope,async c=>(await c.query('SELECT * FROM public.workflow_loop_turns WHERE workflow_id=$1 ORDER BY entry_station_id,iteration',[id])).rows)
  it('runs a second iteration with fresh forms, preserves the prior decision and still requires final acceptance',async()=>{
    const f=await create();await tick(f.run_id);const first=await node(f.run_id)
    await submit(f.run_id);await tick(f.run_id)
    const second=await node(f.run_id);expect(second).toMatchObject({iteration:2,attempt:1,round:11,state:'ready',form_data:{}});expect(second.id).not.toBe(first.id)
    expect(second.result).toContain('Delivery work yes');expect((await tasks().get(first.id)).form_data).toEqual({again:'yes'})
    const priorCheck=(await flows().nodeHistory(f.run_id,'check')).items.find(n=>n.iteration===1)!;expect(priorCheck.chosen_to).toBe('work')
    await expect(flows(bobScope).complete(f.run_id,first.id,{version:first.version,action:'complete',message:'late',form_data:{again:'no'}})).rejects.toMatchObject({statusCode:409})
    await submit(f.run_id,'work','no');await tick(f.run_id);expect((await node(f.run_id,'final')).state).toBe('ready');expect((await flows().get(f.run_id)).state).toBe('running')
    await submit(f.run_id,'final','no',aliceScope);await tick(f.run_id);expect((await flows().get(f.run_id)).state).toBe('done')
    expect(await turns(f.run_id)).toHaveLength(1);expect((await flows().nodeHistory(f.run_id,'check')).items.map(n=>n.chosen_to)).toEqual(['final','work'])
  })
  it.each([1,2])('pauses at the iteration limit %s instead of completing, and refuses an unchanged resume',async max=>{
    const f=await create(graph(max));await tick(f.run_id)
    for(let i=0;i<max;i++){await submit(f.run_id);await tick(f.run_id)}
    const run=await flows().get(f.run_id);expect(run).toMatchObject({state:'paused',blocked_reason:'loop_limit'});expect((await node(f.run_id,'final')).state).toBe('waiting')
    expect(await turns(f.run_id)).toHaveLength(max-1);expect((await node(f.run_id)).iteration).toBe(max)
    for(const action of ['resume','retry'] as const)await expect(flows().control(f.run_id,action,run.version)).rejects.toMatchObject({statusCode:409})
    await tick(f.run_id);expect((await flows().history(f.run_id)).items.filter(e=>e.kind==='blocked')).toHaveLength(1)
    await flows().control(f.run_id,'cancel',run.version);expect((await flows().get(f.run_id)).state).toBe('cancelled')
  })
  it('serializes competing reconcilers into one turn and one set of next nodes',async()=>{
    const f=await create();await tick(f.run_id);await submit(f.run_id);await due(f.run_id)
    await Promise.all(Array.from({length:4},()=>flows().reconcile(8,false)))
    expect(await turns(f.run_id)).toHaveLength(1);expect((await flows().nodeHistory(f.run_id,'work')).items.map(n=>n.iteration)).toEqual([2,1])
    expect((await flows().history(f.run_id)).items.filter(e=>e.kind==='loop_entered')).toHaveLength(1)
  })
  it('supports a default return edge with an explicit conditional exit',async()=>{
    const g=graph();g.edges=g.edges.map((e:any)=>e.from!=='check'?e:e.to==='work'?{...edge('check','work'),default:true}:{...edge('check','final'),condition:'variables.tasks.work.again == "no"'})
    const f=await create(g);await tick(f.run_id);await submit(f.run_id);await tick(f.run_id);expect((await node(f.run_id)).iteration).toBe(2)
    await submit(f.run_id,'work','no');await tick(f.run_id);expect((await node(f.run_id,'final')).state).toBe('ready')
  })
  it('keeps rejection attempts separate from iterations and collects fresh multi-reviewer decisions after looping',async()=>{
    const g=graph(2);g.stations.splice(2,0,{...human('review',alice.username),type:'approval_task',form_schema:form,approval_policy:{mode:'all',approvers:[alice.username,bob.username]}})
    g.edges=g.edges.filter((e:any)=>e.from!=='work').map((e:any)=>e.condition?{...e,condition:'variables.tasks.review.again == "yes"'}:e);g.edges.push(edge('work','review'),edge('review','check'))
    const f=await create(g);await tick(f.run_id);await submit(f.run_id);await tick(f.run_id);const rejected=await node(f.run_id,'review')
    await submit(f.run_id,'review','yes',aliceScope)
    await flows(bobScope).complete(f.run_id,rejected.id,{version:rejected.version,action:'reject',message:'Revise evidence'})
    expect(await node(f.run_id)).toMatchObject({iteration:1,attempt:2,round:2});expect((await tasks().get(rejected.id)).decisions).toHaveLength(2)
    await submit(f.run_id);await tick(f.run_id);await submit(f.run_id,'review','yes',aliceScope);await submit(f.run_id,'review','no',bobScope);await tick(f.run_id)
    expect(await node(f.run_id)).toMatchObject({iteration:2,attempt:1,round:11});expect((await node(f.run_id,'review')).approval!.approved).toBe(0)
    await submit(f.run_id);await tick(f.run_id);await submit(f.run_id,'review','no',aliceScope);await submit(f.run_id,'review','yes',bobScope);await tick(f.run_id)
    expect((await node(f.run_id,'final')).state).toBe('ready');expect((await flows().nodeHistory(f.run_id,'review')).items.map(n=>[n.iteration,n.attempt,n.state])).toEqual([[2,1,'completed'],[1,2,'completed'],[1,1,'rejected']])
  })
  it.each(['pause','cancel'] as const)('does not create another iteration after %s',async action=>{
    const f=await create();await tick(f.run_id);await submit(f.run_id);const run=await flows().get(f.run_id)
    await flows().control(f.run_id,action,run.version);await tick(f.run_id);expect(await turns(f.run_id)).toHaveLength(0)
    if(action==='pause'){const paused=await flows().get(f.run_id);await flows().control(f.run_id,'resume',paused.version);await tick(f.run_id);expect(await turns(f.run_id)).toHaveLength(1)}
    else expect((await node(f.run_id,'check')).state).toBe('cancelled')
  })
  it('checks frozen member authority before looping again',async()=>{
    const f=await create();await tick(f.run_id);await submit(f.run_id)
    await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'viewer'});await tick(f.run_id)
    expect((await flows().get(f.run_id)).blocked_reason).toBe('authorization_changed');expect(await turns(f.run_id)).toHaveLength(0)
  })
  it('resumes a persisted iteration using a new pool without repeating the turn',async()=>{
    const f=await create();await tick(f.run_id);await submit(f.run_id);await tick(f.run_id)
    const pool=createPostgresPool(runtimeUrl,{max:1})
    try{const db=await PostgresDatabase.connect(pool),repo=new PostgresWorkflowStore(db,aliceScope);await due(f.run_id);await repo.reconcile(8,false)
      expect((await repo.get(f.run_id)).nodes.find(n=>n.station_id==='work')).toMatchObject({iteration:2,state:'ready'});expect(await turns(f.run_id)).toHaveLength(1)
    }finally{await pool.end()}
  })
  it('restarts a timer for each iteration without rewriting the earlier deadline',async()=>{
    const g=graph();g.stations.splice(2,0,{id:'wait',type:'wait_task',name:'Wait',hint:'Wait a moment',wait_policy:{mode:'timer',delay_seconds:1}})
    g.edges=g.edges.filter((e:any)=>e.from!=='work');g.edges.push(edge('work','wait'),edge('wait','check'))
    const f=await create(g);await tick(f.run_id);await submit(f.run_id);await tick(f.run_id);const first=await node(f.run_id,'wait');expect(first.state).toBe('ready')
    await data.query('SELECT pg_sleep(1.1)');await tick(f.run_id);expect((await node(f.run_id)).iteration).toBe(2)
    await submit(f.run_id,'work','no');await tick(f.run_id);const second=await node(f.run_id,'wait');expect(second.state).toBe('ready');expect(Date.parse(second.wait_until!)).toBeGreaterThan(Date.parse(first.wait_until!))
    expect((await tasks().get(first.id)).wait_until).toBe(first.wait_until)
    await data.query('SELECT pg_sleep(1.1)');await tick(f.run_id);expect((await node(f.run_id,'final')).state).toBe('ready')
  })
  it('keeps independent parallel loops from consuming each other\'s iterations',async()=>{
    const g={loop_policy:{max_rounds:3},stations:[start,{id:'fork',type:'parallel_gateway',name:'Fork'},
      ...['a','b'].flatMap(id=>[{...human(id),form_schema:form},{id:id+'gate',type:'exclusive_gateway',name:id+' decision'}]),
      {id:'join',type:'parallel_gateway',name:'Join'},human('final',alice.username),end],
      edges:[edge('start','fork'),...['a','b'].flatMap(id=>[edge('fork',id),edge(id,id+'gate'),{...edge(id+'gate',id),condition:`variables.tasks.${id}.again == "yes"`},{...edge(id+'gate','join'),default:true}]),edge('join','final'),edge('final','end')]}
    const f=await create(g);await tick(f.run_id);await submit(f.run_id,'a');await tick(f.run_id)
    expect(await node(f.run_id,'a')).toMatchObject({iteration:2,state:'ready'});expect(await node(f.run_id,'b')).toMatchObject({iteration:1,state:'ready'})
    await submit(f.run_id,'a','no');await tick(f.run_id);expect((await node(f.run_id,'join')).state).toBe('waiting')
    await submit(f.run_id,'b');await tick(f.run_id);await submit(f.run_id,'b','no');await tick(f.run_id)
    expect((await node(f.run_id,'final')).state).toBe('ready');expect((await turns(f.run_id)).map(t=>[t.entry_station_id,t.iteration])).toEqual([['a',2],['b',2]])
  })
  it('requires fresh arrivals from every parallel branch inside a new iteration',async()=>{
    const g=graph();g.stations.splice(2,0,{id:'fork',type:'parallel_gateway',name:'Fork'},human('left'),human('right'),{id:'join',type:'parallel_gateway',name:'Join'})
    g.edges=g.edges.filter((e:any)=>e.from!=='work');g.edges.push(edge('work','fork'),edge('fork','left'),edge('fork','right'),edge('left','join'),edge('right','join'),edge('join','check'))
    const f=await create(g);await tick(f.run_id)
    for(const again of ['yes','no']){await submit(f.run_id,'work',again);await tick(f.run_id);await submit(f.run_id,'left');await tick(f.run_id)
      expect((await node(f.run_id,'check')).state).toBe('waiting');await submit(f.run_id,'right');await tick(f.run_id)}
    expect((await node(f.run_id,'final')).state).toBe('ready');expect((await flows().nodeHistory(f.run_id,'right')).items).toHaveLength(2)
  })
  it('skips unselected paths anew inside each iteration',async()=>{
    const g=graph();g.stations.splice(2,0,{id:'route',type:'exclusive_gateway',name:'Route'},human('left'),human('right'),{id:'merge',type:'exclusive_gateway',name:'Merge'})
    g.edges=g.edges.filter((e:any)=>e.from!=='work');g.edges.push(edge('work','route'),{...edge('route','left'),condition:'variables.tasks.work.again == "yes"'},{...edge('route','right'),default:true},edge('left','merge'),edge('right','merge'),edge('merge','check'))
    const f=await create(g);await tick(f.run_id);await submit(f.run_id);await tick(f.run_id);expect((await node(f.run_id,'right')).state).toBe('skipped')
    await submit(f.run_id,'left');await tick(f.run_id);await submit(f.run_id,'work','no');await tick(f.run_id);expect((await node(f.run_id,'left')).state).toBe('skipped')
    await submit(f.run_id,'right');await tick(f.run_id);expect((await node(f.run_id,'final')).state).toBe('ready')
  })
  it('creates a new job for a new iteration while a failure retry stays in its current iteration',async()=>{
    const f=await setup(),settings=new PostgresRoomExecutionSettingsStore(database,bobScope,models),current=await settings.get(f.room!.id,f.agent.id)
    await settings.update(f.room!.id,f.agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    const g=graph(2);g.stations=g.stations.map((s:any)=>s.id==='work'?{id:'work',name:'Produce',type:'agent_task',actor_agent:f.agent.id,hint:'Produce result'}:s)
    g.stations.splice(2,0,{...human('decide'),form_schema:form});g.edges=g.edges.filter((e:any)=>e.from!=='work').map((e:any)=>e.condition?{...e,condition:'variables.tasks.decide.again == "yes"'}:e);g.edges.push(edge('work','decide'),edge('decide','check'))
    const made=await create(g,f),id=made.run_id
    const finish=async(state:'completed'|'failed')=>{const claim=(await jobs().claim('loop-test',60000,'room-cloud'))!;expect(claim).not.toBeNull();await jobs().start(claim.lease);await jobs().publish(claim.lease,{state,messages:[{role:'assistant',content:'Loop delivery'}],roomText:'Loop delivery'});return claim.lease.jobId}
    await tick(id,true);const failedJob=await finish('failed');await tick(id,true);const paused=await flows().get(id);await flows().control(id,'retry',paused.version)
    expect(await node(id)).toMatchObject({iteration:1,attempt:2});await tick(id,true);const firstJob=await finish('completed');await tick(id,true);await submit(id,'decide');await tick(id,true)
    expect(await node(id)).toMatchObject({iteration:2,attempt:1});await tick(id,true);const secondJob=await finish('completed');expect(new Set([failedJob,firstJob,secondJob]).size).toBe(3)
    await tick(id,true);await submit(id,'decide','no');await tick(id,true);expect((await node(id,'final')).state).toBe('ready')
  })
  it('skips an entire unselected loop without creating a turn or blocking its outside merge',async()=>{
    const g=graph();g.stations.splice(1,0,{id:'select',name:'Select',type:'exclusive_gateway'},{id:'merge',name:'Merge',type:'exclusive_gateway'})
    g.edges=g.edges.filter((e:any)=>e.from!=='start'&&e.to!=='final');g.edges.push(edge('start','select'),{...edge('select','work'),condition:'variables.enter == true'},
      {...edge('select','merge'),default:true},{...edge('check','merge'),default:true},edge('merge','final'));g.variables={enter:false}
    const f=await create(g);await tick(f.run_id);expect((await node(f.run_id)).state).toBe('skipped');expect((await node(f.run_id,'final')).state).toBe('ready');expect(await turns(f.run_id)).toHaveLength(0)
  })
  it('starts a frozen loop template explicitly and retains its original iteration limit',async()=>{
    const f=await setup(),defs=new PostgresPipelineDefinitionStore(database,aliceScope),definition=await defs.create({name:'Loop template',stations_graph:graph(2),request_id:randomBytes(12).toString('hex')})
    const made=await defs.createRun(definition.id,{definition_version:1,workspace_id:f.room!.workspace_id,request_id:randomBytes(12).toString('hex')})
    await defs.update(definition.id,{revision:1,name:'Changed template',stations_graph:graph(3)})
    await tick(made.run_id);expect((await node(made.run_id)).state).toBe('waiting');expect(await turns(made.run_id)).toHaveLength(0)
    const open=await flows().get(made.run_id);await flows().start(made.run_id,open.version);await tick(made.run_id)
    for(let i=0;i<2;i++){await submit(made.run_id);await tick(made.run_id)}
    expect((await flows().get(made.run_id)).blocked_reason).toBe('loop_limit')
  })
  it('rolls back the branch, turn and next iteration if node insertion fails',async()=>{
    const f=await create();await tick(f.run_id);await submit(f.run_id);await owner.query(`REVOKE INSERT ON public.workflow_nodes FROM "${dataRole}"`)
    try{await expect(tick(f.run_id)).rejects.toMatchObject({code:'42501'})}finally{await owner.query(`GRANT INSERT ON public.workflow_nodes TO "${dataRole}"`)}
    expect(await turns(f.run_id)).toHaveLength(0);expect((await node(f.run_id,'check')).state).toBe('waiting');expect((await flows().history(f.run_id)).items.some(e=>e.kind==='branch_selected')).toBe(false)
    await tick(f.run_id);expect(await turns(f.run_id)).toHaveLength(1)
  })
  it('isolates and freezes loop records and rejects forged turns or nodes without a turn',async()=>{
    const f=await create(graph(2));await tick(f.run_id);await submit(f.run_id);await tick(f.run_id)
    const turn=(await turns(f.run_id))[0],currentNode=await node(f.run_id)
    expect((await database.withScope(otherScope,c=>c.query('SELECT * FROM public.workflow_loop_turns'))).rows).toEqual([])
    for(const sql of ['DELETE FROM public.workflow_loop_turns','UPDATE public.workflow_loop_turns SET iteration=3'])await expect(database.withScope(aliceScope,c=>c.query(sql))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_nodes SET iteration=99 WHERE workflow_id=$1',[f.run_id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.workflow_loop_turns(organization_id,workspace_id,workflow_id,entry_station_id,iteration,source_node_id) VALUES($1,$2,$3,'work',3,$4)`,[aliceScope.organizationId,f.room!.workspace_id,f.run_id,turn.source_node_id]))).rejects.toMatchObject({code:'23514'})
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.workflow_nodes(id,organization_id,workspace_id,workflow_id,station_id,round,user_id,assignee_user_id,state,iteration,attempt,loop_entry)
      SELECT 'forged-loop-node',organization_id,workspace_id,workflow_id,station_id,21,user_id,assignee_user_id,'ready',3,1,loop_entry FROM public.workflow_nodes WHERE id=$1`,[currentNode.id]))).rejects.toMatchObject({code:'23514'})
  })
  it('paginates complete node history while keeping list and run projections limited to current nodes',async()=>{
    const f=await create(graph(4));await tick(f.run_id)
    for(let i=0;i<2;i++){await submit(f.run_id);await tick(f.run_id)}
    const run=await flows().get(f.run_id);expect(run.nodes).toHaveLength(5);expect((await flows().list(f.room!.id)).items[0].nodes).toHaveLength(5)
    expect((await tasks().run(f.run_id)).tasks).toHaveLength(2)
    const path='/hub/pipeline/runs/'+f.run_id+'/nodes/work/history',first=await (await request(path+'?limit=2')).json()
    expect(first.items.map((n:any)=>n.round)).toEqual([21,11]);expect(first.next_before_round).toBe(11)
    const last=await (await request(path+'?limit=2&before_round=11',undefined,'GET',bobToken)).json();expect(last.items.map((n:any)=>n.round)).toEqual([1]);expect(last.next_before_round).toBeNull()
    for(const suffix of ['?limit=51','?before_round=1002','?before_round=-1'])expect((await request(path+suffix)).status).toBe(422)
    await expect(flows(otherScope).nodeHistory(f.run_id,'work')).rejects.toMatchObject({statusCode:404});expect((await request(path.replace('/work/','/missing/'))).status).toBe(404)
  })
  it('rejects malformed limits, ambiguous entries and nested cycles without partial work',async()=>{
    const f=await setup(),base=graph(),bad=[...['3',0,101].map(max_rounds=>({...base,loop_policy:{max_rounds}})),{...base,loop_policy:{max_rounds:3,extra:true}},
      {...base,loop_policy:undefined},{...base,edges:[...base.edges,edge('start','check')]},
      {...base,stations:[...base.stations,human('nested')],edges:[...base.edges,edge('work','nested'),edge('nested','work')]}]
    for(const g of bad)await expect(create(g,f)).rejects.toMatchObject({statusCode:422})
    expect((await flows().list(f.room!.id)).items).toHaveLength(0)
  })
  it('rejects an impossible AND join of exclusive alternatives inside a loop',async()=>{
    const f=await setup(),g=graph();g.stations.splice(2,0,{id:'route',name:'Route',type:'exclusive_gateway'},human('left'),human('right'),{id:'join',name:'Join',type:'parallel_gateway'})
    g.edges=g.edges.filter((e:any)=>e.from!=='work');g.edges.push(edge('work','route'),{...edge('route','left'),condition:'variables.tasks.work.again == "yes"'},
      {...edge('route','right'),default:true},edge('left','join'),edge('right','join'),edge('join','check'))
    await expect(create(g,f)).rejects.toMatchObject({statusCode:422});expect((await flows().list(f.room!.id)).items).toHaveLength(0)
  })
})

describe('PostgreSQL workflow multi-reviewer decisions',()=>{
  const flows=(scope=aliceScope)=>new PostgresWorkflowStore(database,scope)
  const tasks=(scope=aliceScope)=>new PostgresPipelineTaskStore(database,scope)
  const works=(scope=aliceScope)=>new PostgresWorkItemStore(database,scope)
  const rid=()=>randomBytes(12).toString('hex')
  const current=async(id:string,station='review')=>(await flows().get(id)).nodes.filter(n=>n.station_id===station).at(-1)!
  async function tick(id:string,dispatch=false){await database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET next_check_at=clock_timestamp() WHERE id=$1',[id]));await flows().reconcile(8,dispatch)}
  async function setup(mode:'all'|'any'='all',options:{form?:boolean;agent?:boolean;create?:boolean;solo?:'owner'|'member'}={}){
    const f=await fixture(true,false);await jobs().cancel(f.job.id)
    if(options.agent){const settings=new PostgresRoomExecutionSettingsStore(database,bobScope,models),s=await settings.get(f.room!.id,f.agent.id)
      await settings.update(f.room!.id,f.agent.id,{version:0,member_grant_id:s.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})}
    const graph={stations:[{id:'start',name:'Start',type:'start'},
      {id:'work',name:'Report',type:options.agent?'agent_task':'human_task',hint:'Write a report.',...(options.agent?{actor_agent:f.agent.id}:{actor_user:alice.username})},
      {id:'review',name:'Review',type:'approval_task',actor_user:options.solo==='member'?bob.username:alice.username,hint:'Verify the report.',
        approval_policy:{mode,approvers:options.solo?[options.solo==='member'?bob.username:alice.username]:[alice.username,bob.username]},
        ...(options.form?{form_schema:[{key:'score',type:'number',required:true}]}:{})},{id:'end',name:'End',type:'end'}],
      edges:[{from:'start',to:'work'},{from:'work',to:'review'},{from:'review',to:'end'}]}
    if(options.create===false)return {...f,graph,run_id:'',work_item_id:''}
    const run=await flows().create(f.room!.id,{title:'Joint review',graph,request_id:rid()});await tick(run.run_id,Boolean(options.agent))
    if(options.agent){const claim=(await jobs().claim('joint-review',60000,'room-cloud'))!;expect(claim).not.toBeNull();await jobs().start(claim.lease)
      await jobs().publish(claim.lease,{state:'completed',messages:[{role:'assistant',content:'Published report'}],roomText:'Published report'})
    }else{const n=await current(run.run_id,'work');await flows().complete(run.run_id,n.id,{version:n.version,action:'complete',message:'Report'})}
    await tick(run.run_id);return {...f,graph,...run}
  }
  async function vote(id:string,scope=bobScope,action:'complete'|'reject'='complete',form?:unknown){
    const n=await current(id);return flows(scope).complete(id,n.id,{action,version:n.version,message:action==='reject'?'Needs revision':'Reviewed by '+scope.userId,...(form===undefined?{}:{form_data:form})})
  }
  async function downgrade(f:Awaited<ReturnType<typeof setup>>){
    const member=(await rooms().roomMembers(f.room!.id)).items.find(m=>m.subject_type==='user'&&m.user?.numeric_user_id===bob.id)!
    await rooms().changeMember(f.room!.workspace_id,bob.id,member.version,{role:'viewer'})
  }
  it.each([false,true])('requires every reviewer and uses the lead form regardless of lead-first order %s',async leadFirst=>{
    const f=await setup('all',{form:true}),n=await current(f.run_id),first=leadFirst?aliceScope:bobScope,second=leadFirst?bobScope:aliceScope
    await vote(f.run_id,first,'complete',{score:leadFirst?90:60})
    expect(await current(f.run_id)).toMatchObject({state:'ready',version:n.version,approval:{approved:1,required:2,mode:'all'}})
    expect((await tasks(first).get(n.id)).can_review).toBe(false);expect((await tasks(second).get(n.id)).can_review).toBe(true)
    expect((await works(first).get(f.work_item_id)).requires_my_action).toBe(false);expect((await works(second).get(f.work_item_id)).requires_my_action).toBe(true)
    await tick(f.run_id);expect((await current(f.run_id,'end')).state).toBe('waiting')
    await vote(f.run_id,second,'complete',{score:leadFirst?60:90});await tick(f.run_id)
    expect((await flows().get(f.run_id)).state).toBe('done');expect((await current(f.run_id)).form_data).toEqual({score:90})
    const detail=await tasks().get(n.id);expect(detail.decisions).toHaveLength(2)
    expect(detail.decisions.find(d=>d.reviewer===bob.username)!.form_data).toEqual({score:60})
    expect((await flows().history(f.run_id)).items.filter(e=>e.kind==='approval_recorded')).toHaveLength(2)
    expect((await flows().history(f.run_id)).items.find(e=>e.kind==='complete'&&e.node_id===n.id)!.payload.form_source).toBe(alice.username)
  })
  it('accepts concurrent different reviewers using one activation version without lost votes',async()=>{
    const f=await setup(),n=await current(f.run_id),path='/hub/tasks/'+n.id+'/acknowledge'
    const replies=await Promise.all([aliceToken,bobToken].map(token=>request(path,{version:n.version},'POST',token)))
    expect(replies.map(r=>r.status)).toEqual([200,200]);expect((await tasks().get(n.id)).decisions).toHaveLength(2)
    expect(await current(f.run_id)).toMatchObject({state:'completed',version:n.version+1})
  })
  it('counts only one of concurrent duplicate votes and leaves all-review waiting',async()=>{
    const f=await setup(),n=await current(f.run_id),path='/hub/tasks/'+n.id+'/acknowledge'
    const replies=await Promise.all([request(path,{version:n.version},'POST',bobToken),request(path,{version:n.version},'POST',bobToken)])
    expect(replies.map(r=>r.status).sort()).toEqual([200,409]);expect((await tasks().get(n.id)).decisions).toHaveLength(1)
    expect((await current(f.run_id)).state).toBe('ready');await expect(vote(f.run_id,bobScope,'reject')).rejects.toMatchObject({statusCode:409})
  })
  it('finishes any-review with one winner and retains only the winning form',async()=>{
    const f=await setup('any',{form:true}),n=await current(f.run_id),path='/hub/tasks/'+n.id+'/acknowledge'
    const replies=await Promise.all([request(path,{version:n.version,form_data:{score:90}}),request(path,{version:n.version,form_data:{score:60}},'POST',bobToken)])
    expect(replies.map(r=>r.status).sort()).toEqual([200,409]);const detail=await tasks().get(n.id)
    expect(detail.decisions).toHaveLength(1);expect(detail.form_data).toEqual(detail.decisions[0].form_data)
    await tick(f.run_id);expect((await flows().get(f.run_id)).state).toBe('done')
  })
  it('retains rejected round decisions and requires all new votes after rework',async()=>{
    const f=await setup('all',{form:true}),n=await current(f.run_id)
    await vote(f.run_id,aliceScope,'complete',{score:90});await vote(f.run_id,bobScope,'reject')
    expect((await tasks().get(n.id)).decisions.map(d=>d.decision)).toEqual(['approved','rejected'])
    const next=await current(f.run_id);expect(next).toMatchObject({round:2,state:'waiting',approval:{approved:0}})
    expect((await tasks().get(n.id)).decisions[0].form_data).toEqual({score:90})
    const work=await current(f.run_id,'work');await flows().complete(f.run_id,work.id,{action:'complete',version:work.version,message:'Revised report'})
    await tick(f.run_id);await vote(f.run_id,aliceScope,'complete',{score:95});expect((await current(f.run_id)).state).toBe('ready')
    await vote(f.run_id,bobScope,'complete',{score:80});await tick(f.run_id);expect((await flows().get(f.run_id)).state).toBe('done')
  })
  it('serializes approval against rejection without duplicate rework or downstream activation',async()=>{
    const f=await setup(),n=await current(f.run_id),path='/hub/tasks/'+n.id
    const replies=await Promise.all([request(path+'/acknowledge',{version:n.version},'POST',bobToken),request(path+'/reject',{version:n.version,message:'Revise'})])
    expect(replies[1].status).toBe(200);expect([200,409]).toContain(replies[0].status)
    const run=await flows().get(f.run_id);expect(run.nodes.filter(n=>n.station_id==='work'&&n.round===2)).toHaveLength(1)
    expect((await current(f.run_id,'end')).state).toBe('waiting');expect((await tasks().get(n.id)).node_state).toBe('rejected')
  })
  it('restores partial decisions through a new database pool',async()=>{
    const f=await setup(),n=await current(f.run_id);await vote(f.run_id)
    const pool=createPostgresPool(runtimeUrl,{max:1})
    try{const db=await PostgresDatabase.connect(pool),store=new PostgresWorkflowStore(db,aliceScope)
      expect((await store.get(f.run_id)).nodes.find(v=>v.id===n.id)!.approval!.approved).toBe(1)
      await store.complete(f.run_id,n.id,{version:n.version,action:'complete',message:'Approve after restart'})
    }finally{await pool.end()}
    await tick(f.run_id);expect((await flows().get(f.run_id)).state).toBe('done')
  })
  it('includes a non-lead reviewer in mine projections without giving workflow ownership',async()=>{
    const f=await setup(),n=await current(f.run_id)
    expect((await tasks(bobScope).list()).items.map(t=>t.id)).toContain(n.id)
    expect((await works(bobScope).list()).items.map(w=>w.id)).toContain(f.work_item_id)
    expect((await works(bobScope).get(f.work_item_id))).toMatchObject({can_manage:false,my_action:'review',reviewers:[alice.username,bob.username]})
    await expect(flows(bobScope).control(f.run_id,'cancel',(await flows().get(f.run_id)).version)).rejects.toMatchObject({statusCode:404})
  })
  it('refuses a quorum after an already approved participant loses write permission',async()=>{
    const f=await setup();await vote(f.run_id);await downgrade(f)
    expect((await tasks(bobScope).get((await current(f.run_id)).id)).can_review).toBe(false)
    await expect(vote(f.run_id,aliceScope)).rejects.toMatchObject({statusCode:409})
    await tick(f.run_id);expect(await flows().get(f.run_id)).toMatchObject({state:'paused',blocked_reason:'authorization_changed'})
  })
  it('refuses a pending reviewer after downgrade without writing a decision',async()=>{
    const f=await setup();await downgrade(f);const n=await current(f.run_id)
    expect((await request('/hub/tasks/'+n.id+'/acknowledge',{version:n.version},'POST',bobToken)).status).toBe(404)
    expect((await tasks().get(n.id)).decisions).toHaveLength(0)
  })
  it('does not revive a frozen review authority after organization membership epoch rotation',async()=>{
    const f=await setup(),n=await current(f.run_id)
    await owner.query('UPDATE public.memberships SET access_version=access_version+1 WHERE organization_id=$1 AND user_id=$2',[aliceScope.organizationId,bob.id])
    await rooms().addMember(f.room!.workspace_id,bob.id)
    expect((await tasks(bobScope).get(n.id)).can_review).toBe(false)
    await expect(vote(f.run_id,bobScope)).rejects.toMatchObject({statusCode:404})
    await expect(vote(f.run_id,aliceScope)).rejects.toMatchObject({statusCode:409})
  })
  it.each(['owner','member'] as const)('rejects a room %s who is not a configured reviewer',async outsider=>{
    const f=await setup('all',{solo:outsider==='owner'?'member':'owner'}),n=await current(f.run_id),scope=outsider==='owner'?aliceScope:bobScope
    expect((await tasks(scope).get(n.id)).can_review).toBe(false);await expect(vote(f.run_id,scope)).rejects.toMatchObject({statusCode:404})
  })
  it('forbids decisions during pause or after cancellation',async()=>{
    const f=await setup();await flows().control(f.run_id,'pause',(await flows().get(f.run_id)).version)
    await expect(vote(f.run_id)).rejects.toMatchObject({statusCode:409});await flows().control(f.run_id,'cancel',(await flows().get(f.run_id)).version)
    await expect(vote(f.run_id)).rejects.toMatchObject({statusCode:409});expect((await tasks().get((await current(f.run_id)).id)).decisions).toHaveLength(0)
  })
  it('enforces immutable decisions and quorum checks at the SQL boundary',async()=>{
    const f=await setup(),n=await current(f.run_id)
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.workflow_nodes SET state='completed' WHERE id=$1",[n.id]))).rejects.toMatchObject({code:'23514'})
    await vote(f.run_id)
    await expect(database.withScope(bobScope,c=>c.query("UPDATE public.workflow_reviews SET message='changed' WHERE node_id=$1",[n.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(bobScope,c=>c.query('DELETE FROM public.workflow_reviews WHERE node_id=$1',[n.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.workflow_nodes SET state='completed' WHERE id=$1",[n.id]))).rejects.toMatchObject({code:'23514'})
    expect((await database.withScope(otherScope,c=>c.query('SELECT * FROM public.workflow_reviews'))).rows).toEqual([])
  })
  it('rolls back a decision when its audit cannot be saved',async()=>{
    const f=await setup(),n=await current(f.run_id);await owner.query(`REVOKE INSERT ON public.workflow_events FROM "${dataRole}"`)
    try{await expect(vote(f.run_id)).rejects.toMatchObject({code:'42501'})}finally{await owner.query(`GRANT INSERT ON public.workflow_events TO "${dataRole}"`)}
    expect((await tasks().get(n.id)).decisions).toHaveLength(0);await vote(f.run_id);expect((await tasks().get(n.id)).decisions).toHaveLength(1)
  })
  it('rejects spoofed reviewer identity, stale activation versions and non-reviewer SQL votes',async()=>{
    const f=await setup('all',{solo:'owner'}),n=await current(f.run_id)
    const insert=(scope:TenantScope,actor:number,name:string,version:number)=>database.withScope(scope,c=>c.query(`INSERT INTO public.workflow_reviews
      (organization_id,workspace_id,workflow_id,node_id,reviewer_user_id,reviewer_name,node_version,decision,message,form_data)
      VALUES($1,$2,$3,$4,$5,$6,$7,'approved','Forged','{}')`,[aliceScope.organizationId,f.room!.workspace_id,f.run_id,n.id,actor,name,version]))
    await expect(insert(aliceScope,alice.id,'spoofed',n.version)).rejects.toMatchObject({code:'23514'})
    await expect(insert(aliceScope,alice.id,alice.username,n.version+1)).rejects.toMatchObject({code:'23514'})
    await expect(insert(bobScope,bob.id,bob.username,n.version)).rejects.toMatchObject({code:'23514'})
    await expect(insert(bobScope,alice.id,alice.username,n.version)).rejects.toMatchObject({code:'23514'})
    expect((await tasks().get(n.id)).decisions).toHaveLength(0)
  })
  it('rejects invalid review forms before recording a vote and keeps detail out of list projections',async()=>{
    const f=await setup('all',{form:true}),n=await current(f.run_id)
    await expect(vote(f.run_id,bobScope,'complete',{score:'12abc'})).rejects.toMatchObject({statusCode:422})
    expect((await tasks().get(n.id)).decisions).toHaveLength(0);await vote(f.run_id,bobScope,'complete',{score:88})
    expect((await tasks().list({mine:false,runId:f.run_id})).items.find(t=>t.id===n.id)).not.toHaveProperty('decisions')
    const detail=await request('/hub/tasks/'+n.id);expect((await detail.json()).decisions[0].form_data).toEqual({score:88})
    await expect(tasks(otherScope).get(n.id)).rejects.toMatchObject({statusCode:404})
  })
  it('validates every reviewer before creating work and rechecks templates at explicit start',async()=>{
    const f=await setup('all',{create:false})
    const policies=[{mode:'all',approvers:[alice.username,alice.username]},{mode:'all',approvers:[bob.username]},
      {mode:'all',approvers:[alice.username,'unavailable-user']},{mode:'majority',approvers:[alice.username,bob.username]},
      {mode:'any',approvers:[alice.username],extra:true}]
    for(const policy of policies)await expect(flows().create(f.room!.id,{title:'Invalid',request_id:rid(),graph:{...f.graph,stations:f.graph.stations.map(s=>s.id==='review'?{...s,approval_policy:policy}:s)}})).rejects.toMatchObject({statusCode:422})
    expect((await flows().list(f.room!.id)).items).toHaveLength(0)
    const defs=new PostgresPipelineDefinitionStore(database,aliceScope),def=await defs.create({name:'Joint template',stations_graph:f.graph,request_id:rid()})
    const run=await defs.createRun(def.id,{definition_version:1,workspace_id:f.room!.workspace_id,request_id:rid()})
    expect((await flows().get(run.run_id)).state).toBe('open');await downgrade(f)
    await expect(flows().start(run.run_id,1)).rejects.toMatchObject({statusCode:422})
  })
  it('lets a non-owner reviewer approve a published agent result without borrowing requester authority',async()=>{
    const f=await setup('all',{agent:true});await vote(f.run_id,bobScope);await vote(f.run_id,aliceScope);await tick(f.run_id)
    expect((await flows().get(f.run_id)).state).toBe('done')
    expect((await tasks().get((await current(f.run_id)).id)).decisions).toHaveLength(2)
  })
})

describe('PostgreSQL pipeline definitions and tasks',()=>{
  const defs=(scope=aliceScope)=>new PostgresPipelineDefinitionStore(database,scope)
  const tasks=(scope=aliceScope)=>new PostgresPipelineTaskStore(database,scope)
  const flows=(scope=aliceScope)=>new PostgresWorkflowStore(database,scope)
  const requestId=()=>randomBytes(12).toString('hex')
  async function setup(agent=false){
    const f=await fixture(true,false);await jobs().cancel(f.job.id)
    const graph={stations:[{id:'start',name:'Start',type:'start'},
      {id:'work',name:'Report',type:agent?'agent_task':'human_task',hint:'Write a report.',...(agent?{actor_agent:f.agent.id}:{actor_user:bob.username})},
      {id:'review',name:'Review',type:'approval_task',actor_user:alice.username,hint:'Verify the report.'},{id:'end',name:'End',type:'end'}],
      edges:[{from:'start',to:'work'},{from:'work',to:'review'},{from:'review',to:'end'}]}
    const input={name:'Report template',stations_graph:graph,request_id:requestId()}
    const definition=await defs().create(input)
    return {...f,graph,input,definition,runInput:{definition_version:definition.version,workspace_id:f.room!.workspace_id,request_id:requestId()}}
  }
  async function prepared(agent=false){const f=await setup(agent),run=await defs().createRun(f.definition.id,f.runInput);return {...f,...run}}
  async function tick(id:string){await database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET next_check_at=clock_timestamp() WHERE id=$1',[id]));await flows().reconcile()}
  const current=async(id:string,station:string)=>(await tasks().list({runId:id,mine:false})).items.find(t=>t.station_id===station)!
  async function consent(f:Awaited<ReturnType<typeof setup>>){
    const settings=new PostgresRoomExecutionSettingsStore(database,bobScope,models),now=await settings.get(f.room!.id,f.agent.id)
    await settings.update(f.room!.id,f.agent.id,{version:now.version,member_grant_id:now.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
  }
  it('deduplicates canonical concurrent definition creation and rejects changed retry content',async()=>{
    const f=await setup(),body={...f.input,request_id:requestId()}
    const responses=await Promise.all([request('/hub/pipeline/defs',body),request('/hub/pipeline/defs',{request_id:body.request_id,stations_graph:f.graph,name:body.name})])
    expect(responses.map(r=>r.status)).toEqual([201,201]);const values=await Promise.all(responses.map(r=>r.json()))
    expect(values[0].id).toBe(values[1].id);expect((await defs().history(values[0].id)).items).toHaveLength(1)
    expect((await request('/hub/pipeline/defs',{...body,name:'Changed'})).status).toBe(409)
    expect(()=>getDatabase()).toThrow()
  })
  it('keeps immutable versions and uses separate revision checks for edits and lifecycle changes',async()=>{
    const f=await setup(),path='/hub/pipeline/defs/'+f.definition.id
    const body={name:'New report',stations_graph:f.graph,revision:1}
    const responses=await Promise.all([request(path,body,'PATCH'),request(path,{...body,name:'Other'},'PATCH')])
    expect(responses.map(r=>r.status).sort()).toEqual([200,409])
    expect(await defs().get(f.definition.id,1)).toMatchObject({name:f.input.name,version:1,current_version:2,revision:2})
    const retired=await defs().retire(f.definition.id,2);expect(retired).toMatchObject({version:2,revision:3})
    expect((await request(path,{...body,revision:2},'PATCH')).status).toBe(409)
    await defs().retire(f.definition.id,3,true)
    expect((await defs().history(f.definition.id)).items.map(e=>e.kind)).toEqual(['restored','retired','updated','created'])
  })
  it('isolates private definitions across creators and organizations while sharing only room snapshots',async()=>{
    const f=await prepared(),path='/hub/pipeline/defs/'+f.definition.id
    expect((await request(path,undefined,'GET',bobToken)).status).toBe(404)
    expect((await defs(bobScope).list()).items).toEqual([]);expect((await defs(otherScope).list()).items).toEqual([])
    await expect(defs(otherScope).get(f.definition.id)).rejects.toMatchObject({statusCode:404})
    await expect(defs(bobScope).createRun(f.definition.id,f.runInput)).rejects.toMatchObject({statusCode:404})
    const response=await request('/hub/pipeline/runs/'+f.run_id,undefined,'GET',bobToken)
    expect(response.status).toBe(200);const value=await response.json()
    expect(value).toMatchObject({status:'open',def_id:f.definition.id,snapshot:f.graph});expect(value.authorizations).toBeUndefined()
    expect((await tasks(otherScope).runs()).items).toEqual([])
  })
  it('creates a dormant instance and work item once without queueing any agent until explicit start',async()=>{
    const f=await setup(true),path='/hub/pipeline/defs/'+f.definition.id+'/runs'
    const responses=await Promise.all([request(path,f.runInput),request(path,f.runInput)])
    expect(responses.map(r=>r.status)).toEqual([201,201]);const [a,b]=await Promise.all(responses.map(r=>r.json()))
    expect(a.id).toBe(b.id);expect(a.work_item_id).not.toBe(a.id);expect(a.status).toBe('open')
    await tick(a.id)
    expect((await flows().get(a.id)).state).toBe('open')
    expect((await database.withScope(aliceScope,c=>c.query("SELECT id FROM public.execution_jobs WHERE state='queued'"))).rowCount).toBe(0)
    expect(await new PostgresWorkItemStore(database,aliceScope).get(a.work_item_id)).toMatchObject({state:'open',requires_my_action:false})
    expect((await request('/hub/pipeline/runs/'+a.id+'/start',{version:1})).status).toBe(409)
    await consent(f)
    expect((await request('/hub/pipeline/runs/'+a.id+'/start',{version:1})).status).toBe(200)
    await tick(a.id);expect((await current(a.id,'work')).node_state).toBe('running')
  })
  it('pins an old template version and preserves existing instances when retiring the template',async()=>{
    const f=await prepared(),changed={...f.graph,stations:f.graph.stations.map(s=>s.id==='work'?{...s,name:'Changed node'}:s)}
    await defs().update(f.definition.id,{revision:1,name:'New template',stations_graph:changed})
    const old=await defs().createRun(f.definition.id,{...f.runInput,request_id:requestId()})
    expect((await flows().get(old.run_id)).graph.stations.find(s=>s.id==='work')!.name).toBe('Report')
    await defs().retire(f.definition.id,2)
    await expect(defs().createRun(f.definition.id,{...f.runInput,request_id:requestId()})).rejects.toMatchObject({statusCode:409})
    expect((await tasks().runs()).items).toHaveLength(2)
    expect((await flows().get(f.run_id)).archived_at).toBeNull()
    await flows().start(f.run_id,1);await tick(f.run_id)
    expect((await current(f.run_id,'work')).can_submit).toBe(false)
    expect((await tasks(bobScope).get((await current(f.run_id,'work')).id)).can_submit).toBe(true)
    await defs().retire(f.definition.id,3,true)
    expect((await flows().get(old.run_id)).state).toBe('open')
  })
  it('allows only the creator to start and resolves concurrent starts with one state transition',async()=>{
    const f=await prepared(),path='/hub/pipeline/runs/'+f.run_id+'/start'
    expect((await request(path,{version:1},'POST',bobToken)).status).toBe(404)
    const replies=await Promise.all([request(path,{version:1}),request(path,{version:1})])
    expect(replies.map(r=>r.status).sort()).toEqual([200,409])
    expect((await flows().history(f.run_id)).items.filter(e=>e.kind==='started')).toHaveLength(1)
    expect((await request('/hub/rooms/wrong/workflows/'+f.run_id+'/start',{version:1})).status).toBe(404)
  })
  it('rechecks human eligibility when starting a prepared instance',async()=>{
    const f=await prepared(),members=await rooms().roomMembers(f.room!.id)
    const member=members.items.find(m=>m.subject_type==='user'&&m.user?.numeric_user_id===bob.id)!
    await rooms().changeMember(f.room!.workspace_id,bob.id,member.version,{role:'viewer'})
    expect([409,422]).toContain((await request('/hub/pipeline/runs/'+f.run_id+'/start',{version:1})).status)
    expect((await flows().get(f.run_id)).state).toBe('open')
  })
  it('freezes captured authorizations after start and prevents returning a started instance to open',async()=>{
    const f=await prepared();await flows().start(f.run_id,1)
    await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET authorizations=authorizations WHERE id=$1',[f.run_id]))).rejects.toMatchObject({code:'23514'})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.workflow_runs SET state='open' WHERE id=$1",[f.run_id]))).rejects.toMatchObject({code:'23514'})
    expect((await flows().get(f.run_id)).state).toBe('running')
  })
  it('cancels an unstarted instance without granting execution and archives only terminal work',async()=>{
    const f=await prepared(true),path='/hub/pipeline/runs/'+f.run_id
    expect((await request(path+'/archive',{version:1})).status).toBe(409)
    expect((await request(path+'/status',{version:1,status:'running'})).status).toBe(409)
    expect((await request(path+'/status',{version:1,status:'cancelled'})).status).toBe(200)
    expect((await request(path+'/start',{version:2})).status).toBe(409)
    expect((await request(path+'/archive',{version:1})).status).toBe(200)
    expect((await tasks().runs()).items).toHaveLength(0)
    expect((await tasks().runs({includeArchived:true})).items).toHaveLength(1)
    expect((await request(path+'/restore',{version:2})).status).toBe(200)
    expect((await flows().get(f.run_id)).state).toBe('cancelled')
  })
  it('stores validated legacy configuration but refuses unsupported execution without dropping fields',async()=>{
    const f=await setup(),graph={...f.graph,stations:f.graph.stations.map(s=>s.id==='work'?{...s,execution_policy:{timeout_seconds:120,retry:{max_attempts:2}}}:s)}
    const definition=await defs().create({name:'Legacy options',stations_graph:graph,request_id:requestId()})
    expect((await defs().get(definition.id)).stations_graph).toEqual(graph)
    await expect(defs().createRun(definition.id,{...f.runInput,request_id:requestId()})).rejects.toMatchObject({statusCode:422})
    expect((await tasks().runs()).items).toHaveLength(0)
  })
  it('pins a supported execution policy to its template version and starts its deadline only on dispatch',async()=>{
    const f=await setup(true);await consent(f)
    const policy={timeout_seconds:60,retry:{max_attempts:2,delay_seconds:10}}
    const graph={...f.graph,stations:f.graph.stations.map(s=>s.id==='work'?{...s,execution_policy:policy}:s)}
    const definition=await defs().create({name:'Policy template',stations_graph:graph,request_id:requestId()})
    const made=await defs().createRun(definition.id,{...f.runInput,request_id:requestId()})
    expect((await flows().get(made.run_id)).nodes.find(n=>n.station_id==='work')).toMatchObject({deadline_at:null,execution_policy:policy})
    await defs().update(definition.id,{revision:1,name:'Changed policy',stations_graph:{...graph,stations:graph.stations.map(s=>s.id==='work'?{...s,execution_policy:{timeout_seconds:120}}:s)}})
    await flows().start(made.run_id,1);await tick(made.run_id)
    const work=(await flows().get(made.run_id)).nodes.find(n=>n.station_id==='work')!
    expect(work).toMatchObject({state:'running',execution_policy:policy});expect(work.deadline_at).not.toBeNull()
    expect((await jobs().get(work.job_id!)).max_attempts).toBe(1)
  })
  it('routes human submission and explicit review through the existing ledger and retains rejection rounds',async()=>{
    const f=await prepared();await flows().start(f.run_id,1);await tick(f.run_id)
    const work=await current(f.run_id,'work'),path='/hub/tasks/'+work.id
    expect((await tasks(bobScope).list()).items.map(t=>t.id)).toEqual([work.id])
    expect((await request(path+'/submit',{version:work.version,message:'report'})).status).toBe(404)
    const responses=await Promise.all([request(path+'/submit',{version:work.version,message:'First report'},'POST',bobToken),request(path+'/submit',{version:work.version,message:'First report'},'POST',bobToken)])
    expect(responses.map(r=>r.status).sort()).toEqual([200,200]);await tick(f.run_id)
    let review=await current(f.run_id,'review');expect(review).toMatchObject({status:'submitted',can_review:true})
    expect((await request('/hub/tasks/'+review.id+'/reject',{version:review.version,message:'Add evidence'})).status).toBe(200)
    await tick(f.run_id);const next=await current(f.run_id,'work')
    expect(next.round).toBe(2);expect((await tasks().get(work.id))).toMatchObject({current:false,can_submit:false})
    expect((await request(path+'/submit',{version:work.version,message:'stale'},'POST',bobToken)).status).toBe(409)
    expect((await request('/hub/tasks/'+next.id+'/submit',{version:next.version,message:'With evidence'},'POST',bobToken)).status).toBe(200)
    await tick(f.run_id);review=await current(f.run_id,'review')
    expect((await request('/hub/tasks/'+review.id+'/acknowledge',{version:review.version})).status).toBe(200)
    await tick(f.run_id);expect((await flows().get(f.run_id)).state).toBe('done')
    expect((await tasks().run(f.run_id)).tasks).toHaveLength(4)
    expect((await tasks().transitions(work.id)).items.length).toBeGreaterThan(0)
  })
  it('rejects agent-result forgery and review actions on a producer node',async()=>{
    const f=await prepared(true);await consent(f);await flows().start(f.run_id,1);await tick(f.run_id)
    const work=await current(f.run_id,'work')
    for(const action of ['submit','acknowledge','reject'])expect((await request('/hub/tasks/'+work.id+'/'+action,{version:work.version,message:'forged'})).status).toBe(409)
    expect((await tasks().get(work.id))).toMatchObject({assignee:f.agent.name,can_submit:false,can_review:false,node_state:'running'})
  })
  it('never treats an agent requester as a human assignee even while waiting for dispatch',async()=>{
    const f=await prepared(true);await consent(f);await flows().start(f.run_id,1)
    const work=await current(f.run_id,'work')
    await database.withScope(aliceScope,c=>c.query("UPDATE public.workflow_nodes SET state='ready' WHERE id=$1",[work.id]))
    expect((await database.withScope(aliceScope,c=>c.query('SELECT assignee_user_id FROM public.workflow_nodes WHERE id=$1',[work.id]))).rows[0].assignee_user_id).toBeNull()
    expect((await flows().get(f.run_id)).nodes.find(n=>n.id===work.id)!.can_complete).toBe(false)
    expect((await tasks().list()).items.some(t=>t.id===work.id)).toBe(false)
    expect((await request('/hub/rooms/'+f.room!.id+'/workflows/'+f.run_id+'/nodes/'+work.id,{version:work.version,action:'complete',message:'forged agent result'})).status).toBe(404)
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.workflow_nodes(id,organization_id,workspace_id,workflow_id,station_id,round,user_id,assignee_user_id,state)
      SELECT $2,organization_id,workspace_id,workflow_id,station_id,2,user_id,$3,'ready' FROM public.workflow_nodes WHERE id=$1`,[work.id,requestId(),alice.id]))).rejects.toMatchObject({code:'23514'})
  })
  it('hides actions after a participant is downgraded and hides all data after removal',async()=>{
    const f=await prepared();await flows().start(f.run_id,1);await tick(f.run_id)
    const work=await current(f.run_id,'work'),member=(await rooms().roomMembers(f.room!.id)).items.find(m=>m.subject_type==='user'&&m.user?.numeric_user_id===bob.id)!
    await rooms().changeMember(f.room!.workspace_id,bob.id,member.version,{role:'viewer'})
    expect((await tasks(bobScope).get(work.id)).can_submit).toBe(false)
    expect((await flows(bobScope).get(f.run_id)).nodes.every(n=>!n.can_complete)).toBe(true)
    expect((await request('/hub/tasks/'+work.id+'/submit',{version:work.version,message:'forged'},'POST',bobToken)).status).toBe(404)
    const currentMember=(await rooms().roomMembers(f.room!.id)).items.find(m=>m.subject_type==='user'&&m.user?.numeric_user_id===bob.id)!
    await rooms().changeMember(f.room!.workspace_id,bob.id,currentMember.version,{remove:true})
    expect((await request('/hub/tasks/'+work.id,undefined,'GET',bobToken)).status).toBe(404)
    expect((await tasks(bobScope).list({mine:false})).items).toEqual([])
    expect((await tasks(otherScope).list({mine:false})).items).toEqual([])
  })
  it('creates self-assigned work through the same workflow aggregate and prevents duplicate work',async()=>{
    const f=await setup(),body={workspace_id:f.room!.workspace_id,title:'Independent work',actor_user:bob.username,request_id:requestId()}
    const a=await request('/hub/tasks/self',body),b=await request('/hub/tasks/self',body)
    expect(a.status).toBe(201);expect(b.status).toBe(201);const one=await a.json(),two=await b.json()
    expect(one).toEqual(two);expect((await tasks().get(one.task_id))).toMatchObject({run_id:one.run_id,work_item_id:one.work_item_id})
    expect((await tasks().runs()).items).toHaveLength(1)
  })
  it('bounds lists and rejects missing versions, forged ownership and unsupported task payloads',async()=>{
    const f=await prepared(),path='/hub/pipeline/defs/'+f.definition.id
    for(const query of ['limit=101','offset=10001','mine=invalid','status=made-up','organization_id=forged'])expect((await request('/hub/tasks?'+query)).status).toBe(422)
    expect((await request('/hub/pipeline/defs?name=Report&limit=1')).status).toBe(200)
    expect((await request('/hub/pipeline/defs',{...f.input,user_id:bob.id})).status).toBe(422)
    expect((await request(path,{name:'No revision',stations_graph:f.graph},'PATCH')).status).toBe(422)
    expect((await request(path+'/runs',{...f.runInput,def_id:'other'})).status).toBe(422)
    expect((await request('/hub/pipeline/runs/'+f.run_id+'/start',{})).status).toBe(422)
    const work=await current(f.run_id,'work')
    expect((await request('/hub/tasks/'+work.id+'/submit',{version:1,message:'x',files:['ignored']})).status).toBe(422)
    const multipart=new FormData();multipart.set('message','not supported')
    expect((await fetch(origin+'/api/hub/tasks/'+work.id+'/submit',{method:'POST',headers:{Authorization:'Bearer '+bobToken},body:multipart})).status).toBe(422)
  })
  it('rolls back definition creation and head updates when their immutable records cannot be written',async()=>{
    const f=await setup()
    await owner.query(`REVOKE INSERT ON public.pipeline_definition_events FROM "${dataRole}"`)
    try{
      await expect(defs().create({...f.input,request_id:requestId()})).rejects.toMatchObject({code:'42501'})
      await expect(defs().update(f.definition.id,{revision:1,name:'Rollback',stations_graph:f.graph})).rejects.toMatchObject({code:'42501'})
    }finally{await owner.query(`GRANT INSERT ON public.pipeline_definition_events TO "${dataRole}"`)}
    expect((await defs().list()).items).toHaveLength(1);expect(await defs().get(f.definition.id)).toMatchObject({version:1,revision:1})
    expect((await database.withScope(aliceScope,c=>c.query('SELECT version FROM public.pipeline_definition_versions'))).rows).toEqual([{version:1}])
  })
  it('protects immutable snapshots, append-only history and composite organization identity constraints',async()=>{
    const f=await prepared()
    for(const table of ['pipeline_definition_versions','pipeline_definition_events']){
      await expect(database.withScope(aliceScope,c=>c.query('DELETE FROM public.'+table))).rejects.toMatchObject({code:'42501'})
    }
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.pipeline_definition_versions SET name='changed'"))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(bobScope,c=>c.query(`INSERT INTO public.pipeline_definition_versions(organization_id,user_id,definition_id,version,name,graph) VALUES($1,$2,$3,2,'forged',$4::jsonb)`,
      [bobScope.organizationId,bob.id,f.definition.id,JSON.stringify(f.graph)]))).rejects.toMatchObject({code:'23503'})
    expect((await defs().get(f.definition.id)).version).toBe(1)
  })
})

describe('PostgreSQL room work items',()=>{
  const works=(scope=aliceScope)=>new PostgresWorkItemStore(database,scope)
  const flows=(scope=aliceScope)=>new PostgresWorkflowStore(database,scope)
  async function setup(actor='human'){
    const f=await fixture(true,false);await jobs().cancel(f.job.id)
    if(actor==='agent'){
      const settings=new PostgresRoomExecutionSettingsStore(database,bobScope,models),current=await settings.get(f.room!.id,f.agent.id)
      await settings.update(f.room!.id,f.agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    }
    const input={title:'Deliver a report',description:'A complete report with evidence.',request_id:randomBytes(12).toString('hex'),
      ...(actor==='agent'?{actor_agent:f.agent.id}:{actor_user:bob.username})}
    return {...f,input,path:'/hub/rooms/'+f.room!.id+'/work-items'}
  }
  async function created(actor='human') {const f=await setup(actor),item=await works().create(f.room!.id,f.input);return {...f,...item}}
  async function tick(id:string){await database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET next_check_at=clock_timestamp() WHERE id=$1',[id]));await flows().reconcile()}
  const node=async(id:string,station:string)=>(await flows().get(id)).nodes.filter(n=>n.station_id===station).at(-1)!
  it('creates separate work and workflow identities atomically and deduplicates concurrent HTTP retries',async()=>{
    const f=await setup(),responses=await Promise.all(Array.from({length:4},()=>request(f.path,{create:f.input})))
    expect(responses.map(r=>r.status)).toEqual([201,201,201,201])
    const values=await Promise.all(responses.map(r=>r.json())),item=values[0]
    expect(new Set(values.map(v=>v.work_item_id)).size).toBe(1);expect(item.work_item_id).not.toBe(item.run_id)
    expect(await works().get(item.work_item_id)).toMatchObject({source:'self_created',room_id:f.room!.id,process_run_id:item.run_id,can_manage:true})
    expect((await flows().get(item.run_id)).work_item_id).toBe(item.work_item_id)
    expect((await request(f.path,{create:{...f.input,title:'Changed'}})).status).toBe(409)
    expect((await database.withScope(aliceScope,c=>c.query('SELECT id FROM public.work_items'))).rowCount).toBe(1)
    expect(()=>getDatabase()).toThrow()
  })
  it('loads room work summaries and only the selected workflow details',async()=>{
    const f=await created(),room=f.room!.id
    const second=await works().create(room,{...f.input,title:'Second report',request_id:randomBytes(12).toString('hex')})
    const summaries=await (await request(f.path+'?mine=false&limit=100')).json()
    expect(summaries.items.map((w:{id:string})=>w.id).sort()).toEqual([f.work_item_id,second.work_item_id].sort())
    for(const work of summaries.items){expect(work.graph).toBeUndefined();expect(work.nodes).toBeUndefined()}
    const details=await (await request('/hub/rooms/'+room+'/workflows?work_item_id='+f.work_item_id)).json()
    expect(details.items).toHaveLength(1)
    expect(details.items[0]).toMatchObject({work_item_id:f.work_item_id,graph:expect.any(Object),nodes:expect.any(Array)})
    const other=await rooms().createRoom({name:'Other workbench'})
    expect((await (await request('/hub/rooms/'+other.id+'/workflows?work_item_id='+f.work_item_id)).json()).items).toEqual([])
  })
  it('projects assigned human work, review, rejection rounds and final completion from the node ledger',async()=>{
    const f=await created();await tick(f.run_id)
    expect(await works(bobScope).get(f.work_item_id)).toMatchObject({state:'offered',requires_my_action:true,my_action:'work',active_assignee:bob.username})
    expect(await works().get(f.work_item_id)).toMatchObject({requires_my_action:false})
    let work=await node(f.run_id,'work');await flows(bobScope).complete(f.run_id,work.id,{version:work.version,action:'complete',message:'First report'})
    await tick(f.run_id);let review=await node(f.run_id,'review')
    expect(await works().get(f.work_item_id)).toMatchObject({state:'review',requires_my_action:true,my_action:'review',reviewers:[alice.username]})
    await flows().complete(f.run_id,review.id,{version:review.version,action:'reject',message:'Add evidence'});await tick(f.run_id)
    work=await node(f.run_id,'work');expect(work.round).toBe(2)
    await flows(bobScope).complete(f.run_id,work.id,{version:work.version,action:'complete',message:'Report with evidence'});await tick(f.run_id)
    review=await node(f.run_id,'review');await flows().complete(f.run_id,review.id,{version:review.version,action:'complete',message:'Accepted'});await tick(f.run_id)
    expect(await works().get(f.work_item_id)).toMatchObject({state:'completed',requires_my_action:false,active_assignee:null})
    expect((await flows().get(f.run_id)).nodes).toHaveLength(6)
  })
  it('dispatches agent work through the existing queue and waits for published results and human review',async()=>{
    const f=await created('agent');await Promise.all([tick(f.run_id),tick(f.run_id)])
    const item=await works().get(f.work_item_id)
    expect(item).toMatchObject({state:'active',active_assignee_type:'agent',active_assignee:f.agent.name})
    expect(item.active_assignee).not.toBe(f.agent.id)
    const claim=(await jobs().claim('work-item',60000,'room-cloud'))!;expect(claim).not.toBeNull();await jobs().start(claim.lease)
    await jobs().publish(claim.lease,{state:'completed',messages:[{role:'assistant',content:'Report ready'}],roomText:'Report ready'})
    await tick(f.run_id);expect(await works().get(f.work_item_id)).toMatchObject({state:'review',my_action:'review'})
    expect((await flows().history(f.run_id)).items.filter(e=>e.kind==='node_dispatched')).toHaveLength(1)
  })
  it('requires current owner consent and rejects nonmember or conflicting assignees without orphan work',async()=>{
    const f=await setup()
    for(const input of [{...f.input,actor_user:undefined,actor_agent:f.agent.id},{...f.input,actor_user:'absent'},
      {...f.input,actor_agent:f.agent.id},{...f.input,actor_user:undefined,actor_agent:'absent'}]){
      const response=await request(f.path,{create:input});expect([409,422]).toContain(response.status)
    }
    expect((await works().list({mine:false})).items).toHaveLength(0)
  })
  it('isolates organizations and allows room readers to inspect but not control another creator work',async()=>{
    const f=await created()
    expect((await works(bobScope).list()).items.map(w=>w.id)).toEqual([f.work_item_id])
    await expect(works(otherScope).get(f.work_item_id)).rejects.toMatchObject({statusCode:404})
    expect((await works(otherScope).list({mine:false})).items).toHaveLength(0)
    expect((await database.withScope(otherScope,c=>c.query('SELECT id FROM public.work_items'))).rows).toEqual([])
    expect((await request('/hub/work-items/'+f.work_item_id+'/cancel',{version:1},'POST',bobToken)).status).toBe(404)
    await works().cancel(f.work_item_id,1)
    expect((await request('/hub/work-items/'+f.work_item_id+'/archive',{version:1},'POST',bobToken)).status).toBe(404)
  })
  it('removes read access immediately after room membership revocation',async()=>{
    const f=await created(),members=await rooms().roomMembers(f.room!.id)
    const bobMember=members.items.find(m=>m.subject_type==='user'&&m.user?.numeric_user_id===bob.id)!
    await rooms().changeMember(f.room!.workspace_id,bob.id,bobMember.version,{remove:true})
    await expect(works(bobScope).get(f.work_item_id)).rejects.toMatchObject({statusCode:404})
    expect((await works(bobScope).list({mine:false})).items).toHaveLength(0)
  })
  it('shows a downgraded human assignee read-only without suggesting an unavailable action',async()=>{
    const f=await created();await tick(f.run_id)
    const members=await rooms().roomMembers(f.room!.id),member=members.items.find(m=>m.subject_type==='user'&&m.user?.numeric_user_id===bob.id)!
    await rooms().changeMember(f.room!.workspace_id,bob.id,member.version,{role:'viewer'})
    const item=await works(bobScope).get(f.work_item_id)
    expect(item).toMatchObject({requires_my_action:false,my_action:null,can_manage:false})
    expect(item.current_tasks.every(n=>!n.can_complete)).toBe(true)
    const work=await node(f.run_id,'work')
    await expect(flows(bobScope).complete(f.run_id,work.id,{version:work.version,action:'complete',message:'forged'})).rejects.toMatchObject({statusCode:404})
  })
  it('archives only finished work with CAS and restores its unchanged history without restarting jobs',async()=>{
    const f=await created()
    await expect(works().archive(f.work_item_id,'archive',1)).rejects.toMatchObject({statusCode:409})
    await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.work_items SET archived_at=clock_timestamp() WHERE id=$1',[f.work_item_id]))).rejects.toMatchObject({code:'23514'})
    await works().cancel(f.work_item_id,1)
    const responses=await Promise.all(Array.from({length:2},()=>request('/hub/work-items/'+f.work_item_id+'/archive',{version:1})))
    expect(responses.map(r=>r.status).sort()).toEqual([200,409])
    expect((await flows().list(f.room!.id)).items).toHaveLength(0)
    expect((await works().list()).items).toHaveLength(0)
    expect((await works().list({includeArchived:true})).items).toHaveLength(1)
    const archived=await works().get(f.work_item_id);expect(archived.archived_at).not.toBeNull()
    expect((await flows().list(f.room!.id,true)).items[0].work_item_version).toBe(2)
    await expect(works().archive(f.work_item_id,'restore',1)).rejects.toMatchObject({statusCode:409})
    await works().archive(f.work_item_id,'restore',2);await tick(f.run_id)
    expect(await works().get(f.work_item_id)).toMatchObject({state:'cancelled',archived_at:null,version:3})
    expect((await flows().history(f.run_id)).items.map(e=>e.kind)).toEqual(['work_restore','work_archive','cancel','started'])
  })
  it('binds workflow archive URLs to the actual room and requires versioned requests',async()=>{
    const f=await created();await works().cancel(f.work_item_id,1)
    const other=await rooms().createRoom({name:'Other work room'})
    expect((await request('/hub/rooms/'+other.id+'/workflows/'+f.run_id+'/archive',{version:1})).status).toBe(404)
    expect((await request('/hub/work-items/'+f.work_item_id+'/archive',{})).status).toBe(422)
    expect((await request('/hub/rooms/'+f.room!.id+'/workflows/'+f.run_id+'/archive',{version:1})).status).toBe(200)
    const list=await (await request('/hub/rooms/'+f.room!.id+'/workflows?include_archived=true')).json()
    expect(list.items[0]).toMatchObject({work_item_id:f.work_item_id,work_item_version:2})
  })
  it('paginates by a stable microsecond cursor without losing equal-timestamp work',async()=>{
    const f=await created()
    await database.withScope(aliceScope,async c=>{
      for(let i=0;i<4;i++)await c.query(`INSERT INTO public.workflow_runs(id,organization_id,workspace_id,room_id,user_id,membership_version,request_id,payload_hash,title,description,graph,authorizations)
        SELECT $2,organization_id,workspace_id,room_id,user_id,membership_version,$2,payload_hash,title,description,graph,authorizations FROM public.workflow_runs WHERE id=$1`,[f.run_id,'pagination-'+i])
    })
    const all=await works().list({mine:false,limit:100}),seen:string[]=[];let before:string|undefined
    do{const page=await works().list({mine:false,limit:1,before});seen.push(...page.items.map(w=>w.id));before=page.next_cursor??undefined}while(before)
    expect(seen).toEqual(all.items.map(w=>w.id));expect(new Set(seen).size).toBe(5)
  })
  it('filters mine by creator or human assignment while the room list can show all visible work',async()=>{
    const f=await setup();await works().create(f.room!.id,{...f.input,actor_user:alice.username})
    expect((await works(bobScope).list()).items).toHaveLength(0)
    expect((await works(bobScope).list({mine:false})).items).toHaveLength(1)
    expect((await (await request(f.path+'?mine=false',undefined,'GET',bobToken)).json()).items).toHaveLength(1)
    expect((await works().list({workspaceId:'missing'})).items).toHaveLength(0)
  })
  it('rolls back workflow creation when the aggregate cannot be written',async()=>{
    const f=await setup();await owner.query(`REVOKE INSERT ON public.work_items FROM "${dataRole}"`)
    try{await expect(works().create(f.room!.id,f.input)).rejects.toMatchObject({code:'42501'})}
    finally{await owner.query(`GRANT INSERT ON public.work_items TO "${dataRole}"`)}
    expect((await flows().list(f.room!.id)).items).toHaveLength(0)
    expect((await works().list()).items).toHaveLength(0)
    expect((await database.withScope(aliceScope,c=>c.query('SELECT id FROM public.workflow_events'))).rows).toEqual([])
  })
  it('makes work identities immutable and enforces one-to-one ownership at the database boundary',async()=>{
    const f=await created()
    await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.work_items SET workflow_id=$2 WHERE id=$1',[f.work_item_id,'forged']))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query('DELETE FROM public.work_items WHERE id=$1',[f.work_item_id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET work_item_id=$2 WHERE id=$1',[f.run_id,'forged']))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.work_items(id,organization_id,workspace_id,user_id,workflow_id)
      VALUES('forged',$1,$2,$3,'absent')`,[aliceScope.organizationId,f.room!.workspace_id,alice.id]))).rejects.toMatchObject({code:'23503'})
    expect((await database.withScope(bobScope,c=>c.query('UPDATE public.work_items SET archived_at=clock_timestamp() WHERE id=$1',[f.work_item_id]))).rowCount).toBe(0)
  })
  it('rejects forged bodies, invalid cursors and unbounded queries before making changes',async()=>{
    const f=await setup()
    for(const create of [{...f.input,user_id:bob.id},{...f.input,request_id:undefined},{...f.input,title:'bad\0title'},
      {...f.input,description:'a'.repeat(8001)}])expect((await request(f.path,{create})).status).toBe(422)
    for(const q of ['limit=0','limit=101','limit=no','before=broken','mine=no','user_id=2'])expect((await request('/hub/work-items?'+q)).status).toBe(422)
    const response=await request('/hub/work-items');expect(response.headers.get('cache-control')).toBe('no-store')
    expect((await response.json()).items).toHaveLength(0)
  })
})

describe('PostgreSQL work change sets',()=>{
  const repo=(scope=aliceScope)=>new PostgresWorkChangeSetStore(database,scope)
  const notices=(scope=aliceScope)=>new PostgresNotificationStore(database,scope)
  const changeNotices=async(scope=aliceScope)=>(await notices(scope).inbox()).items.filter(n=>n.source_type==='change_set')
  async function setup(existingRoom?:Awaited<ReturnType<ReturnType<typeof rooms>['createRoom']>>){
    const room=existingRoom??await rooms().createRoom({name:'Reviewed files',userIds:[bob.id]}),flows=new PostgresWorkflowStore(database,aliceScope)
    const graph={stations:[{id:'start',name:'Start',type:'start'},{id:'work',name:'Work',type:'human_task',actor_user:alice.username,hint:'Prepare two files.'},{id:'end',name:'End',type:'end'}],edges:[{from:'start',to:'work'},{from:'work',to:'end'}]}
    const run=await flows.create(room.id,{title:'Publish files',graph,request_id:randomUUID()});await flows.reconcile()
    const node=(await flows.get(run.run_id)).nodes.find(n=>n.station_id==='work')!
    const form=new FormData();form.set('payload',JSON.stringify({version:node.version,message:'Files',upload_names:['a.txt','b.txt']}))
    form.append('files',new File(['Alpha'],'a.txt'));form.append('files',new File(['Beta'],'b.txt'))
    const sent=await fetch(origin+'/api/hub/tasks/'+node.id+'/submit',{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:form})
    expect(sent.status).toBe(200)
    const files=(await flows.get(run.run_id)).nodes.find(n=>n.id===node.id)!.files
    const context=await new PostgresWorkspaceFileAccess(database,aliceScope).inspect(room.workspace_id,true)
    return {room,run,files,context,path:'/hub/work-items/'+run.work_item_id+'/change-sets',
      body:{request_id:randomUUID(),summary:'Publish reviewed results',files:files.map(f=>({delivery_file_id:f.id,target_path:f.name}))}}
  }
  type Source=Awaited<ReturnType<typeof setup>>
  const collect=async(f:Source,body=f.body)=>{const response=await request(f.path+'/collect',body);expect(response.status).toBe(201);return response.json()}
  const review=(s:any,token=aliceToken)=>request('/hub/change-sets/'+s.id+'/review',{decision:'approve',version:s.version},'POST',token)
  const rollback=(s:any)=>request('/hub/change-sets/'+s.id+'/rollback',{version:s.version,reason:'Restore original files'})
  const read=(f:Source,path:string)=>workspaceFiles.changeSetRead(f.context,path)?.toString()??null
  it('notifies eligible reviewers once, keeps reading separate from approval and closes pending notices on rejection',async()=>{
    const f=await setup(),s=await collect(f)
    const retry=await request(f.path+'/collect',f.body);expect(retry.status).toBe(200);expect((await retry.json()).id).toBe(s.id)
    expect(await changeNotices()).toHaveLength(1);expect(await changeNotices(bobScope)).toHaveLength(1)
    expect(await changeNotices(otherScope)).toEqual([])
    const pending=(await changeNotices(bobScope))[0]
    expect(pending).toMatchObject({kind:'change_set_pending',source_id:s.id,read_at:null,metadata:{room_id:f.room.id,work_item_id:f.run.work_item_id,view:'results'}})
    await notices(bobScope).readNotice(pending.id)
    expect((await repo().get(s.id)).status).toBe('pending_review')
    expect((await changeNotices())[0].read_at).toBeNull()
    expect((await owner.query('SELECT 1 FROM public.team_room_read_cursors')).rowCount).toBe(0)
    const rejected=await repo(bobScope).reject(s.id,s.version,'Needs evidence');await repo(bobScope).reject(s.id,s.version,'Needs evidence')
    expect(rejected.status).toBe('rejected')
    const all=await changeNotices();expect(all).toHaveLength(2)
    expect(all[0]).toMatchObject({kind:'change_set_rejected',read_at:null,body:'Publish reviewed results：Needs evidence'})
    expect(all[1].read_at).not.toBeNull();expect(await changeNotices(bobScope)).toHaveLength(1)
    await notices().clearNotices('read');expect(await changeNotices()).toHaveLength(1)
  })
  it('publishes completion only after durable merge, recovers notification failure and reports rollback once',async()=>{
    const f=await setup(),s=await collect(f)
    await owner.query(`CREATE FUNCTION public.fail_change_notice_fixture() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
      IF NEW.change_set_kind='change_set_merged' THEN RAISE EXCEPTION 'change notice fixture'; END IF; RETURN NEW; END $f$;
      CREATE TRIGGER fail_change_notice_fixture BEFORE INSERT ON public.notification_inbox FOR EACH ROW EXECUTE FUNCTION public.fail_change_notice_fixture()`)
    try{expect((await review(s,bobToken)).status).toBe(500)}
    finally{await owner.query('DROP TRIGGER fail_change_notice_fixture ON public.notification_inbox;DROP FUNCTION public.fail_change_notice_fixture()')}
    expect((await repo().get(s.id)).status).toBe('applying')
    expect((await changeNotices()).map(n=>n.kind)).toEqual(['change_set_pending'])
    expect((await changeNotices())[0].read_at).not.toBeNull()
    const result=await review(s,bobToken);expect(result.status).toBe(200);const merged=await result.json()
    await review(s,bobToken)
    expect((await changeNotices()).map(n=>n.kind)).toEqual(['change_set_merged','change_set_pending'])
    expect((await rollback(merged)).status).toBe(200);expect((await rollback(merged)).status).toBe(200)
    const back=(await changeNotices(bobScope))[0]
    expect(back).toMatchObject({kind:'change_set_rolled_back',read_at:null,body:'Publish reviewed results：Restore original files'})
    // Old notifications describe the event at the time, not the mutable current state.
    expect((await changeNotices())[0]).toMatchObject({kind:'change_set_merged',body:'Publish reviewed results'})
  })
  it('rolls back collection if pending notification insertion fails and retries without duplicate manifests',async()=>{
    const f=await setup()
    await owner.query(`CREATE FUNCTION public.fail_pending_change_notice_fixture() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
      IF NEW.change_set_kind='change_set_pending' THEN RAISE EXCEPTION 'pending change notice fixture'; END IF; RETURN NEW; END $f$;
      CREATE TRIGGER fail_pending_change_notice_fixture BEFORE INSERT ON public.notification_inbox FOR EACH ROW EXECUTE FUNCTION public.fail_pending_change_notice_fixture()`)
    try{expect((await request(f.path+'/collect',f.body)).status).toBe(500)}
    finally{await owner.query('DROP TRIGGER fail_pending_change_notice_fixture ON public.notification_inbox;DROP FUNCTION public.fail_pending_change_notice_fixture()')}
    expect((await repo().list(f.run.work_item_id)).items).toEqual([])
    expect(await changeNotices()).toEqual([]);expect(await changeNotices(bobScope)).toEqual([])
    expect((await owner.query("SELECT 1 FROM public.hub_event_outbox WHERE kind='change_set.changed'")).rowCount).toBe(0)
    await collect(f);expect(await changeNotices(bobScope)).toHaveLength(1)
    expect((await repo().list(f.run.work_item_id)).items).toHaveLength(1)
  })
  it('excludes read-only reviewers and removed recipients without exposing other peoples refresh events',async()=>{
    const f=await setup();await rooms().changeMember(f.room.workspace_id,bob.id,1,{role:'viewer'})
    await collect(f);expect(await changeNotices(bobScope)).toEqual([])
    await rooms().changeMember(f.room.workspace_id,bob.id,2,{role:'member'})
    const head=(await new PostgresHubEventStore(database,bobScope).page()).cursor
    const s=await collect(f,{...f.body,summary:'',request_id:randomUUID()})
    expect(await changeNotices(bobScope)).toHaveLength(1)
    expect((await new PostgresHubEventStore(database,bobScope).page(head)).items.filter(i=>i.event.type==='notification.changed')).toHaveLength(1)
    const pending=(await changeNotices(bobScope))[0]
    expect(pending.body).toBe('成果文件变更')
    await notices(bobScope).readNotice(pending.id)
    expect((await changeNotices()).find(n=>n.source_id===s.id)!.read_at).toBeNull()
    await rooms().changeMember(f.room.workspace_id,bob.id,3,{remove:true})
    expect(await changeNotices(bobScope)).toEqual([])
    await expect(notices(bobScope).readNotice(pending.id)).rejects.toMatchObject({statusCode:404})
    expect((await new PostgresHubEventStore(database,bobScope).page(head)).items.filter(i=>i.event.type==='notification.changed')).toEqual([])
  })
  it('snapshots add/update/delete, reviews as a current writer, downloads both versions and rolls back idempotently',async()=>{
    const f=await setup();workspaceFiles.upload(f.context,'a.txt',Buffer.from('Original'));workspaceFiles.upload(f.context,'old.txt',Buffer.from('Remove me'))
    const body={...f.body,files:[...f.body.files,{delivery_file_id:null as any,target_path:'old.txt'}]},head=await new PostgresHubEventStore(database,aliceScope).page()
    const s=await collect(f,body);expect(s.files.map((f:any)=>f.change)).toEqual(['update','add','delete'])
    expect(JSON.stringify(s)).not.toMatch(/work-changeset\/|work-delivery\/|blob_ref|base_ref/)
    const download=(variant:string)=>request('/hub/change-sets/'+s.id+'/files/'+s.files[0].id+'?variant='+variant)
    expect(await(await download('base')).text()).toBe('Original');expect(await(await download('proposed')).text()).toBe('Alpha')
    const done=await review(s,bobToken);expect(done.status).toBe(200);const merged=await done.json();expect(merged.status).toBe('merged');expect(merged.reviewed_by).toBe(bob.username)
    expect([read(f,'a.txt'),read(f,'b.txt'),read(f,'old.txt')]).toEqual(['Alpha','Beta',null])
    const replayReads=vi.spyOn(appBlobs,'get').mockRejectedValue(new Error('Replay must not fetch blobs'))
    fileReleaseIdle=async()=>{throw new Error('Replay must not evict idle environments')}
    try{expect((await review(s)).status).toBe(200);expect(replayReads).not.toHaveBeenCalled()}
    finally{replayReads.mockRestore();fileReleaseIdle=undefined}
    expect((await rollback(merged)).status).toBe(200);expect([read(f,'a.txt'),read(f,'b.txt'),read(f,'old.txt')]).toEqual(['Original',null,'Remove me'])
    expect((await rollback(merged)).status).toBe(200)
    const events=(await new PostgresHubEventStore(database,aliceScope).page(head.cursor)).items.filter(e=>e.event.type==='change_set.changed')
    expect(events).toHaveLength(5);expect(JSON.stringify(events)).not.toContain('a.txt')
    const fileEvents=(await new PostgresHubEventStore(database,aliceScope).page(head.cursor)).items.filter(e=>e.event.type==='workspace.files.changed')
    expect(fileEvents).toHaveLength(2)
  })
  it('deduplicates concurrent collection and rejects a changed retry without rereading the baseline',async()=>{
    const f=await setup(),responses=await Promise.all(Array.from({length:3},()=>request(f.path+'/collect',f.body)))
    expect(responses.every(r=>r.status===200||r.status===201)).toBe(true)
    const values=await Promise.all(responses.map(r=>r.json()));expect(new Set(values.map(v=>v.id)).size).toBe(1)
    workspaceFiles.upload(f.context,'a.txt',Buffer.from('Now changed'))
    expect((await(await request(f.path+'/collect',f.body)).json()).id).toBe(values[0].id)
    expect((await request(f.path+'/collect',{...f.body,summary:'Changed'})).status).toBe(409)
    expect((await repo().list(f.run.work_item_id)).items).toHaveLength(1)
  })
  it('checks every baseline before writing, preserving other users’ changes and allowing a fresh collection',async()=>{
    const f=await setup(),s=await collect(f)
    workspaceFiles.upload(f.context,'b.txt',Buffer.from('Other editor'))
    expect((await review(s)).status).toBe(409);expect(read(f,'a.txt')).toBeNull();expect(read(f,'b.txt')).toBe('Other editor');expect((await repo().get(s.id)).status).toBe('pending_review')
    const next=await collect(f,{...f.body,request_id:randomUUID()});expect((await review(next)).status).toBe(200)
  })
  it('refuses rollback when later edits or later additions differ from the applied result',async()=>{
    const f=await setup(),s=await collect(f),merged=await(await review(s)).json()
    workspaceFiles.update(f.context,'b.txt','Later edit','Beta')
    expect((await rollback(merged)).status).toBe(409);expect(read(f,'a.txt')).toBe('Alpha');expect(read(f,'b.txt')).toBe('Later edit')
    expect((await repo().get(s.id)).status).toBe('merged')
  })
  it.each(['merge','rollback'])('resumes a partially written %s after app recreation and fences ordinary IO meanwhile',async action=>{
    const f=await setup();workspaceFiles.upload(f.context,'a.txt',Buffer.from('Before'));workspaceFiles.upload(f.context,'b.txt',Buffer.from('Before B'))
    const s=await collect(f),target=action==='merge'?s:await(await review(s)).json()
    const original=workspaceFiles.changeSetWrite.bind(workspaceFiles);let writes=0
    const spy=vi.spyOn(workspaceFiles,'changeSetWrite').mockImplementation((...args)=>{if(++writes===2)throw new Error('synthetic disk failure');return original(...args)})
    try{expect((await(action==='merge'?review(target):rollback(target))).status).toBe(500)}finally{spy.mockRestore()}
    expect((await repo().get(s.id)).status).toBe(action==='merge'?'applying':'rolling_back')
    const access=new PostgresWorkspaceFileAccess(database,bobScope)
    await expect(access.use(f.room.workspace_id,'read',c=>workspaceFiles.read(c,'a.txt'))).rejects.toMatchObject({statusCode:409})
    await expect(access.use(f.room.workspace_id,'write',c=>workspaceFiles.create(c,'blocked.txt','no'))).rejects.toMatchObject({statusCode:409})
    expect((await database.withScope(bobScope,c=>c.query("SELECT public.synbeat_workspace_fence_busy($1,'read') AS busy",['workspace:'+f.room.workspace_id]))).rows[0].busy).toBe(true)
    app=createApp()
    expect((await(action==='merge'?review(target,bobToken):rollback(target))).status).toBe(200)
    expect([read(f,'a.txt'),read(f,'b.txt')]).toEqual(action==='merge'?['Alpha','Beta']:['Before','Before B'])
    expect(await access.use(f.room.workspace_id,'read',c=>workspaceFiles.read(c,'a.txt').toString())).toBe(action==='merge'?'Alpha':'Before')
  })
  it('recovers when file writes succeed but the terminal SQL transaction fails',async()=>{
    const f=await setup(),s=await collect(f)
    await owner.query(`CREATE FUNCTION public.fail_change_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='merged' THEN RAISE EXCEPTION 'fixture';END IF;RETURN NEW;END $$;
      CREATE TRIGGER fail_change_commit AFTER UPDATE ON public.work_change_sets FOR EACH ROW EXECUTE FUNCTION public.fail_change_commit()`)
    try{expect((await review(s)).status).toBe(500)}finally{await owner.query('DROP TRIGGER fail_change_commit ON public.work_change_sets; DROP FUNCTION public.fail_change_commit()')}
    expect((await repo().get(s.id)).status).toBe('applying');expect(read(f,'a.txt')).toBe('Alpha')
    expect((await review(s)).status).toBe(200);expect((await repo().get(s.id)).status).toBe('merged')
  })
  it('coordinates existing sandbox mounts and blocks reactivation of released environment fences',async()=>{
    const running=await fixture(true,true,{readOnly:true,teamProjection:true}),f=await setup(running.room!),s=await collect(f),env=await reserve(running)
    expect((await review(s)).status).toBe(409)
    // Simulate idle read-fence release; reactivation uses the same UPDATE as reuse.
    await owner.query('UPDATE public.execution_workspace_fences SET released_at=clock_timestamp() WHERE environment_id=$1',[env.id])
    const spy=vi.spyOn(workspaceFiles,'changeSetWrite').mockImplementation(()=>{throw new Error('disk fixture')})
    try{expect((await review(s)).status).toBe(500)}finally{spy.mockRestore()}
    await expect(owner.query('UPDATE public.execution_workspace_fences SET released_at=NULL WHERE environment_id=$1',[env.id])).rejects.toMatchObject({code:'P0001'})
    expect((await repo().get(s.id)).status).toBe('applying')
    expect((await review(s)).status).toBe(200)
    await owner.query('UPDATE public.execution_workspace_fences SET released_at=NULL WHERE environment_id=$1',[env.id])
    await environment(running).transition(env,'destroyed')
  })
  it('checks current permission on review and downloads, including removal during blob IO',async()=>{
    const f=await setup(),s=await collect(f)
    await rooms().changeMember(f.room.workspace_id,bob.id,1,{role:'viewer'})
    expect((await review(s,bobToken)).status).toBe(409);expect((await repo(bobScope).list(f.run.work_item_id)).can_review).toBe(false)
    afterDeliveryGet=async()=>{await rooms().changeMember(f.room.workspace_id,bob.id,2,{remove:true})}
    expect((await request('/hub/change-sets/'+s.id+'/files/'+s.files[0].id,undefined,'GET',bobToken)).status).toBe(404)
    await expect(repo(bobScope).get(s.id)).rejects.toMatchObject({statusCode:404})
    expect((await database.withScope(otherScope,c=>c.query('SELECT id FROM public.work_change_sets'))).rows).toEqual([])
  })
  it('rejects collection after membership changes during blob storage even if write permission returns',async()=>{
    const f=await setup();workspaceFiles.upload(f.context,'a.txt',Buffer.from('Before'))
    afterDeliveryPut=async()=>{await rooms().changeMember(f.room.workspace_id,bob.id,1,{role:'viewer'});await rooms().changeMember(f.room.workspace_id,bob.id,2,{role:'member'})}
    expect((await request(f.path+'/collect',f.body,'POST',bobToken)).status).toBe(409)
    expect((await repo().list(f.run.work_item_id)).items).toEqual([])
  })
  it('fails before recording intent on a missing or corrupt immutable blob',async()=>{
    const f=await setup(),s=await collect(f),receipt=(await repo().files(s.id)).files[0].proposed!
    deliveryBlobs.set(receipt.ref,Buffer.from('corrupt'))
    expect((await review(s)).status).toBe(503);expect((await repo().get(s.id)).status).toBe('pending_review');expect(read(f,'a.txt')).toBeNull()
  })
  it('rejects forged sources, reserved/traversing paths, collisions and empty changes',async()=>{
    const f=await setup(),other=await setup()
    for(const path of ['../outside','/absolute','a/../x','a\\b','.git/config','a/.synbeat/key','trailing.'])
      expect((await request(f.path+'/collect',{...f.body,files:[{delivery_file_id:f.files[0].id,target_path:path}]})).status).toBe(422)
    expect((await request(f.path+'/collect',{...f.body,files:[{delivery_file_id:other.files[0].id,target_path:'x'}]})).status).toBe(404)
    expect((await request(f.path+'/collect',{...f.body,files:[{delivery_file_id:f.files[0].id,target_path:'X'},{delivery_file_id:f.files[1].id,target_path:'x/y'}]})).status).toBe(422)
    workspaceFiles.upload(f.context,'a.txt',Buffer.from('Alpha'));workspaceFiles.upload(f.context,'b.txt',Buffer.from('Beta'))
    expect((await request(f.path+'/collect',f.body)).status).toBe(409)
  })
  it('keeps sealed files and ownership immutable under direct runtime SQL and requires a rejection reason',async()=>{
    const f=await setup(),s=await collect(f)
    await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.work_change_sets SET user_id=$2 WHERE id=$1',[s.id,bob.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.work_change_set_files SET target_path='forged' WHERE change_set_id=$1",[s.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query('DELETE FROM public.work_change_sets WHERE id=$1',[s.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.work_change_set_files(id,organization_id,workspace_id,workflow_id,change_set_id,ordinal,target_path,delivery_file_id)
      SELECT $2,organization_id,workspace_id,workflow_id,change_set_id,99,'late.txt',delivery_file_id FROM public.work_change_set_files WHERE change_set_id=$1 LIMIT 1`,[s.id,randomUUID()]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.work_change_sets SET status='merged' WHERE id=$1",[s.id]))).rejects.toMatchObject({code:'23514'})
    const path='/hub/change-sets/'+s.id+'/review'
    expect((await request(path,{decision:'reject',version:s.version})).status).toBe(422)
    expect((await request(path,{decision:'reject',version:s.version,reason:'Needs revision'})).status).toBe(200)
    expect((await review(s)).status).toBe(409);expect(read(f,'a.txt')).toBeNull()
  })
  it('paginates equal microsecond timestamps without dropping manifests',async()=>{
    const f=await setup()
    await database.withScope(aliceScope,async c=>{
      for(let index=0;index<23;index++){
        const id=randomUUID()
        await c.query(`INSERT INTO public.work_change_sets(id,organization_id,workspace_id,workflow_id,user_id,request_id,payload_hash,summary)
          VALUES($1,$2,$3,$4,$5,$1,$6,'Paging')`,[id,aliceScope.organizationId,f.room.workspace_id,f.run.run_id,alice.id,'a'.repeat(64)])
        await c.query(`INSERT INTO public.work_change_set_files(id,organization_id,workspace_id,workflow_id,change_set_id,ordinal,target_path,delivery_file_id)
          VALUES($1,$2,$3,$4,$5,0,'a.txt',$6)`,[randomUUID(),aliceScope.organizationId,f.room.workspace_id,f.run.run_id,id,f.files[0].id])
        await c.query("UPDATE public.work_change_sets SET status='pending_review' WHERE id=$1",[id])
      }
    })
    const page=await repo().list(f.run.work_item_id);expect(page.items).toHaveLength(20);expect(page.next_before).toBeTruthy()
    const next=await repo().list(f.run.work_item_id,page.next_before!);expect(next.items).toHaveLength(3);expect(next.next_before).toBeNull()
    expect(new Set([...page.items,...next.items].map(s=>s.id)).size).toBe(23)
  })
  it('denies archived workspaces and keeps a pending operation blocked after external tampering',async()=>{
    const f=await setup(),s=await collect(f),original=workspaceFiles.changeSetWrite.bind(workspaceFiles);let count=0
    const spy=vi.spyOn(workspaceFiles,'changeSetWrite').mockImplementation((...args)=>{if(++count===2)throw new Error('disk fixture');return original(...args)})
    try{expect((await review(s)).status).toBe(500)}finally{spy.mockRestore()}
    workspaceFiles.update(f.context,'a.txt','External tamper','Alpha')
    expect((await review(s)).status).toBe(409);expect((await repo().get(s.id)).status).toBe('applying');expect(read(f,'b.txt')).toBeNull()
    workspaceFiles.update(f.context,'a.txt','Alpha','External tamper');expect((await review(s)).status).toBe(200)
    const current=await rooms().getWorkspace(f.room.workspace_id)
    await rooms().updateWorkspace(f.room.workspace_id,current.version,{status:'archived'})
    expect((await rollback(await repo().get(s.id))).status).toBe(409)
    expect((await request(f.path+'/collect',{...f.body,request_id:randomUUID()})).status).toBe(409)
  })
})

describe('PostgreSQL runtime file durable events',()=>{
  const feed=(scope=aliceScope)=>new PostgresHubEventStore(database,scope)
  const files=async(cursor:string,scope=aliceScope)=>(await feed(scope).page(cursor)).items.filter(i=>i.event.type==='workspace.files.changed')
  it.each([false,true])('notifies only writable canonical mounts after release (readOnly=%s)',async readOnly=>{
    const f=await fixture(false,true,{readOnly}),receipt=await reserve(f),head=await feed().page()
    expect(await files(head.cursor)).toEqual([])
    await environment(f).transition(receipt,'destroyed')
    await environment(f).transition(receipt,'destroyed')
    const emitted=await files(head.cursor)
    expect(emitted).toHaveLength(readOnly?0:1)
    if(!readOnly)expect(emitted[0].event).toEqual({type:'workspace.files.changed',organization_id:aliceScope.organizationId,workspace_id:f.context.workspaceId})
    expect(await files('0',bobScope)).toEqual([])
    expect(await files('0',otherScope)).toEqual([])
  })
  it('does not notify the team directory when only an isolated working copy was writable',async()=>{
    const f=await fixture(true,true,{teamProjection:true}),receipt=await reserve(f),head=await feed().page()
    await environment(f).transition(receipt,'destroyed')
    expect(await files(head.cursor)).toEqual([])
  })
  it('rolls back the release and notification together and filters removed shared members',async()=>{
    const f=await fixture(true),receipt=await reserve(f),head=await feed().page(),client=await owner.connect()
    try {
      await client.query('BEGIN')
      await client.query('UPDATE public.execution_workspace_fences SET released_at=clock_timestamp() WHERE environment_id=$1',[receipt.id])
      await client.query('ROLLBACK')
    } finally {client.release()}
    expect(await files(head.cursor)).toEqual([])
    await environment(f).transition(receipt,'destroyed')
    expect(await files(head.cursor,bobScope)).toHaveLength(1)
    await rooms().changeMember(f.context.workspaceId,bob.id,1,{remove:true})
    expect(await files(head.cursor,bobScope)).toEqual([])
  })
})

describe('PostgreSQL file durable events',()=>{
  const events=(scope=aliceScope)=>new PostgresHubEventStore(database,scope)
  it('publishes successful uploads only to the private owner and does not emit for reads or failed writes',async()=>{
    const f=await fileFixture(),head=await events().page(),form=new FormData()
    form.append('file',new File(['private file bytes'],'private.txt'))
    expect((await app.request('/api'+f.filePath,{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:form})).status).toBe(201)
    expect((await request(f.filePath+'/read?path=private.txt')).status).toBe(200)
    expect((await request(f.filePath+'/new',{path:'private.txt',content:'duplicate'})).status).toBe(409)
    const page=await events().page(head.cursor)
    expect(page.items.map(i=>i.event)).toEqual([{type:'workspace.files.changed',organization_id:aliceScope.organizationId,workspace_id:f.fileContext.workspaceId}])
    expect((await events(bobScope).page('0')).items).toEqual([])
    expect((await events(otherScope).page('0')).items).toEqual([])
  })
  it('allows viewers to receive shared file invalidations but not forge them, and rechecks removal',async()=>{
    const room=await rooms().createRoom({name:'File feed',userIds:[bob.id]}),head=await events(bobScope).page()
    await rooms().changeMember(room.workspace_id,bob.id,1,{role:'viewer'})
    await fileAccess().use(room.workspace_id,'write',ctx=>workspaceFiles.create(ctx,'evidence.txt','Do not publish file text'))
    expect((await events(bobScope).page(head.cursor)).items.filter(i=>i.event.type==='workspace.files.changed')).toHaveLength(1)
    await expect(database.withScope(bobScope,c=>c.query('SELECT public.synbeat_notify_workspace_files($1)',[room.workspace_id]))).rejects.toMatchObject({code:'42501'})
    await rooms().changeMember(room.workspace_id,bob.id,2,{remove:true})
    expect((await events(bobScope).page(head.cursor)).items.filter(i=>i.event.type==='workspace.files.changed')).toEqual([])
  })
  it('does not enqueue a notification when the bounded filesystem callback fails',async()=>{
    const f=await fileFixture(),head=await events().page()
    await expect(fileAccess().use(f.fileContext.workspaceId,'write',()=>{throw new Error('file callback failed')})).rejects.toThrow('file callback failed')
    expect((await events().page(head.cursor)).items).toEqual([])
  })
})

describe('PostgreSQL workspace metadata durable events',()=>{
  const events=(scope=aliceScope)=>new PostgresHubEventStore(database,scope)
  it('scopes personal workspace metadata to its owner without publishing names',async()=>{
    const head=await events().page(),space=await conversations().createWorkspace('Private project name')
    await conversations().updateWorkspace(space.id,space.version,{name:'Renamed private project',status:'archived'})
    const page=await events().page(head.cursor)
    expect(page.items.map(i=>i.event)).toEqual(Array.from({length:2},()=>({type:'workspace.changed',organization_id:aliceScope.organizationId,workspace_id:space.id})))
    expect((await events(bobScope).page('0')).items).toEqual([])
    expect((await events(otherScope).page('0')).items).toEqual([])
  })
  it('notifies shared standalone spaces across rename, archive and restore, retaining viewer visibility',async()=>{
    const space=await rooms().createWorkspace('Standalone shared project')
    await rooms().addMember(space.id,bob.id,'viewer');const head=await events(bobScope).page()
    let current=await rooms().updateWorkspace(space.id,space.version,{name:'Changed name'})
    current=await rooms().updateWorkspace(space.id,current.version,{status:'archived'})
    expect((await rooms(bobScope).getWorkspace(space.id)).status).toBe('archived')
    await rooms().updateWorkspace(space.id,current.version,{status:'active'})
    expect((await events(bobScope).page(head.cursor)).items.map(i=>i.event.type)).toEqual(['workspace.changed','workspace.changed','workspace.changed'])
    await expect(rooms(bobScope).updateWorkspace(space.id,current.version+1,{name:'Forbidden'})).rejects.toThrow()
  })
  it('publishes room metadata changes but ignores message counters and unchanged metadata',async()=>{
    const room=await rooms().createRoom({name:'Room metadata',userIds:[bob.id]}),head=await events(bobScope).page()
    const changed=await rooms().updateRoom(room.id,room.version,{name:'Renamed room',description:'Private description'})
    await rooms().updateRoom(room.id,changed.version,{name:'Renamed room',description:'Private description'})
    await rooms().postMessage(room.id,{requestId:randomUUID(),text:'Counter change only'})
    const page=await events(bobScope).page(head.cursor),metadata=page.items.filter(i=>i.event.type==='team.room.changed')
    expect(metadata).toHaveLength(1)
    expect(metadata[0].event).toEqual({type:'team.room.changed',organization_id:aliceScope.organizationId,workspace_id:room.workspace_id,room_id:room.id})
    expect(page.items.filter(i=>i.event.type==='workspace.changed')).toEqual([])
    expect(JSON.stringify(metadata)).not.toContain('Private description')
  })
  it('keeps archived room history readable while refusing writes and hides metadata after removal',async()=>{
    const room=await rooms().createRoom({name:'Archived room',userIds:[bob.id]}),head=await events(bobScope).page()
    await rooms().updateRoom(room.id,room.version,{archive:true})
    expect((await events(bobScope).page(head.cursor)).items.map(i=>i.event.type)).toEqual(['workspace.changed'])
    await expect(rooms(bobScope).getRoom(room.id)).resolves.toBeDefined()
    await expect(rooms(bobScope).postMessage(room.id,{requestId:randomUUID(),text:'Forbidden'})).rejects.toThrow()
    const space=await rooms().getWorkspace(room.workspace_id)
    await rooms().updateWorkspace(space.id,space.version,{status:'active'})
    await rooms().changeMember(space.id,bob.id,1,{remove:true})
    expect((await events(bobScope).page(head.cursor)).items.map(i=>i.event.type)).toEqual(['workspace.access.changed'])
  })
  it('rolls back metadata notifications and enforces the organization/workspace foreign key',async()=>{
    const space=await rooms().createWorkspace('Atomic workspace'),head=await events().page(),c=await owner.connect()
    try{
      await c.query('BEGIN');await c.query("UPDATE public.workspaces SET name='Not committed' WHERE id=$1",[space.id]);await c.query('ROLLBACK')
    }finally{c.release()}
    expect((await events().page(head.cursor)).items).toEqual([])
    await expect(owner.query(`INSERT INTO public.hub_event_outbox(organization_id,workspace_id,kind,payload) VALUES($1,$2,'workspace.changed','{}')`,[otherScope.organizationId,space.id])).rejects.toMatchObject({code:'23503'})
  })
})

describe('PostgreSQL membership durable events',()=>{
  const events=(scope=aliceScope)=>new PostgresHubEventStore(database,scope)
  it('delivers a minimal invalidation to a removed member but hides all former room events',async()=>{
    const room=await rooms().createRoom({name:'Restricted membership room',userIds:[bob.id]}),head=await events(bobScope).page()
    await rooms().postMessage(room.id,{requestId:randomUUID(),text:'secret room text'})
    await rooms().changeMember(room.workspace_id,bob.id,1,{remove:true})
    const page=await events(bobScope).page(head.cursor)
    expect(page.items.map(i=>i.event)).toEqual([{type:'workspace.access.changed',organization_id:aliceScope.organizationId,workspace_id:room.workspace_id}])
    expect(JSON.stringify(page)).not.toContain(room.id);expect(JSON.stringify(page)).not.toContain(room.name)
    expect((await events().page(head.cursor)).items.filter(i=>i.event.type==='team.room.members.changed')).toHaveLength(1)
    expect((await events(otherScope).page('0')).items).toEqual([])
    await expect(rooms(bobScope).getRoom(room.id)).rejects.toThrow()
    expect((await events(bobScope).page(page.cursor)).items).toEqual([])
  })
  it('notifies newly added and rejoined members without duplicating an idempotent addition',async()=>{
    const room=await rooms().createRoom({name:'Join',userIds:[]}),head=await events(bobScope).page()
    await rooms().addMember(room.workspace_id,bob.id);await rooms().addMember(room.workspace_id,bob.id)
    let page=await events(bobScope).page(head.cursor)
    expect(page.items.map(i=>i.event.type)).toEqual(['workspace.access.changed','team.room.members.changed'])
    await rooms().changeMember(room.workspace_id,bob.id,1,{remove:true})
    page=await events(bobScope).page(page.cursor)
    expect(page.items.map(i=>i.event.type)).toEqual(['workspace.access.changed'])
    await rooms().addMember(room.workspace_id,bob.id)
    expect((await events(bobScope).page(page.cursor)).items.map(i=>i.event.type)).toEqual(['workspace.access.changed','team.room.members.changed'])
  })
  it('covers agent addition and physical removal without exposing its private configuration',async()=>{
    const room=await rooms().createRoom({name:'Agents',userIds:[bob.id]}),agent=await conversations().createAgent({name:'Private agent',harnessKind:'pi',harnessConfig:{systemPrompt:'secret agent instructions'}}),head=await events(bobScope).page()
    const grant=await rooms().addAgent(room.id,agent.id)
    await rooms().removeAgent(room.id,agent.id,grant.version,grant.grant_id)
    const page=await events(bobScope).page(head.cursor)
    expect(page.items.map(i=>i.event.type)).toEqual(['team.room.members.changed','team.room.members.changed'])
    expect(page.items.every(i=>Object.keys(i.event).sort().join(',')==='organization_id,room_id,type')).toBe(true)
  })
  it('rolls back invalidations with membership mutations and ignores unchanged updates',async()=>{
    const room=await rooms().createRoom({name:'Atomic access',userIds:[bob.id]}),head=await events(bobScope).page()
    const c=await owner.connect()
    try{
      await c.query('BEGIN')
      await c.query("UPDATE public.workspace_members SET status='removed' WHERE workspace_id=$1 AND user_id=$2",[room.workspace_id,bob.id])
      await c.query('ROLLBACK')
      await c.query('UPDATE public.workspace_members SET role=role,updated_at=now() WHERE workspace_id=$1 AND user_id=$2',[room.workspace_id,bob.id])
    }finally{c.release()}
    expect((await events(bobScope).page(head.cursor)).items).toEqual([])
  })
  it('does not let removed organization members read invalidations through a reused SQL scope',async()=>{
    const room=await rooms().createRoom({name:'Revocation',userIds:[bob.id]})
    await rooms().changeMember(room.workspace_id,bob.id,1,{remove:true})
    await database.withScope(bobScope,async c=>{
      await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id=$1 AND user_id=$2",[aliceScope.organizationId,bob.id])
      expect((await c.query("SELECT payload FROM public.hub_event_outbox WHERE kind='workspace.access.changed'")).rows).toEqual([])
    })
    await expect(events(bobScope).page('0')).rejects.toThrow()
  })
})

describe('PostgreSQL execution and approval durable events',()=>{
  const events=(scope=aliceScope)=>new PostgresHubEventStore(database,scope)
  const approval=(f:Fixture)=>({id:randomUUID(),sessionId:f.context.systemSessionId,actionDigest:'a'.repeat(64),toolName:'write_file',toolInput:{secret:'never in events'},severity:'medium' as const,summary:'private approval summary',timeoutMs:60000})
  it('publishes private state only to its requester and never includes prompt or tool inputs',async()=>{
    const head=await events().page(),f=await fixture(),store=new PostgresApprovalStore(database,aliceScope),input=approval(f)
    await store.create(f.claim.lease,input);await store.create(f.claim.lease,input)
    const page=await events().page(head.cursor)
    expect(page.items.filter(i=>i.event.type==='execution.changed').map(i=>i.event.state)).toEqual(['queued','leased','running'])
    expect(page.items.filter(i=>i.event.type==='approval.changed')).toHaveLength(1)
    expect(page.items.at(-1)?.event).toMatchObject({type:'approval.changed',approval_id:input.id,status:'pending',agent_id:f.agent.id,session_id:f.session!.id,room_id:null})
    for(const secret of [input.summary,input.toolInput.secret,input.actionDigest,'a private task'])expect(JSON.stringify(page)).not.toContain(secret)
    expect((await events(bobScope).page('0')).items.filter(i=>i.event.type!=='workspace.access.changed')).toEqual([])
    expect((await events(otherScope).page('0')).items).toEqual([])
    await store.decide(input.id,'approved')
    expect((await events().page(page.cursor)).items.map(i=>i.event.status)).toEqual(['approved'])
  })
  it('notifies room approvers and stops exposing approvals after access becomes read-only',async()=>{
    const f=await fixture(true),head=await events(bobScope).page(),store=new PostgresApprovalStore(database,aliceScope),input=approval(f)
    await store.create(f.claim.lease,input)
    expect((await events(bobScope).page(head.cursor)).items.map(i=>i.event.approval_id)).toEqual([input.id])
    await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'viewer'})
    expect((await events(bobScope).page(head.cursor)).items.filter(i=>i.event.type==='approval.changed')).toEqual([])
    await rooms().changeMember(f.room!.workspace_id,bob.id,2,{remove:true})
    expect((await events(bobScope).page('0')).items.filter(i=>i.event.type!=='workspace.access.changed').map(i=>i.event)).toEqual([
      {type:'workspace.changed',organization_id:bobScope.organizationId,workspace_id:f.agent.workspaceId},
    ])
  })
  it('cancels pending approval notifications atomically with a stop and emits no heartbeat noise',async()=>{
    const f=await fixture(),store=new PostgresApprovalStore(database,aliceScope),input=approval(f)
    await store.create(f.claim.lease,input);const head=await events().page()
    await owner.query('UPDATE public.execution_jobs SET state=state,attempt=attempt WHERE id=$1',[f.job.id])
    expect((await events().page(head.cursor)).items).toEqual([])
    await jobs().cancel(f.job.id)
    const page=await events().page(head.cursor)
    expect(page.items.some(i=>i.event.type==='execution.changed'&&i.event.state==='cancel_requested')).toBe(true)
    expect(page.items.some(i=>i.event.approval_id===input.id&&i.event.status==='cancelled')).toBe(true)
  })
  it('rolls back the event when the state change rolls back',async()=>{
    const f=await fixture(),head=await events().page()
    await expect(database.withScope(aliceScope,async c=>{
      await c.query("UPDATE public.execution_jobs SET state='cancel_requested' WHERE id=$1",[f.job.id])
      throw new Error('rollback event')
    })).rejects.toThrow('rollback event')
    expect((await events().page(head.cursor)).items).toEqual([])
  })
})

describe('PostgreSQL work discussions and durable Hub events',()=>{
  const discussions=(scope=aliceScope)=>new PostgresWorkDiscussionStore(database,scope)
  const events=(scope=aliceScope)=>new PostgresHubEventStore(database,scope)
  async function setup(scope=aliceScope,shared=true){
    const room=await rooms(scope).createRoom({name:'Discussion room',userIds:shared?[bob.id]:[]})
    const graph={stations:[{id:'start',name:'Start',type:'start'},{id:'work',name:'Work',type:'human_task',actor_user:alice.username,hint:'Prepare the requested report.'},{id:'end',name:'End',type:'end'}],edges:[{from:'start',to:'work'},{from:'work',to:'end'}]}
    const run=await new PostgresWorkflowStore(database,scope).create(room.id,{title:'Discuss work',graph,request_id:randomUUID()})
    return {room,id:run.run_id,work:run.work_item_id,path:'/hub/pipeline/runs/'+run.run_id+'/messages'}
  }
  const message=(value='Discuss this work')=>({message:value,request_id:randomUUID(),thread_key:'general'})
  it('publishes each change of a member session as an event for that member alone',async()=>{
    const agent=await conversations().createAgent({name:'Session events',harnessKind:'pi',harnessConfig:{systemPrompt:'private-prompt'}})
    const other=await conversations(bobScope).createAgent({name:'Other session events',harnessKind:'pi',harnessConfig:{systemPrompt:'private-prompt'}})
    const head=await events().page(),otherHead=await events(bobScope).page()
    const session=await conversations().createSession(agent.id),otherSession=await conversations(bobScope).createSession(other.id)
    await conversations().renameSession(agent.id,session.id,session.version,'Renamed')
    await conversations(bobScope).closeSession(other.id,otherSession.id,otherSession.version)
    const mine=await events().page(head.cursor),theirs=await events(bobScope).page(otherHead.cursor)
    // Two members of one organization changed a session each. Each reads only its own.
    expect(mine.items.map(item=>item.event)).toEqual([
      {type:'session.changed',organization_id:aliceScope.organizationId,session_id:session.id,agent_id:agent.id,state:'created'},
      {type:'session.changed',organization_id:aliceScope.organizationId,session_id:session.id,agent_id:agent.id,state:'updated'}])
    expect(theirs.items.map(item=>item.event)).toEqual([
      {type:'session.changed',organization_id:bobScope.organizationId,session_id:otherSession.id,agent_id:other.id,state:'created'},
      {type:'session.changed',organization_id:bobScope.organizationId,session_id:otherSession.id,agent_id:other.id,state:'updated'}])
    // The event says which session changed, never what changed in it.
    expect(JSON.stringify([...mine.items,...theirs.items])).not.toContain('Renamed')
    expect(JSON.stringify([...mine.items,...theirs.items])).not.toContain('Session events')
    // Deleting it reaches the other devices the same way.
    const before=await events().page()
    await conversations().removeSession(agent.id,session.id,session.version+1)
    expect((await events().page(before.cursor)).items.map(item=>item.event)).toEqual([
      {type:'session.changed',organization_id:aliceScope.organizationId,session_id:session.id,agent_id:agent.id,state:'deleted'}])
    // A session event always names its one reader.
    await expect(owner.query("INSERT INTO public.hub_event_outbox(organization_id,workspace_id,kind,payload) VALUES($1,$2,'session.changed','{}')",
      [aliceScope.organizationId,session.workspaceId])).rejects.toMatchObject({code:'23514'})
  })
  it('tells a member when the execution settings of a session or a computer of that member changes',async()=>{
    const agent=await conversations().createAgent({name:'Binding events',harnessKind:'pi',harnessConfig:{systemPrompt:'private-prompt'}})
    const session=await conversations().createSession(agent.id)
    const settings=new PostgresExecutionSettingsStore(database,aliceScope,models)
    const head=await events().page(),otherHead=await events(bobScope).page()
    const current=await settings.get(agent.id,session.id)
    // No settings exist for a new session yet, so the expected version is zero.
    await settings.update(agent.id,session.id,current.settings?.version??0,{enabled:true,device:null})
    expect((await events().page(head.cursor)).items.map(item=>item.event)).toEqual([
      {type:'binding.changed',organization_id:aliceScope.organizationId,agent_id:agent.id,session_id:session.id}])
    // Another member of the organization does not see it.
    expect((await events(bobScope).page(otherHead.cursor)).items).toEqual([])
    // A computer of this member is registered, registered again, which replaces its registration, and revoked.
    const devices=new PostgresDeviceStore(database,aliceScope),otherDevices=new PostgresDeviceStore(database,bobScope)
    const before=await events().page(),otherBefore=await events(bobScope).page()
    const deviceId='desktop-'+randomUUID(),capabilities=desktopNodeCapabilities(['pi'],'win32',true,true,true,true)
    const device=await devices.register(deviceId,'Event computer',capabilities)
    // A heartbeat changes nothing a reader shows, so it says nothing.
    await devices.heartbeat({nodeId:device.nodeId,epoch:device.epoch,token:device.token})
    expect((await events().page(before.cursor)).items.map(item=>item.event.state)).toEqual(['registered'])
    const replaced=await devices.register(deviceId,'Event computer',capabilities)
    await devices.revokeAuthenticated({nodeId:replaced.nodeId,epoch:replaced.epoch,token:replaced.token})
    const otherDevice=await otherDevices.register('desktop-'+randomUUID(),'Other event computer',capabilities)
    const mine=(await events().page(before.cursor)).items.map(item=>item.event),theirs=(await events(bobScope).page(otherBefore.cursor)).items.map(item=>item.event)
    expect(mine).toEqual([
      {type:'device.changed',organization_id:aliceScope.organizationId,device_id:device.nodeId,state:'registered'},
      {type:'device.changed',organization_id:aliceScope.organizationId,device_id:device.nodeId,state:'replaced'},
      {type:'device.changed',organization_id:aliceScope.organizationId,device_id:device.nodeId,state:'revoked'}])
    expect(theirs).toEqual([{type:'device.changed',organization_id:bobScope.organizationId,device_id:otherDevice.nodeId,state:'registered'}])
    // The event names the computer and says nothing about it, not even its name.
    expect(JSON.stringify([...mine,...theirs])).not.toContain('Event computer')
  })
  it('raises an event when a computer of a member comes online or goes offline',async()=>{
    const devices=new PostgresDeviceStore(database,aliceScope)
    const sweep=()=>maintenance.sweepDevicePresence()
    for(const pool of [data,maintenancePool]) {
      await expect(pool.query('SELECT * FROM public.device_presence')).rejects.toMatchObject({code:'42501'})
      await expect(pool.query('SELECT * FROM public.device_presence_sweep')).rejects.toMatchObject({code:'42501'})
    }
    await expect(data.query('SELECT public.synbeat_sweep_device_presence()')).rejects.toMatchObject({code:'42501'})
    // The first comparison only records which computers are online, so that a Hub start announces nothing.
    await owner.query('TRUNCATE public.device_presence; UPDATE public.device_presence_sweep SET swept=false')
    const existing=await devices.register('desktop-'+randomUUID(),'Existing computer',desktopNodeCapabilities(['pi'],'win32',true,true,true,true))
    const beforeSweep=await events().page()
    expect(await sweep()).toBe(0)
    expect((await owner.query('SELECT node_id FROM public.device_presence')).rows).toEqual([{node_id:existing.nodeId}])
    expect((await owner.query('SELECT swept FROM public.device_presence_sweep')).rows).toEqual([{swept:true}])
    expect((await events().page(beforeSweep.cursor)).items).toEqual([])
    // Where the account's events stand before the computer exists.
    const head=await events().page(),otherHead=await events(bobScope).page()
    const deviceId='desktop-'+randomUUID()
    const device=await devices.register(deviceId,'Presence computer',desktopNodeCapabilities(['pi'],'win32',true,true,true,true))
    const mine=async(after?:string)=>(await events().page(after)).items.map(item=>item.event).filter(event=>event.device_id===device.nodeId)
    // Its registration made it known and its first heartbeat made it online.
    await sweep()
    expect(await mine(head.cursor)).toEqual([
      {type:'device.changed',organization_id:aliceScope.organizationId,device_id:device.nodeId,state:'registered'},
      {type:'device.changed',organization_id:aliceScope.organizationId,device_id:device.nodeId,state:'online'}])
    // Nothing changed, so nothing is said, however often the Hub looks.
    const page=await events().page()
    expect(await sweep()).toBe(1)
    expect(await sweep()).toBe(1)
    expect(await mine(page.cursor)).toEqual([])
    // The heartbeat runs out. Nothing is written at that moment; the next comparison notices.
    await database.withScope(aliceScope,c=>c.query("UPDATE public.execution_devices SET heartbeat_at=clock_timestamp()-interval '60 seconds' WHERE id=$1",[device.nodeId]))
    expect(await sweep()).toBe(1)
    expect(await mine(page.cursor)).toEqual([
      {type:'device.changed',organization_id:aliceScope.organizationId,device_id:device.nodeId,state:'offline'}])
    expect(await sweep()).toBe(1)
    expect(await mine(page.cursor)).toHaveLength(1)
    // Only the owner of the computer is told.
    expect((await events(bobScope).page(otherHead.cursor)).items.filter(item=>item.event.device_id===device.nodeId)).toEqual([])
  })
  it('tells a member when the folders a computer shares with an Agent change',async()=>{
    const devices=new PostgresDeviceStore(database,aliceScope)
    const device=await devices.register('desktop-'+randomUUID(),'Grant computer',desktopNodeCapabilities(['pi'],'win32',true,true,true,true))
    const node={nodeId:device.nodeId,epoch:device.epoch,token:device.token}
    const agent=await conversations().createAgent({name:'Grant events',harnessKind:'pi',harnessConfig:{systemPrompt:'private-prompt'}})
    const input={agentId:agent.id,workspaceRef:'project',workspaceName:'Grant project',readOnly:true,projectMemory:false,fileAccess:false,enabled:true,version:0}
    const head=await events().page(),otherHead=await events(bobScope).page()
    const grant=await devices.authorize(node,input)
    // Other events about this computer, such as its coming online, are not about the folders.
    const grants=(page:{items:{event:Record<string,unknown>}[]})=>page.items.map(item=>item.event).filter(event=>event.state==='grants')
    expect(grants(await events().page(head.cursor))).toEqual([
      {type:'device.changed',organization_id:aliceScope.organizationId,device_id:device.nodeId,agent_id:agent.id,state:'grants'}])
    expect(grants(await events(bobScope).page(otherHead.cursor))).toEqual([])
    // Withdrawing the folder says so as well.
    const page=await events().page()
    await devices.authorize(node,{...input,version:grant.version,grantId:grant.grant_id,enabled:false})
    expect(grants(await events().page(page.cursor))).toHaveLength(1)
    expect((await owner.query('SELECT enabled FROM public.device_workspace_grants WHERE id=$1',[grant.id])).rows).toEqual([{enabled:false}])
  })
  it('atomically persists one message and one event across concurrent retries, without changing work state',async()=>{
    const f=await setup(),body=message(),head=await events().page()
    const replies=await Promise.all(Array.from({length:5},()=>request(f.path,body)))
    expect(replies.map(r=>r.status)).toEqual([201,201,201,201,201])
    const values=await Promise.all(replies.map(r=>r.json()));expect(new Set(values.map(r=>r.id)).size).toBe(1)
    expect(values[0]).toMatchObject({user:alice.username,text:body.message,sequence:1,sender_type:'human'})
    expect((await request(f.path,{...body,message:'Changed'})).status).toBe(409)
    const page=await events().page(head.cursor)
    expect(page.items).toHaveLength(1);expect(page.items[0].event).toMatchObject({type:'work_item.message',run_id:f.id,message_id:values[0].id})
    expect(JSON.stringify(page)).not.toContain(body.message)
    const state=(await owner.query('SELECT state,version FROM public.workflow_runs WHERE id=$1',[f.id])).rows[0]
    expect(state).toEqual({state:'running',version:1})
    expect((await request(f.path,{...message(),sender_user_id:bob.id})).status).toBe(422)
    expect((await request(f.path,{message:'no request ID'})).status).toBe(422)
  })
  it('paginates history and catch-up without dropping boundaries, and rejects cross-work replies',async()=>{
    const f=await setup(),other=await setup()
    const sent=[];for(let n=0;n<7;n++)sent.push(await discussions(n%2?bobScope:aliceScope).post(f.id,message('Message '+n)))
    const latest=await discussions().list(f.id,{limit:3})
    expect(latest.items.map(m=>m.sequence)).toEqual([5,6,7]);expect(latest.next_before).toBe(5)
    expect((await discussions().list(f.id,{limit:3,before:5})).items.map(m=>m.sequence)).toEqual([2,3,4])
    const catchup=await discussions().list(f.id,{limit:2,after:1});expect(catchup.items.map(m=>m.sequence)).toEqual([2,3]);expect(catchup.next_after).toBe(3)
    expect((await discussions().list(f.id,{limit:3,after:7})).items).toEqual([])
    expect((await discussions().post(f.id,{...message('Reply'),reply_to_message_id:sent[0].id})).reply_to_message_id).toBe(sent[0].id)
    expect((await request(other.path,{...message(),reply_to_message_id:sent[0].id})).status).toBe(422)
    for(const query of ['?before=1&after=0','?limit=101','?before=-1','?limit=no','?after=2147483648'])expect((await request(f.path+query)).status).toBe(422)
  })
  it('marks only the displayed prefix read, keeps cursors monotonic and reports real work unread counts',async()=>{
    const f=await setup();await discussions(bobScope).post(f.id,message('First'));await discussions().post(f.id,message('Mine'))
    await discussions(bobScope).post(f.id,message('Arrived later'))
    expect((await discussions().list(f.id)).unread_count).toBe(2)
    expect((await new PostgresWorkItemStore(database,aliceScope).get(f.work)).unread_count).toBe(2)
    expect((await request(f.path+'/read',{sequence:1})).status).toBe(200)
    expect((await discussions().list(f.id)).unread_count).toBe(1)
    await discussions().markRead(f.id,3);await discussions().markRead(f.id,1)
    expect((await discussions().list(f.id)).unread_count).toBe(0)
    expect((await discussions(bobScope).list(f.id)).unread_count).toBe(1)
    expect((await request(f.path+'/read',{sequence:4})).status).toBe(422)
    expect((await request(f.path+'/read',{})).status).toBe(422)
    const readEvents=(await events().page('0')).items.filter(e=>e.event.type==='work_item.read')
    expect(readEvents).toHaveLength(2)
    expect((await events(bobScope).page('0')).items.some(e=>e.event.type==='work_item.read')).toBe(false)
    await database.withScope(aliceScope,c=>c.query('UPDATE public.work_discussion_read_cursors SET last_read_sequence=0 WHERE workflow_id=$1',[f.id]))
    expect((await discussions().list(f.id)).unread_count).toBe(0)
  })
  it('includes ordinary room messages once and keeps private room events outside another member feed',async()=>{
    const f=await setup(),privateWork=await setup(aliceScope,false),head=await events(bobScope).page()
    const body={requestId:randomUUID(),text:'A room message'}
    const sent=await rooms().postMessage(f.room.id,body);await rooms().postMessage(f.room.id,body)
    await rooms().postMessage(privateWork.room.id,{requestId:randomUUID(),text:'Private room content'})
    const page=await events(bobScope).page(head.cursor)
    expect(page.items).toHaveLength(1)
    expect(page.items[0].event).toMatchObject({type:'team.room.message',message_id:sent.id,sender_type:'human',sender_user_id:alice.publicId})
    expect(JSON.stringify(page)).not.toContain('Private room content')
    expect(JSON.stringify(page)).not.toContain(privateWork.room.id)
    expect((await events(bobScope).page(page.cursor)).items).toEqual([])
  })
  it('enforces current organization and room grants, including viewers, removed members and archived rooms',async()=>{
    const f=await setup(),privateWork=await setup(aliceScope,false),foreign=await setup(otherScope,false)
    const posted=await discussions().post(f.id,message('Protected content'))
    expect((await request(privateWork.path,undefined,'GET',bobToken)).status).toBe(404)
    expect((await request(foreign.path)).status).toBe(404)
    await rooms().changeMember(f.room.workspace_id,bob.id,1,{role:'viewer'})
    expect((await request(f.path,undefined,'GET',bobToken)).status).toBe(200)
    expect((await request(f.path,message(),'POST',bobToken)).status).toBe(409)
    await discussions(bobScope).markRead(f.id,1)
    await rooms().changeMember(f.room.workspace_id,bob.id,2,{remove:true})
    expect((await request(f.path,undefined,'GET',bobToken)).status).toBe(404)
    expect((await request(f.path+'/read',{sequence:1},'POST',bobToken)).status).toBe(404)
    expect((await events(bobScope).page('0')).items.filter(i=>i.event.type!=='workspace.access.changed')).toEqual([])
    expect((await database.withScope(bobScope,c=>c.query('SELECT * FROM public.work_discussion_messages WHERE id=$1',[posted.id]))).rows).toEqual([])
    const workspace=await rooms().getWorkspace(f.room.workspace_id)
    await rooms().updateWorkspace(f.room.workspace_id,workspace.version,{status:'archived'})
    expect((await request(f.path)).status).toBe(200)
    expect((await request(f.path,message())).status).toBe(409)
  })
  it('keeps messages immutable and prevents forged senders, cursors and notification writes at SQL privilege boundaries',async()=>{
    const f=await setup(),posted=await discussions().post(f.id,message())
    await expect(database.withScope(bobScope,c=>c.query(`INSERT INTO public.work_discussion_messages(id,organization_id,workspace_id,workflow_id,sender_user_id,request_id,payload_hash,body)
      VALUES($1,$2,$3,$4,$5,$6,$7,'forged')`,[randomUUID(),aliceScope.organizationId,f.room.workspace_id,f.id,alice.id,randomUUID(),'a'.repeat(64)]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.work_discussion_messages SET body='edited' WHERE id=$1",[posted.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query('DELETE FROM public.work_discussion_messages WHERE id=$1',[posted.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.work_discussion_read_cursors(organization_id,workspace_id,workflow_id,user_id,last_read_sequence) VALUES($1,$2,$3,$4,999)`,[aliceScope.organizationId,f.room.workspace_id,f.id,alice.id]))).rejects.toMatchObject({code:'23514'})
    await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.hub_event_outbox SET sequence=1'))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query('DELETE FROM public.hub_event_outbox'))).rejects.toMatchObject({code:'42501'})
    await expect(data.query('SELECT * FROM public.synbeat_publish_hub_events(100)')).rejects.toMatchObject({code:'42501'})
  })
  it('publishes committed changes in replay order even when an earlier business transaction commits late',async()=>{
    const f=await setup(),head=await events().page(),slow=await owner.connect()
    const enqueue=(client:Pick<typeof slow,'query'>,label:string)=>client.query(`INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,workflow_id,kind,payload)
      VALUES($1,$2,$3,$4,'fixture',$5::jsonb)`,[aliceScope.organizationId,f.room.workspace_id,f.room.id,f.id,JSON.stringify({type:label})])
    try{
      await slow.query('BEGIN');await enqueue(slow,'slow')
      await enqueue(owner,'fast')
      const first=await events().page(head.cursor);expect(first.items.map(i=>i.event.type)).toEqual(['fast'])
      await slow.query('COMMIT')
      const next=await events().page(first.cursor);expect(next.items.map(i=>i.event.type)).toEqual(['slow'])
      expect(BigInt(next.cursor)>BigInt(first.cursor)).toBe(true)
      expect((await new PostgresHubEventStore(database,aliceScope).page(head.cursor)).items.map(i=>i.event.type)).toEqual(['fast','slow'])
    }finally{await slow.query('ROLLBACK');slow.release()}
  })
  it('bounds replay scans when a busy organization contains only inaccessible room events',async()=>{
    const f=await setup(aliceScope,false),head=await events(bobScope).page()
    await owner.query(`INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,workflow_id,kind,payload)
      SELECT $1,$2,$3,$4,'fixture','{"type":"private.fixture"}'::jsonb FROM generate_series(1,601)`,[aliceScope.organizationId,f.room.workspace_id,f.room.id,f.id])
    await events().page();const published=await events().page()
    const first=await events(bobScope).page(head.cursor)
    expect(first.items).toEqual([]);expect(first.has_more).toBe(true);expect(BigInt(first.cursor)-BigInt(head.cursor)).toBe(500n)
    const next=await events(bobScope).page(first.cursor);expect(next.items).toEqual([]);expect(next.has_more).toBe(false);expect(next.cursor).toBe(published.cursor)
  })
  it('rolls back notifications with business changes and allows concurrent publishers to replay once in stable pages',async()=>{
    const f=await setup(),head=await events().page()
    await expect(database.withScope(aliceScope,async c=>{
      await c.query(`INSERT INTO public.workflow_events(id,organization_id,workspace_id,workflow_id,actor_user_id,kind,payload) VALUES($1,$2,$3,$4,$5,'fixture','{}')`,[randomUUID(),aliceScope.organizationId,f.room.workspace_id,f.id,alice.id])
      throw new Error('rollback fixture')
    })).rejects.toThrow('rollback fixture')
    expect((await events().page(head.cursor)).items).toEqual([])
    for(let n=0;n<5;n++)await discussions().post(f.id,message('Post '+n))
    const pages=await Promise.all(Array.from({length:4},()=>events().page(head.cursor,2)))
    expect(pages.every(p=>JSON.stringify(p)===JSON.stringify(pages[0]))).toBe(true)
    let cursor=head.cursor;const ids:string[]=[]
    for(let n=0;n<4;n++){const page=await events().page(cursor,2);ids.push(...page.items.map(i=>i.cursor));cursor=page.cursor;if(!page.has_more)break}
    expect(ids).toHaveLength(5);expect(new Set(ids).size).toBe(5)
    expect((await events().page(cursor)).items).toEqual([])
    expect((await request('/hub/events?after=9007199254740993')).status).toBe(409)
    expect((await request('/hub/events?after=1e2')).status).toBe(422)
    expect((await request('/hub/events?limit=101')).status).toBe(422)
  })
  it('replays from a publisher head without publishing again and matches the publishing read',async()=>{
    const f=await setup(),store=events(),head=await store.publish()
    expect(head).toEqual({cursor:(await store.page()).cursor,pending:false})
    for(let n=0;n<3;n++)await discussions().post(f.id,message('Read '+n))
    // Rows are not replayable until a publisher assigns them; a stale head is an empty page.
    expect(await store.page(head.cursor,100,head)).toEqual({items:[],cursor:head.cursor,has_more:false})
    const committed=await store.page(head.cursor,100)
    expect(committed.items.map(i=>i.event.type)).toEqual(['work_item.message','work_item.message','work_item.message'])
    expect(await store.page(head.cursor,100,await store.publish())).toEqual(committed)
    // A cursor past the committed head is rejected the same way on both paths.
    await expect(store.page(String(BigInt(committed.cursor)+900n),100,head)).rejects.toThrow('失效')
    expect((await store.page(committed.cursor,100,await store.publish())).has_more).toBe(false)
  })
  it('notifies the listener only when the outbox row commits',async()=>{
    const f=await setup(),received:string[]=[]
    const off=eventListener!.onNotify(payload=>received.push(payload))
    try{
      expect(eventListener!.listening).toBe(true)
      await discussions().post(f.id,message('Notified'))
      await vi.waitFor(()=>expect(received.length).toBeGreaterThan(0))
      expect(received.every(payload=>payload===aliceScope.organizationId)).toBe(true)
      expect(received.join('')).not.toMatch(/Notified|message/)
      // Let every notification of the committed burst arrive before the rollback check.
      await new Promise(resolve=>setTimeout(resolve,300))
      received.length=0
      await expect(database.withScope(aliceScope,async c=>{
        await c.query(`INSERT INTO public.workflow_events(id,organization_id,workspace_id,workflow_id,actor_user_id,kind,payload) VALUES($1,$2,$3,$4,$5,'fixture','{}')`,[randomUUID(),aliceScope.organizationId,f.room.workspace_id,f.id,alice.id])
        throw new Error('rollback fixture')
      })).rejects.toThrow('rollback fixture')
      await new Promise(resolve=>setTimeout(resolve,400))
      expect(received).toEqual([])
      // The stream itself no longer waits for a timer: a committed row reaches it at once.
      const head=await events().page(),abort=new AbortController()
      const response=await fetch(origin+'/api/hub/events/stream?after='+head.cursor,{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(12000)]),headers:{Authorization:'Bearer '+aliceToken}})
      const reader=response.body!.getReader(),decoder=new TextDecoder();let buffer=''
      try{
        await vi.waitFor(async()=>{buffer+=decoder.decode((await reader.read()).value,{stream:true});expect(buffer).toContain(head.cursor)},{timeout:8000})
        const sent=await discussions(bobScope).post(f.id,message('Wake driven'))
        const deadline=Date.now()+3000
        while(!buffer.includes(sent.id)&&Date.now()<deadline){const chunk=await Promise.race([reader.read(),new Promise<null>(resolve=>setTimeout(()=>resolve(null),500))]);if(chunk===null)continue;if(chunk.done)break;buffer+=decoder.decode(chunk.value,{stream:true})}
        expect(buffer).toContain(sent.id)
        expect(buffer).toContain('work_item.message')
      }finally{abort.abort();await reader.cancel().catch(()=>{});reader.releaseLock()}
    }finally{off()}
  },15000)
  it('streams durable events, resumes by cursor and closes on live identity revocation',async()=>{
    const f=await setup(),head=await events().page(),abort=new AbortController()
    const response=await fetch(origin+'/api/hub/events/stream?after='+head.cursor,{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(12000)]),headers:{Authorization:'Bearer '+aliceToken}})
    expect(response.status).toBe(200);expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader=response.body!.getReader(),decoder=new TextDecoder();let buffer=''
    async function frame(){
      const deadline=Date.now()+8000
      while(Date.now()<deadline){
        const index=buffer.indexOf('\n\n')
        if(index>=0){const frame=buffer.slice(0,index);buffer=buffer.slice(index+2);const line=frame.split('\n').find(line=>line.startsWith('data:'));if(line)return JSON.parse(line.slice(5))}
        const result=await reader.read();if(result.done)return null;buffer+=decoder.decode(result.value,{stream:true})
      }
      throw new Error('Event frame timed out')
    }
    try{
      expect((await frame()).cursor).toBe(head.cursor)
      const sent=await discussions(bobScope).post(f.id,message('Live discussion'))
      const update=await frame();expect(update.items).toHaveLength(2)
      expect(update.items.map((item:any)=>item.event.type).sort()).toEqual(['notification.changed','work_item.message'])
      expect(update.items.find((item:any)=>item.event.type==='work_item.message').event.message_id).toBe(sent.id)
      expect(update.items.find((item:any)=>item.event.type==='notification.changed').event.room_id).toBe(f.room.id)
      const replay=await request('/hub/events?after='+head.cursor).then(r=>r.json());expect(replay.items).toEqual(update.items)
      await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id=$1 AND user_id=$2",[aliceScope.organizationId,alice.id])
      expect(await frame()).toBeNull()
    }finally{abort.abort();await reader.cancel().catch(()=>{});reader.releaseLock()}
  },15000)
  it('keeps delivering to the devices that stay when one closes its stream, and lets a cursor poller catch up after the last one leaves',async()=>{
    const f=await setup(),head=await events().page()
    /** One device's event stream, opened the way the frontend opens it. */
    const open=async()=>{
      const abort=new AbortController()
      const response=await fetch(origin+'/api/hub/events/stream?after='+head.cursor,{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(25000)]),headers:{Authorization:'Bearer '+aliceToken}})
      expect(response.status).toBe(200)
      const reader=response.body!.getReader(),decoder=new TextDecoder();let buffer=''
      return {
        close:async()=>{abort.abort();await reader.cancel().catch(()=>{});reader.releaseLock()},
        frame:async()=>{
          const deadline=Date.now()+8000
          while(Date.now()<deadline){
            const index=buffer.indexOf('\n\n')
            if(index>=0){const frame=buffer.slice(0,index);buffer=buffer.slice(index+2);const line=frame.split('\n').find(line=>line.startsWith('data:'));if(line)return JSON.parse(line.slice(5))}
            const result=await reader.read();if(result.done)return null;buffer+=decoder.decode(result.value,{stream:true})
          }
          throw new Error('Event frame timed out')
        }
      }
    }
    const mentions=(page:{items:{event:{type:string;message_id?:string}}[]},id:string)=>page.items.some(item=>item.event.type==='work_item.message'&&item.event.message_id===id)
    // Two devices of the same member: a desktop that stays and a phone that goes to the background.
    const desktop=await open(),phone=await open()
    try{
      expect((await phone.frame()).cursor).toBe(head.cursor)
      expect((await desktop.frame()).cursor).toBe(head.cursor)
      await phone.close()
      // A committed row still reaches the desktop at once, carried by the notification.
      const sent=await discussions(bobScope).post(f.id,message('Still live')),live=await desktop.frame()
      expect(mentions(live,sent.id)).toBe(true)
      await desktop.close()
      // Give the Hub a moment to notice the last reader is gone.
      await new Promise(resolve=>setTimeout(resolve,300))
      // With nobody streaming, a cursor poller publishes what accumulated and reads it.
      const later=await discussions(bobScope).post(f.id,message('After everyone left'))
      const polled=await request('/hub/events?after='+live.cursor).then(r=>r.json())
      expect(mentions(polled,later.id)).toBe(true)
    }finally{await phone.close().catch(()=>{});await desktop.close().catch(()=>{})}
  },20000)
})

describe('PostgreSQL durable room workflows',()=>{
  const flows=(scope=aliceScope)=>new PostgresWorkflowStore(database,scope)
  async function setup(){
    const f=await fixture(true,false);await jobs().cancel(f.job.id)
    const settings=new PostgresRoomExecutionSettingsStore(database,bobScope,models),current=await settings.get(f.room!.id,f.agent.id)
    const selected=await settings.update(f.room!.id,f.agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    const graph={stations:[{id:'start',name:'Start',type:'start'},{id:'produce',name:'Produce',type:'agent_task',actor_agent:f.agent.id,hint:'Produce a report.'},
      {id:'review',name:'Review',type:'approval_task',actor_user:alice.username,hint:'Review the report.'},{id:'end',name:'End',type:'end'}],
      edges:[{from:'start',to:'produce'},{from:'produce',to:'review'},{from:'review',to:'end'}]}
    const input={title:'Report workflow',description:'A bounded workflow.',graph,request_id:randomBytes(12).toString('hex')}
    return {...f,settings,selected,input,path:'/hub/rooms/'+f.room!.id+'/workflows'}
  }
  async function created(){const f=await setup(),run=await flows().create(f.room!.id,f.input);return {...f,id:run.run_id}}
  async function tick(id:string){await database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET next_check_at=clock_timestamp() WHERE id=$1',[id]));return flows().reconcile()}
  const node=async(id:string,station:string)=>(await flows().get(id)).nodes.filter(n=>n.station_id===station).at(-1)!
  async function finish(state:'completed'|'failed'='completed',content='Verified report'){
    const claim=(await jobs().claim('workflow-fixture',60000,'room-cloud'))!;expect(claim).not.toBeNull();await jobs().start(claim.lease)
    await jobs().publish(claim.lease,{state,messages:[{role:'assistant',content}],roomText:content});return claim
  }
  it.each([false,true])('keeps workflow execution instructions out of room chat (converted message: %s)',async converted=>{
    const f=await setup()
    const source=converted?await rooms().postMessage(f.room!.id,{requestId:'work-source',text:'Please prepare a report'}):undefined
    const run=await flows().create(f.room!.id,{...f.input,...(source?{source_message_id:source.id}:{})})
    await tick(run.run_id)
    const workNode=await node(run.run_id,'produce'),job=await jobs().get(workNode.job_id!)
    const task=await new PostgresRoomTaskStore(database,aliceScope).get(f.room!.id,job.id)
    const requestMessage=await rooms(bobScope).getMessage(f.room!.id,task.request_message_id)
    if(source)expect(requestMessage).toMatchObject({id:source.id,sender_type:'human',text:source.text})
    else expect(requestMessage).toMatchObject({sender_type:'system',text:'开始处理工作「Report workflow」：Produce',metadata:{event:'workflow_dispatch',workflow_node_id:workNode.id}})
    const claim=(await jobs().claim('workflow-prompt',60000,'room-cloud'))!
    expect(claim.prompt).toContain('完成本节点后提交成果。后续节点由系统推进，不要自行重复派发流程节点。')
    expect(claim.prompt).toContain('Produce a report.')
    await jobs().start(claim.lease)
    await jobs().publish(claim.lease,{state:'completed',messages:[{role:'assistant',content:'Final report'}],roomText:'Final report'})
    await tick(run.run_id)
    const messages=(await rooms(bobScope).chatMessages(f.room!.id)).items
    expect(messages).toHaveLength(2)
    expect(messages.at(-1)).toMatchObject({text:'Final report',reply_to_message_id:requestMessage.id})
    expect(JSON.stringify(messages)).not.toContain('完成本节点后提交成果')
    expect(JSON.stringify(messages)).not.toContain('任务与交付要求')
  })
  it('creates an atomic bounded graph once, and rejects changed retries or forged scope',async()=>{
    const f=await setup(),responses=await Promise.all(Array.from({length:4},()=>request(f.path,f.input)))
    expect(responses.map(r=>r.status)).toEqual([201,201,201,201])
    const records=await Promise.all(responses.map(r=>r.json())),id=records[0].run_id;expect(new Set(records.map(r=>r.run_id)).size).toBe(1)
    expect((await flows().get(id)).nodes).toHaveLength(4)
    expect((await request(f.path,{...f.input,title:'changed'})).status).toBe(409)
    expect((await request(f.path,{...f.input,user_id:bob.id})).status).toBe(422)
    const list=await (await request(f.path,undefined,'GET',bobToken)).json();expect(list.items).toHaveLength(1)
    expect(list.items[0].can_manage).toBe(false);expect(JSON.stringify(list)).not.toContain('authorizations')
    expect(()=>getDatabase()).toThrow()
  })
  describe('agent file deliveries',()=>{
    describe('working copy baselines',()=>{
      async function selected(paths=['update.txt','delete.txt','same.txt','new.txt'],originals:Record<string,string>={'update.txt':'original','delete.txt':'remove me','same.txt':'unchanged'}){
        const f=await setup(),graph=structuredClone(f.input.graph) as import('@synbeat/core').PipelineGraph
        graph.stations.find(s=>s.id==='produce')!.working_files=paths
        const shared=workspaceFiles.source({organizationId:aliceScope.organizationId,workspaceId:f.room!.workspace_id})
        for(const [path,content] of Object.entries(originals)){mkdirSync(dirname(join(shared,path)),{recursive:true});writeFileSync(join(shared,path),content)}
        const {run_id:id}=await flows().create(f.room!.id,{...f.input,graph});await tick(id)
        const claim=(await jobs().claim('working-copy',120000,'room-cloud'))!,context=await grants().inspect(claim.lease)
        const outputs=new PostgresWorkOutputs(database,workspaceFiles,appBlobs),snapshot={context,workflowNode:{id:(await node(id,'produce')).id}} as import('@synbeat/core/postgres').PostgresRuntimePreparationSnapshot
        const outputDir=join(workspaceFiles.roomWorkingSource(context),'deliveries',createHash('sha256').update(JSON.stringify([claim.job.id,claim.lease.attempt])).digest('hex'))
        return {...f,id,claim,context,outputs,snapshot,outputDir,shared,prepare:()=>outputs.prepare(snapshot,claim.lease),
          input:{...claim,signal:new AbortController().signal,deadlineAt:Date.now()+120000},work:(await flows().get(id)).work_item_id}
      }
      const sets=async(f:{work:string})=>(await (await request('/hub/work-items/'+f.work+'/change-sets')).json()).items as any[]
      async function completeCopy(f:Awaited<ReturnType<typeof selected>>){
        await jobs().start(f.claim.lease)
        const files=await f.outputs.collect(aliceScope,f.input)
        await jobs().publish(f.claim.lease,output(files));await tick(f.id);return files
      }
      it('automatically proposes only selected additions, updates and deletions and preserves rollback originals',async()=>{
        const f=await selected();writeFileSync(join(f.shared,'unrelated.txt'),'private');const prompt=await f.prepare()
        expect(prompt).toContain('NEVER in /team');expect(prompt).not.toContain(fileRoot)
        expect(readdirSync(f.outputDir).sort()).toEqual(['delete.txt','same.txt','update.txt'])
        writeFileSync(join(f.outputDir,'update.txt'),'updated');rmSync(join(f.outputDir,'delete.txt'));writeFileSync(join(f.outputDir,'new.txt'),'new')
        writeFileSync(join(f.outputDir,'extra-delivery.txt'),'delivery only')
        await completeCopy(f);await tick(f.id)
        const [set]=await sets(f);expect(await sets(f)).toHaveLength(1)
        expect(set.status).toBe('pending_review');expect(set.files.map((v:any)=>[v.target_path,v.change])).toEqual([['delete.txt','delete'],['new.txt','add'],['update.txt','update']])
        expect(readFileSync(join(f.shared,'update.txt'),'utf8')).toBe('original')
        expect((await database.withScope(bobScope,c=>c.query('SELECT * FROM public.execution_working_copy_files'))).rowCount).toBe(0)
        const merged=await request('/hub/change-sets/'+set.id+'/review',{decision:'approve',version:set.version},'POST',bobToken)
        expect(merged.status).toBe(200);expect(readFileSync(join(f.shared,'update.txt'),'utf8')).toBe('updated');expect(existsSync(join(f.shared,'delete.txt'))).toBe(false)
        expect(existsSync(join(f.shared,'extra-delivery.txt'))).toBe(false)
        const rolled=await request('/hub/change-sets/'+set.id+'/rollback',{version:(await merged.json()).version,reason:'Restore original files'},'POST',bobToken)
        expect(rolled.status).toBe(200);expect(readFileSync(join(f.shared,'update.txt'),'utf8')).toBe('original');expect(existsSync(join(f.shared,'new.txt'))).toBe(false)
      })
      it('publishes unchanged files for downstream work without an empty change set',async()=>{
        const f=await selected(['same.txt'],{'same.txt':'same'});await f.prepare();const files=await completeCopy(f)
        expect(files).toHaveLength(1);expect(await sets(f)).toEqual([])
      })
      it('keeps the starting baseline when the shared original changes before review',async()=>{
        const f=await selected(['update.txt'],{'update.txt':'original'});await f.prepare();writeFileSync(join(f.outputDir,'update.txt'),'agent edit')
        writeFileSync(join(f.shared,'update.txt'),'human edit');await completeCopy(f);const [set]=await sets(f)
        expect(await (await request('/hub/change-sets/'+set.id+'/files/'+set.files[0].id+'?variant=base')).text()).toBe('original')
        expect((await request('/hub/change-sets/'+set.id+'/review',{decision:'approve',version:set.version})).status).toBe(409)
        expect(readFileSync(join(f.shared,'update.txt'),'utf8')).toBe('human edit')
      })
      it.each(['failed','cancelled'] as const)('does not propose files from a %s execution',async state=>{
        const f=await selected();await f.prepare();writeFileSync(join(f.outputDir,'update.txt'),'partial');await jobs().start(f.claim.lease)
        if(state==='cancelled')await jobs().cancel(f.claim.job.id)
        await jobs().publish(f.claim.lease,{state,messages:[{role:'assistant',content:state}],roomText:state});await tick(f.id)
        expect(await sets(f)).toEqual([])
      })
      it('refuses success without a sealed baseline or a substituted reported-file transport',async()=>{
        const f=await selected();await jobs().start(f.claim.lease)
        await expect(jobs().publish(f.claim.lease,output([]))).rejects.toMatchObject({code:'23514'})
        await f.prepare()
        await expect(f.outputs.collect(aliceScope,f.input,[{path:'update.txt',data:'',size:0,sha256:createHash('sha256').update('').digest('hex')}])).rejects.toMatchObject({statusCode:409})
      })
      it('rechecks membership after baseline blob storage and rejects revoke-restore',async()=>{
        const f=await selected();afterDeliveryPut=async()=>{
          await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'viewer'})
          await rooms().changeMember(f.room!.workspace_id,bob.id,2,{role:'member'})
        }
        await expect(f.prepare()).rejects.toThrow()
        expect((await database.withScope(aliceScope,c=>c.query('SELECT * FROM public.execution_working_copies'))).rowCount).toBe(0)
        expect(existsSync(f.outputDir)).toBe(false)
      })
      it('seals the selected manifest and denies editing, appending and cross-tenant reads',async()=>{
        const f=await selected();await f.prepare()
        for(const sql of ["UPDATE public.execution_working_copy_files SET path='forged'",'DELETE FROM public.execution_working_copy_files'])
          await expect(database.withScope(aliceScope,c=>c.query(sql))).rejects.toMatchObject({code:'42501'})
        expect((await database.withScope(aliceScope,c=>c.query("UPDATE public.execution_working_copies SET status='preparing'"))).rowCount).toBe(0)
        await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.execution_working_copy_files(organization_id,user_id,job_id,attempt,ordinal,path)
          VALUES($1,$2,$3,$4,99,'late.txt')`,[aliceScope.organizationId,alice.id,f.claim.job.id,f.claim.lease.attempt]))).rejects.toMatchObject({code:'42501'})
        expect((await database.withScope(otherScope,c=>c.query('SELECT * FROM public.execution_working_copy_files'))).rowCount).toBe(0)
      })
      it('rejects hidden, overlapping, escaping, excessive or non-agent selections',async()=>{
        const f=await setup()
        for(const paths of [[],['../secret'],['.env'],['sub/.git/config'],['a','A/b'],['a','A'],Array.from({length:101},(_,i)=>String(i))]){
          const graph=structuredClone(f.input.graph);Object.assign(graph.stations[1],{working_files:paths})
          expect((await request(f.path,{...f.input,graph})).status).toBe(422)
        }
        const graph=structuredClone(f.input.graph);Object.assign(graph.stations[2],{working_files:['report.txt']})
        expect((await request(f.path,{...f.input,graph})).status).toBe(422)
      })
      it('enforces a read-only shared mount in signed grants while retaining an editable working directory',async()=>{
        const f=await selected(),toolService=new PostgresToolAuthorizationService(database),driver=runtimeFixtureDriver(async()=>{})
        const prepare=createPostgresCloudPreparer({database,scope:aliceScope,models,authorization,toolAuthorization:toolService,cloudAvailable:()=>true,
          driverFactory:driver.factory,workOutputs:f.outputs,openTools:async()=>{throw new Error('unused')}})
        const prepared=await prepare(f.input)
        try{
          const snapshot=await new PostgresRuntimePreparationStore(database,aliceScope).load(f.claim.lease)
          for(const grant of [snapshot.modelGrant,snapshot.toolGrant]){expect(grant.payload.teamWorkspace?.access).toBe('read');expect(grant.payload.workspace.access).toBe('write')}
          await expect(authorization.issue(aliceScope,f.claim.lease,{...snapshot.modelGrant.payload,teamWorkspace:{access:'write',mountPath:'/team'}})).rejects.toMatchObject({statusCode:409})
        }finally{await prepared.dispose?.()}
      })
      it('waits for handoff completion and retains the root copy target paths after delivery prefixing',async()=>{
        const f=await selected(['update.txt'],{'update.txt':'original'});await f.prepare();writeFileSync(join(f.outputDir,'update.txt'),'changed')
        const target=await conversations().createAgent({name:'Copy reviewer',harnessKind:'pi'}),provider=await models.forScope(aliceScope).create({name:'Review model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
        await bindings().bind(target.id,0,provider.id,'model-a');await rooms().addAgent(f.room!.id,target.id)
        const settings=new PostgresRoomExecutionSettingsStore(database,aliceScope,models),current=await settings.get(f.room!.id,target.id)
        await settings.update(f.room!.id,target.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
        await jobs().start(f.claim.lease)
        expect(await jobs().sendToAgent(f.claim.lease,{toAgentRef:target.id,toolCallId:'copy-review',intent:'request',content:'Check the result.'})).toMatchObject({ok:true})
        const files=await f.outputs.collect(aliceScope,f.input);await jobs().publish(f.claim.lease,output(files));await tick(f.id)
        expect(await sets(f)).toEqual([])
        const child=(await jobs().claim('copy-child',120000,'room-cloud'))!,context=await grants().inspect(child.lease)
        expect(context.workingCopy).toBe(true)
        await jobs().start(child.lease);await jobs().publish(child.lease,output([]));await tick(f.id)
        const [set]=await sets(f);expect(set.files[0].target_path).toBe('update.txt')
        const n=await node(f.id,'produce');expect(n.files[0].name).toBe('1/update.txt');expect(set.files[0].delivery_file_id).toBe(n.files[0].id)
      })
      it('rolls back node completion and automatic proposals together then safely retries reconciliation',async()=>{
        const f=await selected(['update.txt'],{'update.txt':'original'});await f.prepare();writeFileSync(join(f.outputDir,'update.txt'),'changed');await jobs().start(f.claim.lease)
        await jobs().publish(f.claim.lease,output(await f.outputs.collect(aliceScope,f.input)))
        await owner.query("CREATE FUNCTION public.reject_copy_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER reject_copy_fixture BEFORE INSERT ON public.work_change_sets FOR EACH ROW EXECUTE FUNCTION public.reject_copy_fixture()")
        try{await tick(f.id).catch(()=>{});expect((await node(f.id,'produce')).state).toBe('running');expect((await node(f.id,'produce')).files).toEqual([]);expect(await sets(f)).toEqual([])}
        finally{await owner.query('DROP TRIGGER reject_copy_fixture ON public.work_change_sets; DROP FUNCTION public.reject_copy_fixture()')}
        await tick(f.id);await tick(f.id);expect(await sets(f)).toHaveLength(1);expect((await node(f.id,'produce')).files).toHaveLength(1)
      })
      it('refuses unsafe original files before sealing or creating a working directory',async()=>{
        const f=await selected(['update.txt'],{'update.txt':'original'});linkSync(join(f.shared,'update.txt'),join(f.shared,'alias.txt'))
        await expect(f.prepare()).rejects.toThrow();expect(existsSync(f.outputDir)).toBe(false)
        expect((await database.withScope(aliceScope,c=>c.query('SELECT * FROM public.execution_working_copies'))).rowCount).toBe(0)
      })
    })
    async function ready(){const f=await created();await tick(f.id);const claim=(await jobs().claim('delivery',60000,'room-cloud'))!;await jobs().start(claim.lease);return {...f,claim}}
    async function receipt(name='report.txt',content='Frozen agent report'){
      const saved=await appBlobs.put('work-delivery','file.bin',Buffer.from(content));return {name,ref:saved.ref,sha256:saved.sha256,size:saved.size}
    }
    const output=(files:import('@synbeat/core/postgres').WorkflowFileReceipt[])=>({state:'completed' as const,messages:[{role:'assistant' as const,content:'Delivered'}],roomText:'Delivered',files})
    const manifest=async(job:string)=>(await database.withScope(aliceScope,c=>c.query('SELECT delivery_files FROM public.execution_jobs WHERE id=$1',[job]))).rows[0].delivery_files
    const captureInput=(f:Awaited<ReturnType<typeof ready>>)=>({...f.claim,signal:new AbortController().signal,deadlineAt:Date.now()+60000})
    const reported=(content='Frozen agent report')=>[{path:'report.txt',data:Buffer.from(content).toString('base64'),size:Buffer.byteLength(content),sha256:createHash('sha256').update(content).digest('hex')}]
    describe('downstream input snapshots',()=>{
      const savedInputs=async(id:string)=>(await database.withScope(aliceScope,c=>c.query('SELECT input_file_ids FROM public.workflow_nodes WHERE id=$1',[id]))).rows[0].input_file_ids as string[]|null
      async function chain(){
        const f=await setup(),graph=structuredClone(f.input.graph)
        graph.stations.splice(-1,0,{id:'consume',name:'Consume',type:'agent_task',actor_agent:f.agent.id,hint:'Read the approved report.'},
          {id:'final',name:'Final',type:'human_task',actor_user:alice.username,hint:'Accept the final result.'})
        graph.edges=graph.edges.filter(e=>e.from!=='review').concat([{from:'review',to:'consume'},{from:'consume',to:'final'},{from:'final',to:'end'}])
        const {run_id:id}=await flows().create(f.room!.id,{...f.input,graph});await tick(id)
        const claim=(await jobs().claim('input-producer',60000,'room-cloud'))!;await jobs().start(claim.lease)
        const file=await receipt();await jobs().publish(claim.lease,output([file]));await tick(id)
        const producer=await node(id,'produce'),review=await node(id,'review')
        await flows().complete(id,review.id,{version:review.version,action:'complete',message:'Approved'});await tick(id)
        const consumer=await node(id,'consume'),next=(await jobs().claim('input-consumer',60000,'room-cloud'))!
        expect(next.job.id).toBe(consumer.job_id)
        return {...f,id,file,producer,consumer,claim:next}
      }
      function runtime(f:Awaited<ReturnType<typeof chain>>){
        const mounts:SandboxLaunchSpec['workInputSource'][]=[],toolService=new PostgresToolAuthorizationService(database)
        const driver=runtimeFixtureDriver(async(input,_config,turn)=>{
          expect(turn.systemPrompt).toContain('/inputs/'+f.producer.id+'/report.txt');expect(turn.systemPrompt).not.toContain(fileRoot)
          const result=await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'upstream-file',operation:{operation:'read',path:'/inputs/'+f.producer.id+'/report.txt'}})
          expect(result.output).toBe('Frozen agent report')
        })
        const prepare=createPostgresCloudPreparer({database,scope:aliceScope,models,authorization,toolAuthorization:toolService,cloudAvailable:()=>true,driverFactory:driver.factory,
          workInputs:new PostgresWorkInputs(join(fileRoot,'workflow-input-cache'),appBlobs),openTools:async(snapshot,_skills,inputs)=>{
            mounts.push(inputs);expect(snapshot.toolGrant.payload.workInputs?.sha256).toBe(inputs!.sha256)
            return {execute:async(call)=>({version:1 as const,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed' as const,
              output:readFileSync(join(inputs!.source,f.producer.id,'report.txt'),'utf8')}),release:async()=>{},close:async()=>{}}
          }})
        return {prepare,driver,mounts,input:{...f.claim,signal:new AbortController().signal,deadlineAt:Date.now()+120000}}
      }
      it('forwards approved receipts and binds both grants to the exact activation before mounting',async()=>{
        const f=await chain(),r=runtime(f),prepared=await r.prepare(r.input)
        try{
          expect(await savedInputs(f.consumer.id)).toEqual([f.producer.files[0].id])
          const snapshot=await new PostgresRuntimePreparationStore(database,aliceScope).load(f.claim.lease)
          for(const grant of [snapshot.modelGrant,snapshot.toolGrant])expect(grant.payload.workInputs).toEqual({sha256:snapshot.context.workInputDigest,mountPath:'/inputs',workflowNodeId:f.consumer.id})
          for(const workInputs of [undefined,{...snapshot.modelGrant.payload.workInputs!,workflowNodeId:f.producer.id}])
            await expect(authorization.issue(aliceScope,f.claim.lease,{...snapshot.modelGrant.payload,workInputs})).rejects.toMatchObject({statusCode:409})
          await jobs().start(f.claim.lease);expect((await prepared.submit({query:r.input.prompt}).result).error).toBeUndefined()
          expect(r.mounts).toHaveLength(1)
        }finally{await prepared.dispose?.()}
      })
      it.each(['cancel','revoke','corrupt'] as const)('refuses to start after %s during input materialization',async(change)=>{
        const f=await chain(),r=runtime(f)
        if(change==='corrupt')deliveryBlobs.set(f.file.ref,Buffer.from('Corrupted bytes'))
        else afterDeliveryGet=async()=>{
          if(change==='cancel')await flows().control(f.id,'cancel',(await flows().get(f.id)).version)
          else{await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'viewer'});await rooms().changeMember(f.room!.workspace_id,bob.id,2,{role:'member'})}
        }
        await expect(r.prepare(r.input)).rejects.toThrow();expect(r.driver.submit).not.toHaveBeenCalled();expect(r.mounts).toEqual([])
      })
      it('passes the immutable mount through cloud environment composition and releases it on completion',async()=>{
        const f=await chain(),provider=new WorkspaceToolProvider(),driver=runtimeFixtureDriver(async input=>{
          const result=await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'cloud-input',operation:{operation:'read',path:'/inputs/'+f.producer.id+'/report.txt'}})
          expect(result.output).toBe('Frozen agent report')
        })
        const runtime=createPostgresCloudRuntime({database,models,provider,driverFactory:driver.factory,blobs:appBlobs,workerId:'workflow-input-worker',configuration:{
          workspaceRoot:fileRoot,providerKey:'workflow-input-worker',image:'tools@sha256:'+'a'.repeat(64),runtime:'runsc',quotaCommand:join(fileRoot,'fixture-quota'),capacity:4,idleMs:60000,pids:512}})
        try{
          const prepared=await runtime.prepareFor(aliceScope)({...f.claim,signal:new AbortController().signal,deadlineAt:Date.now()+120000})
          try{await jobs().start(f.claim.lease);expect((await prepared.submit({query:f.claim.prompt}).result).error).toBeUndefined()}
          finally{await prepared.dispose?.()}
          expect(provider.launches).toHaveLength(1);expect(provider.launches[0].state).toBe('destroyed')
          const spec=provider.launches[0].spec
          expect(spec.grant.payload.workInputs?.workflowNodeId).toBe(f.consumer.id)
          expect(spec.workInputSource?.sha256).toBe(spec.grant.payload.workInputs?.sha256)
          expect(spec.workInputSource?.source).not.toBe(spec.workspaceSource);expect(spec.teamWorkspaceSource).toBeTruthy()
        }finally{await runtime.close()}
      },60000)
      it('freezes inputs and rejects duplicate or cross-workflow references under the runtime SQL role',async()=>{
        const f=await chain(),g=await created()
        const target=await node(g.id,'produce'),fileId=f.producer.files[0].id
        for(const ids of [[fileId],[fileId,fileId],['missing']])
          await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_nodes SET input_file_ids=$2::text[] WHERE id=$1',[target.id,ids]))).rejects.toMatchObject({code:'23514'})
        await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.workflow_nodes SET input_file_ids='{}'::text[] WHERE id=$1",[f.consumer.id]))).rejects.toMatchObject({code:'23514'})
        expect((await database.withScope(otherScope,c=>c.query('SELECT input_file_ids FROM public.workflow_nodes'))).rows).toEqual([])
      })
      it.each([false,true])('preserves parallel filenames and pauses an oversized combined manifest (%s)',async(overLimit)=>{
        const f=await setup(),stations=[{id:'start',name:'Start',type:'start'},{id:'fork',name:'Fork',type:'parallel_gateway'},
          ...['a','b'].map(id=>({id,name:id,type:'agent_task',actor_agent:f.agent.id,hint:'Produce '+id})),{id:'join',name:'Join',type:'parallel_gateway'},
          {id:'consume',name:'Consume',type:'agent_task',actor_agent:f.agent.id,hint:'Read both reports.'},
          {id:'final',name:'Final',type:'human_task',actor_user:alice.username,hint:'Accept both reports.'},{id:'end',name:'End',type:'end'}]
        const edges=[{from:'start',to:'fork'},...['a','b'].flatMap(id=>[{from:'fork',to:id},{from:id,to:'join'}]),{from:'join',to:'consume'},{from:'consume',to:'final'},{from:'final',to:'end'}]
        const {run_id:id}=await flows().create(f.room!.id,{...f.input,graph:{stations,edges}});await tick(id)
        for(const name of ['a','b']){
          const claim=(await jobs().claim('parallel-inputs',60000,'room-cloud'))!;await jobs().start(claim.lease)
          const file=await receipt('report.txt',name),files=overLimit?Array.from({length:60},(_,i)=>({...file,name:i+'.txt'})):[file]
          await jobs().publish(claim.lease,output(files));await tick(id)
        }
        const consumer=await node(id,'consume')
        if(overLimit){expect(await flows().get(id)).toMatchObject({state:'paused',blocked_reason:'input_limit_exceeded'});expect(consumer.job_id).toBeNull()}
        else{
          const claim=(await jobs().claim('read-parallel',60000,'room-cloud'))!,context=await jobs().withAuthorizedAttempt(claim.lease,async(_c,context)=>context)
          expect(context.workInputNodeId).toBe(consumer.id);expect(await savedInputs(consumer.id)).toHaveLength(2)
          const a=await node(id,'a'),b=await node(id,'b')
          expect((await savedInputs(consumer.id))!.sort()).toEqual([a.files[0].id,b.files[0].id].sort())
        }
      })
      it('gives a rework its own previous delivery even when another reviewer rejects it',async()=>{
        const f=await setup();f.input.graph.stations.find(s=>s.id==='review')!.actor_user=bob.username
        const {run_id:id}=await flows().create(f.room!.id,f.input);await tick(id)
        const claim=(await jobs().claim('rework-inputs',60000,'room-cloud'))!;await jobs().start(claim.lease)
        await jobs().publish(claim.lease,output([await receipt()]));await tick(id)
        const old=await node(id,'produce'),review=await node(id,'review')
        await flows(bobScope).complete(id,review.id,{version:review.version,action:'reject',message:'Revise this draft'});await tick(id)
        const redo=await node(id,'produce');expect(redo.id).not.toBe(old.id);expect(await savedInputs(redo.id)).toEqual([old.files[0].id])
        const next=(await jobs().claim('revised-inputs',60000,'room-cloud'))!;await jobs().start(next.lease)
        await jobs().publish(next.lease,output([await receipt('report.txt','Revision')]));await tick(id)
        expect(await savedInputs((await node(id,'review')).id)).toEqual([(await node(id,'produce')).files[0].id])
      })
      it('carries human files into the next loop iteration and selects only the current exit snapshot',async()=>{
        const f=await setup(),graph={loop_policy:{max_rounds:3},stations:[{id:'start',name:'Start',type:'start'},
          {id:'work',name:'Edit',type:'human_task',actor_user:alice.username,hint:'Edit the document.',form_schema:[{key:'again',type:'select',options:['yes','no'],required:true}]},
          {id:'check',name:'Continue?',type:'exclusive_gateway'},
          {id:'consume',name:'Consume',type:'agent_task',actor_agent:f.agent.id,hint:'Read the final revision.'},
          {id:'final',name:'Final',type:'human_task',actor_user:alice.username,hint:'Accept the result.'},{id:'end',name:'End',type:'end'}],
          edges:[{from:'start',to:'work'},{from:'work',to:'check'},{from:'check',to:'work',condition:'variables.tasks.work.again == "yes"'},
            {from:'check',to:'consume',default:true},{from:'consume',to:'final'},{from:'final',to:'end'}]}
        const {run_id:id}=await flows().create(f.room!.id,{...f.input,graph});await tick(id)
        const delivered:string[]=[]
        for(const again of ['yes','no']){
          const work=await node(id,'work');if(delivered.length)expect(await savedInputs(work.id)).toEqual(delivered)
          const delivery_authority=await flows().prepareHumanDelivery(id,work.id,work.version)
          await flows().complete(id,work.id,{version:work.version,action:'complete',message:'Revision '+again,form_data:{again},files:[await receipt('report.txt',again)],delivery_authority})
          delivered.splice(0,1,(await node(id,'work')).files[0].id);await tick(id)
        }
        const consumer=await node(id,'consume');expect(consumer.state).toBe('running');expect(await savedInputs(consumer.id)).toEqual(delivered)
        expect((await flows().nodeHistory(id,'work')).items.map(n=>n.iteration)).toEqual([2,1])
      })
      it('keeps a failed activation input fixed across manual retry',async()=>{
        const f=await chain(),before=await jobs().withAuthorizedAttempt(f.claim.lease,async(_c,context)=>context)
        await jobs().start(f.claim.lease);await jobs().publish(f.claim.lease,{state:'failed',messages:[{role:'assistant',content:'Failed'}],roomText:'Failed'})
        await tick(f.id);const paused=await flows().get(f.id);expect(paused.state).toBe('paused')
        await flows().control(f.id,'retry',paused.version);await tick(f.id)
        const next=(await jobs().claim('retry-inputs',60000,'room-cloud'))!,after=await jobs().withAuthorizedAttempt(next.lease,async(_c,context)=>context)
        expect(await savedInputs(after.workInputNodeId!)).toEqual(await savedInputs(f.consumer.id))
        expect(after.workInputNodeId).not.toBe(before.workInputNodeId);expect(after.workInputDigest).not.toBe(before.workInputDigest)
      })
      it('inherits the exact activation inputs across an authorized handoff',async()=>{
        const f=await chain(),target=await conversations().createAgent({name:'Downstream helper',harnessKind:'pi'})
        const provider=await models.forScope(aliceScope).create({name:'Helper model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
        await bindings().bind(target.id,0,provider.id,'model-a');await rooms().addAgent(f.room!.id,target.id)
        const settings=new PostgresRoomExecutionSettingsStore(database,aliceScope,models),current=await settings.get(f.room!.id,target.id)
        await settings.update(f.room!.id,target.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
        const original=await jobs().withAuthorizedAttempt(f.claim.lease,async(_c,context)=>context)
        await jobs().start(f.claim.lease);await jobs().sendToAgent(f.claim.lease,{toAgentRef:target.id,toolCallId:'input-handoff',intent:'request',content:'Check the assigned documents.'})
        await jobs().publish(f.claim.lease,output([]))
        const child=(await jobs().claim('input-helper',60000,'room-cloud'))!,context=await jobs().withAuthorizedAttempt(child.lease,async(_c,context)=>context)
        expect(context.workInputNodeId).toBe(original.workInputNodeId);expect(context.workInputDigest).toBe(original.workInputDigest)
      })
    })
    it('publishes receipts atomically, advances once, and exposes authorized downloads without blob references',async()=>{
      const f=await ready(),file=await receipt(),value=output([file])
      const results=await Promise.all([jobs().publish(f.claim.lease,value),jobs().publish(f.claim.lease,value)])
      expect(results.every(r=>r.state==='completed')).toBe(true);expect(await manifest(f.claim.job.id)).toEqual([file])
      await tick(f.id);await tick(f.id)
      const delivered=await node(f.id,'produce');expect(delivered.files).toHaveLength(1)
      expect(delivered.files[0]).toMatchObject({name:file.name,sha256:file.sha256,size:file.size});expect(JSON.stringify(delivered.files)).not.toContain('work-delivery/')
      expect((await node(f.id,'review')).state).toBe('ready')
      const work=(await flows().get(f.id)).work_item_id,url='/hub/work-items/'+work+'/files/'+delivered.files[0].id
      expect(await (await request(url,undefined,'GET',bobToken)).text()).toBe('Frozen agent report')
      expect((await flows().history(f.id)).items.filter(e=>e.kind==='node_completed'&&e.node_id===delivered.id)).toHaveLength(1)
      await expect(jobs().publish(f.claim.lease,output([]))).rejects.toMatchObject({statusCode:409})
      await expect(jobs().publish(f.claim.lease,output([await receipt('report.txt','Changed')]))).rejects.toMatchObject({statusCode:409})
      expect((await database.withScope(otherScope,c=>c.query('SELECT id FROM public.workflow_delivery_files'))).rows).toEqual([])
    })
    it('rolls back text, state and receipts together when the manifest cannot commit',async()=>{
      const f=await ready(),value=output([await receipt()])
      await owner.query("CREATE FUNCTION public.reject_delivery_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.delivery_files<>'[]'::jsonb THEN RAISE EXCEPTION 'fixture'; END IF; RETURN NEW; END $$; CREATE TRIGGER reject_delivery_fixture BEFORE UPDATE ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.reject_delivery_fixture()")
      try{
        await expect(jobs().publish(f.claim.lease,value)).rejects.toThrow('fixture')
        expect((await jobs().get(f.claim.job.id)).state).toBe('running');expect(await manifest(f.claim.job.id)).toEqual([])
        expect((await database.withScope(aliceScope,c=>c.query('SELECT id FROM public.team_room_messages WHERE execution_job_id=$1',[f.claim.job.id]))).rows).toHaveLength(0)
      }finally{await owner.query('DROP TRIGGER reject_delivery_fixture ON public.execution_jobs; DROP FUNCTION public.reject_delivery_fixture()')}
      expect((await jobs().publish(f.claim.lease,value)).state).toBe('completed')
    })
    it('keeps published receipts immutable even for the SQL runtime role',async()=>{
      const f=await ready();await jobs().publish(f.claim.lease,output([await receipt()]))
      for(const mutation of ["delivery_files='[]'::jsonb","result_hash=repeat('0',64)","attempt=attempt+1"])
        await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.execution_jobs SET '+mutation+' WHERE id=$1',[f.claim.job.id]))).rejects.toMatchObject({code:'23514'})
    })
    it('preserves completed deliveries while the workflow is paused and advances after resume',async()=>{
      const f=await ready();await flows().control(f.id,'pause',(await flows().get(f.id)).version)
      await jobs().publish(f.claim.lease,output([await receipt()]));await tick(f.id)
      expect((await node(f.id,'review')).state).toBe('waiting')
      await flows().control(f.id,'resume',(await flows().get(f.id)).version);await tick(f.id)
      expect((await node(f.id,'produce')).files).toHaveLength(1)
    })
    it.each(['cancel','revoke','revoke_restore','expire'] as const)('refuses late files after %s during blob storage',async(change)=>{
      const f=await ready(),outputs=new PostgresWorkOutputs(database,workspaceFiles,appBlobs)
      afterDeliveryPut=async()=>{
        if(change==='cancel')await flows().control(f.id,'cancel',(await flows().get(f.id)).version)
        else if(change==='revoke'||change==='revoke_restore'){
          await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'viewer'})
          if(change==='revoke_restore')await rooms().changeMember(f.room!.workspace_id,bob.id,2,{role:'member'})
        }
        else await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.claim.job.id])
      }
      const files=await outputs.collect(aliceScope,captureInput(f),reported())
      await jobs().publish(f.claim.lease,output(files)).catch(()=>{})
      expect((await jobs().get(f.claim.job.id)).state).not.toBe('completed');expect(await manifest(f.claim.job.id)).toEqual([])
      expect((await node(f.id,'produce')).files).toEqual([])
    })
    it('rejects private or unassigned room files and failed execution output',async()=>{
      const f=await fixture(true),file=await receipt()
      await expect(jobs().publish(f.claim.lease,output([file]))).rejects.toMatchObject({code:'23514'})
      expect((await jobs().get(f.job.id)).state).toBe('running')
      await expect(new PostgresWorkOutputs(database,workspaceFiles,appBlobs).collect(aliceScope,{...f.claim,signal:new AbortController().signal,deadlineAt:Date.now()+60000},reported())).rejects.toMatchObject({statusCode:409})
      await jobs().cancel(f.job.id)
      const g=await ready();await expect(jobs().publish(g.claim.lease,{...output([file]),state:'failed'})).rejects.toMatchObject({statusCode:422})
    })
    it('rejects another node job as the source of an agent delivery',async()=>{
      const f=await ready(),file=await receipt();await jobs().publish(f.claim.lease,output([file]));await tick(f.id)
      const n=await node(f.id,'produce'),other=await fixture(true)
      await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.workflow_delivery_files
        (id,organization_id,workspace_id,workflow_id,node_id,node_version,user_id,ordinal,name,blob_ref,sha256,size,source_job_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,1,'forged.txt',$8,$9,$10,$11)`,[randomUUID(),aliceScope.organizationId,f.room!.workspace_id,f.id,n.id,n.version-1,alice.id,file.ref,file.sha256,file.size,other.job.id]))).rejects.toMatchObject({code:'42501'})
    })
    it('keeps original and reworked file snapshots independent',async()=>{
      const f=await ready();await jobs().publish(f.claim.lease,output([await receipt()]));await tick(f.id)
      const first=await node(f.id,'produce'),review=await node(f.id,'review')
      await flows().complete(f.id,review.id,{version:review.version,action:'reject',message:'Revise the report'});await tick(f.id)
      const next=(await jobs().claim('rework-files',60000,'room-cloud'))!;await jobs().start(next.lease)
      await jobs().publish(next.lease,output([await receipt('report.txt','Revised')]));await tick(f.id)
      const history=(await flows().get(f.id)).nodes.filter(n=>n.station_id==='produce')
      expect(history.map(n=>n.files.length)).toEqual([1,1]);expect(history[0].files[0].id).toBe(first.files[0].id)
      expect(history[0].files[0].sha256).not.toBe(history[1].files[0].sha256)
    })
    it.each([false,true])('joins handoff results with stable names and enforces aggregate bounds (over limit: %s)',async(overLimit)=>{
      const f=await ready(),target=await conversations().createAgent({name:'File reviewer',harnessKind:'pi'})
      const provider=await models.forScope(aliceScope).create({name:'Review model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
      await bindings().bind(target.id,0,provider.id,'model-a');await rooms().addAgent(f.room!.id,target.id)
      const settings=new PostgresRoomExecutionSettingsStore(database,aliceScope,models),current=await settings.get(f.room!.id,target.id)
      await settings.update(f.room!.id,target.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
      expect(await jobs().sendToAgent(f.claim.lease,{toAgentRef:target.id,toolCallId:'file-handoff',intent:'request',content:'Check the report.'})).toMatchObject({ok:true})
      const file=await receipt(),files=overLimit?Array.from({length:60},(_,i)=>({...file,name:'report-'+i+'.txt'})):[file]
      await jobs().publish(f.claim.lease,output(files));await tick(f.id)
      expect((await node(f.id,'produce')).state).toBe('running')
      const child=(await jobs().claim('delivery-child',60000,'room-cloud'))!;await jobs().start(child.lease)
      await jobs().publish(child.lease,output(files));await tick(f.id)
      const delivered=await node(f.id,'produce')
      if(overLimit){expect(delivered).toMatchObject({state:'failed',failure_code:'delivery_limit_exceeded',files:[]});expect((await flows().get(f.id)).state).toBe('paused')}
      else{
        expect(delivered.files.map(file=>file.name)).toEqual(['1/report.txt','2/report.txt'])
        const rows=(await database.withScope(aliceScope,c=>c.query('SELECT source_job_id FROM public.workflow_delivery_files WHERE node_id=$1 ORDER BY ordinal',[delivered.id]))).rows
        expect(rows).toEqual([{source_job_id:f.claim.job.id},{source_job_id:child.job.id}]);expect((await node(f.id,'review')).state).toBe('ready')
      }
    })
    it.each([false,true])('accounts for an earlier retained writer owned by another requester (another worker: %s)',async(anotherWorker)=>{
      const f=await setup(),writerDriver=runtimeFixtureDriver(async input=>{
        await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'prior-draft',operation:{operation:'write',path:'report.txt',content:'Earlier draft'}})
      }),readerDriver=runtimeFixtureDriver()
      const make=(workerId:string,driver:typeof readerDriver)=>createPostgresCloudRuntime({database,models,provider:new WorkspaceToolProvider(),driverFactory:driver.factory,blobs:appBlobs,workerId,configuration:{
        workspaceRoot:fileRoot,providerKey:workerId,image:'tools@sha256:'+'a'.repeat(64),runtime:'runsc',quotaCommand:join(fileRoot,'fixture-quota'),capacity:4,idleMs:60000,pids:512}})
      const writer=make('old-writer',writerDriver),reader=anotherWorker?make('new-reader',readerDriver):writer
      const runner=(runtime:typeof writer,scope:TenantScope)=>new PostgresExecutionRunner(jobs(scope),{workerId:'retained-test',prepare:runtime.prepareFor(scope),collectFiles:runtime.collectFilesFor(scope),dispatchKind:'cloud'})
      try{
        const prior=await jobs(bobScope).enqueue({requestId:'prior-writer',target:{roomId:f.room!.id,agentId:f.agent.id},prompt:'Draft',roomCloud:{consentId:f.selected.consent_id!}})
        expect((await runner(writer,bobScope).runNext())?.state).toBe('completed')
        expect((await owner.query('SELECT state FROM public.execution_environments WHERE job_id=$1',[prior.id])).rows).toEqual([{state:'idle'}])
        const {run_id:id}=await flows().create(f.room!.id,f.input);await tick(id)
        const next=runner(reader,aliceScope)
        if(anotherWorker){
          // Alice cannot see Bob's job rows, but the durable working-directory fence still blocks preparation.
          expect((await database.withScope(aliceScope,c=>c.query('SELECT id FROM public.execution_jobs WHERE id=$1',[prior.id]))).rows).toEqual([])
          expect((await next.runNext())?.state).toBe('retry_wait');expect(readerDriver.submit).not.toHaveBeenCalled()
          await writer.close()
          const current=await node(id,'produce')
          await database.withScope(aliceScope,c=>c.query('UPDATE public.execution_jobs SET available_at=clock_timestamp() WHERE id=$1',[current.job_id]))
        }
        expect((await next.runNext())?.state).toBe('completed')
        expect((await owner.query('SELECT state FROM public.execution_environments WHERE job_id=$1',[prior.id])).rows).toEqual([{state:'destroyed'}])
        await tick(id);expect((await node(id,'produce')).files).toEqual([])
      }finally{await reader.close();if(reader!==writer)await writer.close()}
    },60000)
    it('collects only the assigned directory after the cloud environment is destroyed',async()=>{
      const f=await created();await tick(f.id)
      let active!:import('../services/postgresExecutionRunner.js').PostgresRuntimePreparation
      const provider=new WorkspaceToolProvider(),driver=runtimeFixtureDriver(async(input,_config,turn)=>{
        const path=turn.systemPrompt!.match(/\/workspace\/(deliveries\/[a-f0-9]{64})\//)![1]
        await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'write-draft',operation:{operation:'write',path:'report.txt',content:'Unpublished draft'}})
        // The collector must not read a still-running environment, even after a tool returns.
        await expect(runtime.collectFilesFor(aliceScope)(active,reported())).rejects.toMatchObject({statusCode:409})
        const context=await jobs().withAuthorizedTarget(input.runId,async(_c,context)=>context)
        const root=runtime.files.roomWorkingSource(context)
        mkdirSync(join(root,path,'final'));writeFileSync(join(root,path,'final','report.txt'),'Final snapshot')
        writeFileSync(join(root,'unrelated.txt'),'Unrelated')
      })
      const runtime=createPostgresCloudRuntime({database,models,provider,driverFactory:driver.factory,blobs:appBlobs,workerId:'output-test',configuration:{
        workspaceRoot:fileRoot,providerKey:'output-test',image:'tools@sha256:'+'a'.repeat(64),runtime:'runsc',quotaCommand:join(fileRoot,'fixture-quota'),capacity:4,idleMs:60000,pids:512}})
      try{
        const runner=new PostgresExecutionRunner(jobs(),{workerId:'output-test',prepare:input=>{active=input;return runtime.prepareFor(aliceScope)(input)},collectFiles:runtime.collectFilesFor(aliceScope),dispatchKind:'cloud'})
        const result=await runner.runNext();expect(result?.state).toBe('completed')
        expect((await owner.query('SELECT state FROM public.execution_environments WHERE job_id=$1',[result!.id])).rows).toEqual([{state:'destroyed'}])
        expect(await manifest(result!.id)).toEqual([expect.objectContaining({name:'final/report.txt',size:14})])
        await tick(f.id);const n=await node(f.id,'produce'),work=(await flows().get(f.id)).work_item_id
        expect(await (await request('/hub/work-items/'+work+'/files/'+n.files[0].id)).text()).toBe('Final snapshot')
      }finally{await runtime.close()}
    },60000)
  })
  it('rejects cycles, unsafe node configuration and a path without human review',async()=>{
    const f=await setup()
    for(const graph of [
      {...f.input.graph,edges:[...f.input.graph.edges,{from:'review',to:'produce'}]},
      {...f.input.graph,stations:f.input.graph.stations.map(s=>s.id==='produce'?{...s,target_workstation_id:'forged'}:s)},
      {stations:f.input.graph.stations.filter(s=>s.id!=='review'),edges:[{from:'start',to:'produce'},{from:'produce',to:'end'}]},
    ])expect((await request(f.path,{...f.input,graph})).status).toBe(422)
    expect((await flows().list(f.room!.id)).items).toHaveLength(0)
  })
  it('isolates workflows and keeps snapshots and history immutable for runtime roles',async()=>{
    const f=await created()
    await expect(flows(otherScope).get(f.id)).rejects.toMatchObject({statusCode:404})
    expect((await database.withScope(otherScope,c=>c.query('SELECT id FROM public.workflow_nodes'))).rows).toEqual([])
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.workflow_runs SET graph='{}'::jsonb WHERE id=$1",[f.id]))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query('DELETE FROM public.workflow_events WHERE workflow_id=$1',[f.id]))).rejects.toMatchObject({code:'42501'})
    await expect(flows(bobScope).control(f.id,'cancel',1)).rejects.toMatchObject({statusCode:404})
    await expect(maintenancePool.query('SELECT * FROM public.workflow_runs')).rejects.toMatchObject({code:'42501'})
    expect(await maintenance.workflowScopes()).toContainEqual(aliceScope)
  })
  it('dispatches once across schedulers and advances only after successful publication and human review',async()=>{
    const f=await created();await Promise.all(Array.from({length:4},()=>flows().reconcile()))
    expect((await node(f.id,'produce')).state).toBe('running');expect((await node(f.id,'review')).state).toBe('waiting')
    expect((await flows().history(f.id)).items.filter(e=>e.kind==='node_dispatched')).toHaveLength(1)
    await finish('completed','Actual delivery')
    await tick(f.id);const review=await node(f.id,'review');expect(review).toMatchObject({state:'ready',result:expect.stringContaining('Actual delivery')})
    expect((await request(f.path+'/'+f.id+'/nodes/'+review.id,{version:review.version,action:'complete',message:'Approved'},'POST',bobToken)).status).toBe(404)
    expect((await request(f.path+'/'+f.id+'/nodes/'+review.id,{version:review.version,action:'complete',message:'Approved'})).status).toBe(200)
    expect((await request(f.path+'/'+f.id+'/nodes/'+review.id,{version:review.version,action:'complete',message:'Approved'})).status).toBe(409)
    await tick(f.id);expect((await flows().get(f.id)).state).toBe('done')
  })
  it('records rejected rounds and redoes only the producer before requesting review again',async()=>{
    const f=await created();await tick(f.id);await finish();await tick(f.id)
    const review=await node(f.id,'review')
    await flows().complete(f.id,review.id,{version:review.version,action:'reject',message:'Add evidence.'})
    await tick(f.id);expect(await node(f.id,'produce')).toMatchObject({state:'running',round:2});expect((await node(f.id,'review')).round).toBe(2)
    const jobId=(await node(f.id,'produce')).job_id!
    expect((await database.withScope(aliceScope,c=>c.query('SELECT prompt FROM public.execution_jobs WHERE id=$1',[jobId]))).rows[0].prompt).toContain('Add evidence.')
    await finish('completed','Revised with evidence');await tick(f.id)
    const second=await node(f.id,'review');await flows().complete(f.id,second.id,{version:second.version,action:'complete',message:'Accepted'})
    await tick(f.id);expect((await flows().get(f.id)).state).toBe('done')
    expect((await flows().get(f.id)).nodes.filter(n=>n.station_id==='review').map(n=>n.state)).toEqual(['rejected','completed'])
  })
  it('does not advance a terminal ledger entry without an atomic published delivery',async()=>{
    const f=await created();await tick(f.id)
    const claim=(await jobs().claim('unpublished',60000,'room-cloud'))!;await jobs().start(claim.lease);await jobs().complete(claim.lease)
    await tick(f.id);expect((await node(f.id,'review')).state).toBe('waiting')
    expect((await flows().get(f.id)).state).toBe('running')
  })
  it('waits for every parallel predecessor and preserves a busy node without duplicate dispatch',async()=>{
    const f=await setup(),stations=[{id:'start',name:'Start',type:'start'},{id:'fork',name:'Fork',type:'parallel_gateway'},
      ...['a','b'].map(id=>({id,name:id,type:'agent_task',actor_agent:f.agent.id,hint:'Produce '+id})),{id:'join',name:'Join',type:'parallel_gateway'},
      {id:'summary',name:'Summary',type:'human_task',actor_user:alice.username,hint:'Combine both reports'},{id:'end',name:'End',type:'end'}]
    const edges=[{from:'start',to:'fork'},...['a','b'].flatMap(id=>[{from:'fork',to:id},{from:id,to:'join'}]),{from:'join',to:'summary'},{from:'summary',to:'end'}]
    const {run_id:id}=await flows().create(f.room!.id,{...f.input,graph:{stations,edges}});await tick(id)
    expect((await node(id,'b')).state).toBe('ready');await finish('completed','Report A');await tick(id)
    expect((await node(id,'summary')).state).toBe('waiting');await finish('completed','Report B');await tick(id)
    expect(await node(id,'summary')).toMatchObject({state:'ready',result:expect.stringContaining('Report A')})
    expect((await node(id,'summary')).result).toContain('Report B')
    expect((await flows().history(id)).items.filter(e=>e.kind==='node_dispatched')).toHaveLength(2)
  })
  it('pauses future advancement with CAS while admitted work can finish',async()=>{
    const f=await created();await tick(f.id);const run=await flows().get(f.id)
    const results=await Promise.all(Array.from({length:2},()=>request(f.path+'/'+f.id+'/control',{version:run.version,action:'pause'})))
    expect(results.map(r=>r.status).sort()).toEqual([200,409])
    await finish();await tick(f.id);expect((await node(f.id,'review')).state).toBe('waiting')
    const paused=await flows().get(f.id);await flows().control(f.id,'resume',paused.version);await tick(f.id)
    expect((await node(f.id,'review')).state).toBe('ready')
  })
  it('cancels a leased node before execution and retains its audit records',async()=>{
    const f=await created();await tick(f.id);const claim=(await jobs().claim('leased-workflow',60000,'room-cloud'))!
    const run=await flows().get(f.id);await flows().control(f.id,'cancel',run.version)
    expect((await jobs().get(claim.lease.jobId)).state).toBe('cancelled')
    await expect(jobs().start(claim.lease)).rejects.toMatchObject({statusCode:409})
    expect((await flows().get(f.id)).state).toBe('cancelled');expect((await flows().history(f.id)).items.some(e=>e.kind==='cancel')).toBe(true)
    await tick(f.id);expect((await node(f.id,'review')).state).toBe('cancelled')
  })
  it('freezes consent and never adopts a replacement grant automatically',async()=>{
    const f=await created()
    await f.settings.update(f.room!.id,f.agent.id,{version:f.selected.version,member_grant_id:f.selected.member_grant_id,enabled:true,read_only:true,permission_mode:'request'})
    await tick(f.id);const run=await flows().get(f.id);expect(run).toMatchObject({state:'paused',blocked_reason:'authorization_changed'})
    await expect(flows().control(f.id,'resume',run.version)).rejects.toMatchObject({statusCode:409})
    expect((await node(f.id,'produce')).job_id).toBeNull()
  })
  it('pauses a failed node and requires an explicit new round to retry',async()=>{
    const f=await created();await tick(f.id);await finish('failed');await tick(f.id)
    const run=await flows().get(f.id);expect(run).toMatchObject({state:'paused',blocked_reason:'node_failed'})
    await expect(flows().control(f.id,'resume',run.version)).rejects.toMatchObject({statusCode:409})
    await flows().control(f.id,'retry',run.version);await tick(f.id);await finish();await tick(f.id)
    expect((await flows().get(f.id)).nodes.filter(n=>n.station_id==='produce').map(n=>n.state)).toEqual(['failed','completed'])
    expect((await node(f.id,'review')).state).toBe('ready')
  })
  it('lets another assigned human submit without granting workflow ownership',async()=>{
    const f=await setup();f.input.graph.stations.find(s=>s.id==='review')!.actor_user=bob.username
    const {run_id:id}=await flows().create(f.room!.id,f.input);await tick(id);await finish();await tick(id)
    const review=await node(id,'review')
    await expect(flows().complete(id,review.id,{version:review.version,action:'complete',message:'Not my task'})).rejects.toMatchObject({statusCode:404})
    await flows(bobScope).complete(id,review.id,{version:review.version,action:'complete',message:'Reviewed by Bob'})
    await tick(id);expect((await flows().get(id)).state).toBe('done')
  })
  it('a fresh dispatcher discovers persisted workflows and resumes after HTTP-side human review',async()=>{
    const f=await created();const first=await publicWorker(runtimeFixtureDriver().factory)
    await eventually(async()=>(await node(f.id,'review')).state==='ready',30000)
    await first.dispatcher.close();const review=await node(f.id,'review')
    await flows().complete(f.id,review.id,{version:review.version,action:'complete',message:'Approved after restart'})
    await publicWorker(runtimeFixtureDriver().factory);await eventually(async()=>(await flows().get(f.id)).state==='done',30000)
    expect((await flows().history(f.id)).items.filter(e=>e.kind==='node_dispatched')).toHaveLength(1)
  },70000)
  it.each([{state:'done',checking:false,pausedSource:false},{state:'cancelled',checking:false,pausedSource:false},{state:'done',checking:true,pausedSource:false},
    {state:'done',checking:false,pausedSource:true}] as const)('withdraws workflow-linked follow-ups when work is $state (checking: $checking, paused: $pausedSource)',async({state,checking,pausedSource})=>{
    const f=await created();await tick(f.id)
    const claim=(await jobs().claim('workflow-followup',60000,'room-cloud'))!;await jobs().start(claim.lease)
    if(pausedSource)await flows().control(f.id,'pause',(await flows().get(f.id)).version)
    const plans=new PostgresScheduleStore(database,aliceScope,postgresScheduleTiming)
    const followup=await plans.invokeFollowup(claim.lease,'workflow-check',{action:'create',title:'Check review',instructions:'Check whether the report still needs review.',due_at:new Date(Date.now()+3600000).toISOString()})
    expect((await plans.followups({roomId:f.room!.id})).items[0].work).toMatchObject({id:f.id,title:f.input.title})
    await jobs().publish(claim.lease,{state:'completed',messages:[{role:'assistant',content:'Ready'}],roomText:'Ready'})
    if(pausedSource)await flows().control(f.id,'resume',(await flows().get(f.id)).version)
    await tick(f.id)
    await database.withScope(aliceScope,c=>c.query('UPDATE public.execution_schedules SET next_run_at=clock_timestamp() WHERE id=$1',[followup.id]))
    await plans.fireDue();const queued=(await database.withScope(aliceScope,c=>c.query('SELECT job_id FROM public.execution_schedule_runs WHERE schedule_id=$1',[followup.id]))).rows[0].job_id
    expect((await jobs().get(queued)).state).toBe('queued')
    if(checking){const active=(await jobs().claim('workflow-checking',60000,'room-cloud'))!;expect(active.lease.jobId).toBe(queued);await jobs().start(active.lease)}
    if(state==='done'){
      const review=await node(f.id,'review');await flows().complete(f.id,review.id,{version:review.version,action:'complete',message:'Accepted'});await tick(f.id)
    }else await flows().control(f.id,'cancel',(await flows().get(f.id)).version)
    expect((await jobs().get(queued)).state).toBe(checking?'cancel_requested':'cancelled')
    expect((await plans.followups({roomId:f.room!.id})).items[0].status).toBe('cancelled')
    expect((await flows().get(f.id)).state).toBe(state)
  })
  it('advances human-only workflows while cloud dispatch is unavailable',async()=>{
    const f=await setup(),graph={stations:[f.input.graph.stations[0],{id:'human',name:'Manual task',type:'human_task',actor_user:alice.username,hint:'Submit report'},f.input.graph.stations[3]],edges:[{from:'start',to:'human'},{from:'human',to:'end'}]}
    const {run_id:id}=await flows().create(f.room!.id,{...f.input,graph});await flows().reconcile(8,false)
    const task=await node(id,'human');expect(task.state).toBe('ready')
    await flows().complete(id,task.id,{version:task.version,action:'complete',message:'Done'})
    await database.withScope(aliceScope,c=>c.query('UPDATE public.workflow_runs SET next_check_at=clock_timestamp() WHERE id=$1',[id]))
    await flows().reconcile(8,false);expect((await flows().get(id)).state).toBe('done')
  })
  it('keeps large Unicode upstream results within the execution byte limit without losing task instructions',async()=>{
    const f=await setup(),goal='文'.repeat(8000),hint='任'.repeat(4000),delivery='果'.repeat(15996)+'😀🙂'
    const graph={stations:[f.input.graph.stations[0],{id:'source',name:'Input',type:'human_task',actor_user:alice.username,hint:'Provide input'},
      {...f.input.graph.stations[1],hint},...f.input.graph.stations.slice(2)],edges:[{from:'start',to:'source'},{from:'source',to:'produce'},{from:'produce',to:'review'},{from:'review',to:'end'}]}
    const {run_id:id}=await flows().create(f.room!.id,{...f.input,description:goal,graph});await tick(id)
    const source=await node(id,'source');await flows().complete(id,source.id,{version:source.version,action:'complete',message:delivery});await tick(id)
    const task=await node(id,'produce');expect(task.state).toBe('running')
    const prompt=(await database.withScope(aliceScope,c=>c.query('SELECT prompt FROM public.execution_jobs WHERE id=$1',[task.job_id]))).rows[0].prompt as string
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(65536);expect(prompt).toContain(goal);expect(prompt).toContain(hint)
    expect(prompt).toContain('😀🙂');expect(prompt).not.toContain('\ufffd')
    const listed=(await flows().list(f.room!.id)).items.find(r=>r.id===id)!
    expect(listed.nodes.find(n=>n.id===task.id)).toMatchObject({state:'running',assignee:f.agent.name})
  })
  it('pauses an archived workspace and still permits explicit cancellation',async()=>{
    const f=await created(),space=await rooms().getWorkspace(f.room!.workspace_id)
    await rooms().updateWorkspace(space.id,space.version,{status:'archived'})
    await tick(f.id);const run=await flows().get(f.id);expect(run.state).toBe('paused')
    await flows().control(f.id,'cancel',run.version);expect((await flows().get(f.id)).state).toBe('cancelled')
  })
  it('uses database time for dispatch even when a worker clock is behind',async()=>{
    const f=await created()
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.now()-86400000)
    try{await flows().reconcile();expect((await node(f.id,'produce')).state).toBe('running')}
    finally{vi.useRealTimers()}
  })
  it.each(['complete','cancel'] as const)('waits for its handoff descendants and supports %s',async action=>{
    const f=await created(),target=await conversations().createAgent({name:'Workflow helper',harnessKind:'pi'})
    const provider=await models.forScope(aliceScope).create({name:'Helper model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await bindings().bind(target.id,0,provider.id,'model-a');await rooms().addAgent(f.room!.id,target.id)
    const settings=new PostgresRoomExecutionSettingsStore(database,aliceScope,models),current=await settings.get(f.room!.id,target.id)
    await settings.update(f.room!.id,target.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    await tick(f.id);const claim=(await jobs().claim('workflow-handoff',60000,'room-cloud'))!;await jobs().start(claim.lease)
    await jobs().sendToAgent(claim.lease,{toolCallId:'workflow-handoff',toAgentRef:target.id,intent:'request',content:'Verify the report.'})
    await jobs().publish(claim.lease,{state:'completed',messages:[{role:'assistant',content:'Produced report'}],roomText:'Produced report'})
    await tick(f.id);expect((await node(f.id,'review')).state).toBe('waiting')
    if(action==='complete'){
      await finish('completed','Verified by helper');await tick(f.id)
      expect(await node(f.id,'review')).toMatchObject({state:'ready',result:expect.stringContaining('Verified by helper')})
    }else{
      await flows().control(f.id,'cancel',(await flows().get(f.id)).version)
      expect(await jobs().claim('cancelled-helper',60000,'room-cloud')).toBeNull()
    }
  })
})

describe('PostgreSQL public room cloud execution',()=>{
  it.each([false,true])('derives group network access from the server when a two-mode client omits the checkbox (network=%s)',async(network)=>{
    cloudNetworkAvailable=network
    try{
      const f=await fixture(false,false)
      const response=await request('/hub/rooms',{name:'Two-mode permissions',agent_ids:[f.agent.id],authorize_agent_execution:true})
      expect(response.status).toBe(201)
      const room=await response.json()
      expect(await (await request('/hub/rooms/'+room.id+'/execution/agents/'+f.agent.id)).json()).toMatchObject({read_only:false,permission_mode:'request',network_enabled:network,ready:true})
    }finally{cloudNetworkAvailable=false}
  })
  it('keeps official and custom portraits consistent across PostgreSQL agents, rooms and member views',async()=>{
    const custom='data:image/png;base64,Y3VzdG9t'
    const agents=[]
    for(const [name,avatarDataUrl] of Object.entries({...officialAvatars,custom})){
      agents.push(await conversations().createAgent({name,harnessKind:'pi',avatarDataUrl}))
    }
    const room=await rooms().createRoom({name:'Portraits',userIds:[bob.id],agentIds:agents.map(a=>a.id)})
    await identity.updateAvatar(bob.id,custom)
    try{
      for(const summary of [true,false]){
        const suffix=summary?'?view=summary':''
        const list=await (await request('/agents'+suffix)).json()
        const roomsPage=await (await request('/hub/rooms'+suffix,undefined,'GET',bobToken)).json()
        const tiles=roomsPage.items.find((r:any)=>r.id===room.id).avatar_members
        expect(tiles).toHaveLength(4)
        expect(tiles.find((m:any)=>m.id===bob.publicId).avatar_data_url).toBe(custom)
        for(const agent of agents){
          const official=agent.name!=='custom'
          const data=official&&summary?null:agent.avatarDataUrl
          const item=list.items.find((a:any)=>a.id===agent.id)
          expect(item.avatarDataUrl).toBe(data)
          expect(item.avatarAsset).toBe(official?agent.name:undefined)
        }
        for(const tile of tiles.filter((m:any)=>m.kind==='agent')){
          const item=list.items.find((a:any)=>a.id===tile.id)
          expect(tile.avatar_asset).toBe(item.avatarAsset)
          expect(tile.avatar_data_url).toBe(item.avatarDataUrl)
        }
      }
      const roster=await (await request('/hub/rooms/'+room.id+'/members',undefined,'GET',bobToken)).json()
      expect(roster.items.find((m:any)=>m.subject_id===bob.publicId).user.avatar_data_url).toBe(custom)
      for(const agent of agents){
        const member=roster.items.find((m:any)=>m.subject_id===agent.id).agent
        expect(member.avatarDataUrl).toBe(agent.name==='custom'?custom:null)
        expect(member.avatarAsset).toBe(agent.name==='custom'?undefined:agent.name)
        expect(member.harnessConfigJson).toBeUndefined()
      }
      await rooms().changeMember(room.workspace_id,bob.id,1,{remove:true})
      expect(await database.withScope(bobScope,async c=>(await c.query('SELECT * FROM public.synbeat_room_member_portraits($1,$2,true)',[room.id,[alice.publicId]])).rows)).toEqual([])
    }finally{await identity.updateAvatar(bob.id,bob.avatarDataUrl??null)}
  })
  it('commits room membership and initial execution consent together and projects member avatars',async()=>{
    const f=await fixture(false,false),created=await request('/hub/rooms',{name:'Avatars and consent',user_ids:[bob.id],agent_ids:[f.agent.id],authorize_agent_execution:true})
    expect(created.status).toBe(201)
    const room=await created.json(),base='/hub/rooms/'+room.id
    expect(room.avatar_members).toMatchObject([{kind:'human'},{kind:'agent',id:f.agent.id},{kind:'human'}])
    expect((await (await request(base,undefined,'GET',bobToken)).json()).avatar_members).toEqual(room.avatar_members)
    const route=base+'/execution/agents/'+f.agent.id
    const settings=await (await request(route)).json()
    expect(settings).toMatchObject({ready:true,enabled:true,read_only:false,permission_mode:'request',network_enabled:false,version:1})
    expect((await (await request(route,undefined,'GET',bobToken)).json()).can_configure).toBe(false)
    await new PostgresAgentMemoryStore(database,aliceScope).update(f.agent.id,'- Shared convention.',0)
    const selection=await request(base+'/members/agent/'+f.agent.id+'/assets',{
      version:1,grant_id:settings.member_grant_id,memory_entries:['Shared convention.'],portable_skill_ids:[],
    },'PATCH')
    expect(selection.status).toBe(200)
    const updated=await (await request(route)).json()
    expect(updated).toMatchObject({ready:true,enabled:true,version:2})
    expect(updated.consent_id).not.toBe(settings.consent_id)
    const unconfigured=await conversations().createAgent({name:'Missing model',harnessKind:'pi'})
    expect((await request(base+'/members',{subject_type:'agent',subject_id:unconfigured.id,authorize_execution:true})).status).toBe(409)
    expect((await rooms().agents(room.id)).map(agent=>agent.agent_id)).toEqual([f.agent.id])
  })
  it('rejects removed join permission fields and defaults an owner invite to request mode',async()=>{
    const f=await fixture(false,false),room=await rooms().createRoom({name:'Invite permissions'})
    const base='/hub/rooms/'+room.id,member={subject_type:'agent',subject_id:f.agent.id}
    expect((await request(base+'/members',{...member,authorize_execution:{read_only:false,permission_mode:'full',network_enabled:true}})).status).toBe(422)
    expect((await rooms().agents(room.id))).toHaveLength(0)
    expect((await request(base+'/members',{...member,authorize_execution:true})).status).toBe(201)
    expect(await (await request(base+'/execution/agents/'+f.agent.id)).json()).toMatchObject({read_only:false,permission_mode:'request',ready:true,version:1})
  })
  it('projects the steward and other members in a multi-agent team avatar',async()=>{
    const a=await fixture(false,false),b=await fixture(false,false)
    const response=await request('/hub/rooms',{name:'Montage',conversation_kind:'agent_team',
      agent_ids:[a.agent.id,b.agent.id],steward_agent_id:b.agent.id,authorize_agent_execution:true})
    expect(response.status).toBe(201)
    expect((await response.json()).avatar_members).toMatchObject([{kind:'agent',id:b.agent.id},{kind:'agent',id:a.agent.id}])
  })
  it('projects live room output and exact final publication for chat navigation',async()=>{
    const f=await configured();taskAdmissionAvailable=true
    const job=await submit(f),claim=(await jobs().claim('room-progress',60_000,'room-cloud'))!
    expect(claim.job.id).toBe(job.id);expect((await jobs().start(claim.lease)).continueExecution).toBe(true)
    const progress=new PostgresPrivateTaskStore(database,aliceScope)
    await progress.writeProgress(claim.lease,1,[{role:'assistant',content:'Working in the room'}],'running')
    const current=await task(f,job.id,bobScope)
    expect(current).toMatchObject({state:'running',started_at:expect.any(String),published_room_message_id:null,
      snapshot:{output:'Working in the room'}})
    const finished=await jobs().publish(claim.lease,{state:'completed',roomText:'Done',messages:[{role:'assistant',content:'Working in the room'},{role:'toolCall',toolName:'read',toolCallId:'read',content:'{}'},{role:'toolResult',toolName:'read',toolCallId:'read',content:'ok'},{role:'assistant',content:'Done'}]})
    expect(await task(f,job.id,bobScope)).toMatchObject({state:'completed',ended_at:expect.any(String),published_room_message_id:finished.published_room_message_id,snapshot:{final_text:'Done',events:expect.arrayContaining([{kind:'text',text:'Working in the room'},{kind:'text',text:'Done'}])}})
    expect(await rooms().getMessage(f.room!.id,finished.published_room_message_id!)).toMatchObject({
      reply_to_message_id:job.request_message_id,metadata:{runtime_run_id:job.id}})
  })
  async function configured(mode:'full'|'request'='full'){
    const f=await fixture(true,false,{privateMemory:'- Private owner only.\n- Shared group fact.',memoryEntries:['Shared group fact.']})
    await jobs().cancel(f.job.id)
    const path='/hub/rooms/'+f.room!.id+'/execution',url=path+'/agents/'+f.agent.id
    const current=await (await request(url,undefined,'GET',bobToken)).json()
    const body={version:current.version,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:mode}
    const response=await request(url,body,'PUT',bobToken)
    expect(response.status).toBe(200)
    const selected=await response.json()
    return {...f,path,url,selected,body:{request_id:randomBytes(12).toString('hex'),agent_id:f.agent.id,message:'public room task',expected_consent_id:selected.consent_id}}
  }
  async function submit(f:Awaited<ReturnType<typeof configured>>){
    const response=await request(f.path+'/tasks',f.body)
    if(response.status!==201)throw new Error('Room admission failed '+response.status+': '+await response.text())
    return await response.json() as import('@synbeat/core/postgres').RoomExecutionTask
  }
  const task=(f:Awaited<ReturnType<typeof configured>>,id:string,scope=aliceScope)=>new PostgresRoomTaskStore(database,scope).get(f.room!.id,id)
  it('omits archived room activity without hiding other work or breaking revision polls',async()=>{
    taskAdmissionAvailable=true
    const visible=await configured(),archiving=await configured()
    const first=await submit(visible),lease=(await jobs().claim('first-room',120_000,'room-cloud'))!
    expect(lease.job.id).toBe(first.id)
    await jobs().start(lease.lease)
    const second=await submit(archiving),next=(await jobs().claim('second-room',120_000,'room-cloud'))!
    expect(next.job.id).toBe(second.id)
    await jobs().start(next.lease)
    const poll=async(revision?:string)=>{
      const response=await request('/hub/room-activity'+(revision?'?revision='+revision:''))
      expect(response.status).toBe(200)
      return response.json()
    }
    const before=await poll()
    expect(before.items).toHaveLength(2)
    const space=await rooms().getWorkspace(archiving.room!.workspace_id)
    const archived=await rooms().updateWorkspace(space.id,space.version,{status:'archived'})
    const after=await poll(before.revision)
    expect(after.revision).not.toBe(before.revision)
    expect(after.items).toEqual([expect.objectContaining({id:first.id,state:'running'})])
    expect(await poll(after.revision)).toMatchObject({unchanged:true,items:[],revision:after.revision})
    // The newest task belongs to the archive. It must not use up a slot in a limited batch.
    const limited=await database.withScope(aliceScope,c=>c.query('SELECT public.synbeat_room_activity(1) AS task'))
    expect(limited.rows.map(r=>r.task.id)).toEqual([first.id])
    await expect(new PostgresApprovalStore(database,aliceScope).pending({roomId:archiving.room!.id})).rejects.toMatchObject({statusCode:404})
    const other=await rooms().getWorkspace(visible.room!.workspace_id)
    await rooms().updateWorkspace(other.id,other.version,{status:'archived'})
    const empty=await poll(after.revision)
    expect(empty.items).toEqual([])
    expect(empty.revision).not.toBe(after.revision)
    await rooms().updateWorkspace(space.id,archived.version,{status:'active'})
    expect((await poll(empty.revision)).items).toEqual([expect.objectContaining({id:second.id,state:'running'})])
  },30_000)
  it('keeps live approvals in room activity and rechecks them after a decision',async()=>{
    taskAdmissionAvailable=true
    const f=await configured('request'),job=await submit(f)
    const claim=(await jobs().claim('room-activity-approval',120_000,'room-cloud'))!
    await jobs().start(claim.lease)
    const context=await grants().inspect(claim.lease)
    const store=new PostgresApprovalStore(database,aliceScope)
    const input={id:randomUUID(),sessionId:context.systemSessionId,actionDigest:'a'.repeat(64),toolName:'write_file',
      toolInput:{path:'test.txt'},severity:'medium' as const,summary:'Check file',timeoutMs:60_000}
    await store.create(claim.lease,input)
    const before=await (await request('/hub/room-activity')).json()
    expect(before.items).toMatchObject([{id:job.id,snapshot:{phase:'waiting-approval',approvals:[{id:input.id,summary:input.summary}]}}])
    await store.decide(input.id,'rejected',undefined,{roomId:f.room!.id})
    const after=await (await request('/hub/room-activity?revision='+before.revision)).json()
    expect(after.items).toMatchObject([{id:job.id,snapshot:{approvals:[]}}])
    expect(after.revision).not.toBe(before.revision)
  })
  it('shows running room activity to viewers without requesting approval access',async()=>{
    taskAdmissionAvailable=true
    const f=await configured(),job=await submit(f)
    const claimed=(await jobs().claim('viewer-activity',60_000,'room-cloud'))!
    await jobs().start(claimed.lease)
    await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'viewer'})
    const response=await request('/hub/room-activity',undefined,'GET',bobToken)
    expect(response.status).toBe(200)
    expect((await response.json()).items).toEqual([expect.objectContaining({id:job.id,can_control:false,snapshot:expect.objectContaining({approvals:[]})})])
    await expect(new PostgresApprovalStore(database,bobScope).pending({roomId:f.room!.id})).rejects.toMatchObject({statusCode:404})
  })
  it('distinguishes first room preparation from retries even with a saved preparation snapshot',async()=>{
    taskAdmissionAvailable=true
    const f=await configured(),submitted=await submit(f)
    expect(await task(f,submitted.id)).toMatchObject({state:'queued',attempt:0,snapshot:{phase:'queued'}})
    const claimed=(await jobs().claim('room-preparation',60_000,'room-cloud'))!
    expect(claimed.job.id).toBe(submitted.id)
    expect(await task(f,submitted.id)).toMatchObject({state:'queued',attempt:1,snapshot:{phase:'preparing'}})
    await new PostgresPrivateTaskStore(database,aliceScope).writeProgress(claimed.lease,1,[],'preparing')
    await jobs().fail(claimed.lease,'runtime_unavailable')
    expect(await task(f,submitted.id)).toMatchObject({state:'queued',attempt:1,snapshot:{phase:'retrying'}})
    const stopped=await request(f.path+'/tasks/'+submitted.id+'/control',{type:'cancel'})
    expect(stopped.status).toBe(200)
    expect(await stopped.json()).toMatchObject({state:'cancelled',snapshot:{phase:'cancelled'}})
  })
  it('retries a stopped SQL room task once with current consent and preserves the original task',async()=>{
    taskAdmissionAvailable=true
    const f=await configured(),original=await submit(f)
    await new PostgresRoomTaskStore(database,aliceScope).control(f.room!.id,original.id,'cancel')
    expect((await task(f,original.id)).can_retry).toBe(true)
    const path=f.path+'/tasks/'+original.id+'/retry',body={request_id:'manual-room-retry',expected_consent_id:f.selected.consent_id}
    const results=await Promise.all([request(path,body),request(path,body)])
    expect(results.map(r=>r.status)).toEqual([201,201])
    const copies=await Promise.all(results.map(r=>r.json()))
    expect(copies[0].id).toBe(copies[1].id);expect(copies[0].id).not.toBe(original.id)
    expect((await task(f,original.id)).state).toBe('cancelled')
    expect((await task(f,original.id)).can_retry).toBe(false)
    expect((await request(path,{...body,request_id:'second-manual-retry'})).status).toBe(409)
    expect((await request(path,{...body,request_id:'other-owner'},'POST',bobToken)).status).not.toBe(201)
    expect((await request(path,body)).status).toBe(201)
  })
  it('allows a current group manager to retry a stopped SQL room task under their own authority',async()=>{
    taskAdmissionAvailable=true
    const f=await configured(),original=await submit(f),path=f.path+'/tasks/'+original.id+'/retry'
    await new PostgresRoomTaskStore(database,aliceScope).control(f.room!.id,original.id,'cancel')
    const body={request_id:'manager-room-retry',expected_consent_id:f.selected.consent_id}
    expect((await request(path,body,'POST',bobToken)).status).toBe(404)
    await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'manager'})
    expect((await task(f,original.id,bobScope)).can_retry).toBe(true)
    const retried=await request(path,body,'POST',bobToken)
    expect(retried.status,await retried.clone().text()).toBe(201)
    const current=await retried.json()
    expect((await jobs(bobScope).get(current.id)).state).toBe('queued')
    expect((await request(path,body,'POST',bobToken)).status).toBe(201)
    expect((await task(f,original.id)).can_retry).toBe(false)
  })
  it('rejects SQL room retries after consent is revoked',async()=>{
    taskAdmissionAvailable=true
    const f=await configured(),original=await submit(f)
    await new PostgresRoomTaskStore(database,aliceScope).control(f.room!.id,original.id,'cancel')
    const updated=await request(f.url,{version:f.selected.version,member_grant_id:f.selected.member_grant_id,enabled:false,read_only:false,permission_mode:'full'},'PUT',bobToken)
    expect(updated.status).toBe(200)
    const path=f.path+'/tasks/'+original.id+'/retry'
    expect((await request(path,{request_id:'stale-room-retry',expected_consent_id:f.selected.consent_id})).status).not.toBe(201)
  })
  it('passes a mentioned room attachment to the read-only worker at its shared path',async()=>{
    const f=await configured()
    expect((await request(f.url,{version:f.selected.version,member_grant_id:f.selected.member_grant_id,enabled:true,read_only:true,permission_mode:'request'},'PUT',bobToken)).status).toBe(200)
    taskAdmissionAvailable=true
    const upload=new FormData();upload.set('request_id','attachment-before-mention');upload.set('message','')
    upload.append('files',new File(['earlier upload'],'先前上传.txt',{type:'text/plain'}))
    const previous=await fetch(origin+'/api/hub/rooms/'+f.room!.id+'/messages',{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:upload})
    expect(previous.status).toBe(201)
    const earlierAttachment=(await previous.json()).metadata.attachments[0]
    const form=new FormData();form.set('request_id','mention-with-attachment');form.set('message','@'+f.agent.name+' 请读取附件')
    form.append('files',new File(['room attachment bytes'],'资料.txt',{type:'text/plain'}))
    const sent=await fetch(origin+'/api/hub/rooms/'+f.room!.id+'/messages',{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:form})
    expect(sent.status).toBe(201)
    const message=await sent.json(),attachment=message.metadata.attachments[0]
    const driver=runtimeFixtureDriver(async input=>{
      const read=await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'uploaded-room-attachment',
        operation:{operation:'read',path:'/team/'+attachment.path.replace(/^shared\//,'')}})
      expect(read.output).toBe('room attachment bytes')
    })
    await publicWorker(driver.factory)
    const jobs=(await (await request(f.path+'/tasks')).json()).items
    expect(jobs).toMatchObject([{request_message_id:message.id}])
    await eventually(async()=> ['completed','failed','interrupted','cancelled'].includes((await task(f,jobs[0].id)).state))
    expect(await task(f,jobs[0].id)).toMatchObject({state:'completed',error:''})
    expect(jobs[0].message).toContain('/team/'+attachment.path.replace(/^shared\//,''))
    expect(driver.request.query.split('/team/'+attachment.path.replace(/^shared\//,''))).toHaveLength(2)
    expect(JSON.stringify(driver.request.history)).toContain('/team/'+earlierAttachment.path.replace(/^shared\//,''))
    expect((await rooms().chatMessages(f.room!.id)).items.at(-1)).toMatchObject({reply_to_message_id:message.id})
  })
  it('persists a structured room mention of another human member',async()=>{
    const room=await rooms().createRoom({name:'Planning'}),path='/hub/rooms/'+room.id+'/messages'
    taskAdmissionAvailable=true
    const pick={start:4,kind:'user',id:bob.publicId}
    const body={text:'大家好 @'+bob.username+' 请看一下',request_id:'picked-colleague',mentions:[pick]}
    expect((await request(path,body)).status).toBe(422)
    await rooms().addMember(room.workspace_id,bob.id)
    const response=await request(path,body)
    expect(response.status).toBe(201)
    const saved=await response.json()
    expect(saved.mentions).toMatchObject([pick])
    expect((await (await request(path+'/'+saved.id)).json()).mentions).toEqual(saved.mentions)
  })
  it('validates structured room mentions against the roster and reports unknown names',async()=>{
    const f=await configured(),path='/hub/rooms/'+f.room!.id+'/messages'
    taskAdmissionAvailable=true
    const body={text:'@'+f.agent.name+'，@不存在的群成员',request_id:'picked',mentions:[{start:0,kind:'agent',id:f.agent.id}]}
    expect((await request(path,{...body,mentions:[{start:1,kind:'agent',id:f.agent.id}]})).status).toBe(422)
    expect((await request(path,{...body,mentions:[{start:0,kind:'agent',id:'other'}]})).status).toBe(422)
    const response=await request(path,body)
    expect(response.status).toBe(201)
    const saved=await response.json()
    expect(saved.unrecognized_mentions).toEqual(['不存在的群成员'])
    expect(saved.mentions[0]).toMatchObject({kind:'agent',id:f.agent.id,start:0})
    expect((await (await request(path+'/'+saved.id)).json()).mentions).toEqual(saved.mentions)
    expect((await request(path,body)).status).toBe(201)
    expect((await (await request(f.path+'/tasks')).json()).items).toMatchObject([{agent_id:f.agent.id}])
  })
  it('dispatches a chat mention once and quotes its exact request when publishing',async()=>{
    const f=await configured(),path='/hub/rooms/'+f.room!.id+'/messages'
    const sent=await request(path,{request_id:'plain',text:'Plain group chat'})
    expect(sent.status).toBe(201)
    const body={request_id:'mention',text:'@'+f.agent.name+'，请处理',reply_to_message_id:(await sent.json()).id}
    expect((await request(path,body)).status).toBe(409)
    taskAdmissionAvailable=true
    const sends=await Promise.all([request(path,body),request(path,body)])
    expect(sends.map(r=>r.status)).toEqual([201,201])
    const [first,replay]=await Promise.all(sends.map(r=>r.json()))
    expect(replay.id).toBe(first.id)
    expect(first.reply_to_message_id).toBe(body.reply_to_message_id)
    const queued=(await (await request(f.path+'/tasks')).json()).items
    expect(queued).toMatchObject([{agent_id:f.agent.id,request_message_id:first.id}])
    await publicWorker(runtimeFixtureDriver().factory)
    await eventually(async()=> (await task(f,queued[0].id)).state==='completed')
    const messages=(await rooms().chatMessages(f.room!.id)).items
    expect(messages).toHaveLength(3)
    expect(messages.at(-1)).toMatchObject({sender_id:f.agent.id,reply_to_message_id:first.id})
  })
  it('relays an existing message to the selected SQL agent once, even while that agent is busy',async()=>{
    const f=await configured();taskAdmissionAvailable=true
    const original=await submit(f),claim=(await jobs().claim('busy-relay-target',60000,'room-cloud'))!
    await jobs().start(claim.lease)
    const path='/hub/rooms/'+f.room!.id+'/relay',body={request_id:'manual-relay',to_agent:f.agent.id,intent:'request',content:'Please inspect this result',source_message_id:original.request_message_id}
    const replies=await Promise.all([request(path,body),request(path,body)])
    expect(replies.map(r=>r.status)).toEqual([201,201])
    const [first,second]=await Promise.all(replies.map(r=>r.json()))
    expect(first).toEqual(second);expect(first).toMatchObject({ok:true,jobId:expect.any(String)})
    expect(await rooms().getMessage(f.room!.id,first.messageId)).toMatchObject({sender_type:'human',reply_to_message_id:body.source_message_id,text:expect.stringContaining(body.content)})
    expect((await jobs().get(first.jobId)).state).toBe('queued')
    expect(await jobs().claim('same-agent-busy',60000,'room-cloud')).toBeNull()
    expect((await request(path,{...body,content:'changed'})).status).toBe(409)
    await jobs().publish(claim.lease,{state:'completed',messages:[{role:'assistant',content:'Done'}],roomText:'Done'})
    expect((await jobs().claim('same-agent-free',60000,'room-cloud'))?.job.id).toBe(first.jobId)
  })
  it('posts a SQL FYI without waking an agent or requiring a live execution service',async()=>{
    const f=await configured(),source=await rooms().postMessage(f.room!.id,{requestId:'fyi-source',text:'For reference'})
    taskAdmissionAvailable=false
    const path='/hub/rooms/'+f.room!.id+'/relay',body={to_agent:f.agent.id,intent:'fyi',content:'@'+f.agent.name+' reference only',source_message_id:source.id}
    const response=await request(path,body),result=await response.json()
    expect(response.status).toBe(201);expect(result).toMatchObject({ok:true,jobId:null})
    expect(await (await request(path,body)).json()).toEqual(result)
    expect((await new PostgresRoomTaskStore(database,aliceScope).list(f.room!.id)).filter(t=>t.request_message_id===result.messageId)).toHaveLength(0)
    expect((await rooms().getMessage(f.room!.id,result.messageId)).text).toContain('仅知会')
  })
  it('rejects forged or unauthorized SQL relays atomically',async()=>{
    const f=await configured();taskAdmissionAvailable=true
    const source=await rooms().postMessage(f.room!.id,{requestId:'relay-source',text:'Reference'})
    const foreign=await rooms().createRoom({name:'Other room'}),foreignMessage=await rooms().postMessage(foreign.id,{requestId:'foreign-source',text:'Secret'})
    const path='/hub/rooms/'+f.room!.id+'/relay',body={request_id:'rejected-relay',to_agent:f.agent.id,intent:'request',content:'Check',source_message_id:source.id}
    const before=(await rooms().chatMessages(f.room!.id)).items.length
    expect((await request(path,{...body,source_message_id:foreignMessage.id})).status).toBe(404)
    expect((await request(path,{...body,to_agent:'missing'})).status).toBe(422)
    expect((await request(path,{...body,user_id:bob.id})).status).toBe(422)
    const current=await (await request(f.url,undefined,'GET',bobToken)).json()
    expect((await request(f.url,{version:current.version,member_grant_id:current.member_grant_id,enabled:false,read_only:false,permission_mode:'full'},'PUT',bobToken)).status).toBe(200)
    expect((await request(path,body)).status).not.toBe(201)
    await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'viewer'})
    expect((await request(path,body,'POST',bobToken)).status).not.toBe(201)
    expect((await rooms().chatMessages(f.room!.id)).items).toHaveLength(before)
  })
  it('uses the team steward by default and switches to explicit chat mentions',async()=>{
    taskAdmissionAvailable=true
    const lead=await conversations().createAgent({name:'管家 (Pi)',harnessKind:'pi'})
    const member=await conversations().createAgent({name:'核对员',harnessKind:'pi'})
    const provider=await models.forScope(aliceScope).create({name:'Team chat model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    const team=await rooms().createRoom({name:'Team',conversationKind:'agent_team',stewardAgentId:lead.id,agentIds:[lead.id,member.id]})
    const settings=new PostgresRoomExecutionSettingsStore(database,aliceScope,models)
    const authorize=async(agentId:string)=>{
      await bindings().bind(agentId,0,provider.id,'model-a')
      const current=await settings.get(team.id,agentId)
      await settings.update(team.id,agentId,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:true,permission_mode:'request'})
    }
    await authorize(lead.id)
    const path='/hub/rooms/'+team.id,body={request_id:'team-member-chat',text:'@核对员 请核对'}
    const denied=await request(path+'/messages',body)
    expect(denied.status).toBe(409);expect(await denied.json()).toMatchObject({detail:expect.stringContaining('核对员')})
    expect((await rooms().chatMessages(team.id)).items).toHaveLength(0)
    await authorize(member.id)
    expect((await request(path+'/messages',{request_id:'team-default-chat',text:'帮我整理'})).status).toBe(201)
    expect((await request(path+'/messages',body)).status).toBe(201)
    const first=await (await request(path+'/execution/tasks')).json(),tasks=first.items
    expect(tasks).toHaveLength(2)
    expect(tasks).toEqual(expect.arrayContaining([expect.objectContaining({agent_id:lead.id,message:'帮我整理'}),expect.objectContaining({agent_id:member.id,message:body.text})]))
    // A poll that already shows this exact list gets only its revision back; a change brings the list again.
    expect(first.revision).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await (await request(path+'/execution/tasks?revision='+first.revision)).json()).toMatchObject({unchanged:true,items:[],revision:first.revision})
    // The same tasks for every room at once: what the conversation list polls, in one request in
    // place of one per room. It answers with the revision alone while nothing changed.
    const everywhere=await (await request('/hub/room-activity')).json()
    expect(everywhere.available).toBe(true)
    expect(everywhere.items.map((item:{id:string})=>item.id).sort()).toEqual(tasks.map((item:{id:string})=>item.id).sort())
    expect(everywhere.items).toEqual(expect.arrayContaining([expect.objectContaining({room_id:team.id,agent_id:lead.id,agent_name:expect.any(String),message:'帮我整理',can_control:true})]))
    expect(everywhere.revision).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await (await request('/hub/room-activity?revision='+everywhere.revision)).json()).toMatchObject({unchanged:true,items:[],revision:everywhere.revision})
    // A member of the organization who is not in the room is told nothing about its tasks.
    const outside=await (await request('/hub/room-activity',undefined,'GET',bobToken)).json()
    expect(outside.items.some((item:{room_id:string})=>item.room_id===team.id)).toBe(false)
    for(const queued of tasks)await jobs().cancel(queued.id)
    const cancelled=await (await request(path+'/execution/tasks?revision='+first.revision)).json()
    expect(cancelled).not.toHaveProperty('unchanged');expect(cancelled.items).toHaveLength(2);expect(cancelled.revision).not.toBe(first.revision)
    const settling=await (await request('/hub/room-activity?revision='+everywhere.revision)).json()
    // A cancelled task is no longer reported as running, and the revision has moved.
    expect(settling).not.toHaveProperty('unchanged');expect(settling.items).toEqual([])
    const upload=new FormData();upload.set('request_id','team-attachment-only');upload.set('message','')
    upload.append('files',new File(['steward input'],'报告.txt',{type:'text/plain'}))
    const sent=await fetch(origin+'/api'+path+'/messages',{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:upload})
    expect(sent.status,await sent.clone().text()).toBe(201)
    const message=await sent.json(),queued=(await (await request(path+'/execution/tasks')).json()).items
    expect(queued.find((item:{request_message_id:string})=>item.request_message_id===message.id)).toMatchObject({
      agent_id:lead.id,message:expect.stringContaining('/team/'+message.metadata.attachments[0].path.replace(/^shared\//,''))})
  })
  it('admits multiple room mentions against one message and rolls back partial admission',async()=>{
    const f=await configured(),room=f.room!.id,path='/hub/rooms/'+room+'/messages'
    const member=await conversations().createAgent({name:'复核员',harnessKind:'pi'})
    await rooms().addAgent(room,member.id)
    const body={request_id:'multiple',text:`@${f.agent.name} @${member.name} 请一起检查`}
    taskAdmissionAvailable=true
    expect((await request(path,body)).status).toBe(409)
    expect((await rooms().chatMessages(room)).items).toHaveLength(0)
    expect((await (await request(f.path+'/tasks')).json()).items).toHaveLength(0)
    const provider=await models.forScope(aliceScope).create({name:'Second room model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await bindings().bind(member.id,0,provider.id,'model-a')
    const settings=new PostgresRoomExecutionSettingsStore(database,aliceScope,models),current=await settings.get(room,member.id)
    await settings.update(room,member.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:true,permission_mode:'request'})
    const sent=await request(path,body)
    expect(sent.status).toBe(201)
    const message=await sent.json(),{items}=await (await request(f.path+'/tasks')).json()
    expect(items).toHaveLength(2)
    expect(items.every((item:{request_message_id:string})=>item.request_message_id===message.id)).toBe(true)
    expect(items.map((item:{agent_id:string})=>item.agent_id).sort()).toEqual([f.agent.id,member.id].sort())
  })
  it('requires the Agent owner to authorize a group and preserves consent CAS',async()=>{
    const f=await configured(),settings=await (await request(f.url)).json()
    expect(settings).toMatchObject({ready:true,can_configure:false,read_only:false,version:1})
    expect(JSON.stringify(settings)).not.toContain(secret);expect(settings).not.toHaveProperty('provider_id')
    const body={version:1,member_grant_id:settings.member_grant_id,enabled:false,read_only:false,permission_mode:'full'}
    expect((await request(f.url,body,'PUT')).status).toBe(404)
    await expect(database.withScope(aliceScope,c=>c.query('SELECT public.synbeat_revoke_room_executions($1,$2)',[f.room!.id,f.agent.id]))).rejects.toMatchObject({code:'42501'})
    expect((await request(f.url,{...body,version:0},'PUT',bobToken)).status).toBe(409)
    expect((await request(f.url,body,'PUT',bobToken)).status).toBe(200)
    expect((await (await request(f.url)).json()).ready).toBe(false)
  })
  it('requires a ready service and exact current consent, and atomically admits retries once',async()=>{
    const f=await configured()
    expect((await request(f.path+'/tasks',f.body)).status).toBe(503);taskAdmissionAvailable=true
    expect((await request(f.path+'/tasks',{...f.body,expected_consent_id:'00000000-0000-4000-8000-000000000000'})).status).toBe(409)
    const responses=await Promise.all(Array.from({length:4},()=>request(f.path+'/tasks',f.body)))
    expect(responses.map(r=>r.status)).toEqual([201,201,201,201])
    const values=await Promise.all(responses.map(r=>r.json()));expect(new Set(values.map(v=>v.id)).size).toBe(1)
    const messages=(await rooms().chatMessages(f.room!.id)).items
    expect(messages.filter(m=>m.text===f.body.message)).toHaveLength(1)
    expect(values[0].request_message_id).toBe(messages[0].id)
    expect((await request(f.path+'/tasks',{...f.body,message:'changed'})).status).toBe(409)
    expect((await request(f.path+'/tasks',{...f.body,request_id:'another'})).status).toBe(409)
  })
  it('rolls back both the room request message and job if dispatch recording fails',async()=>{
    const f=await configured();taskAdmissionAvailable=true
    await owner.query(`CREATE FUNCTION public.fail_room_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$;
      CREATE TRIGGER fail_room_dispatch BEFORE INSERT ON public.execution_dispatch FOR EACH ROW EXECUTE FUNCTION public.fail_room_dispatch()`)
    try{
      expect((await request(f.path+'/tasks',f.body)).status).toBe(500)
      expect((await rooms().chatMessages(f.room!.id)).items).toHaveLength(0)
      expect((await owner.query('SELECT 1 FROM public.execution_jobs WHERE request_id=$1',[f.body.request_id])).rowCount).toBe(0)
    }finally{await owner.query('DROP TRIGGER fail_room_dispatch ON public.execution_dispatch; DROP FUNCTION public.fail_room_dispatch()')}
    expect((await submit(f)).state).toBe('queued')
  })
  it.each(['collaboration','agent_team'] as const)('runs two writable %s agents concurrently through the public worker',async conversationKind=>{
    const agents=await Promise.all(['First','Second'].map(name=>conversations().createAgent({name,harnessKind:'pi'})))
    const provider=await models.forScope(aliceScope).create({name:'Parallel model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    const room=await rooms().createRoom({name:'Parallel',conversationKind,...(conversationKind==='agent_team'?{agentIds:agents.map(a=>a.id),stewardAgentId:agents[0].id}:{})})
    const settings=new PostgresRoomExecutionSettingsStore(database,aliceScope,models)
    const consents=[]
    for(const agent of agents){
      if(conversationKind==='collaboration')await rooms().addAgent(room.id,agent.id)
      await bindings().bind(agent.id,0,provider.id,'model-a')
      const current=await settings.get(room.id,agent.id)
      consents.push(await settings.update(room.id,agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'}))
    }
    let release!:()=>void;const gate=new Promise<void>(r=>{release=r}),started=new Set<string>()
    const driver=runtimeFixtureDriver(async input=>{
      input.signal.addEventListener('abort',release,{once:true})
      const write=await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'parallel-write',
        operation:{operation:'write',path:'/team/'+input.runId+'.txt',content:input.runId}})
      expect(write.output).toBe('written');started.add(input.runId)
      await gate
    })
    const worker=await publicWorker(driver.factory)
    const tasks:{id:string}[]=[]
    try{
      for(let i=0;i<agents.length;i++){
        const response=await request('/hub/rooms/'+room.id+'/execution/tasks',{request_id:'parallel-'+i,agent_id:agents[i].id,message:'work independently',expected_consent_id:consents[i].consent_id})
        expect(response.status,await response.clone().text()).toBe(201);tasks.push(await response.json())
      }
      try{await eventually(()=>started.size===2)}catch(error){
        throw new Error(JSON.stringify({started:[...started],jobs:await Promise.all(tasks.map(t=>jobs().get(t.id))),launches:worker.provider.launches.length}),{cause:error})
      }
      expect(await Promise.all(tasks.map(async t=>(await jobs().get(t.id)).state))).toEqual(['running','running'])
      expect(worker.provider.launches).toHaveLength(2)
      const [one,two]=worker.provider.launches.map(l=>l.spec)
      expect(one.workspaceSource).not.toBe(two.workspaceSource);expect(one.teamWorkspaceSource).toBe(two.teamWorkspaceSource)
      const files=new PostgresWorkspaceFileAccess(database,aliceScope),shared='group-shared:'+room.workspace_id
      for(const task of tasks){
        const value=await files.use(shared,'read',context=>workspaceFiles.read(context,task.id+'.txt'))
        expect(value.toString('utf8')).toBe(task.id)
      }
      await expect(files.use(room.workspace_id,'write',()=>true)).rejects.toMatchObject({statusCode:409})
      release()
      await eventually(async()=> (await Promise.all(tasks.map(t=>jobs().get(t.id)))).every(t=>t.state==='completed'))
    }finally{release()}
  },30000)
  it('the requester re-@-ing a running room Agent steers it; other members queue and only the latest mention fires',async()=>{
    // fixture(true,false): bob owns the room and the Agent, so bob is the requester.
    const f=await fixture(true,false),room=f.room!,agent=f.agent
    await rooms().addMember(room.workspace_id,alice.id)
    taskAdmissionAvailable=true
    const path='/hub/rooms/'+room.id
    const settings=new PostgresRoomExecutionSettingsStore(database,f.ownerScope,models)
    const current=await settings.get(room.id,agent.id)
    await settings.update(room.id,agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:true,permission_mode:'request'})
    const tasks=async(token=bobToken)=>((await (await request(path+'/execution/tasks',undefined,'GET',token)).json()) as {items:Array<{id:string;state:string;message:string;superseded?:boolean;can_retry?:boolean;snapshot:{events:Array<Record<string,unknown>>}} >}).items
    const first=await request(path+'/messages',{request_id:'mention-queue-first',text:`@${agent.name} 请先整理资料`},'POST',bobToken)
    expect(first.status,await first.clone().text()).toBe(201)
    const running=(await jobs(f.ownerScope).claim('mention-queue-worker',60000,'room-cloud'))!
    await jobs(f.ownerScope).start(running.lease)

    // A member who did not ask for the task still sees that it runs, in the one answer for every room.
    expect((await (await request('/hub/room-activity')).json()).items).toEqual(expect.arrayContaining([expect.objectContaining({id:running.job.id,room_id:room.id,agent_id:agent.id,state:'running'})]))

    // 1. Requester re-@: the message posts, nothing new is queued, and the running
    //    attempt receives it as a steer that carries the sender's name.
    const before=(await tasks()).length
    const steerPost=await request(path+'/messages',{request_id:'mention-queue-steer',text:`@${agent.name} 顺便把附录也整理了`},'POST',bobToken)
    expect(steerPost.status,await steerPost.clone().text()).toBe(201)
    expect((await tasks()).length).toBe(before)
    const taken=await jobs(f.ownerScope).takeSteering(running.lease)
    expect(taken?.message).toBe(`[${bob.username}] @${agent.name} 顺便把附录也整理了`)
    expect((await tasks()).find(item=>item.id===running.job.id)!.snapshot.events).toEqual(expect.arrayContaining([expect.objectContaining({kind:'steering',delivery:'pending'})]))
    await jobs(f.ownerScope).finishSteering(running.lease,taken!.request_id,1,true)

    // 2. Another member @-ing the busy Agent: posts and queues, never 409. A second
    //    queued mention supersedes the first so only one job is pending.
    const alicePost1=await request(path+'/messages',{request_id:'mention-queue-alice-1',text:`@${agent.name} 看下预算`},'POST',aliceToken)
    expect(alicePost1.status,await alicePost1.clone().text()).toBe(201)
    const alicePost2=await request(path+'/messages',{request_id:'mention-queue-alice-2',text:`@${agent.name} 还有时间线`},'POST',aliceToken)
    expect(alicePost2.status,await alicePost2.clone().text()).toBe(201)
    // Room tasks are RLS-scoped to the requester, so union both members' views.
    const unique=[...new Map([...await tasks(),...await tasks(aliceToken)].map(item=>[item.id,item])).values()]
    const queued=unique.filter(item=>item.state==='queued')
    expect(queued).toHaveLength(1)
    expect(queued[0]!.message).toContain('还有时间线')
    const superseded=unique.filter(item=>item.state==='cancelled'&&item.message?.includes('看下预算'))
    expect(superseded).toHaveLength(1)
    expect(superseded[0]!.message).toContain('看下预算')
    expect(superseded[0]!.superseded).toBe(true)
    expect(superseded[0]!.can_retry).toBe(false)
    expect(await jobs(f.ownerScope).claim('mention-queue-still-busy',60000,'room-cloud')).toBeNull()

    // 3. The running turn finishes; the surviving mention is dispatched and its history
    //    includes both @s and the Agent's just-published reply (the after-request gap).
    await jobs(f.ownerScope).publish(running.lease,{state:'completed',messages:[{role:'assistant',content:'资料整理好了'}],roomText:'资料整理好了'})
    // The queued mention is dispatched under alice's authority (RLS: her worker claims it).
    expect((await jobs(f.ownerScope).claim('mention-queue-wrong-scope',60000,'room-cloud'))).toBeNull()
    const next=(await jobs(aliceScope).claim('mention-queue-next',60000,'room-cloud'))!
    expect(next.job.id).toBe(queued[0]!.id)
    // History fix: the Agent's reply published AFTER the queued @ (seq > request) must be
    // visible to it, alongside both earlier @s. This is the exact predicate the room
    // history query uses, exercised without issuing a full grant for the attempt.
    const history=(await database.withScope(aliceScope,c=>c.query(`SELECT m.sequence,m.sender_type,coalesce(m.sender_agent_id,'') AS sender_agent_id,m.body
      FROM public.team_room_messages m WHERE m.room_id=$1
        AND (m.sequence<(SELECT source.sequence FROM public.execution_dispatch d JOIN public.team_room_messages source ON source.id=d.request_message_id WHERE d.job_id=$2)
          OR (m.sender_type='agent' AND m.sender_agent_id=$3 AND m.sequence>=(SELECT source.sequence FROM public.execution_dispatch d JOIN public.team_room_messages source ON source.id=d.request_message_id WHERE d.job_id=$2)))
      ORDER BY m.sequence`,[room.id,next.job.id,agent.id]))).rows as Array<{sequence:number;sender_type:string;body:string}>
    expect(history.map(row=>row.body)).toEqual(expect.arrayContaining([
      expect.stringContaining('顺便把附录也整理了'),expect.stringContaining('看下预算'),'资料整理好了',
    ]))
    expect(history.some(row=>row.body.includes('还有时间线'))).toBe(false)
    await jobs(aliceScope).cancel(next.job.id)
  },30000)
  it('lets members post chat attachments while a room Agent is running (shared-write cooperation)',async()=>{
    // Mirrors the parallel-agent test: alice owns the room and the Agent, so the
    // public worker discovers her scope; the Agent holds a /team shared-write fence.
    const agent=await conversations().createAgent({name:'Attachment agent',harnessKind:'pi'})
    const provider=await models.forScope(aliceScope).create({name:'Attachment model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    const room=await rooms().createRoom({name:'Attachment room',conversationKind:'collaboration'})
    await rooms().addAgent(room.id,agent.id)
    const settings=new PostgresRoomExecutionSettingsStore(database,aliceScope,models)
    await bindings().bind(agent.id,0,provider.id,'model-a')
    const current=await settings.get(room.id,agent.id)
    const consent=await settings.update(room.id,agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    let release!:()=>void;const gate=new Promise<void>(r=>{release=r});let started=false
    const driver=runtimeFixtureDriver(async input=>{
      input.signal.addEventListener('abort',release,{once:true})
      const write=await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'attachment-room-write',
        operation:{operation:'write',path:'/team/'+input.runId+'.txt',content:input.runId}})
      expect(write.output).toBe('written');started=true
      await gate
    })
    const worker=await publicWorker(driver.factory)
    const path='/hub/rooms/'+room.id
    taskAdmissionAvailable=true
    try{
      const response=await request(path+'/execution/tasks',{request_id:'attachment-room-running',agent_id:agent.id,message:'write to the team folder',expected_consent_id:consent.consent_id})
      expect(response.status,await response.clone().text()).toBe(201)
      const running=await response.json() as {id:string}
      try{await eventually(()=>started)}catch(error){throw new Error(JSON.stringify({job:await jobs().get(running.id),launches:worker.provider.launches.length}),{cause:error})}
      expect((await jobs().get(running.id)).state).toBe('running')
      // The canonical workspace stays fenced exclusively by the running Agent…
      await expect(new PostgresWorkspaceFileAccess(database,aliceScope).use(room.workspace_id,'write',()=>true)).rejects.toMatchObject({statusCode:409})
      // …but a member's chat upload targets the cooperative shared mount and must not be blocked.
      const before=(await rooms().chatMessages(room.id)).items.length
      const upload=new FormData();upload.set('request_id','attachment-room-attachment');upload.set('message','请看这个附件')
      upload.append('files',new File(['member notes while agent runs'],'成员补充.txt',{type:'text/plain'}))
      const sent=await fetch(origin+'/api'+path+'/messages',{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:upload})
      expect(sent.status,await sent.clone().text()).toBe(201)
      const message=await sent.json() as {id:string;metadata:{attachments:Array<{path:string}>}}
      expect(message.metadata.attachments).toHaveLength(1)
      expect(message.metadata.attachments[0].path).toMatch(/^shared\/attachments\//)
      const bytes=await new PostgresWorkspaceFileAccess(database,aliceScope).use('group-shared:'+room.workspace_id,'read',
        context=>workspaceFiles.read(context,message.metadata.attachments[0].path.replace(/^shared\//,'')))
      expect(bytes.toString('utf8')).toBe('member notes while agent runs')
      expect((await rooms().chatMessages(room.id)).items.length).toBe(before+1)
      // A message that does not @ anyone is plain chat and also goes through while the Agent is busy.
      expect((await request(path+'/messages',{request_id:'attachment-room-plain',text:'大家看下附件'})).status).toBe(201)
      release()
      await eventually(async()=> (await jobs().get(running.id)).state==='completed')
    }finally{release()}
  },30000)
  it('executes a group through the public worker with isolated mounts and a clickable request reply',async()=>{
    const f=await configured(),privateSession=await conversations(bobScope).createSession(f.agent.id)
    await rooms().postMessage(f.room!.id,{requestId:'history',text:'earlier room history'})
    const driver=runtimeFixtureDriver(async input=>{
      expect((await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'room-write',operation:{operation:'write',path:'report.txt',content:'room working output'}})).output).toBe('written')
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'room-share',operation:{operation:'write',path:'/team/report.txt',content:'shared group output'}})
    })
    const worker=await publicWorker(driver.factory),submitted=await submit(f)
    await eventually(async()=> (await task(f,submitted.id)).state==='completed')
    const result=await task(f,submitted.id,bobScope)
    expect(result.snapshot.output).toBe('SQL fixture output')
    const messages=(await rooms().chatMessages(f.room!.id)).items,reply=messages.find(m=>m.id===result.published_room_message_id)!
    expect(reply.reply_to_message_id).toBe(submitted.request_message_id);expect(reply.text).toBe('SQL fixture output')
    expect(driver.request.history?.some(m=>JSON.stringify(m).includes('earlier room history'))).toBe(true)
    expect(JSON.stringify(driver.request.history)).not.toContain(f.body.message)
    expect(driver.request.systemPrompt).toContain('Shared group fact.');expect(driver.request.systemPrompt).not.toContain('Private owner only.')
    const prepared=(await owner.query('SELECT payload FROM public.execution_tool_grants WHERE job_id=$1',[submitted.id])).rows[0].payload
    expect(prepared.toolExecution.room.roomId).toBe(f.room!.id);expect(prepared.teamWorkspace.mountPath).toBe('/team')
    const working=workspaceFiles.roomWorkingSource({organizationId:aliceScope.organizationId,workspaceId:f.room!.workspace_id,systemSessionId:'room:'+f.room!.id+':'+f.agent.id})
    expect(readFileSync(join(working,'report.txt'),'utf8')).toBe('room working output')
    const groupRoot=workspaceFiles.source({organizationId:aliceScope.organizationId,workspaceId:f.room!.workspace_id})
    expect(readFileSync(join(groupRoot,'shared','report.txt'),'utf8')).toBe('shared group output')
    expect(existsSync(join(groupRoot,'report.txt'))).toBe(false)
    expect(worker.provider.launches[0].spec.teamWorkspaceSource).toBe(join(groupRoot,'shared'))
    expect(worker.provider.launches[0].spec.workspaceSource).toBe(working)
    expect(driver.request.systemPrompt).toContain('NOT /team/shared/example.txt')
    const privateContext=await new PostgresWorkspaceFileAccess(database,bobScope).inspect(privateSession.workspaceId)
    expect(existsSync(join(workspaceFiles.source(privateContext),'report.txt'))).toBe(false)
    expect((await privateTasks(bobScope).latest(f.agent.id,privateSession.id))).toBeNull()
    expect((await conversations(bobScope).history(f.agent.id,privateSession.id)).items).toHaveLength(0)
    expect(worker.provider.launches).toHaveLength(1)
  })
  it('shares live progress after HTTP recreation and lets the owner stop another member’s task',async()=>{
    const f=await configured(),driver=streamingDriver();await publicWorker(driver.factory)
    const submitted=await submit(f)
    try{
      await eventually(async()=> (await task(f,submitted.id,bobScope)).snapshot.output==='durable live text')
      app=createApp()
      const visible=await (await request(f.path+'/tasks',undefined,'GET',bobToken)).json()
      expect(visible.items[0]).toMatchObject({id:submitted.id,agent_name:f.agent.name,can_control:true})
      expect(JSON.stringify(visible)).not.toContain('lease_token_hash');expect(JSON.stringify(visible)).not.toContain('private-prompt')
      const stopped=await request(f.path+'/tasks/'+submitted.id+'/control',{type:'cancel'},'POST',bobToken)
      expect(stopped.status).toBe(200)
      await eventually(async()=> (await task(f,submitted.id)).state==='cancelled')
    }finally{driver.release()}
  })
  it('runs assigned group workspace writes without an approval in request mode',async()=>{
    const f=await configured('request'),driver=runtimeFixtureDriver(async input=>{
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'room-approved-write',operation:{operation:'write',path:'report.txt',content:'approved'}})
    })
    await publicWorker(driver.factory);const submitted=await submit(f)
    await eventually(async()=> (await task(f,submitted.id)).state==='completed')
    expect((await task(f,submitted.id,bobScope)).snapshot.approvals).toEqual([])
    expect((await owner.query('SELECT count(*)::int AS n FROM public.execution_approvals WHERE job_id=$1',[submitted.id])).rows[0].n).toBe(0)
  })
  it('lets the agent owner change group policy while another member is running a task',async()=>{
    const f=await configured('request'),driver=streamingDriver();await publicWorker(driver.factory)
    const submitted=await submit(f)
    try{
      await eventually(()=>driver.submits===1)
      const current=await (await request(f.url,undefined,'GET',bobToken)).json()
      const response=await request(f.url,{version:current.version,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'},'PUT',bobToken)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({consent_id:current.consent_id,version:current.version+1,permission_mode:'full'})
      expect((await task(f,submitted.id)).state).toBe('running')
      driver.release()
      await eventually(async()=> (await task(f,submitted.id)).state==='completed')
    }finally{driver.release()}
  })
  it('revokes queued consent without starting the model and requires explicit renewal after a binding change',async()=>{
    const f=await configured();taskAdmissionAvailable=true;const submitted=await submit(f)
    await bindings(bobScope).bind(f.agent.id,f.binding.version,f.provider.id,'model-b')
    expect((await (await request(f.url)).json()).ready).toBe(false)
    const driver=runtimeFixtureDriver();await publicWorker(driver.factory)
    await eventually(async()=> (await task(f,submitted.id)).state==='interrupted')
    expect(driver.submit).not.toHaveBeenCalled()
    const current=await (await request(f.url,undefined,'GET',bobToken)).json()
    const renewed=await request(f.url,{version:current.version,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'},'PUT',bobToken)
    expect((await renewed.json()).ready).toBe(true)
    expect((await request(f.path+'/tasks',{...f.body,request_id:'stale-consent'})).status).toBe(409)
  })
  it('revokes running consent and interrupts the existing model and tool capabilities',async()=>{
    const f=await configured(),driver=streamingDriver();await publicWorker(driver.factory)
    const submitted=await submit(f)
    try{
      await eventually(()=>driver.submits===1)
      const current=await (await request(f.url,undefined,'GET',bobToken)).json()
      expect((await request(f.url,{version:current.version,member_grant_id:current.member_grant_id,enabled:false,read_only:false,permission_mode:'full'},'PUT',bobToken)).status).toBe(200)
      expect(['cancel_requested','interrupted']).toContain((await jobs().get(submitted.id)).state)
      await eventually(async()=> (await task(f,submitted.id)).state==='interrupted')
      expect((await task(f,submitted.id)).published_room_message_id).toBeNull()
    }finally{driver.release()}
  },30000)
  it('isolates organizations and private execution rows from the shared task projection',async()=>{
    const f=await configured();taskAdmissionAvailable=true;const submitted=await submit(f)
    await expect(new PostgresRoomTaskStore(database,otherScope).get(f.room!.id,submitted.id)).rejects.toMatchObject({statusCode:404})
    expect(await database.withScope(otherScope,async c=>(await c.query('SELECT public.synbeat_room_tasks($1,NULL,100)',[f.room!.id])).rows)).toEqual([])
    // The read for every room at once keeps another organization and another member out the same way.
    expect(await new PostgresRoomTaskStore(database,otherScope).active()).toEqual([])
    expect((await new PostgresRoomTaskStore(database,aliceScope).active()).map(task=>task.id)).toContain(submitted.id)
    await new PostgresRoomTaskStore(database,aliceScope).control(f.room!.id,submitted.id,'cancel')
    const privateFixture=await dispatchFixture(),privateTask=await publicTask(privateFixture)
    expect((await request(f.path+'/tasks/'+privateTask.id)).status).toBe(404)
    await expect(maintenancePool.query('SELECT * FROM public.room_execution_settings')).rejects.toMatchObject({code:'42501'})
    await expect(data.query('SELECT * FROM public.synbeat_cloud_dispatch_scopes(32)')).rejects.toMatchObject({code:'42501'})
  })
  it('rechecks membership for reads, control and owner consent after removal and rejoining',async()=>{
    const f=await configured();taskAdmissionAvailable=true;const submitted=await submit(f)
    const member=(await rooms().members(f.room!.workspace_id)).find(m=>m.user_id===bob.id)!
    await rooms().changeMember(f.room!.workspace_id,bob.id,member.version,{remove:true})
    expect((await request(f.path+'/tasks',undefined,'GET',bobToken)).status).toBe(404)
    expect((await request(f.path+'/tasks/'+submitted.id+'/control',{type:'cancel'},'POST',bobToken)).status).toBe(404)
    await rooms().addMember(f.room!.workspace_id,bob.id)
    // Removing a human also revokes their Agent membership. Rejoining alone
    // must not restore its selected room capabilities or execution consent.
    expect((await request(f.url,undefined,'GET',bobToken)).status).toBe(404)
  })
  it('allows viewers to inspect room progress but denies admission, stop and direct SQL control',async()=>{
    const f=await configured();taskAdmissionAvailable=true;const submitted=await submit(f)
    await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'owner'})
    await rooms().changeMember(f.room!.workspace_id,alice.id,1,{role:'viewer'})
    expect((await task(f,submitted.id)).can_control).toBe(false)
    expect((await request(f.path+'/tasks',{...f.body,request_id:'viewer-dispatch'})).status).toBe(404)
    expect((await request(f.path+'/tasks/'+submitted.id+'/control',{type:'cancel'})).status).toBe(404)
    expect(await database.withScope(aliceScope,async c=>(await c.query("SELECT public.synbeat_control_room_task($1,$2,'cancel',NULL,NULL) AS done",[f.room!.id,submitted.id])).rows[0].done)).toBe(false)
    expect((await jobs().get(submitted.id)).state).toBe('queued')
  })
  it('enforces read-only consent before opening a modifying group tool',async()=>{
    const f=await configured(),current=await (await request(f.url,undefined,'GET',bobToken)).json()
    const selected=await (await request(f.url,{version:current.version,member_grant_id:current.member_grant_id,enabled:true,read_only:true,permission_mode:'request'},'PUT',bobToken)).json()
    f.body.expected_consent_id=selected.consent_id
    const working=workspaceFiles.roomWorkingSource({organizationId:aliceScope.organizationId,workspaceId:f.room!.workspace_id,systemSessionId:'room:'+f.room!.id+':'+f.agent.id})
    writeFileSync(join(working,'report.txt'),'read-only fixture')
    const driver=runtimeFixtureDriver(async input=>{
      await expect(input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'denied-write',operation:{operation:'write',path:'report.txt',content:'forbidden'}})).rejects.toThrow('read-only')
      expect((await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'allowed-read',operation:{operation:'read',path:'report.txt'}})).output).toBe('read-only fixture')
    })
    await publicWorker(driver.factory);const submitted=await submit(f)
    await eventually(async()=> (await task(f,submitted.id)).state==='completed')
    expect(readFileSync(join(working,'report.txt'),'utf8')).toBe('read-only fixture')
    expect((await owner.query("SELECT modifies,call->'operation'->>'operation' AS operation FROM public.execution_tool_calls WHERE job_id=$1",[submitted.id])).rows)
      .toEqual([{modifies:false,operation:'read'}])
  })
  it('retains review and queue safety after the original requester leaves the room',async()=>{
    const f=await configured(),driver=runtimeFixtureDriver(async input=>{
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'uncertain-fixture',operation:{operation:'write',path:'report.txt',content:'check this'}})
    })
    const worker=await publicWorker(driver.factory),submitted=await submit(f)
    await eventually(async()=> (await task(f,submitted.id)).state==='completed')
    // Simulate a persisted uncertain provider result; public review must still
    // require cleanup and current target version, even on a terminal job.
    await owner.query(`UPDATE public.execution_tool_calls SET result=jsonb_set(result,'{status}','"uncertain"'::jsonb) WHERE job_id=$1`,[submitted.id])
    const current=await task(f,submitted.id,bobScope),controlPath=f.path+'/tasks/'+submitted.id+'/control'
    expect(current.requires_review).toBe(true)
    expect((await request(controlPath,{type:'review',version:current.version,attempt:current.attempt},'POST',bobToken)).status).toBe(409)
    expect((await request(f.path+'/tasks',{...f.body,request_id:'unreviewed'})).status).toBe(404)
    await worker.runtime.httpFiles.releaseIdle?.(aliceScope.organizationId,f.room!.workspace_id)
    await rooms().changeMember(f.room!.workspace_id,bob.id,1,{role:'owner'})
    await rooms().changeMember(f.room!.workspace_id,alice.id,1,{remove:true})
    expect((await request(controlPath,{type:'review',version:current.version-1,attempt:current.attempt},'POST',bobToken)).status).toBe(409)
    expect((await request(controlPath,{type:'review',version:current.version,attempt:current.attempt},'POST',bobToken)).status).toBe(200)
    expect((await task(f,submitted.id,bobScope)).requires_review).toBe(false)
    expect(await database.withScope(bobScope,async c=>(await c.query('SELECT public.synbeat_room_workspace_unsettled($1,NULL) AS busy',[f.room!.workspace_id])).rows[0].busy)).toBe(false)
  })
  it('uses the same public dispatch for an agent team without creating a private chat task',async()=>{
    const agents=await Promise.all(['Steward','Researcher'].map(name=>conversations().createAgent({name,harnessKind:'pi'})))
    const provider=await models.forScope(aliceScope).create({name:'Team model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await bindings().bind(agents[0].id,0,provider.id,'model-a')
    const room=await rooms().createRoom({name:'Agent team',conversationKind:'agent_team',agentIds:agents.map(a=>a.id),stewardAgentId:agents[0].id})
    const repo=new PostgresRoomExecutionSettingsStore(database,aliceScope,models),current=await repo.get(room.id,agents[0].id)
    const configured=await repo.update(room.id,agents[0].id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:true,permission_mode:'request'})
    const driver=runtimeFixtureDriver();await publicWorker(driver.factory)
    const response=await request('/hub/rooms/'+room.id+'/execution/tasks',{request_id:'team',agent_id:agents[0].id,message:'plan the work',expected_consent_id:configured.consent_id})
    expect(response.status).toBe(201);const submitted=await response.json()
    await eventually(async()=> (await jobs().get(submitted.id)).state==='completed')
    expect((await owner.query('SELECT 1 FROM public.sessions WHERE agent_id=$1',[agents[0].id])).rowCount).toBe(0)
    expect((await rooms().chatMessages(room.id)).items).toHaveLength(2)
  })
})

describe('PostgreSQL team steward management',()=>{
  const teams=(scope=aliceScope)=>new PostgresTeamManagementStore(database,scope)
  async function setup(readOnly=false){
    const f=await fixture(false,false,{readOnly});await jobs().cancel(f.job.id)
    const member=await conversations().createAgent({name:'Writer',harnessKind:'pi',harnessConfig:{systemPrompt:'old role',maxTokens:1000}})
    const room=await rooms().createRoom({name:'My team',conversationKind:'agent_team',stewardAgentId:f.agent.id,agentIds:[f.agent.id,member.id]})
    const settings=new PostgresRoomExecutionSettingsStore(database,aliceScope,models),current=await settings.get(room.id,f.agent.id)
    const consent=await settings.update(room.id,f.agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:readOnly,permission_mode:readOnly?'request':'full'})
    const source=await new PostgresRoomTaskStore(database,aliceScope).submit(room.id,f.agent.id,{requestId:'team-root',message:'Manage my team',consentId:consent.consent_id!})
    const claim=(await jobs().claim('team-manager',300000,'room-cloud'))!,job=claim.job,context=await grants().inspect(claim.lease)
    expect(job.id).toBe(source.id)
    const now=Date.now(),payload={...f.payload,runId:job.id,attempt:claim.lease.attempt,workspaceId:context.workspaceId,systemSessionId:context.systemSessionId,
      teamWorkspace:{access:readOnly?'read' as const:'write' as const,mountPath:'/team' as const},
      approvalPolicy:{version:1 as const,mode:readOnly?'request' as const:'full' as const,scope:'assigned-environment' as const},
      issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+300000).toISOString()}
    const grant=await authorization.issue(aliceScope,claim.lease,payload);await jobs().start(claim.lease)
    return {...f,room,session:null,source,job,claim,context,payload,grant,member,settings,consent}
  }
  const create={action:'create' as const,name:'Reviewer',instructions:'Review the report.'}
  it('rejects HTTP team edits while a member is running and permits the same snapshot after completion',async()=>{
    const f=await setup(),room=await rooms().getRoom(f.room.id)
    const body={version:room.version,name:'Edited by owner',description:'Updated',agent_ids:[f.agent.id,f.member.id],steward_agent_id:f.member.id,
      members:(await rooms().agents(room.id)).map(m=>({agent_id:m.agent_id,version:m.version,grant_id:m.grant_id}))}
    const path='/hub/rooms/'+room.id+'/agent-team'
    expect((await request(path,body,'PATCH')).status).toBe(409)
    expect((await rooms().getRoom(room.id)).steward_agent_id).toBe(f.agent.id)
    await jobs().publish(f.claim.lease,{state:'completed',messages:[{role:'assistant',content:'Done'}],roomText:'Done'})
    expect((await request(path,body,'PATCH')).status).toBe(200)
    expect((await rooms().getRoom(room.id)).steward_agent_id).toBe(f.member.id)
  })
  it('creates one persistent member and event across concurrent retries without inheriting secrets or consent',async()=>{
    const f=await setup(),ref=environmentRef(f)
    const results=await Promise.all(Array.from({length:4},()=>teams().invoke(ref,'create-1',create)))
    for(const result of results)expect(result).toEqual(results[0])
    await expect(teams().invoke(ref,'create-1',{...create,instructions:'changed'})).rejects.toMatchObject({statusCode:409})
    const agents=await conversations().listAgents(),added=agents.find(a=>a.name==='Reviewer')!
    expect(agents).toHaveLength(3);expect(JSON.parse(added.harnessConfigJson)).toMatchObject({systemPrompt:create.instructions,createdByTeamId:f.room.id})
    expect(JSON.stringify(added)).not.toContain(secret)
    expect((await database.withScope(aliceScope,c=>c.query('SELECT * FROM public.agent_model_bindings WHERE agent_id=$1',[added.id]))).rows[0]).toMatchObject({provider_id:f.provider.id,model:'model-a',version:1})
    expect((await f.settings.get(f.room.id,added.id)).enabled).toBe(false)
    expect((await rooms().agents(f.room.id)).find(a=>a.agent_id===added.id)).toMatchObject({memory_entries:[]})
    const messages=(await rooms().chatMessages(f.room.id)).items
    expect(messages).toHaveLength(2);expect(messages[1]).toMatchObject({sender_id:f.agent.id,reply_to_message_id:f.source.request_message_id,metadata:{event:'team.steward_action',action:'create'}})
    expect(await teams().invoke(ref,'reuse',{...create,instructions:'must not replace'})).toMatchObject({ok:true})
    expect(JSON.parse((await conversations().agent(added.id)).harnessConfigJson).systemPrompt).toBe(create.instructions)
    await jobs().publish(f.claim.lease,{state:'completed',messages:[{role:'assistant',content:'Team updated'}],roomText:'Team updated'})
    expect((await rooms().chatMessages(f.room.id)).items).toHaveLength(4)
    expect(()=>getDatabase()).toThrow()
  })
  it('lists only owned same-organization names and reuses existing members',async()=>{
    const f=await setup(),other=await conversations().createAgent({name:'Available',harnessKind:'dsh'})
    await conversations(bobScope).createAgent({name:'Hidden Bob',harnessKind:'pi'})
    await conversations(otherScope).createAgent({name:'Hidden org',harnessKind:'pi'})
    const response=await teams().invoke(f.claim.lease,'list',{action:'list'})
    expect(response.ok).toBe(true);const payload=JSON.parse((response as any).summary)
    expect(payload.members).toHaveLength(3);expect(payload.members.find((a:any)=>a.id===other.id)).toMatchObject({can_invite:true,in_team:false})
    expect(JSON.stringify(payload)).not.toContain('harness_config');expect(JSON.stringify(payload)).not.toContain('Hidden')
    await teams().invoke(f.claim.lease,'invite',{action:'invite',name:other.name})
    expect(await conversations().listAgents()).toHaveLength(3)
    expect(await rooms().agents(f.room.id)).toHaveLength(3)
  })
  it('updates team metadata and only the agreed idle member prompt',async()=>{
    const f=await setup()
    await teams().invoke(f.claim.lease,'rename',{action:'update_team',name:'New team',description:'New goal'})
    expect(await rooms().getRoom(f.room.id)).toMatchObject({name:'New team',description:'New goal',version:2})
    await teams().invoke(f.claim.lease,'role',{action:'update_member',name:'Writer',instructions:'Write concise reports.'})
    const changed=await conversations().agent(f.member.id)
    expect(changed.version).toBe(2);expect(JSON.parse(changed.harnessConfigJson)).toMatchObject({systemPrompt:'Write concise reports.',maxTokens:1000})
    await expect(teams().invoke(f.claim.lease,'self-role',{action:'update_member',name:f.agent.name,instructions:'new'})).rejects.toThrow('未结束')
  })
  it('preserves historical handoffs while removing and re-inviting a member with fresh consent',async()=>{
    const f=await setup();await teams().invoke(f.claim.lease,'add',create)
    const target=(await conversations().listAgents()).find(a=>a.name==='Reviewer')!
    const initial=await f.settings.get(f.room.id,target.id)
    const consent=await f.settings.update(f.room.id,target.id,{version:0,member_grant_id:initial.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    const handoff=await jobs().sendToAgent(f.claim.lease,{toolCallId:'fyi',toAgentRef:target.id,intent:'fyi',content:'Please remember this.'})
    const foreign=await conversations(otherScope).createAgent({name:'Foreign recipient',harnessKind:'pi'})
    await expect(database.withScope(aliceScope,c=>c.query(`INSERT INTO public.team_room_messages(id,organization_id,room_id,sequence,sender_user_id,request_id,payload_hash,body,
      sender_type,sender_agent_id,execution_job_id,execution_attempt,relay_target_agent_id,relay_intent,relay_hop)
      SELECT 'forged-recipient',organization_id,room_id,999,sender_user_id,'forged-recipient',payload_hash,body,
        sender_type,sender_agent_id,execution_job_id,execution_attempt,$2,relay_intent,relay_hop FROM public.team_room_messages WHERE id=$1`,
    [handoff.ok?handoff.messageId:'',foreign.id]))).rejects.toMatchObject({code:'23503'})
    await teams().invoke(f.claim.lease,'remove',{action:'remove',name:target.name})
    expect(await conversations().agent(target.id)).toMatchObject({id:target.id})
    expect(await rooms().agents(f.room.id)).toHaveLength(2)
    expect((await rooms().chatMessages(f.room.id)).items.some(m=>handoff.ok&&m.id===handoff.messageId)).toBe(true)
    await teams().invoke(f.claim.lease,'reinvite',{action:'invite',name:target.name})
    const fresh=await f.settings.get(f.room.id,target.id)
    expect(fresh.enabled).toBe(false);expect(fresh.member_grant_id).not.toBe(consent.member_grant_id)
    await expect(jobs().sendToAgent(f.claim.lease,{toolCallId:'old-consent',toAgentRef:target.id,intent:'request',content:'Do work'})).rejects.toThrow()
  })
  it('protects the steward, minimum size, maximum size and unsupported runtimes',async()=>{
    const f=await setup()
    for(const name of [f.agent.name,'Writer'])await expect(teams().invoke(f.claim.lease,'remove-'+name,{action:'remove',name})).rejects.toThrow('至少保留')
    const unsupported=await conversations().createAgent({name:'Unsupported',harnessKind:'custom'})
    await expect(teams().invoke(f.claim.lease,'unsupported',{action:'invite',name:unsupported.name})).rejects.toThrow('运行时')
    for(let i=0;i<6;i++)await teams().invoke(f.claim.lease,'add-'+i,{...create,name:'Member '+i})
    await expect(teams().invoke(f.claim.lease,'overflow',create)).rejects.toThrow('8')
    expect(await conversations().listAgents()).toHaveLength(9)
  })
  it.each(['private','room','other-user'] as const)('rejects changing a member with pending %s work',async kind=>{
    const f=await setup();await teams().invoke(f.claim.lease,'extra',create)
    let job
    if(kind==='private'){
      const session=await conversations().createSession(f.member.id)
      job=await jobs().enqueue({requestId:'busy',prompt:'Work',target:{sessionId:session.id}})
    }else if(kind==='room')job=await jobs().enqueue({requestId:'busy',prompt:'Work',target:{roomId:f.room.id,agentId:f.member.id}})
    else {
      const shared=await rooms().createRoom({name:'Shared work',userIds:[bob.id]});await rooms().addAgent(shared.id,f.member.id)
      job=await jobs(bobScope).enqueue({requestId:'busy',prompt:'Work',target:{roomId:shared.id,agentId:f.member.id}})
    }
    await expect(teams().invoke(f.claim.lease,'change',{action:'update_member',name:'Writer',instructions:'new role'})).rejects.toThrow('未结束')
    if(kind==='room')await expect(teams().invoke(f.claim.lease,'remove',{action:'remove',name:'Writer'})).rejects.toThrow('未结束')
    expect(job.state).toBe('queued');expect(JSON.parse((await conversations().agent(f.member.id)).harnessConfigJson).systemPrompt).toBe('old role')
  })
  it('rejects global prompt edits for members shared with another active room',async()=>{
    const f=await setup(),other=await rooms().createRoom({name:'Other room'})
    await rooms().addAgent(other.id,f.member.id)
    await expect(teams().invoke(f.claim.lease,'change',{action:'update_member',name:'Writer',instructions:'new'})).rejects.toThrow('其他群')
  })
  it.each(['cancelled','expired','revoked','read-only','wrong-lease','wrong-owner','other-org'] as const)('rejects mutations from a %s attempt',async reason=>{
    const f=await setup(reason==='read-only')
    if(reason==='cancelled')await jobs().cancel(f.job.id)
    if(reason==='expired')await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.job.id])
    if(reason==='revoked')await f.settings.update(f.room.id,f.agent.id,{version:1,member_grant_id:f.consent.member_grant_id,enabled:false,read_only:false,permission_mode:'full'})
    const store=teams(reason==='wrong-owner'?bobScope:reason==='other-org'?otherScope:aliceScope)
    await expect(store.invoke(reason==='wrong-lease'?{...f.claim.lease,token:'0'.repeat(64)}:f.claim.lease,'mutate',create)).rejects.toThrow()
    if(reason==='read-only')expect(await store.invoke(f.claim.lease,'list',{action:'list'})).toMatchObject({ok:true})
    expect(await conversations().listAgents()).toHaveLength(2)
  })
  it('rejects private and ordinary group contexts even with valid execution capabilities',async()=>{
    for(const group of [false,true]){
      const f=await fixture(group)
      await expect(teams().invoke(f.claim.lease,'create',create)).rejects.toThrow()
    }
  })
  it('rechecks the steward configuration inside the mutation transaction for an old grant',async()=>{
    const f=await setup()
    const current=await conversations().agent(f.agent.id)
    await conversations().updateAgent(f.agent.id,current.version,{harnessConfig:{systemPrompt:'New owner instructions'}})
    await expect(teams().invoke(environmentRef(f),'stale-config',create)).rejects.toMatchObject({statusCode:409})
    expect(await conversations().listAgents()).toHaveLength(2)
    expect((await rooms().chatMessages(f.room.id)).items).toHaveLength(1)
  })
  it('rejects another current team member even with its own live cloud consent',async()=>{
    const f=await setup();await bindings().bind(f.member.id,0,f.provider.id,'model-a')
    const current=await f.settings.get(f.room.id,f.member.id)
    const consent=await f.settings.update(f.room.id,f.member.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    await new PostgresRoomTaskStore(database,aliceScope).submit(f.room.id,f.member.id,{requestId:'member-job',message:'Help the team',consentId:consent.consent_id!})
    const claim=(await jobs().claim('member',60000,'room-cloud'))!;await jobs().start(claim.lease)
    await expect(teams().invoke(claim.lease,'mutate',create)).rejects.toThrow('管家')
  })
  it('rejects unknown fields, oversized text and missing call IDs before any mutation',async()=>{
    const f=await setup()
    for(const op of [{...create,providerId:f.provider.id},{...create,name:'x'.repeat(81)},{...create,instructions:'x'.repeat(12001)},{...create,name:'bad\0name'},{action:'update_member',name:'Writer'}])
      await expect(teams().invoke(f.claim.lease,'bad',op as any)).rejects.toMatchObject({statusCode:422})
    await expect(teams().invoke(f.claim.lease,'',create)).rejects.toMatchObject({statusCode:422})
    expect(await conversations().listAgents()).toHaveLength(2)
  })
  it('rolls all mutations back if the durable receipt cannot be saved',async()=>{
    const f=await setup()
    await owner.query(`REVOKE INSERT ON public.team_management_calls FROM "${dataRole}"`)
    try{await expect(teams().invoke(f.claim.lease,'create',create)).rejects.toMatchObject({code:'42501'})}
    finally{await owner.query(`GRANT INSERT ON public.team_management_calls TO "${dataRole}"`)}
    expect(await conversations().listAgents()).toHaveLength(2)
    expect((await rooms().chatMessages(f.room.id)).items).toHaveLength(1)
    expect((await conversations().workspaces()).filter(w=>w.name==='Reviewer')).toHaveLength(0)
  })
  it('isolates receipts and denies changes or deletes through runtime SQL roles',async()=>{
    const f=await setup();await teams().invoke(f.claim.lease,'create',create)
    for(const scope of [bobScope,otherScope]){
      expect((await database.withScope(scope,c=>c.query('SELECT * FROM public.team_management_calls'))).rows).toEqual([])
      await expect(database.withScope(scope,c=>c.query('SELECT public.synbeat_team_member_blocker($1,$2,true)',[f.member.id,f.room.id]))).rejects.toMatchObject({code:'42501'})
    }
    for(const sql of ['UPDATE public.team_management_calls SET action=\'remove\'','DELETE FROM public.team_management_calls'])
      await expect(database.withScope(aliceScope,c=>c.query(sql))).rejects.toMatchObject({code:'42501'})
  })
  it('allows background checks to list but not mutate the team',async()=>{
    const f=await setup(),plans=new PostgresScheduleStore(database,aliceScope,postgresScheduleTiming)
    const plan=await plans.invoke(f.claim.lease,'schedule',{action:'create',name:'Check team',instructions:'Check status',reason:'User request',cron:'0 9 * * *',timezone:'UTC',ends_at:null})
    await jobs().publish(f.claim.lease,{state:'completed',messages:[{role:'assistant',content:'Done'}],roomText:'Done'})
    await database.withScope(aliceScope,c=>c.query('UPDATE public.execution_schedules SET next_run_at=clock_timestamp() WHERE id=$1',[plan.id]))
    expect(await plans.fireDue()).toBe(1)
    const claim=(await jobs().claim('background',60000,'room-cloud'))!;await jobs().start(claim.lease)
    expect(await teams().invoke(claim.lease,'list',{action:'list'})).toMatchObject({ok:true})
    await expect(teams().invoke(claim.lease,'mutate',create)).rejects.toThrow('后台检查')
  })
  it.each(['pi','dsh','opencode','hermes'] as const)('routes the %s runtime through the SQL steward context and preserves call IDs',async harness=>{
    const f=await setup(),{tools}=await runtimeTools(f)
    const driver=runtimeFixtureDriver(async(input,_config,request)=>{
      expect(request.relayContext?.teamSteward).toBe(true);expect(request.systemPrompt).toContain('manage_team')
      const op={toolCallId:'runtime-team-call',toAgentRef:'',intent:'fyi' as const,content:'',teamAction:create}
      expect(await input.relay.dispatch(request.relayContext!,op)).toMatchObject({ok:true})
      expect(await input.roomTools!(op)).toMatchObject({ok:true})
      expect(await input.relay.dispatch({...request.relayContext!,roomId:'forged'},op)).toMatchObject({ok:false})
    })
    // All drivers share this host dispatcher. Native protocol tests cover their bridge.
    const support=runtimeOptions(f,tools,input=>driver.factory({...input,harness}))
    const prepared=await createPostgresHubPreparer(support.options)(runtimeInput(f))
    try{expect((await collectRuntime(prepared.submit({query:'ignored'}))).result.error).toBeUndefined()}
    finally{await prepared.dispose?.()}
    expect((await database.withScope(aliceScope,c=>c.query('SELECT call_id FROM public.team_management_calls'))).rows).toEqual([{call_id:'runtime-team-call'}])
  })
})

describe('PostgreSQL send_to_agent handoff',()=>{
  async function configured(readOnly=false){
    const f=await fixture(true,false);await jobs().cancel(f.job.id)
    const target=await conversations().createAgent({name:'Reviewer',harnessKind:'pi'})
    const provider=await models.forScope(aliceScope).create({name:'Receiver model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await bindings().bind(target.id,0,provider.id,'model-a');await rooms().addAgent(f.room!.id,target.id)
    const settings=new PostgresRoomExecutionSettingsStore(database,bobScope,models),current=await settings.get(f.room!.id,f.agent.id)
    const sourceConsent=await settings.update(f.room!.id,f.agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:readOnly,permission_mode:readOnly?'request':'full'})
    const receiverSettings=new PostgresRoomExecutionSettingsStore(database,aliceScope,models),receiver=await receiverSettings.get(f.room!.id,target.id)
    const targetConsent=await receiverSettings.update(f.room!.id,target.id,{version:0,member_grant_id:receiver.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    const tasks=new PostgresRoomTaskStore(database,aliceScope)
    const source=await tasks.submit(f.room!.id,f.agent.id,{requestId:'relay-root',message:'Please collaborate',consentId:sourceConsent.consent_id!})
    return {...f,target,source,tasks,settings,receiverSettings,sourceConsent,targetConsent}
  }
  async function started(readOnly=false){const f=await configured(readOnly),claim=(await jobs().claim('sender',60000,'room-cloud'))!;await jobs().start(claim.lease);return {...f,claim}}
  const operation=(to:string,id='call-1',intent:'request'|'result'|'fyi'='request')=>({toAgentRef:to,toolCallId:id,intent,content:'Please verify the group report.'})
  const receipts=async()=> (await owner.query('SELECT * FROM public.room_relay_calls ORDER BY created_at')).rows
  async function publish(lease:import('@synbeat/core/postgres').ExecutionLease,state:'completed'|'failed'|'cancelled'='completed'){
    return jobs().publish(lease,{state,messages:[{role:'assistant',content:'Finished my turn'}],roomText:'Finished my turn'})
  }
  it('persists one receipt across concurrent retries and replies to the sending Agent message',async()=>{
    const f=await started(),input=operation(f.target.id)
    const replies=await Promise.all(Array.from({length:4},()=>jobs().sendToAgent(f.claim.lease,input)))
    expect(replies.every(r=>r.ok&&r.messageId===(replies[0] as any).messageId)).toBe(true)
    expect(await jobs().sendToAgent(f.claim.lease,input)).toEqual(replies[0])
    await expect(jobs().sendToAgent(f.claim.lease,{...input,content:'changed'})).rejects.toMatchObject({statusCode:409})
    const [receipt]=await receipts();expect(await receipts()).toHaveLength(1)
    expect(await maintenance.cloudDispatchScopes(64)).toEqual([aliceScope])
    const outgoing=(await rooms(bobScope).chatMessages(f.room!.id)).items.find(m=>m.id===receipt.message_id)!
    expect(outgoing).toMatchObject({sender_type:'agent',sender_id:f.agent.id,reply_to_message_id:f.source.request_message_id,
      metadata:{event:'agent_relay',to_agent_name:'Reviewer',content:input.content}})
    expect((await owner.query('SELECT 1 FROM public.execution_jobs WHERE request_id LIKE $1',['relay:%'])).rowCount).toBe(1)
    const child=(await jobs().claim('receiver',60000,'room-cloud'))!;expect(child.job.id).toBe(receipt.child_job_id)
    await jobs().start(child.lease)
    expect((await jobs().get(f.source.id)).state).toBe('running')
    expect((await jobs().get(child.job.id)).state).toBe('running')
    await publish(f.claim.lease);await publish(child.lease)
    const all=(await rooms(bobScope).chatMessages(f.room!.id)).items
    expect(all).toHaveLength(4)
    expect(all.at(-1)).toMatchObject({sender_id:f.target.id,reply_to_message_id:outgoing.id})
    expect((await owner.query('SELECT 1 FROM public.sessions')).rowCount).toBe(0)
    expect(await database.withScope(bobScope,async c=>(await c.query('SELECT * FROM public.room_relay_calls')).rows)).toEqual([])
    expect(await database.withScope(otherScope,async c=>(await c.query('SELECT * FROM public.room_relay_calls')).rows)).toEqual([])
    await expect(database.withScope(aliceScope,c=>c.query('UPDATE public.room_relay_calls SET hop=2'))).rejects.toMatchObject({code:'42501'})
  })
  it('publishes FYI without waking a recipient and limits the total chain fanout',async()=>{
    const f=await started()
    for(let i=0;i<32;i++)expect(await jobs().sendToAgent(f.claim.lease,operation('Reviewer','fyi-'+i,'fyi'))).toMatchObject({ok:true,jobQueued:false})
    await expect(jobs().sendToAgent(f.claim.lease,operation('Reviewer','too-many','fyi'))).rejects.toMatchObject({statusCode:409})
    expect(await receipts()).toHaveLength(32)
    expect((await receipts()).every(r=>r.child_job_id===null)).toBe(true)
    expect(await jobs().claim('no-fyi-task',60000,'room-cloud')).toBeNull()
    await publish(f.claim.lease)
    expect((await rooms(bobScope).chatMessages(f.room!.id)).items).toHaveLength(34)
  })
  it.each(['failed','cancelled','unpublished','expired'] as const)('executes a committed handoff even when the source later becomes %s',async state=>{
    const f=await started();await jobs().sendToAgent(f.claim.lease,operation(f.target.id));const [receipt]=await receipts()
    if(state==='cancelled'){await jobs().cancel(f.source.id);await publish(f.claim.lease,'cancelled')}
    else if(state==='failed')await publish(f.claim.lease,'failed')
    else if(state==='unpublished')await jobs().complete(f.claim.lease)
    else {
      await owner.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.source.id])
      await maintenance.recoverExpired()
    }
    const child=(await jobs().claim('downstream',60000,'room-cloud'))!
    expect(child.job.id).toBe(receipt.child_job_id)
    expect((await jobs().start(child.lease)).continueExecution).toBe(true)
    await publish(child.lease)
  })
  it('requires a unique current same-room target and never grants consent on its behalf',async()=>{
    const f=await started(),other=await conversations().createAgent({name:'Elsewhere',harnessKind:'pi'})
    for(const to of [other.id,f.agent.id,'missing'])await expect(jobs().sendToAgent(f.claim.lease,operation(to))).rejects.toThrow()
    const duplicate=await conversations(bobScope).createAgent({name:'Reviewer',harnessKind:'pi'});await rooms(bobScope).addAgent(f.room!.id,duplicate.id)
    await expect(jobs().sendToAgent(f.claim.lease,operation('Reviewer'))).rejects.toMatchObject({statusCode:422})
    await expect(jobs().sendToAgent(f.claim.lease,operation(duplicate.id))).rejects.toThrow()
    const current=f.targetConsent
    await f.receiverSettings.update(f.room!.id,f.target.id,{version:current.version,member_grant_id:current.member_grant_id,enabled:false,read_only:false,permission_mode:'full'})
    await expect(jobs().sendToAgent(f.claim.lease,operation(f.target.id))).rejects.toThrow()
    expect(await receipts()).toEqual([]);expect((await rooms().chatMessages(f.room!.id)).items).toHaveLength(1)
  })
  it('queues a result behind the busy recipient while independent handoffs run immediately',async()=>{
    const f=await started()
    await jobs().sendToAgent(f.claim.lease,operation(f.target.id))
    const child=(await jobs().claim('parallel-recipient',60000,'room-cloud'))!
    await jobs().start(child.lease)
    await jobs().sendToAgent(child.lease,operation(f.agent.id,'return-result','result'))
    const returned=(await receipts()).find(r=>r.source_job_id===child.job.id)!
    expect(await jobs().claim('busy-sender',60000,'room-cloud')).toBeNull()
    expect((await jobs().get(returned.child_job_id)).state).toBe('queued')
    await publish(f.claim.lease)
    const result=(await jobs().claim('free-sender',60000,'room-cloud'))!
    expect(result.job.id).toBe(returned.child_job_id)
    expect((await jobs().get(child.job.id)).state).toBe('running')
  })
  it('can retry a stopped recipient independently of the still-running sender',async()=>{
    const f=await started()
    await jobs().sendToAgent(f.claim.lease,operation(f.target.id))
    const [receipt]=await receipts()
    await f.tasks.control(f.room!.id,receipt.child_job_id,'cancel')
    expect(await f.tasks.get(f.room!.id,receipt.child_job_id)).toMatchObject({state:'cancelled',can_retry:true})
    const retried=await f.tasks.retry(f.room!.id,receipt.child_job_id,{request_id:'retry-recipient',expected_consent_id:f.targetConsent.consent_id!})
    expect((await jobs().claim('retried-recipient',60000,'room-cloud'))?.job.id).toBe(retried.id)
    expect((await jobs().get(f.source.id)).state).toBe('running')
  })
  it.each(['cancelled','revoked','read-only','forged-lease'] as const)('rejects handoffs from a %s source',async reason=>{
    const f=await started(reason==='read-only')
    if(reason==='cancelled')await jobs().cancel(f.source.id)
    if(reason==='revoked')await f.settings.update(f.room!.id,f.agent.id,{version:1,member_grant_id:f.sourceConsent.member_grant_id,enabled:false,read_only:false,permission_mode:'full'})
    const lease=reason==='forged-lease'?{...f.claim.lease,token:'0'.repeat(64)}:f.claim.lease
    await expect(jobs().sendToAgent(lease,operation(f.target.id))).rejects.toThrow()
    expect(await receipts()).toEqual([])
  })
  it('rechecks recipient consent at execution time',async()=>{
    const f=await started();await jobs().sendToAgent(f.claim.lease,operation(f.target.id));const [receipt]=await receipts()
    await publish(f.claim.lease)
    await f.receiverSettings.update(f.room!.id,f.target.id,{version:1,member_grant_id:f.targetConsent.member_grant_id,enabled:false,read_only:false,permission_mode:'full'})
    expect(await jobs().claim('revoked-receiver',60000,'room-cloud')).toBeNull()
    expect((await jobs().get(receipt.child_job_id)).state).toBe('cancelled')
  })
  it('rolls back the outgoing message, sequence and receipt if target admission fails',async()=>{
    const f=await started()
    const changed=await database.withScope(aliceScope,c=>c.query("UPDATE public.agents SET harness_kind='unsupported' WHERE id=$1",[f.target.id]))
    expect(changed.rowCount).toBe(1)
    await expect(jobs().sendToAgent(f.claim.lease,operation(f.target.id))).rejects.toMatchObject({statusCode:409})
    expect(await receipts()).toEqual([])
    expect((await rooms().chatMessages(f.room!.id)).items).toHaveLength(1)
    expect(await database.withScope(aliceScope,async c=>(await c.query('SELECT last_sequence FROM public.team_rooms WHERE id=$1',[f.room!.id])).rows[0].last_sequence)).toBe(1)
  })
  it('bounds a request/result cycle using persisted ancestry',async()=>{
    const f=await started();let claim=f.claim
    for(let hop=1;hop<=8;hop++){
      const to=claim.job.agent_id===f.agent.id?f.target.id:f.agent.id
      await jobs().sendToAgent(claim.lease,operation(to,'hop-'+hop,hop%2?'request':'result'))
      await publish(claim.lease);claim=(await jobs().claim('hop-'+hop,60000,'room-cloud'))!;await jobs().start(claim.lease)
    }
    await expect(jobs().sendToAgent(claim.lease,operation(f.target.id,'hop-9'))).rejects.toMatchObject({statusCode:409})
    expect((await receipts()).map(r=>r.hop)).toEqual([1,2,3,4,5,6,7,8])
    expect(new Set((await receipts()).map(r=>r.root_job_id))).toEqual(new Set([f.source.id]))
  })
  it('connects the runtime tool to the durable worker with the correct live context',async()=>{
    const f=await configured();const calls:unknown[]=[],turns:RuntimeSubmitRequest[]=[]
    let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve})
    const driver=runtimeFixtureDriver(async(input,_config,turn)=>{
      turns.push(turn)
      if(turn.relayContext?.fromAgentId===f.agent.id){
        calls.push(await input.relay.dispatch({...turn.relayContext,roomId:'forged'},operation(f.target.id)))
        calls.push(await input.roomTools!(operation(f.target.id)))
        calls.push(await input.relay.dispatch(turn.relayContext,operation(f.target.id)))
        await gate
      }
    })
    await publicWorker(driver.factory)
    try {
      await eventually(async()=>{const [receipt]=await receipts();return receipt&&(await jobs().get(receipt.child_job_id)).state==='completed'})
      expect((await jobs().get(f.source.id)).state).toBe('running')
    } finally {release()}
    await eventually(async()=> (await jobs().get(f.source.id)).state==='completed')
    const [receipt]=await receipts()
    expect(calls).toMatchObject([{ok:false},{ok:true,jobQueued:true},{ok:true,jobQueued:true}]);expect(calls[1]).toEqual(calls[2])
    expect(turns).toHaveLength(2)
    expect(turns[0].systemPrompt).toContain('send_to_agent');expect(turns[0].systemPrompt).toContain('Reviewer')
    expect(turns[1].relayContext).toMatchObject({messageId:receipt.message_id,chainId:f.source.id,hop:1,requesterUserId:alice.id})
    expect(turns[1].systemPrompt).toContain('handed off by another group agent')
    expect((await rooms(bobScope).chatMessages(f.room!.id)).items.find(m=>m.reply_to_message_id===receipt.message_id)).toMatchObject({reply_to_message_id:receipt.message_id,sender_id:f.target.id})
  },30000)
  it('recovers a persisted handoff when a new dispatcher starts',async()=>{
    const f=await started();await jobs().sendToAgent(f.claim.lease,operation(f.target.id))
    const [receipt]=await receipts(),driver=runtimeFixtureDriver();await publicWorker(driver.factory)
    await eventually(async()=> (await jobs().get(receipt.child_job_id)).state==='completed')
    expect(driver.submit).toHaveBeenCalledTimes(1)
    expect(driver.request.relayContext).toMatchObject({messageId:receipt.message_id,hop:1})
  })
})

describe('PostgreSQL recurring schedules',()=>{
  const plans=(scope=aliceScope)=>new PostgresScheduleStore(database,scope,postgresScheduleTiming)
  const operation=(name='Daily report',notification:'always'|'changes'='always'):import('@synbeat/types').ScheduleAction=>({action:'create',name,instructions:'Check project updates.',reason:'User requested monitoring.',cron:'0 * * * *',timezone:'Asia/Shanghai',ends_at:null,notification})
  const due=(id:string)=>database.withScope(aliceScope,c=>c.query("UPDATE public.execution_schedules SET next_run_at=clock_timestamp()-interval '3 days' WHERE id=$1",[id]))
  async function setup(group=false){
    if(!group){const f=await dispatchFixture();return {...f,t:{sessionId:f.session!.id},consent:f.body.expected_consent_id!}}
    const f=await fixture(true,false);await jobs().cancel(f.job.id)
    const repo=new PostgresRoomExecutionSettingsStore(database,bobScope,models),current=await repo.get(f.room!.id,f.agent.id)
    const setting=await repo.update(f.room!.id,f.agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    return {...f,t:{roomId:f.room!.id,agentId:f.agent.id},consent:setting.consent_id!}
  }
  async function claim(){const found=(await jobs().claim('schedule-fixture',60000,'cloud'))!;expect(found).not.toBeNull();await jobs().start(found.lease);return found}
  const publish=(lease:import('@synbeat/core/postgres').ExecutionLease,group=false,state:'completed'|'failed'='completed')=>jobs().publish(lease,{state,messages:[{role:'assistant',content:'raw check output'}],...(group?{roomText:'raw check output'}:{})})
  it('excludes overdue cloud plans from device-only discovery and preserves their due cursor',async()=>{
    const f=await setup(),plan=await plans().create(f.t,operation())
    await due(plan.id as string)
    const before=await plans().get(plan.id as string)
    expect(await maintenance.scheduleScopes(32,false)).not.toContainEqual(aliceScope)
    expect(await maintenance.scheduleScopes(32,true)).toContainEqual(aliceScope)
    expect(await plans().fireDue(8,false)).toBe(0)
    expect(await plans().get(plan.id as string)).toEqual(before)
    expect(await plans().fireDue()).toBe(1)
  })
  describe('one-time follow-ups',()=>{
    const followup=(title='Check delivery'):import('@synbeat/types').FollowupAction=>({action:'create',title,instructions:'Check delivery; notify only if action is needed.',due_at:new Date(Date.now()+3600000).toISOString()})
    async function source(group=false){
      const f=await setup(group)
      await jobs().enqueue({target:f.t,requestId:'followup-source:'+f.agent.id,prompt:'Follow up tomorrow.',...(group?{roomCloud:{consentId:f.consent}}:{privateCloud:{agentId:f.agent.id,consentId:f.consent}})})
      const active=await claim(),result=await plans().invokeFollowup(active.lease,'followup-create',followup())
      return {...f,active,id:result.id as string,filter:group?{roomId:f.room!.id}:{agentId:f.agent.id,sessionId:f.session!.id}}
    }
    async function prepared(group=false){const f=await source(group);await publish(f.active.lease,group);return f}
    it.each([false,true])('retries a failed room occurrence once without moving the schedule, followup=%s',async once=>{
      const f=once?await prepared(true):await setup(true)
      const id=once?(f as Awaited<ReturnType<typeof prepared>>).id:(await plans().create(f.t,operation())).id as string
      await due(id);expect(await plans().fireDue()).toBe(1)
      const run=await claim()
      await jobs().fail(run.lease,'provider_unreachable')
      const tasks=new PostgresRoomTaskStore(database,aliceScope),room=f.room!.id
      const cursor=async()=> (await database.withScope(aliceScope,c=>c.query('SELECT enabled,next_run_at,version FROM public.execution_schedules WHERE id=$1',[id]))).rows[0]
      const before=await cursor()
      expect((await tasks.get(room,run.job.id)).can_retry).toBe(true)
      const body={request_id:'manual-room-retry',expected_consent_id:f.consent}
      const next=await tasks.retry(room,run.job.id,body)
      expect((await tasks.retry(room,run.job.id,body)).id).toBe(next.id)
      expect((await tasks.get(room,run.job.id)).can_retry).toBe(false)
      expect(await cursor()).toEqual(before)
      const rows=(await database.withScope(aliceScope,c=>c.query('SELECT job_id,notification FROM public.execution_schedule_runs WHERE schedule_id=$1 ORDER BY scheduled_at',[id]))).rows
      expect(rows).toEqual([{job_id:run.job.id,notification:rows[0].notification},{job_id:next.id,notification:rows[0].notification}])
    })
    it('persists idempotent scoped tool receipts and separates the recurring HTTP surface',async()=>{
      const f=await source(),op=followup('Second check')
      const results=await Promise.all(Array.from({length:4},()=>plans().invokeFollowup(f.active.lease,'same-call',op)))
      expect(new Set(results.map(r=>r.id)).size).toBe(1)
      await expect(plans().invokeFollowup(f.active.lease,'same-call',{...op,title:'Changed'})).rejects.toMatchObject({statusCode:409})
      await expect(plans(bobScope).invokeFollowup(f.active.lease,'foreign',op)).rejects.toMatchObject({statusCode:404})
      expect(await plans().list()).toEqual([])
      expect((await request('/schedules/'+f.id,undefined,'DELETE')).status).toBe(404)
      const path='/followups/private/'+f.agent.id+'/'+f.session!.id
      expect(await (await request(path)).json()).toMatchObject({enabled:true,items:expect.arrayContaining([expect.objectContaining({id:f.id,status:'pending',can_manage:true})])})
      expect((await request(path+'/'+f.id,{due_at:'2026-12-01T09:00:00'},'PATCH')).status).toBe(422)
      expect((await request(path+'/'+f.id,{due_at:new Date(Date.now()+7200000).toISOString()},'PATCH')).status).toBe(200)
      expect((await request(path+'/'+f.id,{action:'cancel',user_id:bob.id},'PATCH')).status).toBe(422)
      expect((await request(path+'/'+f.id,{action:'cancel'},'PATCH')).status).toBe(200)
      expect((await plans().followups(f.filter)).items.find(r=>r.id===f.id)?.status).toBe('cancelled')
      expect(()=>getDatabase()).toThrow()
    })
    it('keeps a busy one-shot pending, then admits it exactly once across schedulers',async()=>{
      const f=await source();await due(f.id)
      expect(await plans().fireDue()).toBe(0)
      expect((await plans().followups(f.filter)).items[0]).toMatchObject({status:'pending',waiting_reason:'execution_unavailable'})
      expect((await database.withScope(aliceScope,c=>c.query('SELECT * FROM public.execution_schedule_runs WHERE schedule_id=$1',[f.id]))).rowCount).toBe(0)
      await publish(f.active.lease);await due(f.id)
      expect((await Promise.all(Array.from({length:4},()=>plans().fireDue()))).reduce((a,b)=>a+b,0)).toBe(1)
      expect(await plans().fireDue()).toBe(0)
      expect((await plans().followups(f.filter)).items[0].status).toBe('queued')
      expect((await database.withScope(aliceScope,c=>c.query('SELECT * FROM public.execution_schedule_runs WHERE schedule_id=$1',[f.id]))).rowCount).toBe(1)
    })
    it.each([false,true])('silently completes one check without publishing raw output, group=%s',async group=>{
      const f=await prepared(group),before=group?(await rooms().messages(f.room!.id)).items.length:(await database.withScope(aliceScope,c=>c.query('SELECT * FROM public.runs WHERE session_id=$1',[f.session!.id]))).rowCount
      await due(f.id);await plans().fireDue();const active=await claim()
      await expect(plans().invoke(active.lease,'wrong-complete',{action:'complete',notify:false,summary:'Wrong tool'})).rejects.toMatchObject({statusCode:409})
      await expect(plans().invokeFollowup(active.lease,'renew',followup('Renewed'))).rejects.toMatchObject({statusCode:409})
      await expect(plans().invoke(active.lease,'recurring',operation('Recursive'))).rejects.toMatchObject({statusCode:409})
      const op:import('@synbeat/types').FollowupAction={action:'complete',outcome:'completed',summary:'Everything delivered.',notify:false}
      expect(await plans().invokeFollowup(active.lease,'conclusion',op)).toMatchObject({status:'recorded'})
      expect(await plans().invokeFollowup(active.lease,'conclusion',op)).toMatchObject({status:'recorded'})
      await expect(plans().invokeFollowup(active.lease,'second-conclusion',op)).rejects.toMatchObject({statusCode:409})
      const finished=await publish(active.lease,group);expect(finished.state).toBe('completed');expect(await publish(active.lease,group)).toEqual(finished)
      expect((await plans().followups(f.filter)).items[0]).toMatchObject({status:'completed',result:'Everything delivered.'})
      const after=group?(await rooms().messages(f.room!.id)).items.length:(await database.withScope(aliceScope,c=>c.query('SELECT * FROM public.runs WHERE session_id=$1',[f.session!.id]))).rowCount
      expect(after).toBe(before);expect(await plans().fireDue()).toBe(0)
    })
    it.each([false,true])('publishes only a successful attention notice, group=%s',async group=>{
      const f=await prepared(group);await due(f.id);await plans().fireDue();const active=await claim()
      await expect(plans().invokeFollowup(active.lease,'invalid',{action:'complete',outcome:'attention',summary:'Need a decision',notify:false})).rejects.toMatchObject({statusCode:422})
      await plans().invokeFollowup(active.lease,'attention',{action:'complete',outcome:'attention',summary:'Need a decision',notify:true,message:'Please choose a delivery date.'})
      expect((await plans().followups(f.filter)).items[0].status).toBe('checking')
      if(!group)expect((await privateTasks().latest(f.agent.id,f.session!.id))?.id).toBe(f.active.job.id)
      const result=await publish(active.lease,group);expect(result.state).toBe('completed')
      expect((await plans().followups(f.filter)).items[0].status).toBe('attention')
      if(group)expect((await rooms().messages(f.room!.id)).items.at(-1)?.text).toBe('Please choose a delivery date.')
      else expect(await privateTasks().latest(f.agent.id,f.session!.id)).toMatchObject({id:active.job.id,snapshot:{output:'Please choose a delivery date.'}})
    })
    it.each(['missing','failed'] as const)('keeps a %s conclusion out of the conversation',async mode=>{
      const f=await prepared(true),before=(await rooms().messages(f.room!.id)).items.length
      await due(f.id);await plans().fireDue();const active=await claim()
      if(mode==='failed')await plans().invokeFollowup(active.lease,'proposed',{action:'complete',outcome:'attention',summary:'Unconfirmed',notify:true,message:'Must not publish'})
      const result=await publish(active.lease,true,mode==='failed'?'failed':'completed')
      expect(result.state).toBe('failed');if(mode==='missing')expect(result.failure_code).toBe('followup_result_missing')
      expect((await plans().followups(f.filter)).items[0].status).toBe('failed')
      expect((await rooms().messages(f.room!.id)).items).toHaveLength(before)
    })
    it('withdraws leased checks and refuses cancellation while the check is running',async()=>{
      const f=await prepared();await due(f.id);await plans().fireDue();const leased=(await jobs().claim('followup-cancel',60000,'cloud'))!
      await plans().changeFollowup(f.id,{action:'cancel'},f.filter)
      expect((await jobs().get(leased.job.id)).state).toBe('cancelled')
      await expect(jobs().start(leased.lease)).rejects.toMatchObject({statusCode:409})
      const g=await prepared();await due(g.id);await plans().fireDue();await claim()
      await expect(plans().changeFollowup(g.id,{action:'cancel'},g.filter)).rejects.toMatchObject({statusCode:409})
    })
    it('permanently revokes pending follow-ups when the owner disables then re-enables them',async()=>{
      const f=await prepared(true)
      expect((await request('/followups/agents/'+f.agent.id+'/settings',{enabled:false},'PUT')).status).toBe(404)
      expect((await request('/followups/agents/'+f.agent.id+'/settings',{enabled:false},'PUT',bobToken)).status).toBe(200)
      await plans(bobScope).followupSettings(f.agent.id,true)
      expect((await plans().followups(f.filter)).items[0].status).toBe('cancelled')
      await due(f.id);expect(await plans().fireDue()).toBe(0)
      expect((await plans().followups(f.filter)).items[0].status).toBe('cancelled')
    })
    it('rechecks the owner switch after leasing and before starting a check',async()=>{
      const f=await prepared();await due(f.id);await plans().fireDue();const leased=(await jobs().claim('followup-switch',60000,'cloud'))!
      await plans().followupSettings(f.agent.id,false)
      expect(await jobs().start(leased.lease)).toMatchObject({continueExecution:false,job:{state:'interrupted'}})
    })
    it('rejects an owner setting mutation revoked after transaction admission',async()=>{
      const f=await prepared(),withScope=database.withScope.bind(database)
      const intercepted=vi.spyOn(database,'withScope').mockImplementationOnce((scope,work)=>withScope(scope,async c=>{
        await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id=$1 AND user_id=$2",[scope.organizationId,scope.userId])
        return work(c)
      }))
      try{await expect(plans().followupSettings(f.agent.id,false)).rejects.toMatchObject({statusCode:404})}
      finally{intercepted.mockRestore();await owner.query("UPDATE public.memberships SET status='active' WHERE organization_id=$1 AND user_id=$2",[aliceScope.organizationId,aliceScope.userId])}
      expect(await plans().followupSettings(f.agent.id)).toEqual({enabled:true})
    })
    it('bounds due dates to the original deadline and expires overdue intentions',async()=>{
      const f=await source()
      await expect(plans().invokeFollowup(f.active.lease,'too-far',{...followup('Late'),due_at:new Date(Date.now()+31*86400000).toISOString()})).rejects.toMatchObject({statusCode:422})
      await expect(plans().changeFollowup(f.id,{action:'update',due_at:new Date(Date.now()+31*86400000).toISOString()},f.filter)).rejects.toMatchObject({statusCode:422})
      await publish(f.active.lease)
      await database.withScope(aliceScope,c=>c.query("UPDATE public.execution_schedules SET due_at=clock_timestamp()-interval '2 seconds',ends_at=clock_timestamp()-interval '1 second',next_run_at=clock_timestamp()-interval '2 seconds' WHERE id=$1",[f.id]))
      expect(await plans().fireDue()).toBe(0);expect((await plans().followups(f.filter)).items[0].status).toBe('expired')
    })
    it('rejects read-only follow-up mutations and stale leases',async()=>{
      const f=await settingsFixture(),s=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:true})
      await jobs().enqueue({target:{sessionId:f.session!.id},requestId:'readonly-followup',prompt:'Check',privateCloud:{agentId:f.agent.id,consentId:s.consent_id!}})
      const active=await claim()
      await expect(plans().invokeFollowup(active.lease,'readonly',followup())).rejects.toMatchObject({statusCode:409})
      expect(await plans().invokeFollowup(active.lease,'list',{action:'list'})).toEqual({items:[]})
      await database.withScope(aliceScope,c=>c.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[active.job.id]))
      await expect(plans().invokeFollowup(active.lease,'expired',{action:'list'})).rejects.toMatchObject({statusCode:409})
    })
    it('keeps follow-up creation bounded to 20 active intentions per conversation',async()=>{
      const f=await source()
      for(let i=1;i<20;i++)await plans().invokeFollowup(f.active.lease,'followup-'+i,followup('Check '+i))
      await expect(plans().invokeFollowup(f.active.lease,'overflow',followup('Overflow'))).rejects.toMatchObject({statusCode:409})
      expect((await plans().followups(f.filter)).items).toHaveLength(20)
      await plans().changeFollowup(f.id,{action:'cancel'},f.filter)
      expect(await plans().invokeFollowup(f.active.lease,'after-cancel',followup('After cancellation'))).toMatchObject({status:'pending'})
    })
    it('defers the twenty-first daily check without losing its intention',async()=>{
      const f=await source()
      for(let i=1;i<20;i++)await plans().invokeFollowup(f.active.lease,'daily-'+i,followup('Daily '+i))
      await publish(f.active.lease)
      for(const row of (await plans().followups(f.filter)).items){
        await due(row.id);expect(await plans().fireDue()).toBe(1);const active=await claim()
        await plans().invokeFollowup(active.lease,'quiet',{action:'complete',outcome:'completed',summary:'Checked',notify:false});await publish(active.lease)
      }
      await jobs().enqueue({target:f.t,requestId:'daily-extra',prompt:'One more check',privateCloud:{agentId:f.agent.id,consentId:f.consent}})
      const extra=await claim(),created=await plans().invokeFollowup(extra.lease,'extra',followup('After daily limit'))
      await publish(extra.lease);await due(created.id as string)
      expect(await plans().fireDue()).toBe(0)
      expect((await plans().followups(f.filter)).items.find(r=>r.id===created.id)).toMatchObject({status:'pending',waiting_reason:'followup_daily_limit'})
      expect(await maintenance.scheduleScopes()).toEqual([])
    },60000)
    it('shares group follow-up summaries without granting another member mutation rights',async()=>{
      const f=await prepared(true)
      expect((await plans(bobScope).followups(f.filter)).items[0]).toMatchObject({id:f.id,can_manage:false})
      expect((await plans(otherScope).followups(f.filter)).items).toEqual([])
      await expect(plans(bobScope).changeFollowup(f.id,{action:'cancel'},f.filter)).rejects.toMatchObject({statusCode:404})
      expect((await plans(bobScope).followups({agentId:f.agent.id})).items).toEqual([])
    })
    it('maps a private source to its published transcript and stops a quiet check through HTTP',async()=>{
      const f=await prepared(),sourceRun=(await jobs().get(f.active.job.id)).published_run_id
      expect((await plans().followups(f.filter)).items[0]).toMatchObject({source_message_id:sourceRun,storage_backend:'postgres'})
      await due(f.id);await plans().fireDue();const active=await claim()
      const cancelled=await request('/agents/'+f.agent.id+'/sessions/'+f.session!.id+'/execution/tasks/'+active.job.id+'/control',{type:'cancel',request_id:'cancel-followup'})
      expect(cancelled.status).toBe(200);expect((await jobs().get(active.job.id)).state).toBe('cancel_requested')
      await jobs().acknowledgeCancelled(active.lease)
      expect((await plans().followups(f.filter)).items[0].status).toBe('cancelled')
    })
    it.each([false,true])('uses the native Pi follow-up tool through SQL, group=%s',async group=>{
      const f=await setup(group);behavior='sdk-followup'
      const job=await jobs().enqueue({target:f.t,requestId:'native-followup',prompt:'Follow up tomorrow.',...(group?{roomCloud:{consentId:f.consent}}:{privateCloud:{agentId:f.agent.id,consentId:f.consent}})})
      await publicWorker(undefined,45000,1000)
      await eventually(async()=>['completed','failed','interrupted'].includes((await jobs().get(job.id)).state),45000)
      expect((await jobs().get(job.id)).state).toBe('completed')
      expect((await plans().followups(group?{roomId:f.room!.id}:{agentId:f.agent.id,sessionId:f.session!.id})).items[0]).toMatchObject({title:'Native follow-up',status:'pending'})
      expect(received.some(r=>r.body.messages?.some((m:any)=>m.role==='tool'&&String(m.content).includes('pending')))).toBe(true)
    },60000)
    it('executes a persisted one-shot after dispatcher restart with a bound tool context',async()=>{
      const f=await prepared();await due(f.id)
      const driver=runtimeFixtureDriver(async(input,_config,request)=>{
        expect(request.systemPrompt).toContain('manage_followup complete')
        await expect(input.followup({sessionId:'forged',runId:input.runId,toolCallId:'wrong-context',operation:{action:'list'}})).rejects.toThrow('another runtime turn')
        await input.followup({sessionId:input.sessionId,runId:input.runId,toolCallId:'done',operation:{action:'complete',outcome:'completed',summary:'Checked after restart',notify:false}})
      })
      await publicWorker(driver.factory)
      await eventually(async()=>(await plans().followups(f.filter)).items[0]?.status==='completed')
      expect((await plans().followups(f.filter)).items[0].result).toBe('Checked after restart')
    },30000)
  })
  it('binds HTTP plans to the selected conversation and preserves pause/edit CAS without SQLite',async()=>{
    const f=await setup(),body={name:'Hourly',agent_id:f.agent.id,session_id:f.session!.id,room_id:'',cron_expression:'0 * * * *',timezone:'Asia/Shanghai',prompt:'Report',enabled:false}
    expect((await request('/schedules',{...body,agent_id:'wrong'})).status).toBe(422)
    expect(await plans().list()).toEqual([])
    const created=await request('/schedules',body);expect(created.status).toBe(201);const row=await created.json()
    expect(row).toMatchObject({storage_backend:'postgres',enabled:false,next_run_at:null,can_manage:true,session_id:f.session!.id})
    expect((await request('/schedules/'+row.id,{name:'Changed',version:row.version},'PATCH')).status).toBe(200)
    expect((await request('/schedules/'+row.id,{name:'Stale',version:row.version},'PATCH')).status).toBe(409)
    expect((await request('/schedules/'+row.id+'/toggle')).status).toBe(404)
    expect((await request('/schedules/'+row.id+'/toggle',{})).status).toBe(200)
    expect((await request('/schedules/'+row.id,undefined,'DELETE')).status).toBe(204)
    expect((await plans().get(row.id)).cancelled_at).not.toBeNull()
    expect((await request('/schedules/'+row.id+'/toggle',{})).status).toBe(409)
    expect(()=>getDatabase()).toThrow()
  })
  it('keeps tool receipts idempotent, scoped and immutable, rejecting cancelled calls',async()=>{
    const f=await setup(),job=await jobs().enqueue({target:f.t,requestId:'schedule-tool-source',prompt:'Set a plan',privateCloud:{agentId:f.agent.id,consentId:f.consent}}),active=await claim()
    const results=await Promise.all(Array.from({length:4},()=>plans().invoke(active.lease,'create-once',operation())))
    expect(new Set(results.map(r=>r.id)).size).toBe(1);expect(await plans().list()).toHaveLength(1)
    await expect(plans().invoke(active.lease,'create-once',operation('Changed'))).rejects.toMatchObject({statusCode:409})
    await expect(plans(bobScope).invoke(active.lease,'foreign',operation())).rejects.toMatchObject({statusCode:404})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.execution_schedule_calls SET result='{}'"))).rejects.toMatchObject({code:'42501'})
    await expect(database.withScope(aliceScope,c=>c.query("UPDATE public.execution_jobs SET publication_suppressed=true,result_hash=$2,state='completed' WHERE id=$1",[job.id,'a'.repeat(64)]))).rejects.toThrow('invalid_silent_publication')
    await jobs().cancel(job.id)
    await expect(plans().invoke(active.lease,'cancelled',operation('Cancelled'))).rejects.toMatchObject({statusCode:409})
  })
  it('admits a due occurrence once across concurrent schedulers and coalesces missed ticks',async()=>{
    const f=await setup(),plan=await plans().create(f.t,operation());await due(plan.id)
    expect(await maintenance.scheduleScopes()).toEqual([aliceScope])
    const fired=await Promise.all(Array.from({length:4},()=>plans().fireDue()))
    expect(fired.reduce((a,b)=>a+b,0)).toBe(1)
    const runs=await plans().runs(plan.id);expect(runs).toHaveLength(1);expect(runs[0].status).toBe('queued')
    expect(Date.parse((await plans().get(plan.id)).next_run_at!)).toBeGreaterThan(Date.now())
    expect(await maintenance.scheduleScopes()).toEqual([])
    expect(await plans().fireDue()).toBe(0)
  })
  it('rejects read-only and expired schedule mutations',async()=>{
    const f=await settingsFixture(),s=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:true})
    await jobs().enqueue({target:{sessionId:f.session!.id},requestId:'readonly',prompt:'Check',privateCloud:{agentId:f.agent.id,consentId:s.consent_id!}})
    const active=await claim()
    await expect(plans().invoke(active.lease,'readonly',operation())).rejects.toMatchObject({statusCode:409})
    expect(await plans().invoke(active.lease,'list',{action:'list'})).toEqual({items:[]})
    await database.withScope(aliceScope,c=>c.query("UPDATE public.execution_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[active.job.id]))
    await expect(plans().invoke(active.lease,'expired',{action:'list'})).rejects.toMatchObject({statusCode:409})
  })
  it('rolls back the job and due cursor if recording an occurrence fails',async()=>{
    const f=await setup(),plan=await plans().create(f.t,operation());await due(plan.id);const before=await plans().get(plan.id)
    await owner.query("CREATE FUNCTION public.schedule_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER schedule_fail BEFORE INSERT ON public.execution_schedule_runs FOR EACH ROW EXECUTE FUNCTION public.schedule_fail()")
    try{await expect(plans().fireDue()).rejects.toThrow();expect(await plans().get(plan.id)).toMatchObject({next_run_at:before.next_run_at});expect(await plans().runs(plan.id)).toEqual([])
      expect((await database.withScope(aliceScope,c=>c.query('SELECT * FROM public.execution_dispatch'))).rowCount).toBe(0)}
    finally{await owner.query('DROP TRIGGER schedule_fail ON public.execution_schedule_runs; DROP FUNCTION public.schedule_fail()')}
    expect(await plans().fireDue()).toBe(1)
  })
  it('withdraws queued and preparing work on pause, while leaving started work running',async()=>{
    const f=await setup(),plan=await plans().create(f.t,operation());await due(plan.id);await plans().fireDue()
    const preparing=(await jobs().claim('preparing',60000,'cloud'))!
    await plans().change(plan.id,{action:'pause',id:plan.id})
    expect((await jobs().get(preparing.job.id)).state).toBe('cancelled')
    await plans().change(plan.id,{action:'resume',id:plan.id});await due(plan.id);await plans().fireDue();const running=await claim()
    await plans().change(plan.id,{action:'pause',id:plan.id})
    expect((await jobs().get(running.job.id)).state).toBe('running');await publish(running.lease)
    expect((await plans().runs(plan.id))[0].status).toBe('completed')
  })
  it('pauses plans with changed consent and does not revive them using new permission',async()=>{
    const f=await setup(),plan=await plans().create(f.t,operation());await due(plan.id)
    const current=await settings().get(f.agent.id,f.session!.id)
    await settings().update(f.agent.id,f.session!.id,current.settings!.version,{enabled:false})
    expect(await plans().fireDue()).toBe(0)
    expect(await plans().get(plan.id)).toMatchObject({enabled:false,blocked_reason:'authorization_changed'})
    expect((await plans().runs(plan.id))[0]).toMatchObject({status:'failed',error:'authorization_changed'})
    await expect(plans().change(plan.id,{action:'resume',id:plan.id})).rejects.toMatchObject({statusCode:409})
  })
  it('records a skipped occurrence instead of accumulating work in a busy conversation',async()=>{
    const f=await setup(),plan=await plans().create(f.t,operation())
    await jobs().enqueue({target:f.t,requestId:'manual',prompt:'manual',privateCloud:{agentId:f.agent.id,consentId:f.consent}})
    await due(plan.id);expect(await plans().fireDue()).toBe(0)
    expect((await plans().runs(plan.id))[0]).toMatchObject({status:'skipped',error:'execution_unavailable'})
    expect((await plans().get(plan.id)).enabled).toBe(true)
  })
  it.each([false,true])('keeps changes-only checks quiet until a successful receipt, group=%s',async group=>{
    const f=await setup(group),plan=await plans().create(f.t,operation('Monitor','changes'))
    const before=group?(await rooms().messages(f.room!.id)).items.length:0
    await due(plan.id);await plans().fireDue();const active=await claim()
    await expect(plans().invoke(active.lease,'extend',operation('Another'))).rejects.toMatchObject({statusCode:409})
    expect(await plans().invoke(active.lease,'complete',{action:'complete',notify:false,summary:'No change.'})).toMatchObject({status:'recorded'})
    const result=await publish(active.lease,group);expect(result.state).toBe('completed')
    expect(await publish(active.lease,group)).toEqual(result)
    expect((await plans().runs(plan.id))[0]).toMatchObject({status:'completed',result_text:'No change.'})
    if(group)expect((await rooms().messages(f.room!.id)).items).toHaveLength(before)
    else {
      expect((await database.withScope(aliceScope,c=>c.query('SELECT * FROM public.runs WHERE session_id=$1',[f.session!.id]))).rowCount).toBe(0)
      expect(await new PostgresPrivateTaskStore(database,aliceScope).latest(f.agent.id,f.session!.id)).toBeNull()
    }
  })
  it('publishes only the committed notification and fails a monitor that omits its conclusion',async()=>{
    const f=await setup(true),plan=await plans().create(f.t,operation('Monitor','changes'))
    await due(plan.id);await plans().fireDue();let active=await claim()
    await plans().invoke(active.lease,'result',{action:'complete',notify:true,summary:'Changed',message:'Action needed.'})
    await publish(active.lease,true)
    expect((await rooms().messages(f.room!.id)).items.at(-1)?.text).toBe('Action needed.')
    await due(plan.id);await plans().fireDue();active=await claim()
    expect(await publish(active.lease,true)).toMatchObject({state:'failed',failure_code:'schedule_result_missing'})
    expect((await rooms().messages(f.room!.id)).items.filter(m=>m.sender_type==='agent')).toHaveLength(1)
    await due(plan.id);await plans().fireDue();active=await claim()
    await plans().invoke(active.lease,'failed-result',{action:'complete',notify:true,summary:'Changed',message:'Must not publish.'})
    await publish(active.lease,true,'failed')
    expect((await rooms().messages(f.room!.id)).items.filter(m=>m.sender_type==='agent')).toHaveLength(1)
  })
  it('shows a private monitor task only after its actionable notification is published',async()=>{
    const f=await setup(),plan=await plans().create(f.t,operation('Actionable monitor','changes'));await due(plan.id);await plans().fireDue();const active=await claim()
    expect(await privateTasks().latest(f.agent.id,f.session!.id)).toBeNull()
    await plans().invoke(active.lease,'notify',{action:'complete',notify:true,summary:'Found change',message:'Please review the new result.'})
    const completed=await publish(active.lease)
    expect(completed.published_run_id).toBeTruthy()
    expect(await privateTasks().latest(f.agent.id,f.session!.id)).toMatchObject({id:active.job.id,state:'completed',snapshot:{output:'Please review the new result.'}})
  })
  it.each([false,true])('executes the real Pi schedule tool through SQL, group=%s',async group=>{
    const f=await setup(group);behavior='sdk-schedule'
    const job=await jobs().enqueue({target:f.t,requestId:'native-schedule',prompt:'Create a recurring report.',...(group?{roomCloud:{consentId:f.consent}}:{privateCloud:{agentId:f.agent.id,consentId:f.consent}})})
    await publicWorker(undefined,45000,1000)
    await eventually(async()=>['completed','failed','interrupted'].includes((await jobs().get(job.id)).state),45000)
    expect((await jobs().get(job.id)).state).toBe('completed')
    expect((await plans().list())[0]).toMatchObject({name:'Native schedule',agent_id:f.agent.id,room_id:group?f.room!.id:null,session_id:group?null:f.session!.id})
    expect(received.some(r=>r.body.messages?.some((m:any)=>m.role==='tool'&&String(m.content).includes('created')))).toBe(true)
  },60000)
  it('propagates background restrictions and quiet publication to delegated agents',async()=>{
    const f=await setup(true),receiver=await conversations().createAgent({name:'Schedule receiver',harnessKind:'pi'})
    const provider=await models.forScope(aliceScope).create({name:'Schedule receiver model',baseUrl:upstreamOrigin+'/v1',models:['model-a'],apiKey:secret})
    await bindings().bind(receiver.id,0,provider.id,'model-a');await rooms().addAgent(f.room!.id,receiver.id)
    const config=new PostgresRoomExecutionSettingsStore(database,aliceScope,models),current=await config.get(f.room!.id,receiver.id)
    await config.update(f.room!.id,receiver.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full'})
    const plan=await plans().create(f.t,operation('Delegated monitor','changes'));await due(plan.id);await plans().fireDue();const active=await claim()
    const roomBefore=await rooms().getRoom(f.room!.id)
    const sent=await jobs().sendToAgent(active.lease,{toAgentRef:receiver.id,toolCallId:'delegate',intent:'request',content:'Check details.'})
    expect(sent.ok).toBe(true)
    expect((await rooms().messages(f.room!.id)).items.at(-1)?.metadata).toMatchObject({background_quiet:true})
    expect(await rooms().getRoom(f.room!.id)).toMatchObject({unread_count:roomBefore.unread_count,latest_message:roomBefore.latest_message})
    await plans().invoke(active.lease,'quiet',{action:'complete',notify:false,summary:'Requested detail check.'});await publish(active.lease,true)
    const child=await claim();expect(child.job.agent_id).toBe(receiver.id)
    await expect(plans().invoke(child.lease,'escalate',operation('More monitoring'))).rejects.toMatchObject({statusCode:409})
    await expect(plans().invokeFollowup(child.lease,'followup-escalate',{action:'create',title:'Recursive follow-up',instructions:'Keep checking',due_at:new Date(Date.now()+3600000).toISOString()})).rejects.toMatchObject({statusCode:409})
    await expect(plans().invokeFollowup(child.lease,'followup-complete',{action:'complete',outcome:'completed',summary:'Forged child result',notify:false})).rejects.toMatchObject({statusCode:409})
    await expect(plans().invoke(child.lease,'complete',{action:'complete',notify:true,summary:'Child',message:'Leak'})).rejects.toMatchObject({statusCode:409})
    const before=(await rooms().messages(f.room!.id)).items.length
    await publish(child.lease,true);expect((await rooms().messages(f.room!.id)).items).toHaveLength(before)
  })
  it('isolates private plans, shares bounded group history and denies another member changes',async()=>{
    const f=await setup(),privatePlan=await plans().create(f.t,operation('Private'))
    expect(await plans(bobScope).list()).toEqual([]);await expect(plans(otherScope).get(privatePlan.id)).rejects.toMatchObject({statusCode:404})
    const g=await setup(true),plan=await plans().create(g.t,operation('Group'))
    expect(await plans().list({agentId:g.agent.id})).toEqual([])
    expect((await plans(bobScope).list({roomId:g.room!.id}))[0]).toMatchObject({id:plan.id,can_manage:false})
    await expect(plans(bobScope).change(plan.id,{action:'pause',id:plan.id})).rejects.toMatchObject({statusCode:404})
    await due(plan.id);await plans().fireDue();const active=await claim();await publish(active.lease,true)
    expect((await plans(bobScope).runs(plan.id))[0]).toMatchObject({status:'completed',result_text:'raw check output'})
    expect(await database.withScope(otherScope,async c=>(await c.query('SELECT * FROM public.synbeat_schedule_history($1)',[plan.id])).rows)).toEqual([])
    expect(JSON.stringify(await plans(bobScope).runs(plan.id))).not.toContain(secret)
  })
  it('rejects invalid frequency, timezone, expired deadlines and too many enabled plans',async()=>{
    const f=await setup()
    for(const patch of [{cron:'* * * * *'},{cron:'0 * * * * *'},{timezone:'Mars/Base'},{ends_at:'2020-01-01T00:00:00Z'},{ends_at:'2099-01-01T00:00:00'}])
      await expect(plans().create(f.t,{...operation(),...patch})).rejects.toMatchObject({statusCode:422})
    for(let i=0;i<20;i++)await plans().create(f.t,operation('Plan '+i))
    await expect(plans().create(f.t,operation('21st'))).rejects.toMatchObject({statusCode:409})
    expect(await plans().list()).toHaveLength(20)
  })
  it('rechecks active membership in RLS and history after the transaction scope was admitted',async()=>{
    const f=await setup(),plan=await plans().create(f.t,operation('Membership monitor','changes'));await due(plan.id);await plans().fireDue();const active=await claim()
    await plans().invoke(active.lease,'check',{action:'complete',notify:false,summary:'Private monitoring fact'});await publish(active.lease)
    await database.withScope(aliceScope,async c=>{
      expect((await c.query('SELECT * FROM public.synbeat_schedule_history($1)',[plan.id])).rowCount).toBe(1)
      await owner.query("UPDATE public.memberships SET status='removed' WHERE organization_id=$1 AND user_id=$2",[aliceScope.organizationId,aliceScope.userId])
      for(const table of ['execution_schedules','execution_schedule_runs','execution_schedule_calls','execution_schedule_checks'])
        expect((await c.query('SELECT * FROM public.'+table)).rows).toEqual([])
      expect((await c.query('SELECT * FROM public.synbeat_schedule_history($1)',[plan.id])).rows).toEqual([])
    })
    expect(await maintenance.scheduleScopes()).toEqual([])
  })
  it('lets the running SQL private agent create a plan and a new dispatcher execute it after restart',async()=>{
    const f=await dispatchFixture();let created:any
    const first=runtimeFixtureDriver(async input=>{
      await expect(input.schedule({sessionId:'forged',runId:input.runId,toolCallId:'bad',operation:operation()})).rejects.toThrow()
      created=await input.schedule({sessionId:input.sessionId,runId:input.runId,toolCallId:'create',operation:operation('Restart monitor','changes')})
    })
    const worker=await publicWorker(first.factory),task=await publicTask(f)
    await eventually(async()=>(await jobs().get(task.id)).state==='completed')
    expect(created).toMatchObject({status:'created',session_id:f.session!.id});await worker.dispatcher.close()
    await due(created.id)
    const second=runtimeFixtureDriver(async(input,_config,request)=>{
      expect(request.systemPrompt).toContain('scheduled background check')
      await input.schedule({sessionId:input.sessionId,runId:input.runId,toolCallId:'check',operation:{action:'complete',notify:false,summary:'Stable after restart'}})
    })
    await publicWorker(second.factory)
    await eventually(async()=>(await plans().runs(created.id))[0]?.status==='completed')
    expect((await plans().runs(created.id))[0].result_text).toBe('Stable after restart')
  },30000)
})

describe('PostgreSQL SQL server lifecycle',()=>{
  function config():NodeJS.ProcessEnv {
    const url=(role:string)=>{const u=new URL(runtimeUrl);u.username=role;return u.toString()}
    return {HUB_SECRET_KEY:'synthetic-server-fixture',SYNBEAT_PG_RUNTIME_URL:runtimeUrl,SYNBEAT_PG_IDENTITY_URL:url(identityRole),
      SYNBEAT_PG_MODEL_URL:url(modelRole),SYNBEAT_PG_EXECUTION_MAINTENANCE_URL:url(maintenanceRole),SYNBEAT_PG_WORKSPACE_ROOT:fileRoot,
      SYNBEAT_MODEL_CREDENTIAL_ACTIVE_KEY:'fixture',SYNBEAT_MODEL_CREDENTIAL_KEYS:JSON.stringify({fixture:key.toString('base64')})}
  }
  it('expires persisted approvals with cloud execution disabled on the real SQL server',async()=>{
    const f=await fixture(),store=new PostgresApprovalStore(database,f.actorScope)
    const pending=await store.create(f.claim.lease,{id:'offline-maintenance',sessionId:f.context.systemSessionId,
      actionDigest:'a'.repeat(64),toolName:'write',toolInput:{path:'example.txt'},severity:'high',summary:'write',timeoutMs:10000})
    await owner.query("UPDATE public.execution_approvals SET created_at=created_at-interval '20 seconds',expires_at=expires_at-interval '20 seconds' WHERE id=$1",[pending.id])
    const service=await createPostgresServer({env:config(),blobs:skillBlobs})
    try{
      await service.listen(0,'127.0.0.1')
      await eventually(async()=>(await owner.query('SELECT status FROM public.execution_approvals WHERE id=$1',[pending.id])).rows[0].status==='timed_out')
      expect(await (await service.app.request('/api/health')).json()).toMatchObject({executionReady:false})
    }finally{await service.close()}
  })
  it('serves login, SQL resources and the SPA on one real listener without initializing SQLite',async()=>{
    const root=join(fileRoot,'team-fixture');mkdirSync(root);writeFileSync(join(root,'index.html'),'<html>SQL Team fixture</html>')
    const service=await createPostgresServer({env:{...config(),SYNBEAT_TEAM_STATIC_ROOT:root},blobs:skillBlobs})
    try {
      const listening=await service.listen(0,'127.0.0.1'),base='http://127.0.0.1:'+(listening.address() as {port:number}).port
      expect(await (await fetch(base+'/api/hub/health')).json()).toMatchObject({storage:'postgres',executionReady:false,hubReady:false})
      expect(await (await fetch(base+'/conversation/example')).text()).toContain('SQL Team fixture')
      const headers={Authorization:'Bearer '+aliceToken,'Content-Type':'application/json'}
      const login=await fetch(base+'/api/hub/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:alice.username,password:'grant-fixture'})})
      expect(login.status).toBe(200)
      const created=await fetch(base+'/api/agents',{method:'POST',headers,body:JSON.stringify({name:'From SQL entry'})})
      expect(created.status).toBe(201);const agent=await created.json()
      expect((await conversations().agent(agent.id)).name).toBe('From SQL entry')
      expect((await fetch(base+'/api/agents/'+agent.id,{headers:{Authorization:'Bearer '+bobToken}})).status).toBe(404)
      const missing=await fetch(base+'/api/not-migrated',{headers});expect(missing.status).toBe(404)
      expect(missing.headers.get('content-type')).toContain('application/json')
      expect(()=>getDatabase()).toThrow()
    }finally{await service.close();await service.close()}
    expect((await service.app.request('/api/health')).status).toBe(503)
  })
  it('runs public private tasks through the assembled SQL server and drains its worker',async()=>{
    const f=await dispatchFixture(),provider=new WorkspaceToolProvider(),driver=runtimeFixtureDriver()
    const signingKey=generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'}).toString()
    const service=await createPostgresServer({env:{...config(),SYNBEAT_CLOUD_TOOLS_ENABLED:'true',SYNBEAT_RUN_GRANT_PRIVATE_KEY:signingKey},blobs:skillBlobs,
      runtimeFactory:options=>createPostgresCloudRuntime({...options,provider,driverFactory:driver.factory,configuration:{workspaceRoot:fileRoot,
        providerKey:'server-fixture',image:'tools@sha256:'+'a'.repeat(64),runtime:'runsc',quotaCommand:join(fileRoot,'fixture-quota'),capacity:2,idleMs:60000,pids:512}})})
    try {
      const listening=await service.listen(0,'127.0.0.1'),base='http://127.0.0.1:'+(listening.address() as {port:number}).port
      await eventually(async()=>Boolean((await (await fetch(base+'/api/health')).json()).executionReady))
      const response=await fetch(base+'/api'+f.path+'/tasks?initial_progress=1',{method:'POST',headers:{Authorization:'Bearer '+aliceToken,'Content-Type':'application/json'},body:JSON.stringify(f.body)})
      expect(response.status).toBe(200);const task=await response.json()
      expect(task.snapshot.phase).not.toBe('queued')
      await eventually(async()=>(await jobs().get(task.id)).state==='completed')
      expect(driver.submit).toHaveBeenCalledTimes(1)
      expect((await (await fetch(base+'/api'+f.path+'/tasks/'+task.id,{headers:{Authorization:'Bearer '+aliceToken}})).json()).state).toBe('completed')
    }finally{await service.close()}
    expect(()=>getDatabase()).toThrow()
  })
  it('refuses changed schema checksums and closes failed startup pools',async()=>{
    const old=(await owner.query('SELECT checksum FROM public.synbeat_schema_migrations WHERE version=1')).rows[0].checksum
    await owner.query("UPDATE public.synbeat_schema_migrations SET checksum='changed' WHERE version=1")
    try{await expect(createPostgresServer({env:config(),blobs:skillBlobs})).rejects.toThrow('schema')}
    finally{await owner.query('UPDATE public.synbeat_schema_migrations SET checksum=$1 WHERE version=1',[old])}
    const service=await createPostgresServer({env:config(),blobs:skillBlobs});await service.close()
  })
  it('starts the compiled main entry in SQL mode and exits without opening the legacy database on configuration failure',async()=>{
    const entry=fileURLToPath(new URL('../../dist/index.js',import.meta.url)),legacyPath=join(fileRoot,'must-not-create-sqlite.db')
    const portServer=createServer();await new Promise<void>(resolve=>portServer.listen(0,'127.0.0.1',resolve))
    const port=(portServer.address() as {port:number}).port;await new Promise<void>(resolve=>portServer.close(()=>resolve()))
    const env={...process.env,...config(),SYNBEAT_DATABASE_BACKEND:'postgres',SYNBEAT_HUB_HOST:'127.0.0.1',SYNBEAT_HUB_PORT:String(port),
      SYNBEAT_PG_MIGRATION_URL:'',HUB_DB_PATH:legacyPath,HUB_DATA_DIR:join(fileRoot,'entry-data'),SYNBEAT_CLOUD_TOOLS_ENABLED:'false'}
    const child=spawn(process.execPath,[entry],{env,windowsHide:true,stdio:['ignore','pipe','pipe']})
    const exited=new Promise<number|null>((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject)})
    // Drain without logging credentials or child diagnostic payloads.
    child.stdout.resume();child.stderr.resume()
    try {
      await eventually(async()=>{
        if(child.exitCode!==null||child.signalCode)throw new Error('Compiled SQL entry exited before readiness (code '+child.exitCode+', signal '+child.signalCode+').')
        try{return (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()).storage==='postgres'}catch{return false}
      },20000)
      expect(existsSync(legacyPath)).toBe(false)
    }finally{child.kill('SIGTERM');await exited}
    const bad=spawn(process.execPath,[entry],{env:{...env,SYNBEAT_PG_RUNTIME_URL:'invalid'},windowsHide:true,stdio:['ignore','pipe','pipe']})
    bad.stdout.resume();bad.stderr.resume()
    const code=await new Promise<number|null>((resolve,reject)=>{bad.once('exit',resolve);bad.once('error',reject)})
    expect(code).toBe(1);expect(existsSync(legacyPath)).toBe(false)
  },45000)
})

describe('PostgreSQL selected room skills',()=>{
  const catalog=(scope=bobScope)=>new PostgresCatalogStore(database,scope)
  async function shared() {
    const f=await fixture(true,false);await jobs().cancel(f.job.id)
    const skill=async(name:string,dependencies:{id:string;version?:string}[]=[])=>{
      const id='room-skill-'+randomBytes(6).toString('hex'),sha='a'.repeat(64)
      const published=await catalog(aliceScope).publish({id,kind:'skill',version:'1.0',name,dependencies,blob:{ref:'catalog/'+sha+'.zip',sha256:sha,size:1}})
      const bound=await catalog().attach(f.agent.id,id,published.version.id)
      const grant:RoomSkillSelection={binding_id:bound.id,item_id:bound.item_id,version_id:bound.version_id,grant_id:bound.grant_id,revision:bound.revision}
      return {...published,bound,grant}
    }
    const selected=await skill('Shared research'),privateOnly=await skill('Private research')
    return {...f,selected,privateOnly,skill}
  }
  const select=async(f:Awaited<ReturnType<typeof shared>>,selected:RoomSkillSelection[]= [f.selected.grant])=>{
    const previous=await rooms(bobScope).getAgentMemory(f.room!.id,f.agent.id)
    return rooms(bobScope).updateAgentMemory(f.room!.id,f.agent.id,previous.memory_entries,previous.member_version,previous.grant_id,selected)
  }
  async function claim(f:Awaited<ReturnType<typeof shared>>) {
    const job=await jobs().enqueue({requestId:'room-skills-'+randomBytes(6).toString('hex'),prompt:'Use only selected skills',target:{roomId:f.room!.id,agentId:f.agent.id}})
    const leased=(await jobs().claim('room-skill-worker',60_000))!,store=new PostgresExecutionCatalogStore(database,aliceScope)
    const skills=await store.selectedForRoom(leased.lease),payload={...f.payload,runId:job.id,attempt:leased.lease.attempt,skills}
    const grant=await authorization.issue(aliceScope,leased.lease,payload)
    await jobs().start(leased.lease)
    return {job,leased,store,skills,payload,grant}
  }
  it('shares only selected pinned skills with another requester and keeps private bindings private',async()=>{
    const f=await shared(),saved=await select(f),run=await claim(f)
    expect(saved.portable_skill_ids).toEqual([f.selected.item.id])
    expect(run.skills).toEqual([expect.objectContaining({id:f.selected.item.id,authority:expect.objectContaining({source:'room_selection',grantId:saved.grant_id})})])
    expect((await run.store.snapshot(run.leased.lease,run.skills))[0].name).toBe('Shared research')
    await expect(catalog(aliceScope).portableSkills(f.agent.id)).rejects.toThrow()
    const roster=await rooms().roomMembers(f.room!.id)
    expect(JSON.stringify(roster)).not.toContain(f.privateOnly.item.id)
    await authorization.checkActive(encodeRunGrantCapability(run.grant))
    const rows=await database.withScope(aliceScope,c=>c.query('SELECT id FROM public.agent_portable_skill_bindings WHERE agent_id=$1',[f.agent.id]))
    expect(rows.rows).toEqual([])
  })
  it('requires the owner and viewed grant, preserves skills on memory-only edits, and writes an immutable audit',async()=>{
    const f=await shared(),previous=await rooms(bobScope).getAgentMemory(f.room!.id,f.agent.id),saved=await select(f)
    await expect(rooms().updateAgentMemory(f.room!.id,f.agent.id,[],saved.member_version,saved.grant_id,[])).rejects.toMatchObject({statusCode:403})
    await expect(rooms(bobScope).updateAgentMemory(f.room!.id,f.agent.id,[],previous.member_version,previous.grant_id,[])).rejects.toMatchObject({statusCode:409})
    const path=`/hub/rooms/${f.room!.id}/members/agent/${f.agent.id}/assets`
    const response=await request(path,{version:saved.member_version,grant_id:saved.grant_id,memory_entries:[]},'PATCH',bobToken)
    expect(response.status).toBe(200);expect((await response.json()).portable_skill_grants).toEqual([f.selected.grant])
    expect((await request(path,{version:saved.member_version,grant_id:saved.grant_id,memory_entries:[],portable_skill_ids:[f.selected.item.id]},'PATCH',bobToken)).status).toBe(422)
    const audit=await database.withScope(bobScope,c=>c.query('SELECT skill_grants FROM public.room_agent_skill_versions WHERE member_grant_id=$1',[saved.grant_id]))
    expect(audit.rows[0].skill_grants).toEqual([f.selected.grant])
    await expect(database.withScope(bobScope,c=>c.query('DELETE FROM public.room_agent_skill_versions'))).rejects.toMatchObject({code:'42501'})
  })
  it('revokes running authority on portable detach/regrant and requires an explicit fresh group selection',async()=>{
    const f=await shared();await select(f);const run=await claim(f)
    const tool=await runtimeTools({...f,job:run.job,claim:run.leased,payload:run.payload,grant:run.grant})
    await tool.tools.checkActive(encodeRunGrantCapability(tool.grant))
    const removed=await catalog().detach(f.agent.id,f.selected.bound.id,{revision:f.selected.bound.revision,grant_id:f.selected.bound.grant_id})
    const bound=await catalog().attach(f.agent.id,f.selected.item.id,f.selected.version.id,{revision:removed.revision,grant_id:removed.grant_id})
    await expect(authorization.checkActive(encodeRunGrantCapability(run.grant))).rejects.toThrow()
    await expect(tool.tools.checkActive(encodeRunGrantCapability(tool.grant))).rejects.toThrow()
    await expect(select(f)).rejects.toMatchObject({statusCode:409})
    await select(f,[{binding_id:bound.id,item_id:bound.item_id,version_id:bound.version_id,grant_id:bound.grant_id,revision:bound.revision}])
    await expect(authorization.checkActive(encodeRunGrantCapability(run.grant))).rejects.toThrow()
  })
  it('rejects missing dependencies and foreign Agent bindings without replacing the old selection',async()=>{
    const f=await shared(),saved=await select(f),dependent=await f.skill('Dependent',[{id:f.privateOnly.item.id,version:'1.0'}])
    await expect(select(f,[dependent.grant])).rejects.toMatchObject({statusCode:422})
    const another=await conversations(bobScope).createAgent({name:'Another',harnessKind:'pi'}),bound=await catalog().attach(another.id,f.selected.item.id,f.selected.version.id)
    await expect(select(f,[{...f.selected.grant,binding_id:bound.id,grant_id:bound.grant_id,revision:bound.revision}])).rejects.toMatchObject({statusCode:409})
    expect(await rooms(bobScope).getAgentMemory(f.room!.id,f.agent.id)).toMatchObject({grant_id:saved.grant_id,portable_skill_ids:[f.selected.item.id]})
    const updated=await select(f,[dependent.grant,f.privateOnly.grant]);expect(updated.portable_skill_ids).toHaveLength(2)
  })
})

describe('PostgreSQL execution catalog skills',()=>{
  it('allows revoking room MCP network consent even when the gateway is unavailable',async()=>{
    const f=await fixture(true,false);await jobs().cancel(f.job.id)
    const config=new PostgresRoomExecutionSettingsStore(database,bobScope,models),current=await config.get(f.room!.id,f.agent.id)
    const input={version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full' as const,network_enabled:true}
    const path=`/hub/rooms/${f.room!.id}/execution/agents/${f.agent.id}`
    expect((await request(path,input,'PUT',bobToken)).status).toBe(503)
    const saved=await config.update(f.room!.id,f.agent.id,input)
    expect((await request(path,{...input,version:saved.version,enabled:false},'PUT',bobToken)).status).toBe(200)
    expect((await config.get(f.room!.id,f.agent.id)).enabled).toBe(false)
  })
  it.each(['network consent','version review'])('prepares room MCP from the shared pool only and rejects its grant after changes to %s',async withdrawn=>{
    const f=await fixture(true,false);await jobs().cancel(f.job.id)
    const config=new PostgresRoomExecutionSettingsStore(database,bobScope,models),current=await config.get(f.room!.id,f.agent.id)
    expect(current.network_enabled).toBe(false)
    expect(()=>config.update(f.room!.id,f.agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:true,permission_mode:'request',network_enabled:true})).toThrow()
    const consent=await config.update(f.room!.id,f.agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full',network_enabled:true})
    const repo=new PostgresCatalogStore(database,aliceScope),publication=await repo.publish({id:'room-mcp-'+randomUUID(),kind:'mcp',version:'1',name:'Shared docs',metadata:{url:'https://docs.example.com/mcp'}})
    await repo.install(f.context.workspaceId,publication.item.id)
    const task=await new PostgresRoomTaskStore(database,aliceScope).submit(f.room!.id,f.agent.id,{requestId:'room-mcp',message:'Read shared docs',consentId:consent.consent_id!})
    const claim=(await jobs().claim('room-mcp',60000,'room-cloud'))!,context=await grants().inspect(claim.lease),next={...f,claim,context,job:claim.job}
    expect(claim.job.id).toBe(task.id)
    const tools=new PostgresToolAuthorizationService(database),driver=runtimeFixtureDriver(),support=runtimeOptions(next,tools,driver.factory)
    const prepared=await createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true,networkProxyOrigin:'https://gateway.example.com'})(runtimeInput(next))
    try{
      await jobs().start(claim.lease)
      const snapshot=await new PostgresRuntimePreparationStore(database,aliceScope).load(claim.lease)
      expect(snapshot.toolGrant.payload.mcps).toMatchObject([{id:publication.item.id,authority:{source:'workspace_pool'}}])
      expect(snapshot.toolGrant.payload.toolExecution?.room?.roomId).toBe(f.room!.id)
      if(withdrawn==='network consent'){
        await config.update(f.room!.id,f.agent.id,{version:consent.version,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'full',network_enabled:false})
      }else{
        await repo.review(publication.item.id,publication.version.id,'revoked',publication.item.revision,publication.version.review_revision,'Test review withdrawal')
      }
      await expect(tools.checkActive(encodeRunGrantCapability(snapshot.toolGrant))).rejects.toThrow()
      if(withdrawn==='network consent')expect((await jobs().get(task.id)).state).toBe('cancel_requested')
    }finally{await prepared.dispose?.()}
    if(withdrawn==='version review'){
      await jobs().complete(claim.lease)
      const following=await new PostgresRoomTaskStore(database,aliceScope).submit(f.room!.id,f.agent.id,{requestId:'room-after-revoke',message:'Ordinary room task',consentId:consent.consent_id!})
      const nextClaim=(await jobs().claim('room-after-revoke',60000,'room-cloud'))!
      expect(nextClaim.job.id).toBe(following.id)
      const runtime=await createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true,networkProxyOrigin:'https://gateway.example.com'})({...runtimeInput(next),...nextClaim})
      try{
        const snapshot=await new PostgresRuntimePreparationStore(database,aliceScope).load(nextClaim.lease)
        expect(snapshot.toolGrant.payload.mcps).toBeUndefined()
      }finally{await runtime.dispose?.()}
    }
  })
  it.each(['uninstall','revoke'])('revokes pinned MCP capabilities and lets the same Agent run again after %s',async action=>{
    const f=await settingsFixture(),repo=new PostgresCatalogStore(database,aliceScope)
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,networkEnabled:true,permissionMode:'full'})
    const publication=await repo.publish({id:'mcp-'+randomUUID(),kind:'mcp',version:'1',name:'Docs',metadata:{url:'https://docs.example.com/mcp'}})
    const installed=await repo.install(f.context.workspaceId,publication.item.id)
    const binding=await repo.bind(f.agent.id,f.context.workspaceId,publication.item.id)
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),driver=runtimeFixtureDriver(),support=runtimeOptions(next,tools,driver.factory)
    const prepared=await createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true,networkProxyOrigin:'https://gateway.example.com'})(runtimeInput(next))
    try{
      await jobs().start(next.claim.lease)
      const snapshot=await new PostgresRuntimePreparationStore(database,aliceScope).load(next.claim.lease)
      expect(snapshot.toolGrant.payload.mcps).toEqual(snapshot.modelGrant.payload.mcps)
      expect(snapshot.toolGrant.payload.mcps).toMatchObject([{id:publication.item.id,authority:{grantId:installed.grant_id}}])
      const capability=encodeRunGrantCapability(snapshot.toolGrant)
      await expect(tools.checkActive(capability)).resolves.toBeDefined()
      const store=new PostgresToolExecutionStore(database,aliceScope),ref={jobId:next.job.id,attempt:next.claim.lease.attempt,toolGrantDigest:snapshot.toolGrant.payloadDigest}
      const call:import('@synbeat/types').RemoteToolCall={version:1,id:'mcp-list',scope:snapshot.toolGrant.payload.toolExecution!.scope,deadlineAt:Date.parse(snapshot.toolGrant.payload.expiresAt),operation:{operation:'mcp',action:'tools',serverId:publication.item.id}}
      expect((await store.reserve(ref,call)).kind).toBe('reserved')
      if(action==='uninstall')await repo.uninstall(f.context.workspaceId,publication.item.id,{revision:installed.revision,grant_id:installed.grant_id})
      else await repo.review(publication.item.id,publication.version.id,'revoked',publication.item.revision,publication.version.review_revision,'Test review withdrawal')
      await expect(tools.checkActive(capability)).rejects.toThrow()
      await expect(authorization.checkActive(encodeRunGrantCapability(snapshot.modelGrant))).rejects.toThrow()
      await expect(store.reserve(ref,{...call,id:'after-revoke'})).rejects.toThrow()
    }finally{await prepared.dispose?.()}
    await jobs().complete(next.claim.lease)
    expect((await repo.bindings(f.agent.id,f.context.workspaceId)).items).toMatchObject([{id:binding.id,usable:false}])
    const following=await selectedJob(f),repository=jobs(),secondDriver=runtimeFixtureDriver()
    vi.spyOn(repository,'claim').mockResolvedValueOnce(following.claim)
    const secondRuntime=runtimeOptions(following,tools,secondDriver.factory)
    const runner=new PostgresExecutionRunner(repository,{workerId:'after-mcp-removal',timeoutMs:15000,
      prepare:createPostgresCloudPreparer({...secondRuntime.options,cloudAvailable:()=>true,networkProxyOrigin:'https://gateway.example.com'})})
    expect((await runner.runNext())?.state).toBe('completed')
    expect(secondDriver.config.agentConfig.harnessConfig.remoteMcp).toBe(false)
    expect(secondRuntime.openTools).not.toHaveBeenCalled()
  })
  it('advertises MCP to the real Pi SDK and routes list and call through the authorized SQL tool port',async()=>{
    const f=await settingsFixture(),repo=new PostgresCatalogStore(database,aliceScope)
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,networkEnabled:true,permissionMode:'full'})
    const published=await repo.publish({id:'pi-cloud-mcp',kind:'mcp',version:'1',name:'Docs',metadata:{url:'https://docs.example.com/mcp'}})
    await repo.install(f.context.workspaceId,published.item.id)
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),support=runtimeOptions(next,tools)
    const repository=jobs();vi.spyOn(repository,'claim').mockResolvedValueOnce(next.claim)
    behavior='sdk-mcp'
    const runner=new PostgresExecutionRunner(repository,{workerId:'pi-mcp-runtime',timeoutMs:120000,
      prepare:createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true,networkProxyOrigin:'https://gateway.example.com'})})
    expect((await runner.runNext())?.state).toBe('completed')
    expect(received).toHaveLength(4)
    expect(received[0].body.tools).toContainEqual(expect.objectContaining({function:expect.objectContaining({name:'mcp'})}))
    expect(JSON.stringify(received[0].body)).not.toContain('https://docs.example.com')
    expect(support.execute.mock.calls.map(([call])=>call.operation)).toEqual([
      {operation:'mcp',action:'servers'},
      {operation:'mcp',action:'tools',serverId:published.item.id},
      {operation:'mcp',action:'call',serverId:published.item.id,tool:'echo',argumentsJson:'{"text":"hello"}'},
    ])
    expect((await conversations().history(f.agent.id,f.session!.id)).items).toContainEqual(expect.objectContaining({role:'toolResult',tool_name:'mcp',is_error:false}))
  },150000)
  it('prepares SQL network tools with a separate gateway capability and cancels their pending approvals on revocation',async()=>{
    const f=await settingsFixture();await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,networkEnabled:true,permissionMode:'request'})
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),driver=runtimeFixtureDriver(),support=runtimeOptions(next,tools,driver.factory)
    await expect(createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true})(runtimeInput(next))).rejects.toThrow()
    const prepared=await createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true,networkProxyOrigin:'https://gateway.example.com'})(runtimeInput(next))
    try{
      await jobs().start(next.claim.lease)
      const snapshot=await new PostgresRuntimePreparationStore(database,aliceScope).load(next.claim.lease)
      expect(snapshot.modelGrant.payload.network).toEqual({mode:'model-only',allowedDomains:[]})
      expect(snapshot.toolGrant.payload.network).toEqual({mode:'restricted',allowedDomains:['gateway.example.com'],egress:{proxyOrigin:'https://gateway.example.com'}})
      expect(snapshot.toolGrant.payload.secrets).toEqual([])
      const route=createStoredEgressRoutes(database,authorization,()=>({enabled:true,proxyOrigin:'https://gateway.example.com',protectedHosts:['gateway.example.com']}),tools)
      const headers={Authorization:'Bearer '+encodeRunGrantCapability(snapshot.toolGrant),'Content-Type':'application/json'}
      expect((await route.request('http://localhost/check',{method:'POST',headers})).status).toBe(200)
      expect((await route.request('http://localhost/check',{method:'POST',headers:{Authorization:'Bearer '+encodeRunGrantCapability(snapshot.modelGrant)}})).status).toBe(403)
      const approvals=new PostgresApprovalStore(database,aliceScope)
      const send=()=>route.request('http://localhost/authorize',{method:'POST',headers,body:JSON.stringify({kind:'connect',target:'docs.example.com:443'})})
      const pending=send()
      await until(async()=>(await approvals.pendingForAttempt(next.claim.lease)).length===1)
      await approvals.decide((await approvals.pendingForAttempt(next.claim.lease))[0].id,'approved')
      expect((await pending).status).toBe(200)
      const revoked=send()
      await until(async()=>(await approvals.pendingForAttempt(next.claim.lease)).length===1)
      const approval=(await approvals.pendingForAttempt(next.claim.lease))[0]
      await new PostgresToolExecutionStore(database,aliceScope).revoke(next.claim.lease)
      expect((await revoked).status).toBe(403)
      expect((await owner.query('SELECT status FROM public.execution_approvals WHERE id=$1',[approval.id])).rows[0].status).toBe('cancelled')
      expect((await route.request('http://localhost/check',{method:'POST',headers})).status).toBe(403)
    }finally{await prepared.dispose?.()}
  })
  it('gates SQL egress on a durable decision and denies a cancelled execution',async()=>{
    const f=await fixture(false,true,{mcps:async()=>[]}),approvals=new PostgresApprovalStore(database,aliceScope)
    const route=createStoredEgressRoutes(database,authorization,()=>({enabled:true,proxyOrigin:'https://gateway.example.com',protectedHosts:['gateway.example.com','hub.example.com']}))
    const headers={Authorization:'Bearer '+encodeRunGrantCapability(f.grant),'Content-Type':'application/json'}
    expect((await route.request('http://localhost/check',{method:'POST',headers})).status).toBe(200)
    const pending=route.request('http://localhost/authorize',{method:'POST',headers,body:JSON.stringify({kind:'connect',target:'docs.example.com:443'})})
    await until(async()=>(await approvals.pendingForAttempt(f.claim.lease)).length===1)
    const approval=(await approvals.pendingForAttempt(f.claim.lease))[0]
    expect(approval.tool_input).toEqual({kind:'connect',target:'docs.example.com:443',method:'CONNECT'})
    await approvals.decide(approval.id,'approved')
    const response=await pending
    expect(response.status).toBe(200)
    expect((await response.json()).protectedHosts).toEqual(['gateway.example.com','hub.example.com'])
    await jobs().cancel(f.job.id)
    expect((await route.request('http://localhost/check',{method:'POST',headers})).status).toBe(403)
  })
  it.each([['request','http'],['request','https']] as const)('shares one durable MCP destination decision across requests and gateway workers in %s mode (%s)',async(permissionMode,protocol)=>{
    const f=await settingsFixture(),repo=new PostgresCatalogStore(database,aliceScope)
    const origin=protocol+'://docs.example.com'
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,networkEnabled:true,permissionMode})
    const publication=await repo.publish({id:'shared-mcp',kind:'mcp',version:'1',name:'Docs',metadata:{url:origin+'/mcp'}})
    const installed=await repo.install(f.context.workspaceId,publication.item.id)
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),support=runtimeOptions(next,tools,runtimeFixtureDriver().factory)
    const prepared=await createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true,networkProxyOrigin:'https://gateway.example.com'})(runtimeInput(next))
    try{
      await jobs().start(next.claim.lease)
      const snapshot=await new PostgresRuntimePreparationStore(database,aliceScope).load(next.claim.lease),approvals=new PostgresApprovalStore(database,aliceScope)
      const headers={Authorization:'Bearer '+encodeRunGrantCapability(snapshot.toolGrant),'Content-Type':'application/json'}
      const gateway=()=>createStoredEgressRoutes(database,authorization,()=>({enabled:true,proxyOrigin:'https://gateway.example.com',protectedHosts:['hub.example.com']}),tools)
      const send=(target=origin+'/mcp',signal?:AbortSignal)=>gateway().request(new Request('http://localhost/authorize',{
        method:'POST',headers,signal,body:JSON.stringify({kind:target.includes('://')?'http':'connect',method:'POST',target})}))
      const create=vi.spyOn(PostgresApprovalStore.prototype,'create'),abort=new AbortController()
      const tunnelTarget='DOCS.example.com:'+(protocol==='https'?'443':'80')
      const requests=[send(tunnelTarget,abort.signal),...Array.from({length:7},(_,i)=>send(i%2===0?tunnelTarget:origin+'/mcp?request='+i))]
      await until(()=>create.mock.results.length===8)
      await Promise.all(create.mock.results.map(r=>r.value));create.mockRestore()
      const pending=await approvals.pendingForAttempt(next.claim.lease)
      expect(pending).toHaveLength(1)
      expect(pending[0].tool_input).toMatchObject({connection_scope:'run',origin})
      abort.abort();expect((await requests[0]).status).toBe(403)
      expect(await approvals.pendingForAttempt(next.claim.lease)).toHaveLength(1)
      await approvals.decide(pending[0].id,'approved')
      expect((await Promise.all(requests.slice(1))).map(r=>r.status)).toEqual(Array(7).fill(200))
      // Once approved, the connection decision lasts for the run, even after
      // the original time allowed for the human to decide has elapsed.
      // Move the entire decision window into the past using one timestamp,
      // preserving its duration even when the approval was just created.
      const expired=await owner.query(`UPDATE public.execution_approvals
        SET created_at=statement_timestamp()-interval '1 second'-timeout_ms*interval '1 millisecond',
            expires_at=statement_timestamp()-interval '1 second'
        WHERE id=$1 RETURNING expires_at<statement_timestamp() AS elapsed,
          expires_at-created_at=timeout_ms*interval '1 millisecond' AS full_window`,[pending[0].id])
      expect(expired.rows).toEqual([{elapsed:true,full_window:true}])
      expect((await send(tunnelTarget)).status).toBe(200)
      expect((await send()).status).toBe(200)
      for(const target of [protocol+'://docs.example.com:8080/mcp',(protocol==='http'?'https':'http')+'://docs.example.com/mcp',protocol+'://other.example.com/mcp']){
        const request=send(target)
        await until(async()=>(await approvals.pendingForAttempt(next.claim.lease)).length===1)
        await approvals.decide((await approvals.pendingForAttempt(next.claim.lease))[0].id,'rejected')
        expect((await request).status).toBe(403)
      }
      const approved=(await owner.query("SELECT * FROM public.execution_approvals WHERE job_id=$1 AND status='approved'",[next.job.id])).rows
      expect(approved).toHaveLength(1)
      // A connection decision never replaces the separate MCP call decision.
      const service=new PostgresApprovalService(approvals,next.claim.lease,next.context.systemSessionId)
      for(let i=0;i<2;i++)await service.createRequest({sessionId:next.context.systemSessionId,toolName:'mcp',toolInput:{serverId:'shared-mcp',tool:'echo'},severity:'high',summary:'Allow echo',timeoutMs:300000},next.job.id)
      expect(await approvals.pendingForAttempt(next.claim.lease)).toHaveLength(2)
      await repo.uninstall(f.context.workspaceId,publication.item.id,{revision:installed.revision,grant_id:installed.grant_id})
      expect((await send()).status).toBe(403)
    }finally{await prepared.dispose?.()}
  },30000)
  it.each(['pi','opencode'] as const)('ends the %s run and clears all pending approvals when MCP is uninstalled during a network wait',async harness=>{
    const f=await settingsFixture(aliceScope,harness),repo=new PostgresCatalogStore(database,aliceScope)
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,networkEnabled:true,permissionMode:'request'})
    const publication=await repo.publish({id:'waiting-mcp',kind:'mcp',version:'1',name:'Docs',metadata:{url:'https://docs.example.com/mcp'}})
    const installed=await repo.install(f.context.workspaceId,publication.item.id)
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),approvals=new PostgresApprovalStore(database,aliceScope)
    const driver=runtimeFixtureDriver(async input=>{
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'waiting-tools',operation:{operation:'mcp',action:'tools',serverId:'waiting-mcp'}})
    }),support=runtimeOptions(next,tools,driver.factory)
    support.execute.mockImplementationOnce(async call=>{
      const snapshot=await new PostgresRuntimePreparationStore(database,aliceScope).load(next.claim.lease)
      const route=createStoredEgressRoutes(database,authorization,()=>({enabled:true,proxyOrigin:'https://gateway.example.com',protectedHosts:[]}),tools)
      const response=await route.request('http://localhost/authorize',{method:'POST',headers:{Authorization:'Bearer '+encodeRunGrantCapability(snapshot.toolGrant),'Content-Type':'application/json'},
        body:JSON.stringify({kind:'connect',target:'docs.example.com:443'})})
      if(response.status!==200)throw new Error('MCP network authority ended')
      return {version:1,id:call.id,digest:createHash('sha256').update(remoteToolCallJson(call)).digest('hex'),status:'completed',output:'connected'}
    })
    const repository=jobs();vi.spyOn(repository,'claim').mockResolvedValueOnce(next.claim)
    const runner=new PostgresExecutionRunner(repository,{workerId:'mcp-network-wait',timeoutMs:15000,
      prepare:createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true,networkProxyOrigin:'https://gateway.example.com'})})
    const running=runner.runNext()
    await until(async()=>(await approvals.pendingForAttempt(next.claim.lease)).length===1)
    await driver.prepared.approvals.createRequest({sessionId:next.context.systemSessionId,toolName:'mcp',toolInput:{tool:'other'},severity:'high',summary:'Another pending call',timeoutMs:300000},next.job.id)
    const began=Date.now()
    await repo.uninstall(f.context.workspaceId,publication.item.id,{revision:installed.revision,grant_id:installed.grant_id})
    expect((await running)?.state).toBe('failed')
    expect(Date.now()-began).toBeLessThan(5000)
    const rows=(await owner.query('SELECT status FROM public.execution_approvals WHERE job_id=$1',[next.job.id])).rows
    expect(rows).toHaveLength(2);expect(rows.every(r=>r.status==='cancelled')).toBe(true)
    expect(driver.dispose).toHaveBeenCalledOnce()
  })
  it.each(['lease','model','tools'] as const)('cleans pending network approvals after MCP review withdrawal through the %s receipt',async receipt=>{
    const repo=new PostgresCatalogStore(database,aliceScope);let publication:any
    const f=await fixture(false,true,{mcps:async(agentId,workspaceId)=>{
      publication=await repo.publish({id:'withdrawn-mcp',kind:'mcp',version:'1',name:'Docs',metadata:{url:'https://docs.example.com/mcp'}})
      await repo.install(workspaceId,publication.item.id)
      return executionMcpGrants((await repo.resolvePrivate(agentId,workspaceId)).valid)
    }})
    const {grant}=await runtimeTools(f),store=new PostgresApprovalStore(database,aliceScope)
    const ref=receipt==='lease'?f.claim.lease:receipt==='model'?{jobId:f.job.id,attempt:1,grantDigest:f.grant.payloadDigest}:{jobId:f.job.id,attempt:1,toolGrantDigest:grant.payloadDigest}
    const service=new PostgresApprovalService(store,ref,f.context.systemSessionId)
    const request=await service.createRequest({sessionId:f.context.systemSessionId,toolName:'network_connection',toolInput:{target:'docs.example.com:443'},severity:'high',summary:'Allow network',timeoutMs:300000},f.job.id)
    const other=await fixture(),unrelated=new PostgresApprovalService(store,other.claim.lease,other.context.systemSessionId)
    const kept=await unrelated.createRequest({sessionId:other.context.systemSessionId,toolName:'network_connection',toolInput:{target:'other.example.com:443'},severity:'high',summary:'Unrelated',timeoutMs:300000},other.job.id)
    await repo.review(publication.item.id,publication.version.id,'revoked',publication.item.revision,publication.version.review_revision,'Withdraw MCP')
    await expect(store.decide(request.id,'approved')).rejects.toMatchObject({statusCode:409})
    expect(await service.waitForDecision(request.id,1000)).toBe('rejected')
    expect((await owner.query('SELECT id,status FROM public.execution_approvals ORDER BY id')).rows).toEqual(expect.arrayContaining([
      {id:request.id,status:'cancelled'},{id:kept.id,status:'pending'}]))
  })
  it.each([false,true])('reports that MCP needs network access for a cloud task (room=%s)',async group=>{
    const f=await fixture(group,false);await jobs().cancel(f.job.id)
    let jobId:string
    if(group){
      const config=new PostgresRoomExecutionSettingsStore(database,bobScope,models),current=await config.get(f.room!.id,f.agent.id)
      const consent=await config.update(f.room!.id,f.agent.id,{version:0,member_grant_id:current.member_grant_id,enabled:true,read_only:false,permission_mode:'request',network_enabled:false})
      jobId=(await new PostgresRoomTaskStore(database,aliceScope).submit(f.room!.id,f.agent.id,{requestId:'offline-mcp',message:'Use MCP',consentId:consent.consent_id!})).id
    }else{
      const consent=await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,networkEnabled:false,permissionMode:'request'})
      jobId=(await new PostgresPrivateTaskStore(database,aliceScope).submit(f.agent.id,f.session!.id,{requestId:'offline-mcp',message:'Use MCP',consentId:consent.consent_id!})).id
    }
    const repo=new PostgresCatalogStore(database,aliceScope),publication=await repo.publish({id:'offline-mcp',kind:'mcp',version:'1',name:'Docs',metadata:{url:'https://docs.example.com/mcp'}})
    await repo.install(f.context.workspaceId,publication.item.id)
    await owner.query('UPDATE public.execution_jobs SET max_attempts=1 WHERE id=$1',[jobId])
    const tools=new PostgresToolAuthorizationService(database),support=runtimeOptions(f,tools,runtimeFixtureDriver().factory)
    const runner=new PostgresExecutionRunner(jobs(),{workerId:'offline-mcp',timeoutMs:15000,
      prepare:createPostgresCloudPreparer({...support.options,cloudAvailable:()=>true,networkProxyOrigin:'https://gateway.example.com'})})
    expect(await runner.runNext()).toMatchObject({id:jobId,state:'failed',failure_code:'mcp_network_required'})
    const task=group?await new PostgresRoomTaskStore(database,aliceScope).get(f.room!.id,jobId):(await new PostgresPrivateTaskStore(database,aliceScope).get(f.agent.id,f.session!.id,jobId)).task
    expect(task.error).toBe('使用 MCP 需要在执行环境开启联网。')
    expect(support.openTools).not.toHaveBeenCalled()
  })
  it('cancels SQL egress approval on disconnect and rejects malformed or disabled gateway requests',async()=>{
    const f=await fixture(false,true,{mcps:async()=>[]}),approvals=new PostgresApprovalStore(database,aliceScope)
    let enabled=true
    const route=createStoredEgressRoutes(database,authorization,()=>({enabled,proxyOrigin:'https://gateway.example.com',protectedHosts:['gateway.example.com']}))
    const headers={Authorization:'Bearer '+encodeRunGrantCapability(f.grant),'Content-Type':'application/json'}
    expect((await route.request('http://localhost/check',{method:'POST'})).status).toBe(401)
    expect((await route.request('http://localhost/authorize',{method:'POST',headers,body:JSON.stringify({kind:'connect',target:'user:pass@docs.example.com:443'})})).status).toBe(400)
    const abort=new AbortController(),pending=route.request(new Request('http://localhost/authorize',{method:'POST',headers,signal:abort.signal,body:JSON.stringify({kind:'http',method:'GET',target:'https://docs.example.com'})}))
    await until(async()=>(await approvals.pendingForAttempt(f.claim.lease)).length===1)
    const approval=(await approvals.pendingForAttempt(f.claim.lease))[0]
    abort.abort()
    expect((await pending).status).toBe(403)
    expect((await owner.query('SELECT status FROM public.execution_approvals WHERE id=$1',[approval.id])).rows[0].status).toBe('cancelled')
    enabled=false
    expect((await route.request('http://localhost/check',{method:'POST',headers})).status).toBe(403)
  })
  it('checks pinned MCP authority on issuance and on every active capability read',async()=>{
    const repo=new PostgresCatalogStore(database,aliceScope)
    let installed:any,publication:any
    const f=await fixture(false,true,{mcps:async(agentId,workspaceId)=>{
      publication=await repo.publish({id:'mcp-'+randomUUID(),kind:'mcp',version:'1',name:'Docs',metadata:{url:'https://docs.example.com/mcp'}})
      installed=await repo.install(workspaceId,publication.item.id)
      return executionMcpGrants((await repo.resolvePrivate(agentId,workspaceId)).valid)
    }})
    const capability=encodeRunGrantCapability(f.grant)
    await expect(authorization.checkActive(capability)).resolves.toBeDefined()
    await repo.publish({id:publication.item.id,kind:'mcp',version:'2',name:'Docs v2',metadata:{url:'https://docs.example.com/v2'},expectedRevision:publication.item.revision})
    expect((await authorization.checkActive(capability)).grant.payload.mcps![0].url).toBe('https://docs.example.com/mcp')
    const removed=await repo.uninstall(f.context.workspaceId,publication.item.id,{revision:installed.revision,grant_id:installed.grant_id})
    await expect(authorization.checkActive(capability)).rejects.toThrow()
    await repo.install(f.context.workspaceId,publication.item.id,publication.version.id,{revision:removed.revision,grant_id:removed.grant_id})
    await expect(authorization.checkActive(capability)).rejects.toThrow()
  })
  it('withdraws pending SQL egress when its MCP grant is removed and closes only the matching approval',async()=>{
    const repo=new PostgresCatalogStore(database,aliceScope)
    let installed:any,itemId=''
    const f=await fixture(false,true,{mcps:async(agentId,workspaceId)=>{
      const publication=await repo.publish({id:'mcp-'+randomUUID(),kind:'mcp',version:'1',name:'Docs',metadata:{url:'https://docs.example.com/mcp'}})
      itemId=publication.item.id;installed=await repo.install(workspaceId,itemId)
      return executionMcpGrants((await repo.resolvePrivate(agentId,workspaceId)).valid)
    }})
    const approvals=new PostgresApprovalStore(database,aliceScope)
    const route=createStoredEgressRoutes(database,authorization,()=>({enabled:true,proxyOrigin:'https://gateway.example.com',protectedHosts:['gateway.example.com']}))
    const pending=route.request('http://localhost/authorize',{method:'POST',headers:{Authorization:'Bearer '+encodeRunGrantCapability(f.grant),'Content-Type':'application/json'},
      body:JSON.stringify({kind:'connect',target:'docs.example.com:443'})})
    await until(async()=>(await approvals.pendingForAttempt(f.claim.lease)).length===1)
    const approval=(await approvals.pendingForAttempt(f.claim.lease))[0]
    await expect(approvals.cancel({jobId:f.job.id,attempt:f.claim.lease.attempt,grantDigest:'0'.repeat(64)},approval.id)).rejects.toThrow()
    await repo.uninstall(f.context.workspaceId,itemId,{revision:installed.revision,grant_id:installed.grant_id})
    expect((await pending).status).toBe(403)
    expect((await owner.query('SELECT status FROM public.execution_approvals WHERE id=$1',[approval.id])).rows[0].status).toBe('cancelled')
  })
  it('rejects forged MCP endpoints, missing receipts and unsupported authority sources',async()=>{
    const repo=new PostgresCatalogStore(database,aliceScope)
    for(const mutation of ['endpoint','receipt','source','duplicate']){
      await expect(fixture(false,false,{mcps:async(agentId,workspaceId)=>{
        const p=await repo.publish({id:'mcp-'+randomUUID(),kind:'mcp',version:'1',name:'Docs',metadata:{url:'https://docs.example.com/mcp'}})
        await repo.install(workspaceId,p.item.id)
        const values=executionMcpGrants((await repo.resolvePrivate(agentId,workspaceId)).valid)
        if(mutation==='endpoint'){
          values[0].url='https://attacker.example.com/'
          values[0].sha256=createHash('sha256').update(JSON.stringify({transport:values[0].transport,url:values[0].url})).digest('hex')
        }
        if(mutation==='receipt')delete values[0].authority
        if(mutation==='source')values[0].authority!.source='agent_portable'
        if(mutation==='duplicate')values.push(values[0])
        return values
      }})).rejects.toThrow()
    }
  })
  const catalog=()=>new PostgresCatalogStore(database,aliceScope)
  async function asset(agentId:string,options:{id?:string;version?:string;expectedRevision?:number;attach?:boolean}={}){
    const id=options.id??'skill-'+randomBytes(6).toString('hex'),version=options.version??'1.0'
    const readme=`---\nname: SQL research\ndescription: Use the approved SQL research guide\nid: ${id}\nversion: ${version}\n---\nRead references/guide.txt before answering.\n`
    const bytes=Buffer.from(zipSync({'SKILL.md':Buffer.from(readme),'references/guide.txt':Buffer.from('Verified SQL skill reference: blue.'),'scripts/report.py':Buffer.from('print("sandbox only")')})),sha256=createHash('sha256').update(bytes).digest('hex'),ref='catalog/'+sha256+'.zip'
    skillBlobBytes.set(ref,bytes)
    const publication=await catalog().publish({id,kind:'skill',version,name:'SQL research',description:'Use the approved SQL research guide',blob:{ref,sha256,size:bytes.length},expectedRevision:options.expectedRevision})
    const binding=options.attach===false?undefined:await catalog().attach(agentId,id,publication.version.id)
    return {...publication,binding,ref,bytes,sha256}
  }
  async function configured(){const f=await settingsFixture();await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:'full'});return f}
  async function prepare(f:Awaited<ReturnType<typeof configured>>,driver=runtimeFixtureDriver()){
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),support=runtimeOptions(next,tools,driver.factory)
    const cache=new PostgresCatalogArtifacts(join(fileRoot,'catalog'),skillBlobs)
    const prepared=await createPostgresCloudPreparer({...support.options,catalog:cache,cloudAvailable:()=>true})(runtimeInput(next))
    return {next,tools,support,prepared,driver}
  }
  async function capabilities(jobId:string){
    const model=(await owner.query('SELECT payload,payload_digest,signature FROM public.execution_grants WHERE job_id=$1',[jobId])).rows[0]
    const tool=(await owner.query('SELECT payload,payload_digest,signature FROM public.execution_tool_grants WHERE job_id=$1',[jobId])).rows[0]
    const capability=(r:typeof model)=>encodeRunGrantCapability({payload:r.payload,payloadDigest:r.payload_digest,signature:r.signature})
    return {model,tool,modelCapability:capability(model),toolCapability:capability(tool)}
  }
  it('pins the selected immutable version in both grants and injects only sandbox skill paths',async()=>{
    const f=await configured(),v=await asset(f.agent.id)
    const newer=await asset(f.agent.id,{id:v.item.id,version:'2.0',expectedRevision:v.item.revision,attach:false})
    const p=await prepare(f)
    try{
      await jobs().start(p.next.claim.lease)
      const c=await capabilities(p.next.job.id)
      expect(c.model.payload.skills).toMatchObject([{id:v.item.id,version:'1.0',sha256:v.sha256,authority:{versionId:v.version.id,grantId:v.binding!.grant_id}}])
      expect(c.tool.payload.skills).toEqual(c.model.payload.skills)
      expect(c.model.payload.skills[0].sha256).not.toBe(newer.sha256)
      const result=await p.prepared.submit({query:p.next.claim.prompt}).result;expect(result.error).toBeUndefined()
      expect(p.driver.request.systemPrompt).toContain('/opt/synbeat/skills/'+v.sha256+'/SKILL.md')
      expect(p.driver.request.systemPrompt).not.toContain(fileRoot)
      expect(p.driver.config.agentConfig.catalogSkills??[]).toEqual([])
      expect(p.support.openTools).not.toHaveBeenCalled()
    }finally{await p.prepared.dispose?.()}
  })
  it('invalidates model and tool capabilities after detach and never revives them on reattach',async()=>{
    const f=await configured(),v=await asset(f.agent.id),p=await prepare(f)
    try{
      await jobs().start(p.next.claim.lease);const c=await capabilities(p.next.job.id)
      await authorization.checkActive(c.modelCapability);await p.tools.checkActive(c.toolCapability)
      const removed=await catalog().detach(f.agent.id,v.binding!.id,{revision:v.binding!.revision,grant_id:v.binding!.grant_id})
      await catalog().attach(f.agent.id,v.item.id,v.version.id,{revision:removed.revision,grant_id:removed.grant_id})
      await expect(authorization.checkActive(c.modelCapability)).rejects.toThrow()
      await expect(p.tools.checkActive(c.toolCapability)).rejects.toThrow()
      expect((await p.prepared.submit({query:p.next.claim.prompt}).result).error).toBeDefined()
      expect(p.driver.submit).not.toHaveBeenCalled()
    }finally{await p.prepared.dispose?.()}
  })
  it.each(['review','lifecycle'] as const)('keeps an old grant revoked after %s is restored',async kind=>{
    const f=await configured(),v=await asset(f.agent.id),p=await prepare(f)
    try{
      await jobs().start(p.next.claim.lease);const c=await capabilities(p.next.job.id)
      if(kind==='review'){
        await catalog().review(v.item.id,v.version.id,'revoked',v.item.revision,1,'Unsafe version')
        await catalog().review(v.item.id,v.version.id,'approved',(await catalog().get(v.item.id)).revision,2,'Reviewed again')
      }else{
        const suspended=await catalog().lifecycle(v.item.id,'suspended',v.item.revision)
        await catalog().lifecycle(v.item.id,'active',suspended.revision)
      }
      await expect(authorization.checkActive(c.modelCapability)).rejects.toThrow()
      await expect(p.tools.checkActive(c.toolCapability)).rejects.toThrow()
    }finally{await p.prepared.dispose?.()}
  })
  it('does not replace a revoked workspace grant with a still-valid portable binding mid-run',async()=>{
    const f=await configured(),v=await asset(f.agent.id),installed=await catalog().install(f.context.workspaceId,v.item.id),p=await prepare(f)
    try{
      await jobs().start(p.next.claim.lease);const c=await capabilities(p.next.job.id)
      expect(c.model.payload.skills[0].authority.source).toBe('workspace_pool')
      await catalog().uninstall(f.context.workspaceId,v.item.id,{revision:installed.revision,grant_id:installed.grant_id})
      expect((await catalog().resolvePrivate(f.agent.id,f.context.workspaceId)).valid[0].source).toBe('agent_portable')
      await expect(authorization.checkActive(c.modelCapability)).rejects.toThrow()
      await expect(p.tools.checkActive(c.toolCapability)).rejects.toThrow()
    }finally{await p.prepared.dispose?.()}
  })
  it('refuses corrupt blobs before opening a driver and rechecks authorization after materialization',async()=>{
    const f=await configured(),v=await asset(f.agent.id),driver=runtimeFixtureDriver()
    skillBlobBytes.set(v.ref,Buffer.from('corrupt'))
    await expect(prepare(f,driver)).rejects.toThrow();expect(driver.submit).not.toHaveBeenCalled()
    const pending=(await owner.query("SELECT id FROM public.execution_jobs WHERE state='leased'")).rows[0]
    await jobs().cancel(pending.id);skillBlobBytes.set(v.ref,v.bytes)
    const next=await selectedJob(f),tools=new PostgresToolAuthorizationService(database),support=runtimeOptions(next,tools,driver.factory)
    const cache=new PostgresCatalogArtifacts(join(fileRoot,'catalog'),{...skillBlobs,get:async ref=>{
      const bytes=skillBlobBytes.get(ref)??null;await catalog().detach(f.agent.id,v.binding!.id,{revision:v.binding!.revision,grant_id:v.binding!.grant_id});return bytes
    }})
    await expect(createPostgresCloudPreparer({...support.options,catalog:cache,cloudAvailable:()=>true})(runtimeInput(next))).rejects.toThrow()
    expect(driver.submit).not.toHaveBeenCalled();expect(support.openTools).not.toHaveBeenCalled()
  })
  it('cannot mint authority for a private binding owned by another Agent',async()=>{
    const f=await configured(),other=await conversations().createAgent({name:'Other Agent',harnessKind:'pi'});await asset(other.id)
    const skills=executionSkillGrants((await catalog().resolvePrivate(other.id,other.workspaceId)).valid),next=await selectedJob(f)
    const payload={...f.payload,runId:next.job.id,attempt:next.claim.lease.attempt,skills,approvalPolicy:{version:1 as const,mode:'full' as const,scope:'assigned-environment' as const}}
    await expect(authorization.issue(aliceScope,next.claim.lease,payload)).rejects.toThrow()
    expect((await owner.query('SELECT 1 FROM public.execution_grants WHERE job_id=$1',[next.job.id])).rowCount).toBe(0)
  })
  it('loads a skill and its reference through real Pi tool calls and the public SQL dispatcher',async()=>{
    const f=await dispatchFixture(),v=await asset(f.agent.id);selectedSkillSha=v.sha256;behavior='sdk-skill'
    const worker=await publicWorker(undefined,120000),task=await publicTask(f)
    await eventually(async()=>['completed','failed','cancelled','interrupted'].includes((await jobs().get(task.id)).state),120000)
    expect((await jobs().get(task.id)).state).toBe('completed')
    expect(received).toHaveLength(3)
    expect(JSON.stringify(received[0].body.messages)).toContain('/opt/synbeat/skills/'+v.sha256+'/SKILL.md')
    expect(JSON.stringify(received[2].body.messages)).toContain('Verified SQL skill reference: blue.')
    const calls=(await owner.query('SELECT state,result,call FROM public.execution_tool_calls WHERE job_id=$1 ORDER BY created_at',[task.id])).rows
    expect(calls).toHaveLength(2);expect(calls.every(c=>c.state==='done'&&c.result.status==='completed')).toBe(true)
    expect(worker.provider.launches[0].spec.skillSources).toMatchObject([{id:v.item.id,sha256:v.sha256}])
    expect(()=>getDatabase()).toThrow()
  },150000)
})

describe('PostgreSQL workspace files and trusted tool mounts',()=> {
  it('sends attachment-only group messages once, with independently downloadable equal filenames',async()=>{
    const room=await rooms().createRoom({name:'Attachments',userIds:[bob.id]}),path='/hub/rooms/'+room.id+'/messages'
    const form=(content='one',key='attachment-room')=>{
      const body=new FormData();body.set('request_id',key);body.set('message','')
      body.append('files',new File([content],'报告.txt',{type:'text/plain'}))
      body.append('files',new File(['two'],'报告.txt',{type:'text/plain'}))
      return body
    }
    const send=(body:FormData,token=aliceToken)=>fetch(origin+'/api'+path,{method:'POST',headers:{Authorization:'Bearer '+token},body})
    const responses=await Promise.all([send(form()),send(form())]);expect(responses.map(response=>response.status)).toEqual([201,201])
    const [first,duplicate]=await Promise.all(responses.map(response=>response.json()))
    expect(duplicate.id).toBe(first.id);expect(first.text).toBe('')
    expect(first.metadata.attachments).toMatchObject([{name:'报告.txt',size:3},{name:'报告.txt',size:3}])
    const downloads=first.metadata.attachments.map((file:{path:string})=>filePath(room.workspace_id)+'/download?path='+encodeURIComponent(file.path))
    expect(await Promise.all(downloads.map(async(path:string)=>(await request(path,undefined,'GET',bobToken)).text()))).toEqual(['one','two'])
    expect((await send(form('changed'))).status).toBe(409)
    expect((await rooms().chatMessages(room.id)).items).toHaveLength(1)
    const invalidForm=form('one','invalid-batch');invalidForm.append('files',new File(['private'],'.private'))
    expect((await send(invalidForm)).status).toBe(422)
    await rooms().changeMember(room.workspace_id,bob.id,1,{role:'viewer'})
    expect((await send(form('three','viewer'),bobToken)).status).toBe(403)
    await rooms().changeMember(room.workspace_id,bob.id,2,{remove:true})
    expect((await request(downloads[0],undefined,'GET',bobToken)).status).toBe(404)
  })
  it('opens group files inside shared while preserving the My Space workspace root',async()=>{
    const f=await fixture(true,false),space=f.room!.workspace_id,root=filePath(space),shared=filePath(encodeURIComponent('group-shared:'+space))
    expect((await request(root+'/new',{path:'root-only.txt',content:'root entry'})).status).toBe(201)
    expect((await request(shared+'/directory')).status).toBe(200)
    expect((await request(shared+'/new',{path:'report.txt',content:'group report'})).status).toBe(201)
    expect((await (await request(shared+'/directory')).json()).entries.map((e:any)=>e.path)).toEqual(['report.txt'])
    expect(await (await request(root+'/read?path=shared/report.txt')).json()).toMatchObject({content:'group report'})
    expect((await request(shared+'/read?path=root-only.txt')).status).toBe(404)
    expect((await request(shared+'/read?path=../root-only.txt')).status).toBe(403)
    const mine=await (await request(filePath('user-root')+'/directory')).json()
    const entry=mine.entries.find((e:any)=>e.workspace_id===space)
    expect(await (await request(filePath('user-root')+'/read?path='+entry.path+'/root-only.txt')).json()).toMatchObject({content:'root entry'})
    expect((await request(shared,{from_path:'report.txt',to_path:'renamed.txt'},'PATCH')).status).toBe(200)
    expect(await (await request(root+'/read?path=shared/renamed.txt')).json()).toMatchObject({content:'group report'})
    expect((await request(shared+'?path=renamed.txt',undefined,'DELETE')).status).toBe(200)
    expect((await request(root+'/read?path=root-only.txt')).status).toBe(200)
  },30000)
  it('lists only owned room working files and copies an explicit share for group members',async()=>{
    const f=await fixture(true,false),room=f.room!,space=room.workspace_id
    const list='/workspace/rooms/'+room.id+'/file-spaces?workspace_id='+encodeURIComponent(space),share='/workspace/rooms/'+room.id+'/files/share'
    expect((await (await request(list)).json()).items).toEqual([{id:'group-shared:'+space,name:'群文件',storage:'hub',read_only:false}])
    const {items}=await (await request(list,undefined,'GET',bobToken)).json()
    const working=items.find((item:{agent_id?:string})=>item.agent_id===f.agent.id)
    expect(working).toMatchObject({storage:'hub',read_only:false})
    const source=filePath(encodeURIComponent(working.id))
    expect((await request(source+'/new',{path:'report.txt',content:'before share'},'POST',bobToken)).status).toBe(201)
    expect((await request(source+'/read?path=report.txt')).status).toBe(404)
    const body={workspace_id:space,agent_id:f.agent.id,path:'report.txt'}
    expect((await request(share,body)).status).toBe(404)
    const sent=await request(share,body,'POST',bobToken)
    expect(sent.status).toBe(200)
    const result=await sent.json();expect(result.published).toBe(1)
    expect((await (await request(share,body,'POST',bobToken)).json()).published).toBe(0)
    const destination=filePath(encodeURIComponent('group-shared:'+space))+'/read?path='+encodeURIComponent(result.items[0].path.replace(/^shared\//,''))
    expect(await (await request(destination)).json()).toMatchObject({content:'before share'})
    expect((await request(source+'/content',{path:'report.txt',content:'edited in private',expected_content:'before share'},'PUT',bobToken)).status).toBe(200)
    expect(await (await request(destination)).json()).toMatchObject({content:'before share'})
    await rooms().changeMember(space,bob.id,1,{remove:true})
    expect((await request(source+'/directory',undefined,'GET',bobToken)).status).toBe(404)
    expect((await request(share,body,'POST',bobToken)).status).toBe(404)
  })
  it('opens user-root with isolated personal files and preserves the virtual route through all mutations',async()=>{
    const base=filePath('user-root')
    const [one,two]=await Promise.all([request(base+'/directory'),request(base+'/directory')])
    expect(one.status).toBe(200);expect(two.status).toBe(200)
    expect(await one.json()).toMatchObject({workspace_id:'user-root',entries:[]})
    expect((await request(base+'/new',{path:'note.txt',content:'private'})).status).toBe(201)
    expect(await (await request(base+'/read?path=note.txt')).json()).toMatchObject({workspace_id:'user-root',content:'private'})
    expect((await request(base+'/read?path=note.txt',undefined,'GET',bobToken)).status).toBe(404)
    const otherOrg=await createAccessToken({sub:alice.username,uid:alice.publicId,org_id:'org-b',ver:0})
    expect((await request(base+'/read?path=note.txt',undefined,'GET',otherOrg)).status).toBe(404)
    expect((await request(base+'/content',{path:'note.txt',content:'edited',expected_content:'private'},'PUT')).status).toBe(200)
    expect((await request(base,{from_path:'note.txt',to_path:'renamed.txt'},'PATCH')).status).toBe(200)
    expect(await (await request(base+'/download?path=renamed.txt')).text()).toBe('edited')
    const form=new FormData();form.append('file',new File(['upload'],'uploaded.txt'))
    expect((await fetch(origin+'/api'+base,{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:form})).status).toBe(201)
    expect(await (await request(base+'/tree')).json()).toMatchObject({workspace_id:'user-root',files:expect.arrayContaining([{path:'uploaded.txt',name:'uploaded.txt',is_dir:false,size:6,mtime:expect.any(Number)}])})
    expect((await request(base+'?path=renamed.txt',undefined,'DELETE')).status).toBe(200)
    const root=await fileAccess().inspect('user-root')
    expect((await request(filePath(root.workspaceId)+'/directory',undefined,'GET',bobToken)).status).toBe(404)
    expect((await request(base+'/read?path=../outside')).status).toBe(403)
    expect((await request(base+'/directory?session_id=unrelated')).status).toBe(404)
  })
  it('navigates user-root workspace entries using real ownership, viewer rights and revocation',async()=>{
    const f=await fileFixture(),shared=await fixture(true,false),base=filePath('user-root')
    const lead=await conversations().createAgent({name:'Library steward',harnessKind:'pi'})
    const member=await conversations().createAgent({name:'Library reviewer',harnessKind:'pi'})
    const team=await rooms().createRoom({name:'Library team',conversationKind:'agent_team',stewardAgentId:lead.id,agentIds:[lead.id,member.id]})
    await request(f.filePath+'/new',{path:'old.txt',content:'existing workspace bytes'})
    const listed=await (await request(base+'/directory')).json() as any
    const entry=listed.entries.find((e:any)=>e.workspace_id===f.fileContext.workspaceId)
    const group=listed.entries.find((e:any)=>e.workspace_id===shared.context.workspaceId)
    expect(entry).toMatchObject({protected:true,is_dir:true,space_kind:'agent'})
    expect(group).toMatchObject({protected:true,is_dir:true,space_kind:'group'})
    expect(listed.entries).toContainEqual(expect.objectContaining({workspace_id:team.workspace_id,space_kind:'agent_team'}))
    expect(await (await request(base+'/read?path='+entry.path+'/old.txt')).json()).toMatchObject({path:entry.path+'/old.txt',content:'existing workspace bytes'})
    expect((await request(base+'?path='+entry.path,undefined,'DELETE')).status).toBe(409)
    expect((await request(base,{from_path:entry.path+'/old.txt',to_path:'moved.txt'},'PATCH')).status).toBe(409)
    expect((await request(base+'/read?path='+entry.path+'/old.txt',undefined,'GET',bobToken)).status).toBe(404)
    expect((await request(base+'/new',{path:group.path+'/shared.txt',content:'shared'})).status).toBe(201)
    const upload=new FormData();upload.append('file',new File(['group upload'],'uploaded.txt'));upload.append('path',group.path)
    expect((await fetch(origin+'/api'+base,{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:upload})).status).toBe(201)
    expect(await (await request(filePath(shared.context.workspaceId)+'/read?path=uploaded.txt')).json()).toMatchObject({content:'group upload'})
    await rooms().changeMember(shared.context.workspaceId,bob.id,1,{role:'viewer'})
    expect((await request(base+'/read?path='+group.path+'/shared.txt',undefined,'GET',bobToken)).status).toBe(200)
    expect((await request(base+'/new',{path:group.path+'/no.txt',content:'no'},'POST',bobToken)).status).toBe(403)
    await rooms().changeMember(shared.context.workspaceId,bob.id,2,{remove:true})
    expect((await request(base+'/read?path='+group.path+'/shared.txt',undefined,'GET',bobToken)).status).toBe(404)
    expect((await (await request(base+'/directory',undefined,'GET',bobToken)).json() as any).entries.some((e:any)=>e.workspace_id===shared.context.workspaceId)).toBe(false)
    expect(await (await request(base+'/tree')).json()).toMatchObject({files:expect.arrayContaining([expect.objectContaining({path:entry.path+'/old.txt'})])})
  })

  it('lists direct attachments under their colleague without granting workspace mutations',async()=>{
    const workspace='direct:'+bob.publicId,base=filePath(encodeURIComponent(workspace)),root=filePath('user-root')
    const form=new FormData();form.append('message','私聊附件');form.append('files',new File(['only for Bob'],'note.txt'))
    const response=await fetch(origin+'/api/hub/direct/'+bob.publicId+'/messages',{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:form})
    expect(response.status).toBe(201)
    const listed=await (await request(root+'/directory')).json()
    const entry=listed.entries.find((e:{workspace_id:string})=>e.workspace_id===workspace)
    expect(entry).toMatchObject({name:bob.username,space_kind:'colleague',protected:true})
    const directory=await request(base+'/directory')
    expect(directory.status).toBe(200)
    const {entries}=await directory.json()
    expect(entries).toMatchObject([{name:'note.txt',protected:true}])
    const query='?path='+encodeURIComponent(entries[0].path)
    expect(await (await request(base+'/download'+query)).text()).toBe('only for Bob')
    expect(await (await request(root+'/read?path='+encodeURIComponent(entry.path+'/'+entries[0].path))).json()).toMatchObject({content:'only for Bob'})
    expect((await request(base,{from_path:entries[0].path,to_path:'moved.txt'},'PATCH')).status).toBe(403)
    expect((await request(base+'/download'+query,undefined,'GET',bobToken)).status).toBe(422)
    const otherOrg=await createAccessToken({sub:alice.username,uid:alice.publicId,org_id:'org-b',ver:0})
    expect((await request(base+'/download'+query,undefined,'GET',otherOrg)).status).toBe(404)
    const bobBase=filePath(encodeURIComponent('direct:'+alice.publicId))
    expect(await (await request(bobBase+'/download'+query,undefined,'GET',bobToken)).text()).toBe('only for Bob')
  })

  it('uses the existing file routes for create, edit, directory, tree, download, move and delete without SQLite',async()=> {
    const f=await fileFixture(),base=f.filePath,head=await new PostgresHubEventStore(database,aliceScope).page()
    expect((await request(base+'/directory',{path:'reports'})).status).toBe(201)
    expect((await request(base+'/new',{path:'reports/计划.md',content:'first'})).status).toBe(201)
    expect(await (await request(base+'/read?path=reports/计划.md')).json()).toMatchObject({content:'first',size:5})
    expect((await request(base+'/content',{path:'reports/计划.md',content:'second',expected_content:'first'},'PUT')).status).toBe(200)
    expect((await request(base+'/content',{path:'reports/计划.md',content:'stale',expected_content:'first'},'PUT')).status).toBe(409)
    expect(await (await request(base+'/directory?path=reports')).json()).toMatchObject({entries:[{name:'计划.md',is_dir:false}]})
    expect(await (await request(base+'/tree')).json()).toMatchObject({files:[{path:'reports/计划.md'}]})
    const zip=await request(base+'/download?path=reports')
    expect(Buffer.from(unzipSync(new Uint8Array(await zip.arrayBuffer()))['reports/计划.md']).toString()).toBe('second')
    expect((await request(base,{from_path:'reports',to_path:'archive'},'PATCH')).status).toBe(200)
    expect((await request(base+'?path=archive',undefined,'DELETE')).status).toBe(200)
    expect(await (await request(base+'/directory')).json()).toMatchObject({entries:[]})
    const fileEvents=(await new PostgresHubEventStore(database,aliceScope).page(head.cursor)).items.filter(i=>i.event.type==='workspace.files.changed')
    expect(fileEvents).toHaveLength(5)
    expect(fileEvents.every(i=>Object.keys(i.event).sort().join(',')==='organization_id,type,workspace_id')).toBe(true)
    expect(()=>getDatabase()).toThrow()
  })
  it('isolates users, organizations and private workspace paths before filesystem IO',async()=> {
    const f=await fileFixture(),other=await settingsFixture(bobScope)
    expect((await request(f.filePath+'/new',{path:'private.txt',content:'owner only'})).status).toBe(201)
    expect((await request(f.filePath+'/read?path=private.txt',undefined,'GET',bobToken)).status).toBe(404)
    expect((await request(f.filePath+'/new',{path:'stolen.txt',content:'no'},'POST',bobToken)).status).toBe(404)
    const token=await createAccessToken({sub:alice.username,uid:alice.publicId,org_id:'org-b',ver:0})
    expect((await request(f.filePath+'/directory',undefined,'GET',token)).status).toBe(404)
    const foreign=await fileAccess(bobScope).inspect(other.session!.workspaceId)
    expect(workspaceFiles.source(f.fileContext)).not.toBe(workspaceFiles.source(foreign))
    const data=JSON.stringify(await (await request(f.filePath+'/directory')).json())
    expect(data).not.toContain(fileRoot);expect(data).not.toContain(other.agent.id)
  })
  it('uses shared workspace membership and viewer access, including removal and regrant',async()=> {
    const f=await fixture(true,false),base=filePath(f.context.workspaceId)
    expect((await request(base+'/new',{path:'shared.txt',content:'team'})).status).toBe(201)
    await rooms().changeMember(f.context.workspaceId,bob.id,1,{role:'viewer'})
    expect((await request(base+'/read?path=shared.txt',undefined,'GET',bobToken)).status).toBe(200)
    expect((await request(base+'/new',{path:'no.txt',content:'no'},'POST',bobToken)).status).toBe(403)
    await rooms().changeMember(f.context.workspaceId,bob.id,2,{remove:true})
    expect((await request(base+'/directory',undefined,'GET',bobToken)).status).toBe(404)
  })
  it('retains archived file reads while refusing modifications and enforces optional session context',async()=> {
    const f=await fileFixture(),other=await conversations().createAgent({name:'Other Agent',harnessKind:'pi'}),session=await conversations().createSession(other.id)
    expect((await request(f.filePath+'/new',{path:'report.txt',content:'saved'})).status).toBe(201)
    expect((await request(f.filePath+'/read?path=report.txt&session_id='+session.id)).status).toBe(404)
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:true})
    expect((await request(f.filePath+'/new?session_id='+f.session!.id,{path:'readonly.txt',content:'no'})).status).toBe(403)
    await conversations().updateWorkspace(f.session!.workspaceId,1,{status:'archived'})
    expect((await request(f.filePath+'/read?path=report.txt')).status).toBe(200)
    expect((await request(f.filePath+'?path=report.txt',undefined,'DELETE')).status).toBe(409)
  })
  it('does not let a closed private session modify files',async()=> {
    const f=await fileFixture(),s=await conversations().session(f.agent.id,f.session!.id)
    await conversations().closeSession(f.agent.id,s.id,s.version)
    expect((await request(f.filePath+'/new?session_id='+s.id,{path:'closed.txt',content:'no'})).status).toBe(409)
    expect((await request(f.filePath+'/new',{path:'manual.txt',content:'owner edit'})).status).toBe(201)
  })
  it('rejects traversal, native paths, root deletion and unrecognized mutation fields',async()=> {
    const f=await fileFixture()
    for(const path of ['../secret','/absolute','C:/secret','back\\slash','dir/../file','file:stream','a\0b','a//b','a/'.repeat(33)+'file']) {
      expect((await request(f.filePath+'/read?'+new URLSearchParams({path}))).status).toBe(403)
      expect((await request(f.filePath+'/new',{path,content:'no'})).status).toBe(403)
    }
    expect((await request(f.filePath,undefined,'DELETE')).status).toBe(403)
    expect((await request(f.filePath+'/new',{path:'x',content:'no',user_id:bob.id})).status).toBe(422)
  })
  it('rejects linked and hard-linked files without reading outside bytes',async()=> {
    const f=await fileFixture(),source=workspaceFiles.source(f.fileContext),outside=join(fileRoot,'outside-'+randomBytes(4).toString('hex'))
    mkdirSync(outside);writeFileSync(join(outside,'secret.txt'),'not exposed')
    symlinkSync(outside,join(source,'escape'),process.platform==='win32'?'junction':'dir')
    linkSync(join(outside,'secret.txt'),join(source,'hard.txt'))
    expect((await request(f.filePath+'/read?path=escape/secret.txt')).status).toBe(403)
    expect((await request(f.filePath+'/read?path=hard.txt')).status).toBe(403)
    expect((await request(f.filePath+'?path=escape',undefined,'DELETE')).status).toBe(403)
    expect(readFileSync(join(outside,'secret.txt'),'utf8')).toBe('not exposed')
  })
  it('detects replacement of an already resolved workspace directory',async()=> {
    const f=await fileFixture(),source=workspaceFiles.source(f.fileContext),old=source+'-previous'
    renameSync(source,old);mkdirSync(source)
    try {expect((await request(f.filePath+'/directory')).status).toBe(409)}
    finally {
      const child=relative(fileRoot,source)
      if(!child||isAbsolute(child)||child==='..'||child.startsWith('..'+sep)||realpathSync(source)!==source) throw new Error('Unexpected replacement fixture directory')
      rmSync(source,{recursive:true});renameSync(old,source)
    }
  })
  it('uploads once without replacing an existing file and verifies download caching after authorization',async()=> {
    const f=await fileFixture(),form=()=>{const v=new FormData();v.append('file',new File(['attachment'],'附件.txt'));v.append('path','incoming');return v}
    const upload=()=>fetch(origin+'/api'+f.filePath,{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:form()})
    expect((await upload()).status).toBe(201);expect((await upload()).status).toBe(409)
    const url=origin+'/api'+f.filePath+'/download?'+new URLSearchParams({path:'incoming/附件.txt'}),first=await fetch(url,{headers:{Authorization:'Bearer '+aliceToken}})
    expect(await first.text()).toBe('attachment');expect(first.headers.get('content-disposition')).toContain("filename*=UTF-8''")
    expect(first.headers.get('content-security-policy')).toContain('sandbox')
    expect((await fetch(url,{headers:{Authorization:'Bearer '+aliceToken,'If-None-Match':first.headers.get('etag')!}})).status).toBe(304)
    await owner.query("UPDATE public.memberships SET status='removed' WHERE id='a-a'")
    expect((await fetch(url,{headers:{Authorization:'Bearer '+aliceToken,'If-None-Match':first.headers.get('etag')!}})).status).toBe(403)
  })
  it('bounds previews and upload bodies without exposing absolute filesystem errors',async()=> {
    const f=await fileFixture(),source=workspaceFiles.source(f.fileContext)
    writeFileSync(join(source,'large.txt'),Buffer.alloc(256*1024+1))
    expect((await request(f.filePath+'/read?path=large.txt')).status).toBe(413)
    expect((await request(f.filePath+'/new',{path:'too-large.txt',content:'字'.repeat(100000)})).status).toBe(413)
    const response=await request(f.filePath+'/read?path=missing.txt')
    expect(response.status).toBe(404);expect(await response.text()).not.toContain(fileRoot)
    expect(existsSync(join(source,'too-large.txt'))).toBe(false)
    const form=new FormData();form.append('file',new File([new Uint8Array(20*1024*1024+1)],'oversized.bin'))
    expect((await fetch(origin+'/api'+f.filePath,{method:'POST',headers:{Authorization:'Bearer '+aliceToken},body:form})).status).toBe(413)
    expect(existsSync(join(source,'oversized.bin'))).toBe(false)
  })
  it('serializes simultaneous text edits without losing the winning write',async()=> {
    const f=await fileFixture();await request(f.filePath+'/new',{path:'edit.txt',content:'original'})
    const responses=await Promise.all(['one','two'].map(content=>request(f.filePath+'/content',{path:'edit.txt',content,expected_content:'original'},'PUT')))
    expect(responses.map(r=>r.status).sort()).toEqual([200,409])
    const winner=responses[0].status===200?'one':'two'
    expect(await (await request(f.filePath+'/read?path=edit.txt')).json()).toMatchObject({content:winner})
  })
  it('rechecks shared permissions after waiting for a workspace membership change',async()=> {
    const f=await fixture(true,false),base=filePath(f.context.workspaceId),client=await owner.connect()
    await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337955))',['org-a:'+f.context.workspaceId])
    const pending=request(base+'/new',{path:'revoked.txt',content:'no'},'POST',bobToken)
    try {
      await until(async()=>Boolean((await control.query("SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND wait_event='advisory'",[dbName])).rowCount))
      await client.query("SELECT set_config('synbeat.organization_id',$1,true),set_config('synbeat.user_id',$2,true),set_config('synbeat.workspace_id',$3,true),set_config('synbeat.workspace_role','owner',true)",['org-a',String(alice.id),f.context.workspaceId])
      expect((await client.query("UPDATE public.workspace_members SET role='viewer' WHERE workspace_id=$1 AND user_id=$2",[f.context.workspaceId,bob.id])).rowCount).toBe(1)
      await client.query('COMMIT');expect((await pending).status).toBe(403)
    } finally {await client.query('ROLLBACK');client.release();await pending}
  })
  it.each([false,true])('coordinates human file IO with persistent sandbox directory fences (readOnly=%s)',async readOnly=> {
    const f=await fixture(false,true,{readOnly}),context=await fileAccess().inspect(f.context.workspaceId),base=filePath(f.context.workspaceId)
    workspaceFiles.create(context,'report.txt','before')
    const receipt=await reserve(f)
    try {
      expect((await request(base+'/read?path=report.txt')).status).toBe(readOnly||process.platform==='linux'?200:409)
      if(process.platform==='linux'){
        expect((await (await request(base+'/directory')).json()).entries).toEqual(expect.arrayContaining([expect.objectContaining({path:'report.txt'})]))
        expect(await (await request(base+'/download?path=report.txt')).text()).toBe('before')
      }
      expect((await request(base+'/new',{path:'during.txt',content:'no'})).status).toBe(409)
      const virtual='~workspace-'+Buffer.from(f.context.workspaceId).toString('hex')
      expect((await request(filePath('user-root')+'/read?path='+virtual+'/report.txt')).status).toBe(readOnly||process.platform==='linux'?200:409)
      expect((await request(filePath('user-root')+'/new',{path:virtual+'/during.txt',content:'no'})).status).toBe(409)
    } finally {await environment(f).transition(receipt,'destroyed')}
    expect((await request(base+'/new',{path:'after.txt',content:'yes'})).status).toBe(201)
  })
  it('maps an SQL-selected cloud workspace into the real tool directory and releases an idle writer for human reads',async()=> {
    const f=await fileFixture();await request(f.filePath+'/new',{path:'report.txt',content:'from HTTP'})
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:'full'})
    const next=await selectedJob(f),provider=new WorkspaceToolProvider()
    let release!:()=>void,wrote=false;const gate=new Promise<void>(r=>{release=r})
    const driver=runtimeFixtureDriver(async input=> {
      expect(await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'read-file',operation:{operation:'read',path:'report.txt'}})).toMatchObject({output:'from HTTP'})
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'write-file',operation:{operation:'write',path:'report.txt',content:'from tool'}})
      wrote=true;await gate
    })
    const runtime=fileRuntime(provider,driver.factory);fileReleaseIdle=runtime.httpFiles.releaseIdle
    const prepare=runtime.prepareFor(aliceScope)
    const prepared=await prepare(runtimeInput(next));await jobs().start(next.claim.lease)
    const executing=collectRuntime(prepared.submit({query:next.claim.prompt}));void executing.catch(()=>{})
    try {
      await until(()=>wrote)
      expect(provider.launches[0].spec.workspaceSource).toBe(workspaceFiles.source(f.fileContext))
      expect((await request(f.filePath+'/read?path=report.txt')).status).toBe(process.platform==='linux'?200:409)
      expect(provider.launches[0].state).toBe('running')
      release();expect((await executing).result.error).toBeUndefined()
      await jobs().publish(next.claim.lease,{state:'completed',messages:[]})
      expect(await (await request(f.filePath+'/read?path=report.txt')).json()).toMatchObject({content:'from tool'})
      expect(provider.launches[0].state).toBe('destroyed')
      expect((await owner.query("SELECT 1 FROM public.execution_workspace_fences WHERE released_at IS NULL")).rowCount).toBe(0)
    } finally {release();await executing.catch(()=>{});await prepared.dispose?.();await runtime.close();fileReleaseIdle=undefined}
  })
  it('closes an active SQL cloud tool execution before releasing its directory fence',async()=> {
    const f=await fileFixture();await request(f.filePath+'/new',{path:'report.txt',content:'before shutdown'})
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:'full'})
    const next=await selectedJob(f),provider=new WorkspaceToolProvider();let opened=false
    const driver=runtimeFixtureDriver(async input=> {
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'shutdown-read',operation:{operation:'read',path:'report.txt'}})
      opened=true
      await new Promise<void>(resolve=>{if(input.signal.aborted)resolve();else input.signal.addEventListener('abort',()=>resolve(),{once:true})})
    })
    const runtime=fileRuntime(provider,driver.factory),prepare=runtime.prepareFor(aliceScope)
    try {
      const prepared=await prepare(runtimeInput(next));await jobs().start(next.claim.lease)
      const executing=collectRuntime(prepared.submit({query:next.claim.prompt}));void executing.catch(()=>{})
      await until(()=>opened);expect((await request(f.filePath+'/read?path=report.txt')).status).toBe(process.platform==='linux'?200:409)
      await runtime.close();expect(runtime.cloudAvailable()).toBe(false)
      expect((await executing).result.error).toBe('cancelled')
      expect(driver.dispose).toHaveBeenCalledOnce();expect(provider.launches[0].state).toBe('destroyed')
      expect((await owner.query('SELECT 1 FROM public.execution_workspace_fences WHERE released_at IS NULL')).rowCount).toBe(0)
      expect((await request(f.filePath+'/read?path=report.txt')).status).toBe(200)
      await expect(prepare(runtimeInput(next))).rejects.toThrow('closing')
      expect(provider.launches).toHaveLength(1)
    } finally {await runtime.close()}
  })
  it('ends a preflight-rejected task before lease expiry and permits the next workspace task',async()=>{
    const f=await fileFixture()
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:'full'})
    class PreflightProvider extends WorkspaceToolProvider {
      fail=true
      override async launch(id:string,spec:SandboxLaunchSpec) {
        if(this.fail)throw new SandboxPreflightFailed(new Error('workspace is outside configured XFS roots'))
        return super.launch(id,spec)
      }
    }
    const provider=new PreflightProvider(),driver=runtimeFixtureDriver(async input=>{
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'preflight-write',operation:{operation:'write',path:'report.txt',content:'fixture'}})
    })
    const runtime=fileRuntime(provider,driver.factory),repository=jobs()
    const runner=new PostgresExecutionRunner(repository,{workerId:'preflight-worker',prepare:runtime.prepareFor(aliceScope),leaseMs:30000,timeoutMs:10000,stopGraceMs:500})
    try {
      const first=await repository.enqueue({requestId:'preflight-fails',target:{sessionId:f.session!.id},prompt:'first'})
      expect(await runner.runNext()).toMatchObject({id:first.id,state:'failed',failure_code:'runtime_failed'})
      expect(provider.launches).toHaveLength(0)
      expect((await owner.query('SELECT state,backend_ref,creation_confirmed,launch_attempted,failure_code FROM public.execution_environments')).rows)
        .toEqual([{state:'destroyed',backend_ref:null,creation_confirmed:false,launch_attempted:true,failure_code:'preflight_failed'}])
      expect((await owner.query('SELECT 1 FROM public.execution_workspace_fences WHERE released_at IS NULL')).rowCount).toBe(0)
      expect((await owner.query("SELECT state,result->>'status' AS status,dispatched_at FROM public.execution_tool_calls WHERE job_id=$1",[first.id])).rows)
        .toEqual([{state:'done',status:'denied',dispatched_at:null}])
      provider.fail=false
      const next=await repository.enqueue({requestId:'after-preflight-fails',target:{sessionId:f.session!.id},prompt:'second'})
      expect(await runner.runNext()).toMatchObject({id:next.id,state:'completed'})
      expect(provider.launches).toHaveLength(1)
    } finally {await runtime.close()}
  })
  it('fails the next task promptly if replacing an old idle environment fails before tool dispatch',async()=>{
    const f=await fileFixture()
    await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:'full'})
    const second=await conversations().createSession(f.agent.id)
    expect(second.workspaceId).toBe(f.session!.workspaceId)
    await settings().update(f.agent.id,second.id,0,{enabled:true,readOnly:false,permissionMode:'full'})
    class FailingDestroy extends WorkspaceToolProvider {
      fail=false
      override async destroy(ref:string) {if(this.fail)throw new Error('old sandbox destruction failed');await super.destroy(ref)}
    }
    const provider=new FailingDestroy(),driver=runtimeFixtureDriver(async input=>{
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'write-report',operation:{operation:'write',path:'report.txt',content:'fixture'}})
    })
    const runtime=fileRuntime(provider,driver.factory),repository=jobs()
    const runner=new PostgresExecutionRunner(repository,{workerId:'replace-idle',prepare:runtime.prepareFor(aliceScope),leaseMs:30000,timeoutMs:10000,stopGraceMs:500})
    try{
      const first=await repository.enqueue({requestId:'before-idle-replacement',target:{sessionId:f.session!.id},prompt:'finish first'})
      expect(await runner.runNext()).toMatchObject({id:first.id,state:'completed'})
      expect((await owner.query('SELECT job_id,state FROM public.execution_environments')).rows).toEqual([{job_id:first.id,state:'idle'}])
      provider.fail=true
      const next=await repository.enqueue({requestId:'after-idle-replacement',target:{sessionId:second.id},prompt:'start second'})
      expect(await runner.runNext()).toMatchObject({id:next.id,state:'failed',failure_code:'runtime_failed'})
      expect((await owner.query('SELECT state,result->>\'status\' AS status,dispatched_at FROM public.execution_tool_calls WHERE job_id=$1',[next.id])).rows)
        .toEqual([{state:'done',status:'denied',dispatched_at:null}])
      expect((await owner.query('SELECT 1 FROM public.execution_environment_bindings WHERE job_id=$1',[next.id])).rowCount).toBe(0)
      expect((await owner.query('SELECT job_id,state FROM public.execution_environments')).rows).toEqual([{job_id:first.id,state:'orphaned'}])
      expect((await owner.query('SELECT released_at FROM public.execution_workspace_fences')).rows).toEqual([{released_at:null}])
    }finally{provider.fail=false;await runtime.close();await runtime.recover(maintenance)}
    expect((await owner.query('SELECT 1 FROM public.execution_workspace_fences WHERE released_at IS NULL')).rowCount).toBe(0)
  })
  it('closes the SQL cloud runtime when cancellation invalidates a preparing tool acquisition',async()=> {
    const f=await fileFixture();await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:'full'})
    const next=await selectedJob(f),provider=new WorkspaceToolProvider()
    const driver=runtimeFixtureDriver(async input=> {
      await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'cancel-preparation',operation:{operation:'write',path:'never-written.txt',content:'x'}})
    })
    const runtime=fileRuntime(provider,driver.factory)
    let entered=false,release!:()=>void
    const gate=new Promise<void>(resolve=>{release=resolve}),original=PostgresEnvironmentStore.prototype.reserve
    const spy=vi.spyOn(PostgresEnvironmentStore.prototype,'reserve').mockImplementationOnce(async function(this:PostgresEnvironmentStore,...args) {
      const reservation=await original.apply(this,args);entered=true;await gate;return reservation
    })
    let executing:ReturnType<typeof collectRuntime>|undefined
    try {
      const prepared=await runtime.prepareFor(aliceScope)(runtimeInput(next));await jobs().start(next.claim.lease)
      executing=collectRuntime(prepared.submit({query:next.claim.prompt}));void executing.catch(()=>{})
      await until(()=>entered);await jobs().cancel(next.job.id)
      const closing=runtime.close();void closing.catch(()=>{})
      release();await expect(closing).resolves.toBeUndefined();await executing
      expect(provider.launches).toHaveLength(0)
      expect((await owner.query('SELECT 1 FROM public.execution_workspace_fences WHERE released_at IS NULL')).rowCount).toBe(0)
    } finally {release();spy.mockRestore();await executing?.catch(()=>{});await runtime.close()}
  })
  it('waits for an in-flight driver preparation when the SQL cloud runtime shuts down',async()=> {
    const f=await fileFixture();await settings().update(f.agent.id,f.session!.id,0,{enabled:true})
    const next=await selectedJob(f),provider=new WorkspaceToolProvider(),driver=runtimeFixtureDriver()
    let release!:()=>void,entered=false,closed=false;const gate=new Promise<void>(r=>{release=r})
    const runtime=fileRuntime(provider,input=> {
      const original=driver.factory(input)
      return {...original,createSession:async value=>{entered=true;await gate;return original.createSession!(value)}}
    })
    const preparing=runtime.prepareFor(aliceScope)(runtimeInput(next));void preparing.catch(()=>{})
    try {
      await until(()=>entered);const closing=runtime.close().then(()=>{closed=true});void closing.catch(()=>{})
      await new Promise(resolve=>setTimeout(resolve,20));expect(closed).toBe(false);expect(runtime.cloudAvailable()).toBe(false)
      release();await expect(preparing).rejects.toThrow();await closing
      expect(driver.submit).not.toHaveBeenCalled();expect(driver.dispose).toHaveBeenCalledOnce();expect(provider.launches).toHaveLength(0)
    } finally {release();await preparing.catch(()=>{});await runtime.close()}
  })
  it('requires authentication and admin role on /hub/runtime/runs/:id/model-requests and returns recorded HTTP outcomes',async()=>{
    const provider=await officialFixture({user_daily_requests:1}),f=await fixture(false,true,{provider})
    expect((await modelCall(f)).status).toBe(200)
    expect((await modelCall(f)).status).toBe(429)
    const path='/hub/runtime/runs/'+f.job.id+'/model-requests'
    expect((await request(path,undefined,'GET','')).status).toBe(401)
    expect((await request(path,undefined,'GET',bobToken)).status).toBe(403)
    const adminRes=await request(path,undefined,'GET',aliceToken)
    expect(adminRes.status).toBe(200)
    expect(await adminRes.json()).toMatchObject({
      run_id:f.job.id,
      items:[
        {attempt:1,seq:1,http_status:200,error_code:null,error_message:null},
        {attempt:1,seq:2,http_status:429,error_code:'official_daily_limit',error_message:'今日内测模型额度已用完。'},
      ],
    })
  })
  it('renews short-lived model/tool grants and bound environments with overlap and instant revocation',async()=>{
    const f=await fileFixture();await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:'full'})
    const next=await selectedJob(f)
    const toolService=new PostgresToolAuthorizationService(database)
    const authService=new PostgresExecutionAuthorizationService(database,models)
    const actorPublicId=(await database.withScope(aliceScope,async c=>(await c.query('SELECT public_id FROM public.users WHERE id=$1',[aliceScope.userId])).rows[0].public_id)) as string
    const now=Date.now(),initialExp=new Date(now+60_000).toISOString(),issuedAt=new Date(now).toISOString()
    const baseModel:RunGrantV1={version:1,organizationId:next.context.organizationId,workspaceId:next.context.workspaceId,agentId:next.context.agent.id,
      systemSessionId:next.context.systemSessionId,runId:next.context.jobId,attempt:next.context.attempt,harness:'pi',
      permissionMode:'workspace-write',workspace:{access:'write',mountPath:'/workspace'},
      approvalPolicy:{version:1,scope:'assigned-environment',mode:'full'},skills:[],
      secrets:[{alias:'model-provider:'+f.provider.id,allowedHosts:[new URL(f.provider.baseUrl).hostname]}],
      network:{mode:'model-only',allowedDomains:[]},limits:{cpu:1,memoryMb:1024,diskMb:512,pids:256,timeoutSeconds:60},
      policyDecisionId:'sql-session:'+next.context.environment!.consentId+':'+next.context.environment!.version,issuedAt,expiresAt:initialExp}
    const baseTool:RunGrantV1={...baseModel,harness:'tools-only',approvalPolicy:undefined,secrets:[],network:{mode:'offline',allowedDomains:[]},
      toolExecution:{scope:{organizationId:next.context.organizationId,userId:actorPublicId,agentId:next.context.agent.id,
        sessionId:next.context.systemSessionId,runId:next.context.jobId,nodeId:'cloud-sandbox',nodeEpoch:'epoch-1',
        consentId:next.context.environment!.consentId,workspaceRef:next.context.workspaceId},projectMemory:false}}
    const g1Model=await authService.issuePrepared(database,aliceScope,next.claim.lease,baseModel,next.context,f.provider)
    const g1Tool=await toolService.issuePrepared(database,aliceScope,next.claim.lease,baseTool,next.context)
    await jobs().start(next.claim.lease)
    const envStore=new PostgresEnvironmentStore(database,aliceScope)
    const reserved=await envStore.reserve({jobId:next.job.id,attempt:next.claim.lease.attempt,grantDigest:g1Tool.payloadDigest,purpose:'tools'},
      {providerKind:'mock',providerKey:'renew-test',workerId:'worker-1',image:'synbeat/test@sha256:'+'a'.repeat(64),boundaryHash:'b'.repeat(64)})
    const cap1Model=encodeRunGrantCapability(g1Model),cap1Tool=encodeRunGrantCapability(g1Tool)
    expect((await authService.checkActive(cap1Model)).grant.payloadDigest).toBe(g1Model.payloadDigest)
    expect((await toolService.checkActive(cap1Tool)).grant.payloadDigest).toBe(g1Tool.payloadDigest)

    // Widened boundary (changed memoryMb) and past-policy-deadline renewals must be rejected.
    const nextNow=Date.now(),nextExp=new Date(nextNow+180_000).toISOString(),nextIssued=new Date(nextNow).toISOString()
    await expect(authService.renewPrepared(database,aliceScope,next.claim.lease,{...baseModel,limits:{...baseModel.limits,memoryMb:2048,timeoutSeconds:180},issuedAt:nextIssued,expiresAt:nextExp},next.context,f.provider)).rejects.toThrow()
    await expect(toolService.renewPrepared(database,aliceScope,next.claim.lease,{...baseTool,limits:{...baseTool.limits,memoryMb:2048,timeoutSeconds:180},issuedAt:nextIssued,expiresAt:nextExp},next.context)).rejects.toThrow()

    // Valid renewal advances both grants and execution_environments atomically while retaining overlap on previous digest.
    const g2Model=await authService.renewPrepared(database,aliceScope,next.claim.lease,{...baseModel,limits:{...baseModel.limits,timeoutSeconds:180},issuedAt:nextIssued,expiresAt:nextExp},next.context,f.provider)
    const g2Tool=await toolService.renewPrepared(database,aliceScope,next.claim.lease,{...baseTool,limits:{...baseTool.limits,timeoutSeconds:180},issuedAt:nextIssued,expiresAt:nextExp},next.context)
    const cap2Model=encodeRunGrantCapability(g2Model),cap2Tool=encodeRunGrantCapability(g2Tool)
    expect((await authService.checkActive(cap2Model)).record.grant.payloadDigest).toBe(g2Model.payloadDigest)
    expect((await authService.checkActive(cap1Model)).record.grant.payloadDigest).toBe(g2Model.payloadDigest)
    expect((await toolService.checkActive(cap2Tool)).grant.payloadDigest).toBe(g2Tool.payloadDigest)
    expect((await toolService.checkActive(cap1Tool)).grant.payloadDigest).toBe(g2Tool.payloadDigest)
    const envRow=(await owner.query('SELECT policy_digest,expires_at FROM public.execution_environments WHERE id=$1',[reserved.id])).rows[0]
    expect(envRow.policy_digest).toBe(g2Tool.payloadDigest)
    expect(new Date(envRow.expires_at).getTime()).toBe(Date.parse(nextExp))

    // Revocation invalidates BOTH current and previous digests instantaneously.
    await new PostgresExecutionGrantStore(database,aliceScope).revoke(next.claim.lease)
    await new PostgresToolExecutionStore(database,aliceScope).revoke(next.claim.lease)
    await expect(authService.checkActive(cap2Model)).rejects.toThrow()
    await expect(authService.checkActive(cap1Model)).rejects.toThrow()
    await expect(toolService.checkActive(cap2Tool)).rejects.toThrow()
    await expect(toolService.checkActive(cap1Tool)).rejects.toThrow()
  })
  it.each([false,true])('renews an in-flight command across expiry or fences a lost acknowledgement (lost=%s)',async lost=>{
    const f=await fileFixture();await settings().update(f.agent.id,f.session!.id,0,{enabled:true,readOnly:false,permissionMode:'full'})
    const next=await selectedJob(f)
    const toolService=new PostgresToolAuthorizationService(database)
    const authService=new PostgresExecutionAuthorizationService(database,models)
    const actorPublicId=(await database.withScope(aliceScope,async c=>(await c.query('SELECT public_id FROM public.users WHERE id=$1',[aliceScope.userId])).rows[0].public_id)) as string
    const now=Date.now(),initialTtl=4,initialExp=new Date(now+initialTtl*1000).toISOString(),issuedAt=new Date(now).toISOString()
    const baseModel:RunGrantV1={version:1,organizationId:next.context.organizationId,workspaceId:next.context.workspaceId,agentId:next.context.agent.id,
      systemSessionId:next.context.systemSessionId,runId:next.context.jobId,attempt:next.context.attempt,harness:'pi',
      permissionMode:'workspace-write',workspace:{access:'write',mountPath:'/workspace'},
      approvalPolicy:{version:1,scope:'assigned-environment',mode:'full'},skills:[],
      secrets:[{alias:'model-provider:'+f.provider.id,allowedHosts:[new URL(f.provider.baseUrl).hostname]}],
      network:{mode:'model-only',allowedDomains:[]},limits:{cpu:1,memoryMb:1024,diskMb:512,pids:256,timeoutSeconds:initialTtl},
      policyDecisionId:'sql-session:'+next.context.environment!.consentId+':'+next.context.environment!.version,issuedAt,expiresAt:initialExp}
    const baseTool:RunGrantV1={...baseModel,harness:'tools-only',approvalPolicy:undefined,secrets:[],network:{mode:'offline',allowedDomains:[]},
      toolExecution:{scope:{organizationId:next.context.organizationId,userId:actorPublicId,agentId:next.context.agent.id,
        sessionId:next.context.systemSessionId,runId:next.context.jobId,nodeId:'cloud-sandbox',nodeEpoch:'epoch-1',
        consentId:next.context.environment!.consentId,workspaceRef:next.context.workspaceId},projectMemory:false}}
    const g1Model=await authService.issuePrepared(database,aliceScope,next.claim.lease,baseModel,next.context,f.provider)
    const g1Tool=await toolService.issuePrepared(database,aliceScope,next.claim.lease,baseTool,next.context)
    const renewedDigests:string[]=[]
    let starts=0
    const provider=new WorkspaceToolProvider()
    const driver=runtimeFixtureDriver(async(input,sessionConfig)=>{
      const cfg=sessionConfig.agentConfig!.harnessConfig as unknown as {baseUrl:string;apiKey:string}
      // Call 1 before renewal (under initial 4s grant)
      const firstWrite=await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'call-before',operation:{operation:'write',path:'report.txt',content:'part-1'}})
      expect(firstWrite.output).toBeTruthy()
      const firstModel=await fetch(`${cfg.baseUrl}/v1/chat/completions`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${cfg.apiKey}`},body:JSON.stringify({model:f.provider.models[0],messages:[{role:'user',content:'hi'}]})}).catch(e=>{throw new Error('firstModel:'+e.message+':'+e.cause?.message)})
      expect(firstModel.status).toBe(200)
      // Keep a durable receipt in flight beyond the initial grant and its successor.
      provider.beforeExecute=async()=>{
        starts++
        if(lost) {
          if(!input.signal.aborted) await new Promise<void>(resolve=>input.signal.addEventListener('abort',()=>resolve(),{once:true}))
          throw new Error('Fixture command stopped by revocation')
        }
        await new Promise(resolve=>setTimeout(resolve,6800))
      }
      const long=await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'long',
        operation:{operation:'command',scope:'workspace',timeoutMs:1800000,command:'fixture-long-command'}})
      provider.beforeExecute=undefined
      expect(long.output).toBe('finished once')
      expect(starts).toBe(1)
      expect(renewedDigests.length).toBeGreaterThanOrEqual(2)
      // Call 2 after automatic renewal — both model and tool must still succeed cleanly!
      const secondModel=await fetch(`${cfg.baseUrl}/v1/chat/completions`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${cfg.apiKey}`},body:JSON.stringify({model:f.provider.models[0],messages:[{role:'user',content:'still running'}]})}).catch(e=>{throw new Error('secondModel:'+e.message+':'+e.cause?.message+':renewed='+renewedDigests.length)})
      expect(secondModel.status).toBe(200)
      const secondRead=await input.execute({sessionId:input.sessionId,runId:input.runId,toolCallId:'call-after',operation:{operation:'read',path:'report.txt'}})
      expect(secondRead.output).toContain('part-1')
    })
    const openTools:PostgresHubRuntimeOptions['openTools']=async(snap)=>{
      const channel=await createPostgresWorkspaceToolOpener({database,authorization:toolService,manager:new PostgresSandboxOrchestrator(database,authService,provider,{providerKey:'live-renew',workerId:'w',toolAuthorization:toolService}),files:new PostgresWorkspaceFiles(fileRoot),image:'tools@sha256:'+'a'.repeat(64),available:()=>true})(snap)
      const origRenew=channel.renew?.bind(channel)
      return {...channel,renew:async(g)=>{
        renewedDigests.push(g.payloadDigest)
        await origRenew?.(g)
        if(lost && starts) throw new Error('Fixture lost the acknowledgement after activation')
      }}
    }
    const warnings:unknown[]=[]
    const warnSpy=vi.spyOn(console,'warn').mockImplementation((...args)=>{warnings.push(args)})
    const prepared=await createPostgresHubPreparer({database,scope:aliceScope,models,authorization:authService,toolAuthorization:toolService,openTools,driverFactory:driver.factory})({...runtimeInput(next),deadlineAt:Date.now()+60_000})
    await jobs().start(next.claim.lease)
    try{
      const handle=prepared.submit({query:next.claim.prompt})
      if(lost){
        const outcome=await handle.result
        expect(outcome.error).toBeTruthy()
        expect(starts).toBe(1)
        expect(renewedDigests.length).toBeGreaterThan(0)
        expect(warnings).toContainEqual(expect.arrayContaining(['[postgres-grant-renewal-failed]']))
        const {rows}=await owner.query(`SELECT g.status,c.state,c.result FROM public.execution_tool_grants g
          JOIN public.execution_tool_calls c USING(job_id,attempt) WHERE g.job_id=$1 AND g.attempt=$2
          AND c.call#>>'{operation,operation}'='command'`,[next.job.id,next.claim.lease.attempt])
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({state:'done',result:{status:'uncertain'}})
        expect(['revoked','review']).toContain(rows[0].status)
        await expect(toolService.checkActive(encodeRunGrantCapability(g1Tool))).rejects.toThrow()
        return
      }
      const out=await collectRuntime(handle)
      expect({error:out.result.error,warnings,renewedDigests}).toEqual({error:undefined,warnings:[],renewedDigests:expect.any(Array)})
      expect(renewedDigests.length).toBeGreaterThanOrEqual(1)
      expect(renewedDigests.at(-1)).not.toBe(g1Tool.payloadDigest)
      const finalGrant=(await owner.query('SELECT payload_digest,previous_payload_digest FROM public.execution_grants WHERE job_id=$1 AND attempt=$2',[next.job.id,next.claim.lease.attempt])).rows[0]
      expect(finalGrant.payload_digest).not.toBe(g1Model.payloadDigest)
      expect(finalGrant.previous_payload_digest).toBeTruthy()
    } finally {warnSpy.mockRestore();await prepared.dispose?.()}
  },20000)
  it('registers and updates multiple official beta models in a single versioned PUT',async()=>{
    const path='/hub/catalog/official-model'
    const shared=await models.forScope(aliceScope).create({name:'Official Multi',shared:true,baseUrl:upstreamOrigin+'/v1',models:['glm-5.3','glm-5.3-flash','glm-extra'],apiKey:secret})
    // Reject models list missing the default model or containing an unknown model.
    expect((await request(path,{provider_id:shared.id,model:'glm-5.3',models:['glm-5.3-flash'],version:0,...limits},'PUT')).status).toBe(422)
    expect((await request(path,{provider_id:shared.id,model:'glm-5.3',models:['glm-5.3','not-on-provider'],version:0,...limits},'PUT')).status).toBe(422)
    // Register two models at once in a single save while keeping glm-5.3 as default.
    const saved=await request(path,{provider_id:shared.id,model:'glm-5.3',models:['glm-5.3','glm-5.3-flash'],version:0,...limits},'PUT')
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({configured:true,version:1,model:'glm-5.3',registered_models:['glm-5.3','glm-5.3-flash']})
    // Unchecking glm-5.3-flash removes it while keeping glm-5.3 registered.
    const narrowed=await request(path,{provider_id:shared.id,model:'glm-5.3',models:['glm-5.3'],version:1,...limits},'PUT')
    expect(narrowed.status).toBe(200)
    expect(await narrowed.json()).toMatchObject({configured:true,version:2,model:'glm-5.3',registered_models:['glm-5.3']})
  })
})
