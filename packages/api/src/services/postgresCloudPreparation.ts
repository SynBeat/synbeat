import {randomBytes} from 'node:crypto'
import {PostgresExecutionGrantStore,PostgresToolExecutionStore,PostgresCatalogStore,PostgresExecutionCatalogStore,PostgresRuntimePreparationStore,executionSkillGrants,executionMcpGrants,assertUsableModel} from '@synbeat/core/postgres'
import type {RunGrantV1} from '@synbeat/types'
import {createPostgresHubPreparer,type PostgresHubRuntimeOptions} from './postgresHubRuntime.js'
import {PostgresPreparationError,type PostgresRuntimePreparation} from './postgresExecutionRunner.js'

/** Internal cloud admission. Grants are built from current SQL selections;
 * neither a client request nor a runtime can supply consent, mounts or secrets. */
export function createPostgresCloudPreparer(options:PostgresHubRuntimeOptions&{cloudAvailable:()=>boolean;networkProxyOrigin?:string;limits?:Pick<RunGrantV1['limits'],'cpu'|'memoryMb'|'diskMb'|'pids'>}) {
  const prepare=createPostgresHubPreparer(options),scope=Object.freeze({...options.scope})
  return async(input:PostgresRuntimePreparation)=> {
    input.signal.throwIfAborted()
    if(!options.cloudAvailable()) throw new Error('Cloud execution backend is unavailable')
    const modelStore=new PostgresExecutionGrantStore(options.database,scope),toolStore=new PostgresToolExecutionStore(options.database,scope)
    const context=await modelStore.inspect(input.lease),environment=context.environment,binding=context.binding
    if(!environment||!binding) throw new Error('Select an authorized cloud environment and model first')
    const compact=input.job.purpose==='compact',remoteDevice=context.device?.mode==='cloud_loop'?context.device:undefined
    let network:RunGrantV1['network']={mode:'offline',allowedDomains:[]}
    if(environment.networkEnabled){
      const proxy=new URL(options.networkProxyOrigin??'')
      if(proxy.protocol!=='https:'||proxy.origin!==options.networkProxyOrigin)throw new Error('SQL cloud egress requires a configured HTTPS gateway origin')
      network={mode:'restricted',allowedDomains:[proxy.hostname],egress:{proxyOrigin:proxy.origin}}
    }
    const [provider,catalog,actor]=await Promise.all([
      options.models.forScope({organizationId:context.organizationId,userId:context.agentOwnerUserId}).get(binding.providerId),
      context.roomId||remoteDevice||compact?Promise.resolve(null):new PostgresCatalogStore(options.database,scope).resolvePrivate(context.agent.id,context.workspaceId),
      options.database.withScope(scope,async c=>(await c.query('SELECT public_id FROM public.users WHERE id=$1',[scope.userId])).rows[0]),
    ])
    assertUsableModel(provider,binding.model)
    if(catalog?.invalid.length)throw new Error('Some selected skills or dependencies are no longer authorized. Review the Agent bindings first.')
    const executionCatalog=new PostgresExecutionCatalogStore(options.database,scope)
    const mcps=context.roomId?await executionCatalog.mcpsForRoom(input.lease):executionMcpGrants(catalog?.valid??[])
    if(mcps.length&&!network.egress)throw new PostgresPreparationError('mcp_network_required')
    const skills=context.roomId?await executionCatalog.selectedForRoom(input.lease,mcps):executionSkillGrants(catalog?.valid??[])
    const now=Date.now(),seconds=Math.floor((Math.min(input.deadlineAt,now+600000)-now)/1000)
    if(!actor||!Number.isSafeInteger(seconds)||seconds<1) throw new Error('Cloud execution deadline has expired')
    const payload:RunGrantV1={version:1,organizationId:context.organizationId,workspaceId:context.workspaceId,agentId:context.agent.id,
      systemSessionId:context.systemSessionId,runId:context.jobId,attempt:context.attempt,harness:context.agent.harnessKind,
      permissionMode:environment.readOnly?'read-only':'workspace-write',workspace:{access:environment.readOnly?'read':'write',mountPath:'/workspace'},
      ...(context.roomId?{teamWorkspace:{access:environment.readOnly||context.workingCopy?'read' as const:'write' as const,mountPath:'/team' as const}}:{}),
      ...(context.workInputDigest?{workInputs:{sha256:context.workInputDigest,mountPath:'/inputs' as const,...(context.workInputNodeId?{workflowNodeId:context.workInputNodeId}:{}),...(context.workInputDelegationId?{delegationId:context.workInputDelegationId}:{})}}:{}),
      approvalPolicy:{version:1,scope:'assigned-environment',mode:environment.permissionMode},skills,...(mcps.length?{mcps}:{}),
      secrets:[{alias:'model-provider:'+provider.id,allowedHosts:[new URL(provider.baseUrl).hostname]}],network:mcps.length?network:{mode:'model-only',allowedDomains:[]},
      limits:{cpu:1,memoryMb:1024,diskMb:512,pids:256,...options.limits,timeoutSeconds:seconds},
      policyDecisionId:(context.roomId?'sql-room:':'sql-session:')+environment.consentId+':'+environment.version,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+seconds*1000).toISOString()}
    try {
      const snapshot=await options.database.transaction(scope,async database=>{
        await options.authorization.issuePrepared(database,scope,input.lease,payload,context,provider)
        input.signal.throwIfAborted()
        await options.toolAuthorization.issuePrepared(database,scope,input.lease,{...payload,harness:'tools-only',approvalPolicy:environment.networkEnabled?payload.approvalPolicy:undefined,secrets:[],network,
          toolExecution:{...(remoteDevice?{deviceWorkspace:true as const}:{}),
            scope:{organizationId:context.organizationId,userId:actor.public_id,agentId:context.agent.id,sessionId:context.systemSessionId,
            runId:context.jobId,nodeId:remoteDevice?.nodeId??'cloud-sandbox',nodeEpoch:remoteDevice?.epoch??randomBytes(32).toString('hex'),
            consentId:remoteDevice?'workspace-grant:'+remoteDevice.grantId+':cloud':context.roomId?context.jobId:environment.consentId,
            workspaceRef:remoteDevice?.workspaceRef??context.workspaceId},
            projectMemory:environment.projectMemory,...(context.roomId?{room:{roomId:context.roomId,jobId:context.jobId}}:{})}},context)
        input.signal.throwIfAborted()
        return new PostgresRuntimePreparationStore(database,scope).load(input.lease)
      })
      return await prepare(input,snapshot,provider)
    } catch(error) {
      await Promise.allSettled([modelStore.revoke(input.lease),toolStore.revoke(input.lease)])
      throw error
    }
  }
}
