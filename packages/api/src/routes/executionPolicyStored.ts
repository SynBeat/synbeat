import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {ExecutionStoreError,type PostgresDatabase} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'

const names=z.array(z.string().trim().toLowerCase().min(1).max(100).regex(/^[a-z0-9][a-z0-9_.:-]*$/)).max(128)
const limit=(max:number)=>z.number().int().min(0).max(max)
const updates=z.object({allowed_capabilities:names,allowed_harnesses:names,max_concurrent_runs:limit(10000),
  max_run_seconds:limit(86400),max_run_starts_per_minute:limit(100000)}).partial().strict()
const defaults={allowed_capabilities:[],allowed_harnesses:[],max_concurrent_runs:0,max_run_seconds:86400,max_run_starts_per_minute:0,updated_by:'',updated_at:null}
const fields='allowed_capabilities,allowed_harnesses,max_concurrent_runs,max_run_seconds,max_run_starts_per_minute,updated_by,updated_at'

export function createStoredExecutionPolicyRoutes(identity:IdentityStore,database:PostgresDatabase){
  const router=new Hono()
  const manage=async(user:AuthUserRow,workspace:string|null,patch?:z.infer<typeof updates>)=>{
    const organizationId=(user as any).__membership.organizationId as string
    return database.withScope({organizationId,userId:user.id},async c=>{
      await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[user.id]])
      const access=async(write:boolean)=>(await c.query('SELECT public.synbeat_execution_policy_access($1,$2,$3) AS allowed',
        [organizationId,workspace,write])).rows[0].allowed===true
      if(!await access(false))throw new ExecutionStoreError(404,'工作空间不存在或无权访问。')
      if(patch){
        if(!await access(true))return null
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended('execution-policy:'||$1,1937337967))",[organizationId])
      }
      const row=(await c.query(`SELECT ${fields} FROM public.execution_policies WHERE organization_id=$1 AND workspace_key=coalesce($2,'')`,
        [organizationId,workspace])).rows[0]
      const scope={organization_id:organizationId,...(workspace?{workspace_id:workspace}:{})}
      if(!patch)return {...scope,...row??defaults}
      const policy={...defaults,...row,...patch}
      const result=(await c.query(`INSERT INTO public.execution_policies(organization_id,workspace_id,${fields})
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp())
        ON CONFLICT(organization_id,workspace_key) DO UPDATE SET allowed_capabilities=excluded.allowed_capabilities,
          allowed_harnesses=excluded.allowed_harnesses,max_concurrent_runs=excluded.max_concurrent_runs,
          max_run_seconds=excluded.max_run_seconds,max_run_starts_per_minute=excluded.max_run_starts_per_minute,
          updated_by=excluded.updated_by,updated_at=excluded.updated_at RETURNING ${fields}`,
      [organizationId,workspace,[...new Set(policy.allowed_capabilities)],[...new Set(policy.allowed_harnesses)],policy.max_concurrent_runs,
        policy.max_run_seconds,policy.max_run_starts_per_minute,user.username])).rows[0]
      return {...scope,...result}
    })
  }
  for(const path of ['/current/policy','/current/workspaces/:workspaceId/policy']){
    router.use(path,requireAuth(identity),bodyLimit({maxSize:32768,onError:c=>c.json({detail:'策略请求过大。'},413)}))
    router.get(path,async c=>c.json(await manage(c.get('user'),c.req.param('workspaceId')??null)))
    router.patch(path,async c=>{
      const input=updates.safeParse(await c.req.json().catch(()=>null))
      if(!input.success||!Object.keys(input.data).length)throw new ExecutionStoreError(422,'运行策略参数无效。')
      const result=await manage(c.get('user'),c.req.param('workspaceId')??null,input.data)
      return result?c.json(result):c.json({detail:'当前角色无权更新运行策略。'},403)
    })
  }
  return router
}
