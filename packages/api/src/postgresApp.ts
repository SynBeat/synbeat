import {availableHubHarnesses} from './services/hubExecutionDrivers.js'
import { Hono } from 'hono'
import {DeviceStoreError} from '@synbeat/core/postgres'
import {createStoredDeviceRoutes,createStoredAgentDeviceRoutes} from './routes/devicesStored.js'
import {createStoredDeviceFileRoutes} from './routes/deviceFilesStored.js'
import {createStoredNativeRuntimeRoutes} from './routes/nativeRuntimeStored.js'
import { HTTPException } from 'hono/http-exception'
import { createHash, timingSafeEqual } from 'node:crypto'
import { AuthError, HttpError } from '@synbeat/core'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { ConversationStoreError, PostgresConversationStore, KnowledgeNotFoundError, TenantAccessError, PostgresKnowledgeStore, type PostgresDatabase, type PostgresIdentityStore } from '@synbeat/core/postgres'
import { createAuthRoutes, type defaultHubCapabilities } from './routes/auth.js'
import {createStoredOfficialTemplateRoutes} from './routes/officialTemplatesStored.js'
import { createPostgresOrganizationRoutes } from './routes/postgresOrganizations.js'
import {createStoredExecutionPolicyRoutes} from './routes/executionPolicyStored.js'
import {createStoredScheduleRoutes} from './routes/schedulesStored.js'
import {createStoredRoomWorkflowRoutes} from './routes/roomWorkflowsStored.js'
import {createStoredWorkItemRoutes} from './routes/workItemsStored.js'
import {createStoredChangeSetRoutes} from './routes/changeSetsStored.js'
import {createStoredPipelineRoutes} from './routes/pipelineStored.js'
import {createHubEventFeed} from './services/hubEventFeed.js'
import type {PostgresEventListener} from './services/postgresEventListener.js'
import type {NodeChannelHub} from './routes/nodeChannelStored.js'
import {createStoredFollowupRoutes} from './routes/followupsStored.js'
import { createStoredKnowledgeRoutes } from './routes/knowledgeStored.js'
import type { BlobBackend } from './storage/blobStore.js'
import { createStoredPrivateConversationRoutes } from './routes/privateConversationsStored.js'
import { createStoredLegacyContextHistoryRoutes } from './routes/legacyContextHistoryStored.js'
import { ModelStoreError, ModelCredentialError, type PostgresModelService } from '@synbeat/core/postgres'
import { createStoredModelProviderRoutes } from './routes/modelProvidersStored.js'
import { CollaborationStoreError, PostgresRoomInvitationStore, PostgresCollaborationStore } from '@synbeat/core/postgres'
import { createStoredCollaborationRoutes } from './routes/collaborationStored.js'
import { createStoredContactRoutes } from './routes/contactsStored.js'
import { createStoredDirectRoutes,createStoredNotificationRoutes } from './routes/directStored.js'
import { ExecutionStoreError,PostgresExecutionStore } from '@synbeat/core/postgres'
import { createStoredExecutionRoutes } from './routes/executionsStored.js'
import { PostgresAgentModelStore } from '@synbeat/core/postgres'
import { createStoredAgentModelRoutes } from './routes/agentModelsStored.js'
import { createStoredModelGateway } from './routes/modelGatewayStored.js'
import { ExecutionAuthorizationError,PostgresExecutionAuthorizationService } from './services/postgresExecutionAuthorization.js'
import {createStoredEgressRoutes} from './routes/egressStored.js'
import {readRuntimeSecurityConfig,readHubServerConfig} from './config.js'
import {PostgresModelUsageStore,ModelUsageError} from '@synbeat/core/postgres'
import {createStoredUsageRoutes} from './routes/usageStored.js'
import {PostgresOfficialModelStore} from '@synbeat/core/postgres'
import {createStoredOfficialModelRoutes} from './routes/officialModelsStored.js'
import {PostgresApprovalStore,ApprovalStoreError} from '@synbeat/core/postgres'
import {createStoredApprovalRoutes} from './routes/approvalsStored.js'
import {PostgresExecutionSettingsStore,ExecutionSettingsError} from '@synbeat/core/postgres'
import {createStoredExecutionSettingsRoutes,type StoredExecutionAvailability} from './routes/executionSettingsStored.js'
import {PostgresDirectMessageStore,PostgresWorkspaceFileAccess,WorkspaceFileAccessError} from '@synbeat/core/postgres'
import {createStoredWorkspaceFilesRoutes,type StoredWorkspaceFilesOptions} from './routes/workspaceFilesStored.js'
import {WorkspaceFilesError} from './storage/postgresWorkspaceFiles.js'
import {PostgresPrivateTaskStore} from '@synbeat/core/postgres'
import {createStoredPrivateTaskRoutes,type StoredPrivateTasksOptions} from './routes/privateTasksStored.js'
import {createStoredRoomExecutionRoutes} from './routes/roomExecutionStored.js'
import {AgentMemoryStoreError} from '@synbeat/core/postgres'
import {createStoredAgentMemoryRoutes} from './routes/agentMemoryStored.js'
import {createStoredRuntimeAdministrationRoutes} from './routes/runtimeAdministrationStored.js'
import {MemoryStoreError} from '@synbeat/core/postgres'
import {createStoredSpaceMemoryRoutes} from './routes/spaceMemoryStored.js'
import {CatalogStoreError} from '@synbeat/core/postgres'
import {CatalogArchiveError} from './storage/catalogArchive.js'
import {createStoredCatalogRoutes,createStoredAgentCatalogRoutes} from './routes/catalogStored.js'

/** Staged PostgreSQL HTTP composition. Not the full Hub entry point or a production switch. */
export function createPostgresIdentityApp(identity: PostgresIdentityStore, database: PostgresDatabase, blobs: BlobBackend, models?:PostgresModelService,execution?:StoredExecutionAvailability,files?:StoredWorkspaceFilesOptions,tasks?:StoredPrivateTasksOptions,signingEnv:NodeJS.ProcessEnv=process.env,events?:PostgresEventListener,nodeHub?:NodeChannelHub) {
  const registrationMode = signingEnv.SYNBEAT_REGISTRATION_MODE?.trim() || 'open'
  if (registrationMode !== 'open' && registrationMode !== 'invite-only')
    throw new Error('SYNBEAT_REGISTRATION_MODE must be open or invite-only.')
  const setupCode = signingEnv.SYNBEAT_REGISTRATION_SETUP_CODE?.trim()
  if (setupCode && (registrationMode !== 'invite-only' || !/^[a-zA-Z0-9_-]{32,128}$/.test(setupCode)))
    throw new Error('Registration setup requires invite-only mode and a 32–128 character base64url code.')
  const hash = (code: string) => createHash('sha256').update(code).digest()
  const setupHash = setupCode ? hash(setupCode) : undefined
  if(tasks&&!models) throw new Error('Private task dispatch requires PostgreSQL model services.')
  const deviceAvailable=()=>Boolean(models&&signingEnv.SYNBEAT_RUN_GRANT_PRIVATE_KEY&&tasks?.deviceAvailable?.())
  const app = new Hono()
  app.onError((error,c) => {
    if (error instanceof ExecutionAuthorizationError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof DeviceStoreError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof AuthError) return c.json({ detail: error.message }, error.status as ContentfulStatusCode)
    if (error instanceof HttpError) return c.json({ detail: error.message }, error.statusCode as ContentfulStatusCode)
    if (error instanceof ConversationStoreError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof AgentMemoryStoreError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof MemoryStoreError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof CatalogStoreError||error instanceof CatalogArchiveError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof CollaborationStoreError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof ExecutionStoreError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof ExecutionSettingsError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof WorkspaceFileAccessError||error instanceof WorkspaceFilesError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof ApprovalStoreError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof ModelUsageError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof ModelStoreError || error instanceof ModelCredentialError) return c.json({detail:error.message},error.statusCode)
    if (error instanceof TenantAccessError || error instanceof KnowledgeNotFoundError) return c.json({ detail: error.message }, error.statusCode)
    if (error instanceof HTTPException) return error.getResponse()
    if (error instanceof SyntaxError) return c.json({ detail: '请求格式无效。' }, 400)
    // Driver diagnostics can contain SQL values; return no database details.
    console.error('[postgres-http] request failed',{method:c.req.method,path:c.req.path,errorName:error instanceof Error?error.name:'UnknownError'})
    return c.json({ detail: '请求未完成，请重试。' }, 500)
  })
  app.get('/health', c => c.json({ ok: true, phase: 'execution-authorization', modelStorageReady:Boolean(models), executionLedgerReady:true, outputPublicationReady:true, hubReady: false, executionReady:Boolean(tasks?.available()) }))
  const deviceFileAccess = Boolean(blobs.removeTransfer)
  app.route('/api/hub/auth', createAuthRoutes(identity, {
    registration: {
      mode: registrationMode,
      authorize(code) {
        if (!code && registrationMode === 'invite-only') throw new AuthError(403, '请输入组织邀请码。')
        if (!code) return input => identity.registerWithAdmission(input)
        if (setupHash && timingSafeEqual(setupHash, hash(code)))
          return input => identity.registerWithAdmission(input, { firstAccount: true })
        return input => identity.registerWithAdmission(input, { invitationCode: code })
      },
    },
    capabilities: (): ReturnType<typeof defaultHubCapabilities> & Record<string, unknown> => ({ device_file_access:deviceFileAccess, postgres_identity_preview: true, durable_events: true, working_copy_files: true,legacy_context_history:true, agent_home:false, agent_routines:false, runtime_administration:true,
    unsafe_bypass_allowed:false,shared_private_conversations:true,hub_private_conversations:true,newest_private_history:true,room_activity:Boolean(tasks&&models),
    private_execution_control:Boolean(tasks&&models),remote_tool_execution:Boolean(tasks&&models),cloud_permission_modes:Boolean(tasks&&models),native_review_scope:Boolean(tasks&&models),
    hub_execution_harnesses:tasks&&models?availableHubHarnesses():[],hub_opencode_conversations:Boolean(tasks&&models),hub_dsh_conversations:Boolean(tasks&&models),hub_device_conversations:deviceAvailable() }),
    // SQL captures avatar invalidations in the same transaction as the account
    // change for every active organization; never broadcast through SQLite wsHub.
    avatarChanged: async () => {} }))
  // One event feed per app: browsers and phones read it over HTTP and SSE, and the
  // node channel pushes the same pages to desktop nodes.
  const hubEvents=createHubEventFeed(database,events)
  app.route('/api/hub/events',hubEvents.routes(identity))
  app.route('/api/hub/organizations',createStoredExecutionPolicyRoutes(identity,database))
  // A removed member's live phone streams end with the removal, not at their next re-check.
  app.route('/api/hub/organizations', createPostgresOrganizationRoutes(identity, nodeHub ? member => { nodeHub.relay.revokeOwner(owner => owner.organizationId === member.organizationId && owner.userId === member.userId) } : undefined))
  app.route('/api/hub/direct/contacts',createStoredContactRoutes(identity,database))
  app.route('/api/hub/legacy-conversations',createStoredLegacyContextHistoryRoutes(identity,database,blobs))
  app.route('/api/hub/runtime/notifications',createStoredNotificationRoutes(identity,database))
  const deviceFiles=createStoredDeviceFileRoutes(identity,database,blobs)
  app.route('/api',deviceFiles.nodes)
  app.route('/api/workspace',deviceFiles.workspace)
  app.route('/api/hub/runtime',createStoredDeviceRoutes(identity,database,signingEnv,()=>Boolean(execution?.cloudAvailable()&&tasks?.available()),deviceFileAccess,models?new PostgresExecutionAuthorizationService(database,models,signingEnv):undefined,blobs,deviceAvailable,nodeHub?.channels))
  app.route('/api',createStoredNativeRuntimeRoutes(identity,database,signingEnv,nodeHub))
  // The node channel uses this app's database and this app's event feed, including when an app is rebuilt around a new pool.
  if(nodeHub)app.route('/api',nodeHub.routes(identity,database,hubEvents))
  app.route('/api',createStoredAgentDeviceRoutes(identity,database))
  app.route('/api/hub/direct',createStoredDirectRoutes(identity,database,blobs))
  app.route('/api/knowledge', createStoredKnowledgeRoutes(identity, { repository: scope => new PostgresKnowledgeStore(database,scope), blobs }))
  if (models) app.route('/api/llm/providers',createStoredModelProviderRoutes(identity,scope=>models.forScope(scope),database))
  if (models) {
    app.route('/api/hub/catalog',createStoredOfficialTemplateRoutes(identity,database,models,execution?.networkAvailable))
    app.route('/api',createStoredAgentModelRoutes(identity,scope=>new PostgresAgentModelStore(database,scope,models)))
    const authorization=new PostgresExecutionAuthorizationService(database,models)
    app.route('/api/model-gateway',createStoredModelGateway(authorization))
    app.route('/api/internal/egress',createStoredEgressRoutes(database,authorization,()=>{
      const config=readRuntimeSecurityConfig(),publicUrl=readHubServerConfig().publicUrl
      const origin=config.modelGatewayUrl?new URL(config.modelGatewayUrl).origin:''
      return {enabled:config.executionMode==='sandbox'&&Boolean(config.publicNetworkEnabled),proxyOrigin:origin,
        protectedHosts:[...(origin?[new URL(origin).hostname]:[]),...(publicUrl?[new URL(publicUrl).hostname]:[])]}
    }))
    app.route('/api/hub/catalog/official-model',createStoredOfficialModelRoutes(identity,scope=>new PostgresOfficialModelStore(database,scope,models)))
  }
  app.route('/api/executions',createStoredExecutionRoutes(identity,scope=>new PostgresExecutionStore(database,scope)))
  app.route('/api',createStoredApprovalRoutes(identity,scope=>new PostgresApprovalStore(database,scope)))
  app.route('/api',createStoredExecutionSettingsRoutes(identity,scope=>new PostgresExecutionSettingsStore(database,scope,models),tasks?{
    ...execution,cloudAvailable:execution?.cloudAvailable??(()=>false),executionAvailable:tasks.available,deviceAvailable,
    task:(scope,agent,session)=>new PostgresPrivateTaskStore(database,scope).latest(agent,session)}:execution))
  if(tasks) app.route('/api',createStoredPrivateTaskRoutes(identity,database,{...tasks,deviceAvailable},signingEnv))
  if(tasks) app.route('/api/schedules',createStoredScheduleRoutes(identity,database,tasks.wake))
  if(tasks) app.route('/api/followups',createStoredFollowupRoutes(identity,database,tasks.wake))
  if(tasks&&models) app.route('/api',createStoredRoomWorkflowRoutes(identity,database,tasks.wake,models,blobs,files))
  app.route('/api',createStoredWorkItemRoutes(identity,database,tasks?.wake??(()=>{}),blobs,files))
  app.route('/api',createStoredChangeSetRoutes(identity,database,blobs,files))
  app.route('/api',createStoredPipelineRoutes(identity,database,tasks?.wake??(()=>{}),blobs,files))
  if(tasks&&models)app.route('/api',createStoredRoomExecutionRoutes(identity,database,models,{...tasks,networkAvailable:execution?.networkAvailable}))
  app.route('/api/usage',createStoredUsageRoutes(identity,scope=>new PostgresModelUsageStore(database,scope)))
  app.route('/api',createStoredAgentMemoryRoutes(identity,database))
  app.route('/api',createStoredRuntimeAdministrationRoutes(identity,database))
  app.route('/api',createStoredSpaceMemoryRoutes(identity,database))
  app.route('/api/hub/catalog',createStoredCatalogRoutes(identity,database,blobs))
  app.route('/api',createStoredAgentCatalogRoutes(identity,database))
  if(files) app.route('/api/workspace',createStoredWorkspaceFilesRoutes(identity,scope=>new PostgresWorkspaceFileAccess(database,scope),files,
    scope=>new PostgresDirectMessageStore(database,scope),blobs))
  const shared=createStoredCollaborationRoutes(identity,scope=>new PostgresCollaborationStore(database,scope,models),scope=>new PostgresRoomInvitationStore(database,scope),
    {available:()=>Boolean(models&&tasks?.available()),wake:()=>tasks?.wake(),networkAvailable:execution?.networkAvailable},files)
  // The collaboration router scopes its middleware to its two route prefixes.
  app.route('/api',shared)
  app.route('/api',createStoredPrivateConversationRoutes(identity,scope => new PostgresConversationStore(database,scope),database,models,execution?.networkAvailable))
  return app
}
