import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {ModelUsageError,type PostgresOfficialModelStore,type TenantScope} from '@synbeat/core/postgres'
import {DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS,OFFICIAL_MODEL_MAX_OUTPUT_TOKENS,OFFICIAL_MODEL_MIN_OUTPUT_TOKENS,officialModelOutputTokenCeiling} from '@synbeat/types'
import {requireAuth} from './auth.js'

export function createStoredOfficialModelRoutes(identity:IdentityStore,repository:(scope:TenantScope)=>PostgresOfficialModelStore,env:NodeJS.ProcessEnv=process.env) {
  const router=new Hono(),quota=z.number().int().min(1).max(100000)
  // A deployment may lower, never raise, the output budget an organization can set.
  const outputCeiling=officialModelOutputTokenCeiling(env)
  const input=z.object({provider_id:z.string().min(1).max(200),model:z.string().min(1).max(256),models:z.array(z.string().min(1).max(256)).min(1).max(64).optional(),version:z.number().int().min(0).max(2147483646),
    user_daily_requests:quota,org_daily_requests:quota,concurrent_requests:z.number().int().min(1).max(32),task_requests:quota,
    max_output_tokens:z.number().int().min(OFFICIAL_MODEL_MIN_OUTPUT_TOKENS).max(OFFICIAL_MODEL_MAX_OUTPUT_TOKENS)}).strict()
  router.use('*',requireAuth(identity))
  router.use('*',bodyLimit({maxSize:4096,onError:c=>c.json({detail:'内测模型配置请求过大。'},413)}))
  router.use('*',async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  const store=(user:AuthUserRow)=>repository({organizationId:(user as any).__membership.organizationId,userId:user.id})
  // An unconfigured organization reports the budget its first configuration will use.
  const view=(value:object)=>({max_output_tokens:DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS,...value,max_output_tokens_ceiling:outputCeiling})
  router.get('/',async c=>c.json(view(await store(c.get('user')).view())))
  router.put('/',async c=> {
    const parsed=input.safeParse(await c.req.json());if(!parsed.success) throw new ModelUsageError(422,'内测模型配置参数无效。')
    if(parsed.data.max_output_tokens>outputCeiling) throw new ModelUsageError(422,`当前部署的内测模型单次输出上限为 ${outputCeiling} tokens。`)
    return c.json(view(await store(c.get('user')).configure(parsed.data)))
  })
  return router
}
