import {randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import type {Server} from 'node:http'
import {Hono} from 'hono'
import {cors} from 'hono/cors'
import {bodyLimit} from 'hono/body-limit'
import {serve} from '@hono/node-server'
import {serveStatic} from '@hono/node-server/serve-static'
import {createPostgresPool,assertPostgresSchemaCurrent,PostgresDatabase,PostgresIdentityStore,PostgresModelService,PostgresExecutionMaintenance} from '@synbeat/core/postgres'
import {readPostgresServerConfiguration} from './postgresConfig.js'
import {HUB_PROTOCOL_VERSION,readHubServerConfig} from './config.js'
import {createPostgresIdentityApp} from './postgresApp.js'
import {getBlobBackend,type BlobBackend} from './storage/blobStore.js'
import {cleanupDeviceFilePayloads} from './storage/postgresDeviceFilePayloads.js'
import {PostgresWorkspaceFiles} from './storage/postgresWorkspaceFiles.js'
import {createConfiguredPostgresCloudRuntime} from './services/postgresCloudRuntime.js'
import {PostgresExecutionDispatcher,type PostgresDispatchRuntime} from './services/postgresExecutionDispatcher.js'
import {postgresExternalDelivery} from './services/postgresExternalEvents.js'
import type {StoredWorkspaceFilesOptions} from './routes/workspaceFilesStored.js'

type CloudRuntime=PostgresDispatchRuntime&{httpFiles:StoredWorkspaceFilesOptions;networkAvailable?:()=>boolean}
type RuntimeFactory=(options:Parameters<typeof createConfiguredPostgresCloudRuntime>[0])=>CloudRuntime

/** One lifecycle for the SQL service. Runtime injection is only for local tests;
 * public configuration always uses the gVisor factory, never a host executor. */
export async function createPostgresServer(options:{env?:NodeJS.ProcessEnv;blobs?:BlobBackend;runtimeFactory?:RuntimeFactory}={}) {
  const env=Object.freeze({...options.env??process.env}),config=readPostgresServerConfiguration(env),http=readHubServerConfig(env)
  if(config.staticRoot&&!existsSync(join(config.staticRoot,'index.html')))throw new Error('Build Team before setting SYNBEAT_TEAM_STATIC_ROOT.')
  const pools:[ReturnType<typeof createPostgresPool>,...ReturnType<typeof createPostgresPool>[]]=[
    createPostgresPool(config.runtimeUrl,{max:config.poolMax}),createPostgresPool(config.identityUrl,{max:config.poolMax}),
    createPostgresPool(config.modelUrl,{max:config.poolMax}),createPostgresPool(config.maintenanceUrl,{max:Math.min(config.poolMax,2)})]
  let dispatcher:PostgresExecutionDispatcher|undefined,runtime:CloudRuntime|undefined,closing:Promise<void>|undefined,closed=false
  let server:Server|undefined
  const close=()=>closing??=(async()=>{
    closed=true
    // Stop accepting new requests, then stop dispatch and drain SSE/requests
    // before closing SQL pools. The deadline bounds disconnected clients.
    const stopped=server?new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>{server?.closeAllConnections();},5000);timer.unref()
      server!.close(error=>{clearTimeout(timer);error?reject(error):resolve()});server!.closeIdleConnections()
    }):Promise.resolve()
    const results=await Promise.allSettled([stopped,dispatcher?dispatcher.close():runtime?.close()])
    await Promise.allSettled(pools.map(pool=>pool.end()))
    const failures=results.flatMap(result=>result.status==='rejected'?[result.reason]:[])
    if(failures.length)throw new AggregateError(failures,'PostgreSQL service shutdown could not confirm all cleanup; durable recovery records were retained.')
  })()
  try {
    await assertPostgresSchemaCurrent(pools[0])
    const database=await PostgresDatabase.connect(pools[0]),identity=await PostgresIdentityStore.connect(pools[1])
    const models=await PostgresModelService.connect(pools[2],config.cipher),maintenance=await PostgresExecutionMaintenance.connect(pools[3])
    const blobs=options.blobs??getBlobBackend(),workerId='hub-'+randomUUID()
    let files:StoredWorkspaceFilesOptions={files:new PostgresWorkspaceFiles(config.workspaceRoot)}
    if(config.cloudEnabled) {
      runtime=(options.runtimeFactory??createConfiguredPostgresCloudRuntime)({database,models,workerId,env,blobs})
      files=runtime.httpFiles
    }
    // Maintenance also serves manual workflows and expired approvals, independent
    // of whether this Hub is configured to launch cloud executions.
    const maxRunRaw=env.SYNBEAT_CLOUD_RUN_MAX_SECONDS?.trim()
    const maxRunSeconds=maxRunRaw?Number(maxRunRaw):undefined
    if(maxRunRaw&&(!/^\d+$/.test(maxRunRaw)||!Number.isSafeInteger(maxRunSeconds)||maxRunSeconds!<60||maxRunSeconds!>86400))
      throw new Error('SYNBEAT_CLOUD_RUN_MAX_SECONDS must be an integer between 60 and 86400.')
    dispatcher=new PostgresExecutionDispatcher({database,maintenance,runtime,workerId,capacity:config.capacity,
      ...(maxRunSeconds?{timing:{timeoutMs:maxRunSeconds*1000}}:{}),
      cleanupDeviceFiles:()=>cleanupDeviceFilePayloads(maintenance,blobs),
      deliverExternalEvents:postgresExternalDelivery(env.HUB_EVENT_OUTBOX_URL,maintenance),
      onError:stage=>console.error('[postgres-worker] '+stage+' failed')})
    const app=new Hono()
    app.use('*',cors({exposeHeaders:['ETag','Content-Encoding'],origin:http.corsOrigins==='*'?'*':origin=>http.corsOrigins.includes(origin)?origin:''}))
    app.use('/api/*',bodyLimit({maxSize:24*1024*1024,onError:c=>c.json({detail:'请求过大。'},413)}))
    app.use('*',async(c,next)=>{if(closed)return c.json({detail:'服务正在关闭。'},503);await next()})
    const health=()=>({status:'ok',service:'synbeat-hub',version:'3.0.0',protocol_version:HUB_PROTOCOL_VERSION,public_url:http.publicUrl,
      storage:'postgres',hubReady:false,executionReady:dispatcher?.available()??false,
      capabilities:['auth','organizations','workspaces','team-rooms','catalog','files','private-tasks','room-cloud-tasks','room-agent-handoffs','recurring-schedules','one-time-followups','room-workflows','room-workflow-drafts','team-steward-management','room-work-items','pipeline-definitions','pipeline-human-tasks','workflow-conditions','workflow-waits','workflow-forms','work-discussions','durable-hub-events','work-change-sets']})
    app.get('/api/health',c=>c.json(health()))
    app.get('/api/hub/health',c=>c.json(health()))
    app.route('/',createPostgresIdentityApp(identity,database,blobs,models,{cloudAvailable:()=>runtime?.cloudAvailable()??false,networkAvailable:()=>runtime?.networkAvailable?.()??false},files,
      {available:()=>dispatcher?.available()??false,deviceAvailable:()=>dispatcher?.deviceAvailable()??false,wake:()=>dispatcher?.wake()},env))
    // An unknown API route must never return the SPA's HTML.
    app.all('/api/*',c=>c.json({detail:'该功能当前版本暂不支持。'},404))
    if(config.staticRoot) {
      app.use('*',serveStatic({root:config.staticRoot}))
      app.get('*',serveStatic({path:join(config.staticRoot,'index.html')}))
    }
    const listen=async(port=http.port,hostname=http.host)=>{
      if(closed||server)throw new Error('PostgreSQL server is already listening or closed.')
      await new Promise<void>((resolve,reject)=>{
        server=serve({fetch:app.fetch,port,hostname},()=>{server!.off('error',reject);resolve()}) as Server
        server.once('error',reject)
      })
      dispatcher?.start()
      return server!
    }
    return {app,listen,close}
  }catch(error){await close().catch(()=>{});throw error}
}

export async function startPostgresServer() {
  const service=await createPostgresServer()
  try {
    await service.listen()
    const stop=()=>{void service.close().catch(error=>{console.error('[postgres] shutdown cleanup incomplete',error);process.exitCode=1}).finally(()=>{
      process.off('SIGINT',stop);process.off('SIGTERM',stop)
    })}
    process.on('SIGINT',stop);process.on('SIGTERM',stop)
    console.log('SynBeat Hub started with PostgreSQL. Remaining Hub features and full legacy import are still being migrated.')
    return service
  }catch(error){await service.close().catch(()=>{});throw error}
}
