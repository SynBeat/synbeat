import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import {ApprovalStoreError,type PostgresApprovalStore,type TenantScope,type ApprovalTarget} from '@synbeat/core/postgres'
import {requireAuth} from './auth.js'

export function createStoredApprovalRoutes(identity:IdentityStore,repository:(scope:TenantScope)=>PostgresApprovalStore) {
  const router=new Hono()
  for(const path of ['/agents/:id/sessions/:sid/approvals','/agents/:id/sessions/:sid/approvals/*','/hub/rooms/:id/approvals','/hub/rooms/:id/approvals/*']) {
    router.use(path,requireAuth(identity))
    router.use(path,bodyLimit({maxSize:4096,onError:c=>c.json({detail:'请求过大。'},413)}))
    router.use(path,async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  }
  const store=(user:AuthUserRow)=>repository({organizationId:(user as any).__membership.organizationId,userId:user.id})
  for(const kind of ['private','room'] as const) {
    const path=kind==='private'?'/agents/:id/sessions/:sid/approvals':'/hub/rooms/:id/approvals'
    const target=(id:string,sid?:string):ApprovalTarget=>kind==='private'?{agentId:id,sessionId:sid!}:{roomId:id}
    router.get(path,async c=>c.json(await store(c.get('user')).pending(target(c.req.param('id'),c.req.param('sid')),
      {after:c.req.query('after'),limit:c.req.query('limit')===undefined?undefined:Number(c.req.query('limit'))})))
    router.post(path+'/:approvalId',async c=> {
      const body:unknown=await c.req.json()
      if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['decision','reason','action_digest'].includes(k))) throw new ApprovalStoreError(422,'审批操作无效。')
      const value=body as {decision:unknown;reason?:unknown;action_digest?:unknown}
      if(!['approved','rejected'].includes(String(value.decision))||value.reason!==undefined&&typeof value.reason!=='string'||value.action_digest!==undefined&&typeof value.action_digest!=='string') throw new ApprovalStoreError(422,'审批操作无效。')
      await store(c.get('user')).decide(c.req.param('approvalId')!,value.decision as 'approved'|'rejected',value.reason as string|undefined,target(c.req.param('id')!,c.req.param('sid')),value.action_digest as string|undefined)
      return c.json({approval_id:c.req.param('approvalId'),decision:value.decision})
    })
  }
  return router
}
