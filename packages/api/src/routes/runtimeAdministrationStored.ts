import {Hono,type Context} from 'hono'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {ExecutionStoreError,type PostgresDatabase} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'

const integerId=z.string().regex(/^[1-9][0-9]{0,18}$/).refine(id=>BigInt(id)<=9223372036854775807n)
const key=z.string().min(1).max(200)
const limit=z.coerce.number().int().min(1).max(200).default(100)
const organizationContext={organization_context:key.optional()}
const auditQuery=z.object({
  limit,cursor:integerId.optional(),run_id:key.optional(),action:key.optional(),object_type:key.optional(),
  object_id:key.optional(),actor_user:key.optional(),...organizationContext,
}).strict()
const deliveryStatus=z.enum(['pending','processing','delivered','failed','dead_letter'])
const alertActions="e.action IN ('task.failed','task.interrupted')"
const alertWindow="e.ts>clock_timestamp()-interval '1 day'"
const alertSelect=`SELECT e.id::text,e.payload->>'failure_code' AS code,
  CASE WHEN e.action='task.interrupted' THEN 'critical' ELSE 'warning' END AS severity,
  CASE WHEN e.action='task.interrupted' THEN '执行已中断' ELSE '执行失败' END AS message,
  CASE WHEN NOT (${alertWindow}) THEN 'resolved' WHEN a.event_id IS NULL THEN 'open' ELSE 'acknowledged' END AS status,
  e.ts AS first_seen_at,e.ts AS last_seen_at,u.username AS acknowledged_by,a.acknowledged_at
  FROM public.runtime_audit_events e LEFT JOIN public.runtime_alert_acknowledgements a ON a.event_id=e.id
  LEFT JOIN public.users u ON u.id=a.user_id WHERE ${alertActions}`

type Connection=Parameters<Parameters<PostgresDatabase['withScope']>[1]>[0]
const value=<T extends z.ZodType>(schema:T,input:unknown):z.output<T>=>{
  const result=schema.safeParse(input)
  if(!result.success)throw new ExecutionStoreError(422,'管理查询参数无效。')
  return result.data
}
const missing=()=>new ExecutionStoreError(404,'记录不存在。')

export function createStoredRuntimeAdministrationRoutes(identity:IdentityStore,database:PostgresDatabase){
  const router=new Hono()
  const auth=requireAuth(identity)
  // Bind auth per route instead of router.use('*') because this router mounts at /api alongside sibling routers,
  // while making it impossible to register an unauthenticated handler in this module.
  const get=(path:string,handler:(c:Context)=>Promise<Response>|Response)=>router.get(path,auth,handler)
  const post=(path:string,handler:(c:Context)=>Promise<Response>|Response)=>router.post(path,auth,handler)
  const audit='/hub/audit/events',runtime='/hub/runtime'
  const workstations='/hub/roster/workstations'
  const access=(user:AuthUserRow|undefined,work:(c:Connection,organizationId:string)=>Promise<unknown>)=>{
    const organizationId=(user as any)?.__membership?.organizationId as string|undefined
    if(!user||!organizationId)return Promise.resolve(null)
    return database.withScope({userId:user.id,organizationId},async c=>{
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[user.id]])
      if(!(await c.query('SELECT public.synbeat_runtime_admin() AS allowed')).rows[0].allowed)return null
      return work(c,organizationId)
    })
  }
  const operations=async(c:Connection,kind:string,id:string|null=null,workspace:string|null=null,status:string|null=null,size=100)=>
    (await c.query('SELECT public.synbeat_runtime_operations($1,$2,$3,$4,$5) AS result',[kind,id,workspace,status,size])).rows[0].result
  const auditSelect=`SELECT e.id::text,e.ts,coalesce(u.username,'') AS actor_user,'' AS actor_workstation,
    e.action,e.object_type,e.object_id,e.payload FROM public.runtime_audit_events e LEFT JOIN public.users u ON u.id=e.user_id`
  get(audit,async c=>{
    const query=value(auditQuery,c.req.query())
    const page=await access(c.get('user'),async db=>{
      const rows=(await db.query(`${auditSelect} WHERE ($1::bigint IS NULL OR e.id<$1) AND ($2::text IS NULL OR e.run_id=$2)
        AND ($3::text IS NULL OR e.action=$3) AND ($4::text IS NULL OR e.object_type=$4)
        AND ($5::text IS NULL OR e.object_id=$5) AND ($6::text IS NULL OR u.username=$6)
        ORDER BY e.id DESC LIMIT $7`,[query.cursor??null,query.run_id??null,query.action??null,query.object_type??null,
        query.object_id??null,query.actor_user??null,query.limit+1])).rows
      const items=rows.slice(0,query.limit)
      return {items,next_cursor:rows.length>query.limit?items.at(-1)!.id:null,run_id:query.run_id??null}
    })
    return page?c.json(page):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  get(audit+'/:id',async c=>{
    const id=value(integerId,c.req.param('id'))
    const event=await access(c.get('user'),async db=>(await db.query(auditSelect+' WHERE e.id=$1',[id])).rows[0]??false)
    if(event===false)throw missing()
    return event?c.json(event):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  get(runtime+'/overview',async c=>{
    const overview=await access(c.get('user'),async(db,organizationId)=>{
      const metrics=await operations(db,'overview')
      const alerts=(await db.query(`${alertSelect} AND ${alertWindow} ORDER BY e.id DESC LIMIT 100`)).rows
      const denials=(await db.query(`${auditSelect} WHERE e.action='approval.rejected' AND ${alertWindow} ORDER BY e.id DESC LIMIT 10`)).rows
      const policy=(await db.query(`SELECT max_concurrent_runs,max_run_seconds,max_run_starts_per_minute
        FROM public.execution_policies WHERE organization_id=$1 AND workspace_id IS NULL`,[organizationId])).rows[0]
      return {...metrics,organization_id:organizationId,alerts,recent_policy_denials:denials,
        ...policy??{max_concurrent_runs:0,max_run_seconds:86400,max_run_starts_per_minute:0}}
    })
    return overview?c.json(overview):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  get(runtime+'/alerts',async c=>{
    const includeResolved=c.req.query('include_resolved')==='true'
    const result=await access(c.get('user'),async db=>{
      const items=(await db.query(`${alertSelect} AND ($1::boolean OR ${alertWindow}) ORDER BY e.id DESC LIMIT 200`,[includeResolved])).rows
      const active_count=(await db.query(`SELECT count(*)::int AS count FROM public.runtime_audit_events e WHERE ${alertActions} AND ${alertWindow}`)).rows[0].count
      return {items,active_count}
    })
    return result?c.json(result):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  post(runtime+'/alerts/:id/acknowledge',async c=>{
    const id=value(integerId,c.req.param('id'))
    const alert=await access(c.get('user'),async db=>{
      const row=(await db.query(alertSelect+' AND e.id=$1',[id])).rows[0]
      if(!row)throw missing()
      if(row.status==='resolved'||!(await db.query('SELECT public.synbeat_acknowledge_runtime_alert($1) AS saved',[id])).rows[0].saved)
        throw new ExecutionStoreError(409,'告警已结束。')
      return (await db.query(alertSelect+' AND e.id=$1',[id])).rows[0]
    })
    return alert?c.json(alert):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  get(runtime+'/policy-decisions',async c=>{
    const query=value(z.object({limit,workspace_id:key.optional(),decision:z.enum(['allow','deny']).optional(),...organizationContext}).strict(),c.req.query())
    const result=await access(c.get('user'),async db=>({items:(await db.query(`SELECT e.id::text,e.workspace_id,e.agent_id,e.run_id,e.run_id AS task_id,
      NULL::text AS session_id,CASE WHEN e.action='approval.approved' THEN 'allow' ELSE 'deny' END AS decision,
      e.action AS reason,'execution_approval' AS policy_source,e.payload AS checks,u.username AS actor_user,e.ts AS created_at
      FROM public.runtime_audit_events e LEFT JOIN public.users u ON u.id=e.user_id
      WHERE e.action IN ('approval.approved','approval.rejected')
        AND ($1::text IS NULL OR e.workspace_id=$1)
        AND ($2::text IS NULL OR e.action=CASE WHEN $2='allow' THEN 'approval.approved' ELSE 'approval.rejected' END)
      ORDER BY e.id DESC LIMIT $3`,[query.workspace_id??null,query.decision??null,query.limit])).rows}))
    return result?c.json(result):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  get(runtime+'/outbox',async c=>{
    const query=value(z.object({limit,status:deliveryStatus.optional(),...organizationContext}).strict(),c.req.query())
    const result=await access(c.get('user'),async db=>{
      const items=(await db.query(`SELECT d.id,e.action,e.object_type,e.object_id,d.status,d.attempts,d.available_at,d.lease_until,d.last_error,d.created_at
        FROM public.runtime_external_events d JOIN public.runtime_audit_events e ON e.id=d.event_id
        WHERE ($1::text IS NULL OR d.status=$1) ORDER BY d.created_at DESC,d.id LIMIT $2`,[query.status??null,query.limit])).rows
      const counts={pending:0,processing:0,delivered:0,failed:0,dead_letter:0,...Object.fromEntries(
        (await db.query('SELECT status,count(*)::int AS count FROM public.runtime_external_events GROUP BY status')).rows.map(row=>[row.status,row.count]))}
      const {delivered_last_24h:delivered,failed_last_24h:failed,...metrics}=(await db.query(`SELECT
        count(*) FILTER (WHERE delivered_at>clock_timestamp()-interval '1 day')::int AS delivered_last_24h,
        count(*) FILTER (WHERE status IN ('failed','dead_letter') AND created_at>clock_timestamp()-interval '1 day')::int AS failed_last_24h,
        avg(extract(epoch FROM delivered_at-created_at)) FILTER (WHERE delivered_at>clock_timestamp()-interval '1 day')::float8 AS avg_delivery_delay_seconds,
        percentile_cont(.95) WITHIN GROUP (ORDER BY extract(epoch FROM delivered_at-created_at)) FILTER (WHERE delivered_at>clock_timestamp()-interval '1 day') AS p95_delivery_delay_seconds,
        min(created_at) FILTER (WHERE status IN ('pending','failed','processing')) AS oldest_pending_at,
        count(*) FILTER (WHERE status='processing' AND lease_until<=clock_timestamp())::int AS stale_processing,
        count(DISTINCT lease_owner) FILTER (WHERE status='processing' AND lease_until>clock_timestamp())::int AS active_consumers
        FROM public.runtime_external_events`)).rows[0]
      return {counts,items,metrics:{...metrics,delivered_last_24h:delivered,failed_last_24h:failed,success_rate_24h:delivered+failed?delivered/(delivered+failed):null}}
    })
    return result?c.json(result):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  post(runtime+'/outbox/:id/requeue',async c=>{
    const id=value(z.string().uuid(),c.req.param('id'))
    const result=await access(c.get('user'),async db=>{
      const read=async()=>(await db.query('SELECT id,status,attempts,available_at FROM public.runtime_external_events WHERE id=$1',[id])).rows[0]
      if(!await read())throw missing()
      if(!(await db.query('SELECT public.synbeat_requeue_external_event($1) AS changed',[id])).rows[0].changed)
        throw new ExecutionStoreError(409,'只有失败或已进入死信的投递可以重新入队。')
      return read()
    })
    return result?c.json(result):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  get(runtime+'/run-page',async c=>{
    const query=value(z.object({workspace:key.optional(),user:key.optional(),chat:key.optional(),state:key.optional(),
      from:z.string().datetime().optional(),until:z.string().datetime().optional(),conversation:key.optional(),
      offset:z.coerce.number().int().min(0).max(2147483647).default(0),...organizationContext}).strict(),c.req.query())
    const result=await access(c.get('user'),async db=>(await db.query(
      'SELECT public.synbeat_admin_run_page($1,$2,$3,$4,$5,$6,$7,$8) AS page',
      [query.workspace??null,query.user??null,query.chat??null,query.state??null,query.offset,query.from??null,query.until??null,query.conversation??null])).rows[0].page)
    return result?c.json(result):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  get(runtime+'/runs',async c=>{
    const query=value(z.object({limit,workspace_id:key.optional(),status:key.optional(),...organizationContext}).strict(),c.req.query())
    const result=await access(c.get('user'),async db=>({items:await operations(db,'runs',null,query.workspace_id??null,query.status??null,query.limit)}))
    return result?c.json(result):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  get(runtime+'/runs/:id/tool-calls',async c=>{
    const id=value(key,c.req.param('id'))
    const result=await access(c.get('user'),async db=>{
      const items=await operations(db,'tool-calls',id)
      if(items===null)throw missing()
      return {run_id:id,items}
    })
    return result?c.json(result):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  get(runtime+'/runs/:id/model-requests',async c=>{
    const id=value(key,c.req.param('id'))
    const result=await access(c.get('user'),async db=>{
      const items=await operations(db,'model-requests',id)
      if(items===null)throw missing()
      return {run_id:id,items}
    })
    return result?c.json(result):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  for(const [path,kind,identifier] of [
    [runtime+'/hosts','hosts',null],[workstations,'workstations',null],[runtime+'/agent-endpoints','endpoints',null],
    [runtime+'/hosts/:id/mounts','mounts','runtime_host_id'],[runtime+'/runs/:id/catalog-usage','catalog-usage','run_id'],
  ] as const)get(path,async c=>{
    const query=value(z.object({limit,workspace_id:key.optional(),workstation_id:key.optional(),...organizationContext}).strict(),c.req.query())
    const id=identifier?value(key,c.req.param('id')):query.workstation_id??null
    const result=await access(c.get('user'),async db=>{
      const items=(await db.query('SELECT public.synbeat_runtime_inventory($1,$2,$3,$4) AS result',[kind,id,query.workspace_id??null,query.limit])).rows[0].result
      if(items===null)throw missing()
      return {items,...(identifier?{[identifier]:id}:{})}
    })
    return result?c.json(result):c.json({detail:'仅组织管理员可访问运行管理。'},403)
  })
  return router
}
