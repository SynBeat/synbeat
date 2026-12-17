import {isHubExecutionHarness} from '@synbeat/types'
import {hubHarnessUnavailable} from '../services/hubExecutionDrivers.js'
import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import type {PrivateExecutionView,PrivateTask} from '@synbeat/types'
import {ExecutionSettingsError,type PostgresExecutionSettingsStore,type TenantScope} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'

export interface StoredExecutionAvailability {cloudAvailable:()=>boolean;executionAvailable?:()=>boolean;deviceAvailable?:()=>boolean;networkAvailable?:()=>boolean;task?:(scope:TenantScope,agent:string,session:string)=>Promise<PrivateTask|null>}
const unavailable:StoredExecutionAvailability={cloudAvailable:()=>false}
const version=z.number().int().min(0).max(2147483646),id=z.string().min(1).max(200),mode=z.enum(['request','full'])
const model=z.object({provider_id:id,model:z.string().min(1).max(256)}).strict()
const sandbox=z.object({version,enabled:z.boolean(),workspace_id:id.optional(),read_only:z.boolean().optional(),project_memory:z.boolean().optional(),
  permission_mode:mode.optional(),network_enabled:z.boolean().optional(),cloud_config:model.nullable().optional()}).strict()
function parse<T>(schema:z.ZodType<T,z.ZodTypeDef,unknown>,body:unknown):T {
  const parsed=schema.safeParse(body);if(!parsed.success) throw new ExecutionSettingsError(422,'执行配置参数无效，请使用当前版本并明确选择资源和权限。');return parsed.data
}
export function createStoredExecutionSettingsRoutes(identity:IdentityStore,repository:(scope:TenantScope)=>PostgresExecutionSettingsStore,availability=unavailable) {
  const router=new Hono(),base='/agents/:id/sessions/:sid/execution'
  for(const path of [base,base+'/sandbox',base+'/device-workspace',base+'/config',base+'/permission-mode',base+'/reviews/:jobId']) {
    router.use(path,requireAuth(identity))
    router.use(path,bodyLimit({maxSize:8192,onError:c=>c.json({detail:'执行配置请求过大。'},413)}))
    router.use(path,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  }
  const actor=(user:AuthUserRow):TenantScope=>({userId:user.id,organizationId:(user as any).__membership.organizationId})
  const store=(user:AuthUserRow)=>repository(actor(user))
  const view=async(scope:TenantScope,repo:PostgresExecutionSettingsStore,agent:string,session:string,expectedVersion?:number)=> {
    const [result,task]=await Promise.all([expectedVersion===undefined?repo.open(agent,session,Boolean(availability.networkAvailable?.())):repo.get(agent,session),availability.task?.(scope,agent,session)??Promise.resolve(null)]),settings=result.settings
    if(expectedVersion!==undefined&&settings?.version!==expectedVersion) throw new ExecutionSettingsError(409,'执行配置已再次变化，请刷新后确认。')
    const unsupportedReason = hubHarnessUnavailable(result.harness_kind)
    const supported = !unsupportedReason
    // Backend configuration is not proof that public task dispatch is ready.
    const cloudAvailable=supported&&!result.closed&&availability.cloudAvailable()&&Boolean(availability.executionAvailable?.())
    const deviceReady=isHubExecutionHarness(result.harness_kind)&&!result.closed&&Boolean(availability.deviceAvailable?.())
    const device=Boolean(settings?.device_grant_id)
    const selectedReady=settings?.device_mode==='cloud_loop'?cloudAvailable&&result.cloudDeviceOnline:deviceReady
    const available=device?selectedReady&&settings?.enabled===true&&Boolean(result.deviceBinding?.online):cloudAvailable
    const response:PrivateExecutionView={available,settings_version:settings?.version??0,cloud_supported:supported,execution_preference:settings?.device_mode??'cloud_loop',
      ...(unsupportedReason&&!(device&&selectedReady)?{unavailable_reason:unsupportedReason}:device&&!available?{unavailable_reason:'设备任务派发尚未就绪，当前选择不会改用云端执行。'}:{}),
      permission_modes:(settings?.read_only??true)?['request']:device?['request','auto','full']:['request','full'],permission_mode:settings?.permission_mode??'request',
      ...(result.model.provider_id&&result.model.model?{cloud_config:{provider_id:result.model.provider_id,model:result.model.model}}:{}),
      cloud_config_overridden:result.modelOverridden,
      agent_model:result.agentModel.provider_id&&result.agentModel.model?{provider_id:result.agentModel.provider_id,model:result.agentModel.model}:null,
      device_workspaces:result.deviceWorkspaces,more_device_workspaces:result.moreDeviceWorkspaces,device_execution_available:deviceReady||cloudAvailable,
      // The Agent always runs in the Hub; a computer only hosts tools. Legacy
      // device_loop sessions must be re-selected before they can run again.
      device_execution_modes:isHubExecutionHarness(result.harness_kind)?(deviceReady||cloudAvailable?['cloud_loop']:[]):[],cloud_sandbox:{available:cloudAvailable,public_network:cloudAvailable&&Boolean(availability.networkAvailable?.()),
        ...(!cloudAvailable?{reason:unsupportedReason ?? (result.closed?'会话已关闭。':'云端执行服务尚未就绪。')}:{}),items:result.workspaces,has_more:result.more_workspaces},
      ...(settings?.enabled&&device&&result.deviceBinding?{binding:{enabled:true,execution_target:'device',execution_mode:settings.device_mode!,
        ...result.deviceBinding,...(settings.device_mode==='cloud_loop'?{cloud_tools_online:result.cloudDeviceOnline}:{}),
        workspace_grant_id:settings.device_grant_id!,consent_id:settings.consent_id,read_only:settings.read_only,project_memory:settings.project_memory}}:{}),
      ...(settings?.enabled&&!device?{binding:{enabled:true,execution_target:'cloud_sandbox',execution_mode:'cloud_loop',node_id:'cloud-sandbox:'+settings.workspace_id,
        workspace_ref:settings.workspace_id,workspace_name:result.workspace_name,consent_id:settings.consent_id,read_only:settings.read_only,
        project_memory:settings.project_memory,online:available,device_name:'云端沙箱'}}:{}),
      task,reviews:result.reviews,more_reviews:result.more_reviews}
    return {...response,settings}
  }
  router.get(base,async c=>c.json(await view(actor(c.get('user')),store(c.get('user')),c.req.param('id'),c.req.param('sid'))))
  router.post(base+'/device-workspace',async c=>{
    const body=parse(z.object({version,grant_id:z.string().uuid(),grant_version:version,expected_grant_id:z.string().uuid(),mode:z.literal('cloud_loop'),cloud_config:model.nullable().optional()}).strict(),await c.req.json())
    const repo=store(c.get('user')),agent=c.req.param('id')!,session=c.req.param('sid')!
    const updated=await repo.update(agent,session,body.version,{enabled:true,device:{grantId:body.grant_id,version:body.grant_version,token:body.expected_grant_id,mode:body.mode},
      modelSelection:body.cloud_config===null?null:body.cloud_config?{providerId:body.cloud_config.provider_id,model:body.cloud_config.model}:undefined})
    return c.json(await view(actor(c.get('user')),repo,agent,session,updated.version))
  })
  router.post(base+'/sandbox',async c=> {
    const body=parse(sandbox,await c.req.json()),repo=store(c.get('user')),agent=c.req.param('id')!,session=c.req.param('sid')!
    // Check ownership before backend availability so another user's resource
    // cannot be probed through different configuration errors.
    const current=await repo.get(agent,session)
    if(body.enabled&&!availability.cloudAvailable()) return c.json({detail:'云端工具环境尚未配置。'},503)
    if(body.network_enabled&&!availability.networkAvailable?.()) return c.json({detail:'云端网络出口尚未配置。'},503)
    const updated=await repo.update(agent,session,body.version,{enabled:body.enabled,device:body.enabled?null:undefined,workspaceId:body.workspace_id,readOnly:body.read_only,projectMemory:body.project_memory,
      permissionMode:body.permission_mode,networkEnabled:body.network_enabled??(body.enabled?!(body.read_only??current.settings?.read_only??true)&&Boolean(availability.networkAvailable?.()):undefined),
      modelSelection:body.cloud_config===null?null:body.cloud_config?{providerId:body.cloud_config.provider_id,model:body.cloud_config.model}:undefined})
    return c.json(await view(actor(c.get('user')),repo,agent,session,updated.version))
  })
  router.post(base+'/config',async c=> {
    const body=parse(z.object({version,provider_id:id.nullable(),model:z.string().min(1).max(256).nullable()}).strict(),await c.req.json())
    if((body.provider_id===null)!==(body.model===null)) throw new ExecutionSettingsError(422,'模型和供应商必须一起选择或清除。')
    const repo=store(c.get('user')),agent=c.req.param('id')!,session=c.req.param('sid')!
    const updated=await repo.update(agent,session,body.version,{modelSelection:body.provider_id===null?null:{providerId:body.provider_id,model:body.model!}})
    return c.json(await view(actor(c.get('user')),repo,agent,session,updated.version))
  })
  router.post(base+'/permission-mode',async c=> {
    const body=parse(z.object({version,expected_consent_id:id,permission_mode:z.enum(['request','auto','full'])}).strict(),await c.req.json())
    const repo=store(c.get('user')),agent=c.req.param('id')!,session=c.req.param('sid')!
    const updated=await repo.setPermissionMode(agent,session,body.version,body.permission_mode,body.expected_consent_id,Boolean(availability.networkAvailable?.()))
    if(c.req.query('response')==='permission')return c.json({settings_version:updated.version,permission_mode:updated.permission_mode})
    return c.json(await view(actor(c.get('user')),repo,agent,session,updated.version))
  })
  router.post(base+'/reviews/:jobId',async c=> {
    const body=parse(z.object({version,attempt:z.number().int().min(1).max(10),reviewed:z.literal(true),process_stopped:z.literal(true).optional()}).strict(),await c.req.json())
    return c.json(await store(c.get('user')).acknowledgeReview(c.req.param('id')!,c.req.param('sid')!,c.req.param('jobId')!,body.attempt,body.version,body.process_stopped))
  })
  return router
}
