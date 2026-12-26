import {Hono,type Context,type MiddlewareHandler} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {DeviceStoreError,PostgresDeviceStore,type PostgresDatabase} from '@synbeat/core/postgres'
import {runGrantPublicKeyPem} from '@synbeat/security'
import {requireAuth} from './auth.js'
import type {PostgresExecutionAuthorizationService} from '../services/postgresExecutionAuthorization.js'
import type {BlobBackend} from '../storage/blobStore.js'
import {readRuntimeSecurityConfig} from '../config.js'
import {PostgresCloudDeviceTools} from '../services/postgresCloudDeviceTools.js'

const page=z.object({limit:z.coerce.number().int().min(1).max(200).default(50),after:z.string().uuid().optional(),organization_context:z.string().optional()}).strict()
const registration=z.object({version:z.literal(2),deviceId:z.string().max(64),name:z.string().min(1).max(80),capabilities:z.record(z.unknown())}).strict()
const consent=z.object({agent_id:z.string().min(1).max(200),workspace_ref:z.string().min(1).max(160),workspace_name:z.string().min(1).max(160),
  read_only:z.boolean(),project_memory:z.boolean(),file_access:z.boolean(),enabled:z.boolean(),version:z.number().int().min(0).max(2147483645),grant_id:z.string().uuid().optional()}).strict()
function parse<T>(schema:z.ZodType<T>,value:unknown):T {
  const result=schema.safeParse(value)
  if(!result.success)throw new DeviceStoreError(422,'设备请求参数无效。')
  return result.data
}

/** Device identity, consent and authenticated managed-attempt transport. */
export function createStoredDeviceRoutes(identity:IdentityStore,database:PostgresDatabase,signingEnv:NodeJS.ProcessEnv=process.env,cloudAvailable:()=>boolean=()=>false,deviceFiles=false,authorization?:PostgresExecutionAuthorizationService,blobs?:BlobBackend,deviceAvailable:()=>boolean=()=>false,nodeChannels?:{wake(nodeId:string):boolean;drop(nodeId:string):boolean}){
  const router=new Hono()
  // Hono flattens mounted routers. A /nodes/* limit here also caps native
  // replies, submissions and file transfers owned by other routers.
  const noStore:MiddlewareHandler=async(c,next)=>{c.header('Cache-Control','no-store');await next()}
  const guarded=(maxSize:number)=>[noStore,requireAuth(identity),bodyLimit({maxSize,
    onError:c=>c.json({detail:'设备请求过大。'},413)})] as const
  const device=guarded(16*1024),toolResult=guarded(7*1024*1024)
  const store=(c:Context)=>{
    const user=c.get('user') as AuthUserRow
    return new PostgresDeviceStore(database,{userId:user.id,organizationId:(user as any).__membership.organizationId})
  }
  const credential=(c:Context)=>({nodeId:c.req.param('nodeId')!,epoch:c.req.header('x-synbeat-node-epoch')??'',token:c.req.header('x-synbeat-node-token')??''})
  const scope=(c:Context)=>{const user=c.get('user') as AuthUserRow;return {userId:user.id,organizationId:(user as any).__membership.organizationId}}
  const cloudTools=(c:Context)=>new PostgresCloudDeviceTools(database,scope(c))
  const references=z.array(z.string().min(1).max(200)).max(32)
  router.post('/nodes/:nodeId/cloud-tools/poll',...device,async c=>{
    const body=parse(z.object({version:z.literal(1),active:references,busyAgents:references,stopped:references.optional()}).strict(),await c.req.json())
    return c.json({items:await cloudTools(c).poll(credential(c),body)})
  })
  router.post('/nodes/:nodeId/tool-calls/:id/result',...toolResult,async c=>
    c.json(await cloudTools(c).report(credential(c),c.req.param('id')!,await c.req.json())))
  router.get('/devices',...device,async c=>{
    const query=parse(z.object({limit:z.coerce.number().int().min(1).max(200).default(50),after:z.string().max(38).optional(),organization_context:z.string().optional()}).strict(),c.req.query())
    return c.json({...await store(c).roster(query.limit,query.after),cloud_available:cloudAvailable()})
  })
  router.post('/devices/mobile-presence',...device,async c=>{
    const body=parse(z.object({id:z.string().uuid(),platform:z.enum(['android','ios','web'])}).strict(),await c.req.json())
    return c.json(await store(c).touchPhone(body.id,body.platform))
  })
  router.delete('/devices/mobile-presence/:id',...device,async c=>c.json(await store(c).removePhone(c.req.param('id'))))
  router.post('/nodes/register',...device,async c=>{
    const body=parse(registration,await c.req.json()),user=c.get('user') as AuthUserRow
    // Resolve signing configuration before committing a registration rotation.
    const publicKey=runGrantPublicKeyPem(signingEnv)
    const registered=await store(c).register(body.deviceId,body.name,body.capabilities)
    // A re-registration rotates the epoch: the previous socket must not survive it.
    nodeChannels?.drop(registered.nodeId)
    return c.json({...registered,publicKey,control:{managedTasks:false,sqlManagedTasks:false,sqlCloudTasks:true,nativeTasks:Boolean(signingEnv.SYNBEAT_RUN_GRANT_PRIVATE_KEY),deviceFiles,workspaceResume:true,workspaceConsentVersion:2,...(nodeChannels?{nodeWebSocket:true,remoteReply:true,nodeChannelPolls:true,nodeChannelEvents:true}:{})},nativeIdentity:{organizationId:(user as any).__membership.organizationId,ownerUserId:user.id,publicUserId:user.publicId}})
  })
  router.get('/nodes',...device,async c=>{const query=parse(page,c.req.query());return c.json(await store(c).list(query.limit,query.after))})
  router.get('/nodes/agents/:agentId/workspaces',...device,async c=>{
    const query=parse(page,c.req.query());return c.json(await store(c).grants(c.req.param('agentId'),query.limit,query.after))
  })
  router.delete('/nodes/agents/:agentId/workspaces/:grantId',...device,async c=>{
    const body=parse(z.object({version:z.number().int().min(1).max(2147483645),grant_id:z.string().uuid()}).strict(),await c.req.json())
    return c.json(await store(c).revokeWorkspace(c.req.param('agentId'),c.req.param('grantId'),body.version,body.grant_id))
  })
  router.post('/nodes/:nodeId/heartbeat',...device,async c=>c.json(await store(c).heartbeat(credential(c))))
  router.post('/nodes/:nodeId/restore-workspaces',...device,async c=>{
    const item=z.object({id:z.string().uuid(),agent_id:z.string().min(1).max(200),workspace_ref:z.string().startsWith('local-space:').max(160),
      read_only:z.boolean(),project_memory:z.boolean(),file_access:z.boolean()}).strict()
    const body=parse(z.object({items:z.array(item).min(1).max(16)}).strict(),await c.req.json())
    if(!deviceFiles&&body.items.some(i=>i.file_access))return c.json({detail:'Device files unavailable'},409)
    return c.json(await store(c).restoreWorkspaces(credential(c),body.items))
  })
  router.post('/nodes/:nodeId/revoke',...device,async c=>{const result=await store(c).revokeAuthenticated(credential(c));nodeChannels?.drop(c.req.param('nodeId'));return c.json(result)})
  // Owner can revoke an offline device; an epoch prevents revoking a new connection.
  router.delete('/nodes/:nodeId',...device,async c=>{
    const body=parse(z.object({epoch:z.string().uuid()}).strict(),await c.req.json())
    const result=await store(c).revoke(c.req.param('nodeId'),body.epoch)
    nodeChannels?.drop(c.req.param('nodeId'))
    return c.json(result)
  })
  router.post('/nodes/:nodeId/agent-workspaces',...device,async c=>{
    const body=parse(consent,await c.req.json())
    return c.json(await store(c).authorize(credential(c),{agentId:body.agent_id,workspaceRef:body.workspace_ref,workspaceName:body.workspace_name,
      readOnly:body.read_only,projectMemory:body.project_memory,fileAccess:body.file_access,enabled:body.enabled,version:body.version,grantId:body.grant_id}))
  })
  return router
}

export function createStoredAgentDeviceRoutes(identity:IdentityStore,database:PostgresDatabase){
  const router=new Hono(),base='/agents/:agentId/device-workspaces'
  for(const path of [base,base+'/*']){
    router.use(path,requireAuth(identity))
    router.use(path,bodyLimit({maxSize:1024,onError:c=>c.json({detail:'授权请求过大。'},413)}))
    router.use(path,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  }
  const store=(c:Context)=>{const user=c.get('user') as AuthUserRow;return new PostgresDeviceStore(database,{userId:user.id,organizationId:(user as any).__membership.organizationId})}
  router.get(base,async c=>{
    const query=parse(page,c.req.query()),result=await store(c).grants(c.req.param('agentId')!,query.limit,query.after)
    return c.json({next_cursor:result.next_cursor,items:result.items.filter(g=>g.enabled).map(g=>({
      id:g.id,agent_id:g.agent_id,device_id:g.node_id,device_name:g.device_name,workspace_id:g.workspace_ref,workspace_name:g.workspace_name,
      read_only:g.read_only,project_memory:g.project_memory,file_access:g.file_access,online:g.online,usable:g.usable,native_dsh:false,version:g.version,grant_id:g.grant_id,
    }))})
  })
  router.delete(base+'/:grantId',async c=>{
    const body=parse(z.object({version:z.number().int().min(1).max(2147483645),grant_id:z.string().uuid()}).strict(),await c.req.json())
    return c.json(await store(c).revokeWorkspace(c.req.param('agentId')!,c.req.param('grantId')!,body.version,body.grant_id))
  })
  return router
}
