import {encodeRunGrantCapability} from '@synbeat/security'
import {PostgresToolOpeningFailed} from './postgresToolOpening.js'
import {parseRemoteToolResult,type RemoteToolCall,type RemoteToolResult,type SignedRunGrant} from '@synbeat/types'
import {EnvironmentStoreError,ExecutionStoreError,type ExecutionLease} from '@synbeat/core/postgres'
import type {PostgresToolAuthorizationService} from './postgresToolAuthorization.js'
import {SandboxProviderTimeout,type SandboxToolRun} from '../worker/sandboxProvider.js'

/** Only emitted after creation was cancelled and its cleanup succeeded. */
export class PostgresToolCreationCancelled extends Error {
  constructor() {super('Tool execution was cancelled.');this.name='PostgresToolCreationCancelled'}
}

export async function closePostgresToolRun(work:Promise<Pick<SandboxToolRun,'close'|'release'>>|undefined,retain=false):Promise<void> {
  let run:Pick<SandboxToolRun,'close'|'release'>|undefined
  try {run=await work} catch(error) {
    if(error instanceof PostgresToolCreationCancelled||error instanceof PostgresToolOpeningFailed) return
    throw error
  }
  // A failed close/release is never an expected creation cancellation.
  if(run) await(retain?run.release():run.close())
}

/** Durable dispatch wraps the existing tools-only protocol. Only opening an
 * environment is lazy; recording a call and its dispatch always precede IO. */
export async function createPostgresToolRun(input:{authorization:PostgresToolAuthorizationService;grant:SignedRunGrant;lease:ExecutionLease;
  open:()=>Promise<SandboxToolRun>;signal?:AbortSignal}) {
  let activeCapability=encodeRunGrantCapability(structuredClone(input.grant))
  const active=await input.authorization.checkActive(activeCapability).catch(error=>{throw new PostgresToolOpeningFailed(error)})
  const {store,context}=active,lease={...input.lease}
  let activeGrant=active.grant,activeRef={jobId:context.jobId,attempt:context.attempt,toolGrantDigest:activeGrant.payloadDigest}
  if(lease.jobId!==context.jobId||lease.attempt!==context.attempt) throw new Error('Tool worker lease does not match the grant.')
  await store.inspect(lease).catch(error=>{throw new PostgresToolOpeningFailed(error)})
  const abort=new AbortController();let closed=false,pending=0,checking=false,opening:Promise<SandboxToolRun>|undefined,closing:Promise<void>|undefined
  const assertActive=()=>{if(closed||abort.signal.aborted||Date.now()>=Date.parse(activeGrant.payload.expiresAt)) throw new Error('Tool execution has ended.')}
  const close=(retain=false):Promise<void>=> {
    if(closing) return closing
    const keep=retain&&pending===0&&!abort.signal.aborted
    closed=true;clearInterval(timer);input.signal?.removeEventListener('abort',onAbort)
    if(!keep) abort.abort()
    closing=(async()=> {
      let run:SandboxToolRun|undefined
      try {
        try {run=await opening} catch(error) {if(!(error instanceof PostgresToolOpeningFailed)) throw error}
        if(run) await(keep?run.release():run.close())
      }
      catch(error) {if(run) await run.close().catch(()=>undefined);throw error}
      finally {abort.abort();await store.revoke(lease)}
    })()
    return closing
  }
  const onAbort=()=>{void close().catch(()=>undefined)}
  const timer=setInterval(()=> {
    if(closed||checking) return
    checking=true
    void input.authorization.checkActive(activeCapability).catch(()=>close()).catch(()=>{}).finally(()=>{checking=false})
  },2000);timer.unref?.()
  input.signal?.addEventListener('abort',onAbort,{once:true})
  if(input.signal?.aborted) {await close();throw new PostgresToolCreationCancelled()}
  const renew=async(next:SignedRunGrant):Promise<void>=> {
    assertActive()
    const cloned=structuredClone(next),nextCapability=encodeRunGrantCapability(cloned)
    await input.authorization.checkActive(nextCapability)
    if(opening) {
      const channel=await opening
      await channel.renew?.(cloned)
    }
    assertActive()
    activeGrant=cloned
    activeCapability=nextCapability
    activeRef={jobId:context.jobId,attempt:context.attempt,toolGrantDigest:cloned.payloadDigest}
  }
  const execute=async(value:RemoteToolCall,signal?:AbortSignal,dispatched?:()=>void):Promise<RemoteToolResult>=> {
    assertActive();signal?.throwIfAborted()
    const callRef=activeRef
    const saved=await store.reserve(callRef,value)
    if(saved.kind==='cached') {assertActive();signal?.throwIfAborted();return saved.result}
    const {receipt,call}=saved;pending++
    const interrupted:RemoteToolResult={version:1,id:receipt.id,digest:receipt.digest,
      status:call.operation.operation==='read'?'denied':'uncertain',error:'工具结果或授权无法确认，不会自动重放；请检查可能已经发生的修改。'}
    let stage:'opening'|'dispatch'|'execution'|'finish'='opening'
    try {
      assertActive();signal?.throwIfAborted()
      const channel=await(opening??=Promise.resolve().then(()=>{
        try {assertActive()} catch(error) {throw new PostgresToolOpeningFailed(error)}
        return input.open()
      }))
      assertActive();signal?.throwIfAborted()
      stage='dispatch'
      await store.dispatch(callRef,receipt)
      assertActive();signal?.throwIfAborted()
      stage='execution'
      const started=Date.now()
      const result=parseRemoteToolResult(await channel.execute(call,signal?AbortSignal.any([signal,abort.signal]):abort.signal,dispatched))
      if(call.operation.operation==='command' && (process.env.SYNBEAT_EXECUTION_DIAGNOSTICS==='1' || result.timedOut || Date.now()-started>=60_000 || result.status!=='completed' || callRef!==activeRef)){
        console.info('[postgres-cloud-command]',{jobId:lease.jobId,attempt:lease.attempt,elapsedMs:Date.now()-started,
          timeoutMs:call.operation.timeoutMs,timedOut:!!result.timedOut,renewed:callRef!==activeRef,status:result.status,returnedBytes:Buffer.byteLength(result.output??'')})
      }
      // A server that takes the connection and then never answers shows here with the step that
      // waited. The server's address is left out on purpose; its id is enough to find it.
      if(call.operation.operation==='mcp'&&(process.env.SYNBEAT_EXECUTION_DIAGNOSTICS==='1'||result.status!=='completed'||Date.now()-started>=10_000))
        console.info('[postgres-cloud-mcp]',{jobId:lease.jobId,attempt:lease.attempt,elapsedMs:Date.now()-started,
          action:call.operation.action,...(call.operation.serverId===undefined?{}:{server:call.operation.serverId}),status:result.status,returnedBytes:Buffer.byteLength(result.output??'')})
      await input.authorization.checkActive(activeCapability)
      stage='finish'
      const persisted=await store.finish(receipt,result)
      if(persisted.status==='uncertain') {await close().catch(()=>undefined);return persisted}
      await input.authorization.checkActive(activeCapability)
      return persisted
    } catch(error) {
      const cause=error instanceof PostgresToolOpeningFailed?error.cause:error
      const category=cause instanceof EnvironmentStoreError?'environment_conflict':cause instanceof ExecutionStoreError?'execution_store':
        cause instanceof SandboxProviderTimeout?'provider_timeout':
        abort.signal.aborted||signal?.aborted?'cancelled':'operation_failed'
      console.warn('[postgres-tool-failed]',{jobId:lease.jobId,attempt:lease.attempt,stage,category})
      let result=await store.interrupt(receipt).catch(()=>interrupted)
      // A finish may have committed before its response was lost. Return that
      // exact receipt only while the current target remains authorized.
      if(result.status==='completed') {
        try {await input.authorization.checkActive(activeCapability)} catch {result=interrupted}
      }
      await close().catch(()=>undefined)
      return result
    } finally {pending--}
  }
  return {version:1 as const,scope:activeGrant.payload.toolExecution!.scope,get deadlineAt(){return Date.parse(activeGrant.payload.expiresAt)},
    readOnly:activeGrant.payload.workspace.access==='read',projectMemory:Boolean(activeGrant.payload.toolExecution?.projectMemory),networkEnabled:Boolean(activeGrant.payload.network.egress),
    assertActive,transport:{execute},execute,renew,close,release:()=>close(true)}
}
