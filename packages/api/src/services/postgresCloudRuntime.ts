import {isAbsolute,join} from 'node:path'
import {createCloudPiWorkerReserve} from '@synbeat/harness'
import {runGrantPublicKeyPem} from '@synbeat/security'
import type {PostgresDatabase,PostgresModelService,PostgresRuntimePreparationSnapshot,TenantScope,PostgresExecutionMaintenance} from '@synbeat/core/postgres'
import {readCloudToolsPidsLimit,readRuntimeSecurityConfig,validateSandboxRuntimeConfig,readHubServerConfig} from '../config.js'
import {PostgresWorkspaceFiles} from '../storage/postgresWorkspaceFiles.js'
import {DockerGvisorSandboxProvider} from '../worker/dockerGvisorSandboxProvider.js'
import type {SandboxProvider,SandboxToolRun} from '../worker/sandboxProvider.js'
import type {StoredWorkspaceFilesOptions} from '../routes/workspaceFilesStored.js'
import type {PreparedAgentExecution} from './agentExecutionService.js'
import type {PostgresRuntimePreparation} from './postgresExecutionRunner.js'
import type {PostgresHubRuntimeOptions} from './postgresHubRuntime.js'
import {PostgresExecutionAuthorizationService} from './postgresExecutionAuthorization.js'
import {PostgresToolAuthorizationService} from './postgresToolAuthorization.js'
import {PostgresSandboxOrchestrator,reapPostgresEnvironments} from './postgresSandboxOrchestrator.js'
import {createPostgresWorkspaceToolOpener} from './postgresWorkspaceTools.js'
import {createPostgresCloudPreparer} from './postgresCloudPreparation.js'
import {PostgresCatalogArtifacts,type PreparedCatalogArtifacts} from '../storage/postgresCatalogArtifacts.js'
import {getBlobBackend,type BlobBackend} from '../storage/blobStore.js'
import {PostgresWorkInputs,type PreparedWorkInputs} from '../storage/postgresWorkInputs.js'
import {PostgresWorkOutputs} from '../storage/postgresWorkOutputs.js'
import {openPostgresCloudDeviceTools} from './postgresCloudDeviceTools.js'
import {PostgresRuntimeSessions} from './postgresRuntimeSessions.js'
import {nativeSessionPolicy} from './sessionRuntimeGateway.js'

export interface PostgresCloudConfiguration {
  workspaceRoot:string;providerKey:string;image:string;runtime:string;quotaCommand:string;
  capacity:number;idleMs:number;pids:number
  egress?:{proxyOrigin:string;gatewayContainer:string;gatewayCaCert:string}
}
const integer=(value:string|undefined,fallback:number,max:number,name:string)=> {
  if(value===undefined||!value.trim()) return fallback
  if(!/^\d+$/.test(value.trim())||!Number.isSafeInteger(Number(value))||Number(value)<1||Number(value)>max) throw new Error(name+' is invalid.')
  return Number(value)
}
/** Parse only server configuration. A configured backend still needs a Linux
 * deployment acceptance run; this is not a Docker/gVisor health attestation. */
export function readPostgresCloudConfiguration(env:NodeJS.ProcessEnv=process.env):PostgresCloudConfiguration {
  const config=readRuntimeSecurityConfig(env)
  if(env.SYNBEAT_CLOUD_TOOLS_ENABLED?.trim()!=='true'||config.executionMode!=='sandbox') throw new Error('PostgreSQL cloud tools must be explicitly enabled in sandbox mode.')
  if(!/@sha256:[a-f0-9]{64}$/i.test(config.sandboxImage)||!/^runsc(?:[-_.][a-z0-9]+)*$/i.test(config.gvisorRuntime)) throw new Error('A pinned image and gVisor runtime are required.')
  // The helper applies XFS quota AND sandbox ownership/Hub ACLs on every fresh
  // launch. Merely chmodding Hub files does not reproduce that boundary.
  if(!isAbsolute(config.sandboxWorkspaceQuotaCommand)) throw new Error('An absolute workspace quota/access helper is required.')
  const workspaceRoot=env.SYNBEAT_PG_WORKSPACE_ROOT?.trim()??'',providerKey=env.SYNBEAT_PG_SANDBOX_PROVIDER_KEY?.trim()??''
  if(!isAbsolute(workspaceRoot)) throw new Error('SYNBEAT_PG_WORKSPACE_ROOT must be an absolute existing directory.')
  if(!providerKey||providerKey.length>200||/[\u0000-\u001f\u007f]/.test(providerKey)) throw new Error('A stable SYNBEAT_PG_SANDBOX_PROVIDER_KEY is required.')
  let egress:PostgresCloudConfiguration['egress']
  if(config.publicNetworkEnabled){
    validateSandboxRuntimeConfig(config,env.NODE_ENV==='production')
    if(!readHubServerConfig(env).publicUrl)throw new Error('SQL public network requires SYNBEAT_HUB_PUBLIC_URL.')
    egress={proxyOrigin:new URL(config.modelGatewayUrl).origin,gatewayContainer:config.sandboxGatewayContainer,gatewayCaCert:config.modelGatewayCaCert}
  }
  return {workspaceRoot,providerKey,image:config.sandboxImage,runtime:config.gvisorRuntime,quotaCommand:config.sandboxWorkspaceQuotaCommand,
    capacity:integer(env.SYNBEAT_CLOUD_TOOLS_MAX_RUNS,4,32,'SYNBEAT_CLOUD_TOOLS_MAX_RUNS'),
    idleMs:integer(env.SYNBEAT_SANDBOX_IDLE_SECONDS,600,1800,'SYNBEAT_SANDBOX_IDLE_SECONDS')*1000,pids:readCloudToolsPidsLimit(env),...(egress?{egress}:{})}
}
interface Dependencies {
  database:PostgresDatabase;models:PostgresModelService;workerId:string;env?:NodeJS.ProcessEnv;blobs?:BlobBackend
  driverFactory?:PostgresHubRuntimeOptions['driverFactory'];onProgress?:PostgresHubRuntimeOptions['onProgress']
}

/** Trusted composition used by the worker and HTTP server. Provider injection
 * is for embedding/tests, never an HTTP field or an environment fallback. */
export function createPostgresCloudRuntime(options:Dependencies&{configuration:PostgresCloudConfiguration;provider:SandboxProvider}) {
  const env=Object.freeze({... (options.env??process.env)}),config=Object.freeze({...options.configuration})
  const files=new PostgresWorkspaceFiles(config.workspaceRoot),authorization=new PostgresExecutionAuthorizationService(options.database,options.models,env)
  const catalog=new PostgresCatalogArtifacts(join(config.workspaceRoot,'catalog'),options.blobs??getBlobBackend())
  const workInputs=new PostgresWorkInputs(join(config.workspaceRoot,'work-inputs'),options.blobs??getBlobBackend())
  const toolAuthorization=new PostgresToolAuthorizationService(options.database,env)
  const manager=new PostgresSandboxOrchestrator(options.database,authorization,options.provider,{providerKey:config.providerKey,workerId:options.workerId,toolAuthorization,env})
  const workOutputs=new PostgresWorkOutputs(options.database,files,options.blobs??getBlobBackend(),(org,workspace)=>manager.releaseIdleWorkspace(org,workspace))
  let closed=false,closing:Promise<void>|undefined
  const preparing=new Set<Promise<PreparedAgentExecution>>(),opening=new Set<Promise<SandboxToolRun>>()
  const executions=new Map<AbortController,PreparedAgentExecution|undefined>()
  const cloudAvailable=()=>!closed
  const piWorkerReserve=options.driverFactory?undefined:createCloudPiWorkerReserve()
  const runtimeSessions=new PostgresRuntimeSessions(nativeSessionPolicy(env))
  const baseOpener=createPostgresWorkspaceToolOpener({database:options.database,authorization:toolAuthorization,manager,files,image:config.image,available:cloudAvailable,idleMs:config.idleMs,capacity:config.capacity})
  const openTools=async(scope:TenantScope,snapshot:PostgresRuntimePreparationSnapshot,skills:PreparedCatalogArtifacts['sources']=[],inputs?:PreparedWorkInputs['source'])=> {
    if(closed) throw new Error('PostgreSQL cloud runtime is closing.')
    if(snapshot.toolGrant.payload.toolExecution?.deviceWorkspace)return openPostgresCloudDeviceTools(options.database,scope,snapshot)
    const work=baseOpener(snapshot,skills,inputs);opening.add(work)
    try {return await work} finally {opening.delete(work)}
  }
  const prepareFor=(scope:TenantScope)=> {
    const prepare=createPostgresCloudPreparer({database:options.database,scope,models:options.models,authorization,toolAuthorization,openTools:(...args)=>openTools(scope,...args),env,catalog,workInputs,workOutputs,
      driverFactory:options.driverFactory,piWorkerReserve,runtimeSessions,onProgress:options.onProgress,cloudAvailable,networkProxyOrigin:config.egress?.proxyOrigin,limits:{cpu:1,memoryMb:1024,diskMb:4096,pids:config.pids}})
    return async(input:PostgresRuntimePreparation):Promise<PreparedAgentExecution>=> {
      if(closed) throw new Error('PostgreSQL cloud runtime is closing.')
      const controller=new AbortController();executions.set(controller,undefined)
      const work=prepare({...input,signal:AbortSignal.any([controller.signal,input.signal])});preparing.add(work)
      try {
        const execution=await work;executions.set(controller,execution)
        if(closed) {await execution.dispose?.();executions.delete(controller);throw new Error('PostgreSQL cloud runtime is closing.')}
        return {...execution,dispose:async()=>{await execution.dispose?.();executions.delete(controller)}}
      } catch(error) {if(!executions.get(controller)) executions.delete(controller);throw error}
      finally {preparing.delete(work)}
    }
  }
  const httpFiles:StoredWorkspaceFilesOptions={files,releaseIdle:(org,workspace)=>manager.releaseIdleWorkspace(org,workspace)}
  const close=()=>closing??=(async()=> {
    closed=true
    for(const controller of executions.keys()) controller.abort()
    await piWorkerReserve?.dispose()
    await Promise.allSettled([...preparing])
    const disposed=await Promise.allSettled([...executions.values()].map(execution=>execution?.dispose?.()))
    await Promise.allSettled([...opening])
    // Keep durable fences on any unconfirmed cleanup. No SQLite manager or
    // local host executor is used if a provider operation fails.
    const stopped=await Promise.allSettled([manager.close(),runtimeSessions.close()])
    const failed=[...disposed,...stopped].find(result=>result.status==='rejected')
    if(failed?.status==='rejected') throw failed.reason
    executions.clear()
  })()
  const recover=(maintenance:PostgresExecutionMaintenance)=>reapPostgresEnvironments({maintenance,provider:options.provider,providerKey:config.providerKey,workerId:options.workerId,limit:4})
  const collectFilesFor=(scope:TenantScope)=>(input:PostgresRuntimePreparation,reported?:import('@synbeat/types').RuntimeTurnResult['workFiles'])=>workOutputs.collect(scope,input,reported)
  return {files,httpFiles,authorization,toolAuthorization,cloudAvailable,networkAvailable:()=>!closed&&Boolean(config.egress),prepareFor,collectFilesFor,recover,close}
}

/** Production construction: tools in Docker/gVisor with optional isolated egress, SQL model gateway
 * through the Hub loop, and the existing quota/ownership helper. The public
 * dispatcher and full Hub bootstrap are composed separately. */
export function createConfiguredPostgresCloudRuntime(options:Omit<Dependencies,'driverFactory'>) {
  if(process.platform!=='linux') throw new Error('PostgreSQL cloud execution requires a Linux gVisor worker.')
  const env=Object.freeze({... (options.env??process.env)}),configuration=readPostgresCloudConfiguration(env)
  const provider=new DockerGvisorSandboxProvider({runtime:configuration.runtime,workspaceQuotaCommand:configuration.quotaCommand,runGrantPublicKey:runGrantPublicKeyPem(env),
    ...(configuration.egress?{gatewayContainer:configuration.egress.gatewayContainer,gatewayCaCert:configuration.egress.gatewayCaCert,gatewayAlias:new URL(configuration.egress.proxyOrigin).hostname}:{})})
  return createPostgresCloudRuntime({...options,env,configuration,provider})
}
