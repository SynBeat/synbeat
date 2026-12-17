import {encodeRunGrantCapability} from '@synbeat/security'
import {PostgresToolOpeningFailed} from './postgresToolOpening.js'
import {PostgresWorkspaceFileAccess,type PostgresDatabase,type PostgresRuntimePreparationSnapshot} from '@synbeat/core/postgres'
import type {PostgresToolAuthorizationService} from './postgresToolAuthorization.js'
import type {PostgresSandboxOrchestrator} from './postgresSandboxOrchestrator.js'
import type {PostgresWorkspaceFiles} from '../storage/postgresWorkspaceFiles.js'
import type {PreparedCatalogArtifacts} from '../storage/postgresCatalogArtifacts.js'
import type {PreparedWorkInputs} from '../storage/postgresWorkInputs.js'

/** Resolves a private cloud tool mount from SQL identity and configured storage.
 * The Agent/client supplies neither host paths nor a provider implementation. */
export function createPostgresWorkspaceToolOpener(options:{
  database:PostgresDatabase;authorization:PostgresToolAuthorizationService;manager:PostgresSandboxOrchestrator;
  files:PostgresWorkspaceFiles;image:string;available:()=>boolean;idleMs?:number;capacity?:number
}) {
  if(!/@sha256:[a-f0-9]{64}$/i.test(options.image)) throw new Error('Cloud tool image must be pinned by digest.')
  return async(snapshot:PostgresRuntimePreparationSnapshot,skillSources:PreparedCatalogArtifacts['sources']=[],workInputSource?:PreparedWorkInputs['source'])=> {
    const prepare=async()=> {
      if(!options.available()) throw new Error('Cloud tool environment is unavailable.')
      const grant=snapshot.toolGrant,active=await options.authorization.checkActive(encodeRunGrantCapability(grant)),context=active.context
      if(Boolean(context.roomId)!==Boolean(grant.payload.teamWorkspace)||!context.environment||!grant.payload.toolExecution
        ||context.jobId!==snapshot.context.jobId||context.attempt!==snapshot.context.attempt) throw new Error('Cloud workspace projection does not match the execution.')
      const fileContext=await new PostgresWorkspaceFileAccess(options.database,{organizationId:context.organizationId,userId:context.userId})
        .inspect(context.workspaceId,!context.environment.readOnly,context.roomId?undefined:context.systemSessionId)
      const sharedSource=context.roomId?options.files.roomSharedSource(fileContext):options.files.source(fileContext)
      const workspaceSource=context.roomId?options.files.roomWorkingSource(context):sharedSource
      return {grant,context,sharedSource,workspaceSource}
    }
    const {grant,context,sharedSource,workspaceSource}=await prepare().catch(error=>{throw new PostgresToolOpeningFailed(error)})
    // acquireTools rechecks the capability, then obtains durable SQL directory
    // fences before the provider may mount or use this source.
    const {channel}=await options.manager.acquireTools({grant,image:options.image,workspaceSource,skillSources,workInputSource,
      ...(context.roomId?{teamWorkspaceSource:sharedSource}:{})},{idleMs:options.idleMs,capacity:options.capacity})
    return channel
  }
}
