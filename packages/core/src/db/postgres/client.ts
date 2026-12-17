import { Pool, type PoolClient, type PoolConfig } from 'pg'
import {AsyncLocalStorage} from 'node:async_hooks'
import { postgresBusinessTables } from './tables.js'

/** Obtained from verified authentication, never directly from a request body. */
export interface TenantScope { organizationId: string; userId: number }

export interface PostgresTransactionTiming {
  jobId:string;attempt:number;operation:string;poolWaitMs:number;workMs:number;queryMs:number;queryCount:number;commitMs:number;outcome:'committed'|'failed'
}
const diagnostics=new AsyncLocalStorage<{jobId:string;attempt:number;operation?:string;observe:(event:PostgresTransactionTiming)=>void}>()
/** Internal diagnostics only: never records SQL, parameters, prompts or credentials. */
export function withPostgresDiagnostics<T>(context:{jobId:string;attempt:number},observe:((event:PostgresTransactionTiming)=>void)|undefined,work:()=>Promise<T>):Promise<T> {
  return observe?diagnostics.run({...context,observe},work):work()
}
export function withPostgresOperation<T>(operation:string,work:()=>Promise<T>):Promise<T> {
  const current=diagnostics.getStore()
  return current?diagnostics.run({...current,operation},work):work()
}

/** Worker callbacks may arrive on a resident driver's previous async context. */
export function bindPostgresOperation<A extends unknown[],R>(operation:string,callback:(...args:A)=>Promise<R>) {
  const trace=diagnostics.getStore()
  if(!trace) return callback
  const context={...trace,operation}
  return (...args:A)=>diagnostics.run(context,callback,...args)
}

export class TenantAccessError extends Error {
  readonly statusCode = 403
  constructor() { super('No active membership for this organization.'); this.name = 'TenantAccessError' }
}

export function createPostgresPool(connectionString: string, options: Pick<PoolConfig, 'max' | 'ssl'> = {}): Pool {
  if (!/^postgres(ql)?:\/\//.test(connectionString)) throw new Error('A PostgreSQL connection URL is required.')
  const max = options.max ?? 10
  if (!Number.isInteger(max) || max < 1 || max > 64) throw new Error('PostgreSQL pool size must be between 1 and 64.')
  const pool = new Pool({ connectionString, ...options, max, connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000, statement_timeout: 30_000, idle_in_transaction_session_timeout: 30_000,
    application_name: 'synbeat-hub' })
  // An idle connection can disappear during failover. Do not emit credentials,
  // SQL text or query parameters in the process-level diagnostic.
  pool.on('error', () => console.error('[postgres] idle connection failed; the pool will replace it'))
  return pool
}

/** The migration credential must never serve ordinary requests. */
export async function assertPostgresRuntimeRole(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ unsafe: boolean }>(`
    SELECT r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb
      OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname=ANY($1::text[])
          AND pg_has_role(current_user,c.relowner,'USAGE'))
      OR has_schema_privilege(current_user,'public','CREATE') AS unsafe
    FROM pg_roles r WHERE r.rolname=current_user`,[postgresBusinessTables])
  if (rows.length !== 1 || rows[0].unsafe) throw new Error('PostgreSQL runtime requires a separate non-owner role without RLS bypass or DDL privileges.')
}

/** All work in a transaction uses this one connection. No automatic replay. */
export async function postgresTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const trace=diagnostics.getStore(),began=performance.now()
  const client = await pool.connect()
  const timing:PostgresTransactionTiming={jobId:trace?.jobId??'',attempt:trace?.attempt??0,operation:trace?.operation??'execution',poolWaitMs:performance.now()-began,workMs:0,queryMs:0,queryCount:0,commitMs:0,outcome:'failed'}
  const observed=trace?new Proxy(client,{get(target,key){
    if(key==='query')return async(...args:unknown[])=>{
      const started=performance.now();timing.queryCount++
      try{return await Reflect.apply(target.query,target,args)}finally{timing.queryMs+=performance.now()-started}
    }
    const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value
  }}):client
  let broken = false
  let connectionError: Error | undefined
  // pg's pool handles idle clients, but a checked-out client emits its own
  // errors. A disconnect between queries must reject this transaction rather
  // than become an uncaught process-level exception.
  const onConnectionError = (error: Error) => { broken = true; connectionError = error }
  client.on('error', onConnectionError)
  try {
    await client.query('BEGIN')
    const workStarted=performance.now()
    let result:T
    try{result=await work(observed)}finally{timing.workMs=performance.now()-workStarted}
    if (connectionError) throw connectionError
    const commitStarted=performance.now()
    let commit
    try{commit=await client.query('COMMIT')}finally{timing.commitMs=performance.now()-commitStarted}
    // PostgreSQL answers ROLLBACK if a callback swallowed a SQL error and
    // left the transaction aborted. Never report that result as committed.
    if (commit.command !== 'COMMIT') throw new Error('PostgreSQL transaction did not commit.')
    timing.outcome='committed'
    return result
  } catch (error) {
    try { await client.query('ROLLBACK') } catch { broken = true }
    throw error
  } finally {
    client.release(broken)
    client.off('error', onConnectionError)
    try{trace?.observe(timing)}catch{/* Diagnostics cannot change commit semantics. */}
  }
}

export class PostgresDatabase {
  private constructor(private readonly pool: Pool,private readonly transactionScope?:{scope:TenantScope;client:PoolClient;active:boolean}) {}

  static async connect(pool: Pool): Promise<PostgresDatabase> {
    await assertPostgresRuntimeRole(pool)
    const result = await pool.query(`SELECT has_column_privilege(current_user,'public.users','password_hash','SELECT')
      OR has_column_privilege(current_user,'public.llm_providers','credential','SELECT') AS credentials`)
    if (result.rows[0].credentials) throw new Error('Tenant data pool must not have access to account or model credentials.')
    return new PostgresDatabase(pool)
  }

  async withScope<T>(scope: TenantScope, work: (client: PoolClient) => Promise<T>): Promise<T> {
    if(this.transactionScope){
      const bound=this.transactionScope
      if(!bound.active||bound.scope.organizationId!==scope.organizationId||bound.scope.userId!==scope.userId)throw new TenantAccessError()
      return work(bound.client)
    }
    return withPostgresScope(this.pool,scope,work)
  }

  /** Compose existing repositories in one transaction without changing tenant context.
   * The scoped facade expires when the callback returns; never retain it in a service. */
  async transaction<T>(scope:TenantScope,work:(database:PostgresDatabase)=>Promise<T>):Promise<T>{
    if(this.transactionScope)throw new Error('Nested repository transactions are not supported.')
    return this.withScope(scope,async client=>{
      const bound={scope:Object.freeze({...scope}),client,active:true}
      try{return await work(new PostgresDatabase(this.pool,bound))}finally{bound.active=false}
    })
  }

  /** Internal capability lookup. Signature validation must precede this call. */
  private capabilityClient():Pool|PoolClient {
    if(this.transactionScope&&!this.transactionScope.active)throw new TenantAccessError()
    return this.transactionScope?.client??this.pool
  }
  async executionGrantScope(ref:{organizationId:string;jobId:string;attempt:number;digest:string}):Promise<TenantScope|null> {
    const result=await this.capabilityClient().query('SELECT public.synbeat_execution_grant_actor($1,$2,$3,$4) AS actor',
      [ref.organizationId,ref.jobId,ref.attempt,ref.digest])
    return result.rows[0]?.actor?{organizationId:ref.organizationId,userId:result.rows[0].actor}:null
  }

  /** Bounded receipt-authorized accounting closure, independent of a now-revoked actor. */
  async finishModelUsage(id:string,receipt:string,status:string,counts:(number|null)[],reportedModel:string|null):Promise<boolean> {
    return (await this.pool.query('SELECT public.synbeat_finish_model_usage($1,$2,$3,$4::bigint[],$5) AS done',[id,receipt,status,counts,reportedModel])).rows[0].done===true
  }
  /** Original worker receipt can only close approvals of its exact attempt,
   * including cleanup after its requester loses membership. */
  async cancelExecutionApprovals(org:string,job:string,attempt:number,receipt:string,id:string|null,reason:string|null):Promise<boolean> {
    return (await this.pool.query('SELECT public.synbeat_cancel_execution_approvals($1,$2,$3,$4,$5,$6) AS done',[org,job,attempt,receipt,id,reason])).rows[0].done===true
  }
  async transitionEnvironment(id:string,receipt:string,action:string,backend:string|null,reason:string|null):Promise<boolean> {
    return (await this.pool.query('SELECT public.synbeat_environment_transition($1,$2,$3,$4,$5) AS done',[id,receipt,action,backend,reason])).rows[0].done===true
  }
  async toolGrantScope(ref:{organizationId:string;jobId:string;attempt:number;digest:string}):Promise<TenantScope|null> {
    const result=await this.capabilityClient().query('SELECT public.synbeat_tool_grant_actor($1,$2,$3,$4) AS actor',[ref.organizationId,ref.jobId,ref.attempt,ref.digest])
    return result.rows[0]?.actor?{organizationId:ref.organizationId,userId:result.rows[0].actor}:null
  }
  async finishToolCall(job:string,attempt:number,id:string,receipt:string,result:unknown|null,reason:string|null):Promise<unknown|null> {
    return (await this.pool.query('SELECT public.synbeat_finish_tool_call($1,$2,$3,$4,$5::jsonb,$6) AS result',
      [job,attempt,id,receipt,result===null?null:JSON.stringify(result),reason])).rows[0].result
  }
  async revokeExecutionTools(org:string,job:string,attempt:number,receipt:string):Promise<boolean> {
    return (await this.pool.query('SELECT public.synbeat_revoke_execution_tools($1,$2,$3,$4) AS done',[org,job,attempt,receipt])).rows[0].done===true
  }
}

/** Internal service entry point; callers must keep this pool away from user SQL. */
export async function withPostgresScope<T>(pool:Pool,scope:TenantScope,work:(client:PoolClient)=>Promise<T>):Promise<T> {
  if (!scope.organizationId || !Number.isSafeInteger(scope.userId) || scope.userId < 1) throw new TenantAccessError()
  return postgresTransaction(pool, async client => {
    // SET LOCAL semantics prevent identity leaking when a pooled connection
    // is reused by another tenant, including after rollback.
    await client.query("SELECT set_config('synbeat.organization_id',$1,true), set_config('synbeat.user_id',$2,true), set_config('synbeat.workspace_id','',true), set_config('synbeat.workspace_role','',true)",
      [scope.organizationId, String(scope.userId)])
    const membership = await client.query(`SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
      WHERE m.organization_id=$1 AND m.user_id=$2 AND m.status='active' AND u.status='active'`, [scope.organizationId, scope.userId])
    if (!membership.rowCount) throw new TenantAccessError()
    return work(client)
  })
}
